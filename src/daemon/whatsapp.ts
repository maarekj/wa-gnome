// Connexion WhatsApp (Baileys, protocole multi-appareils) : appairage, reconnexion, et
// recopie des discussions et messages reçus dans le Store.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BufferJSON,
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  generateMessageIDV2,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  decryptPollVote,
  makeWASocket,
  normalizeMessageContent,
  useMultiFileAuthState,
  proto,
  ALL_WA_PATCH_NAMES,
  type ChatUpdate,
  type Contact,
  type PresenceData,
  type SignalKeyStore,
  type WACallEvent,
  WAMessageAddressingMode,
  type WAMessage,
  type AnyMessageContent,
  type WAMessageKey,
  type WASocket,
} from 'baileys';
import type { BaileysEventMap, GroupMetadata, GroupParticipant } from 'baileys';
import * as z from 'zod/mini';
import {
  type AccountDiagnostics,
  callText,
  type CallOutcome,
  type ChatAction,
  replaceMention,
  STATUS_CHAT,
  type ChatInfo,
  EDIT_WINDOW_S,
  type Event,
  MAX_PINNED,
  type Message,
  type MessageAction,
  type MessageInfo,
  type Presence,
  type Status,
  statusOf,
  statusRank,
  uploadKind,
  type AddResult,
} from '../shared/api.ts';
import { errorMessage } from '../shared/errors.ts';
import type { Upload } from './server.ts';
import {
  type Change,
  changeOf,
  encryptPollVote,
  pinOf,
  pollOf,
  type RawPin,
  votesOf,
  editedContent,
  expirationOf,
  isKept,
  keepOf,
  mediaOf,
  quotedOf,
  type RawReaction,
  reactionOf,
  reactionsOf,
  seconds,
  toMessage,
  viewOnceOf,
} from './convert.ts';
import { logger } from './log.ts';
import { chooseVersion, failureText, parseVersion } from './connection.ts';
import { Pictures } from './pictures.ts';
import type { ChatPatch, Store } from './store.ts';

/** Audio : note vocale (micro, durée et forme d'onde fournies) ou fichier audio. */
function voiceContent(f: Upload): AnyMessageContent {
  if (f.voice === undefined) return { audio: f.data, mimetype: f.mimetype };
  // forme d'onde : prise en compte par Baileys mais absente de ses types
  const content = { audio: f.data, mimetype: 'audio/ogg; codecs=opus', ptt: true, seconds: f.voice.seconds, waveform: f.voice.waveform };
  return content;
}

/** Délai avant reconnexion après une coupure (ms). */
const RECONNECT_MS = 3000;
/** Délai de reconnexion au plus (doublé à chaque échec à partir de RECONNECT_MS). */
const RECONNECT_MAX_MS = 5 * 60_000;

/** Délai avant la `n`-ième reconnexion de suite (0 : première). */
export const reconnectDelay = (n: number): number => Math.min(RECONNECT_MAX_MS, RECONNECT_MS * 2 ** Math.min(n, 20));
/** Délai de réponse de WhatsApp pour une photo de profil (une requête bloquée retient la file). */
const PICTURE_TIMEOUT_MS = 10_000;
/** « En train d'écrire » plus ancien : ignoré (WhatsApp n'envoie pas toujours la pause). */
const TYPING_STALE_MS = 15_000;
/** Présence reçue récemment : « écrit… » plus ancien ignoré (la pause n'est pas toujours envoyée). */
const fresh = (at: number): boolean => Date.now() - at < TYPING_STALE_MS;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** Code HTTP d'une erreur Boom de Baileys (sans dépendre de @hapi/boom). */
const statusCode = (e: unknown): number | undefined => {
  if (typeof e !== 'object' || e === null || !('output' in e)) return undefined;
  const { output } = e;
  if (typeof output !== 'object' || output === null || !('statusCode' in output)) return undefined;
  return typeof output.statusCode === 'number' ? output.statusCode : undefined;
};

/** Identifiants d'un auteur dans une clé, avec le secondaire (participantAlt, remoteJidAlt) : lien lid ↔ numéro pas encore connu. */
const keyAuthors = (k: WAMessageKey): (string | null | undefined)[] => [keyAuthor(k), k.participantAlt, k.remoteJidAlt];

/**
 * Auteur d'un message d'après sa clé : participant (groupe), sinon la discussion. Discussion
 * directe : `participant` est souvent une chaîne vide, pas absent.
 */
const keyAuthor = (k: proto.IMessageKey): string =>
  k.participant !== null && k.participant !== undefined && k.participant !== '' ? k.participant : (k.remoteJid ?? '');

/** Message adressé par lid (auteur en lid, ou adressage annoncé par la clé). */
const isLidGroupKey = (key: WAMessageKey): boolean => key.addressingMode === 'lid' || keyAuthor(key).endsWith('@lid');

/** Cache des médias : au-delà, les fichiers les moins récemment lus sont supprimés. */
const MEDIA_CACHE_MAX = 2 * 1024 ** 3;
/** Taille visée après un nettoyage (marge : pas de nettoyage à chaque téléchargement). */
const MEDIA_CACHE_TARGET = 1.5 * 1024 ** 3;

/**
 * Fichiers à supprimer pour revenir à `target` octets si le total dépasse `max` : les moins
 * récemment utilisés d'abord.
 */
export function evictions(files: readonly { name: string; size: number; used: number }[], max: number, target: number): string[] {
  let total = files.reduce((n, f) => n + f.size, 0);
  if (total <= max) return [];
  const out: string[] = [];
  for (const f of files.toSorted((a, b) => a.used - b.used)) {
    if (total <= target) break;
    out.push(f.name);
    total -= f.size;
  }
  return out;
}

/** Taille des fichiers d'un dossier (octets), 0 s'il n'existe pas. */
function dirSize(dir: string): number {
  try {
    return fs.readdirSync(dir).reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0);
  } catch {
    return 0;
  }
}

/** Durée maximale d'une sonnerie (WhatsApp : environ 45 s). */
const RING_MAX_MS = 90_000;

/** Appel en cours de sonnerie ; `outcome` : issue connue (logged : ligne déjà créée par Baileys). */
interface RingingCall {
  id: string;
  chatId: string;
  /** appelant (identifiant d'origine, pour le refus) */
  from: string;
  video: boolean;
  group: boolean;
  /** secondes */
  at: number;
  outcome: CallOutcome | 'logged' | null;
}

export class WhatsApp {
  readonly #store: Store;
  readonly #authDir: string;
  readonly #mediaDir: string;
  readonly #pictures: Pictures;
  readonly #emit: (e: Event) => void;
  #sock: WASocket | null = null;
  #keys: SignalKeyStore | null = null;
  /** présences reçues : discussion → participant → état (WhatsApp n'envoie que des changements) */
  readonly #presence = new Map<string, Map<string, { data: PresenceData; at: number }>>();
  /** en ligne d'après l'app (fenêtre active) : présence renvoyée après une reconnexion */
  #online = false;
  #status: Status = { state: 'starting', qr: null, me: null, error: null };
  #stopped = false;
  /** diagnostic : version web annoncée, dernière connexion et coupure, nombre de coupures */
  #webVersion: number[] | null = null;
  #connectedAt: number | null = null;
  #disconnectedAt: number | null = null;
  #disconnects = 0;
  /** appels qui sonnent */
  readonly #calls = new Map<string, RingingCall>();
  /** reconnexion programmée (annulée par stop) */
  #restartTimer: NodeJS.Timeout | null = null;
  /** échecs de connexion de suite (délai croissant), remis à 0 une fois connecté */
  #failures = 0;

  constructor(store: Store, dataDir: string, emit: (e: Event) => void) {
    this.#store = store;
    this.#authDir = path.join(dataDir, 'auth');
    this.#mediaDir = path.join(dataDir, 'media');
    this.#pictures = new Pictures(path.join(dataDir, 'pictures'), (jid) => this.#open().profilePictureUrl(jid, 'preview', PICTURE_TIMEOUT_MS));
    this.#emit = emit;
  }

  get status(): Status {
    return this.#status;
  }

  #setStatus(patch: Partial<Status>): void {
    this.#status = { ...this.#status, ...patch };
    this.#emit({ type: 'status', status: this.#status });
  }

  async start(): Promise<void> {
    // arrêté (compte retiré) : plus de connexion, même pour une reconnexion déjà programmée
    if (this.#stopped) return;
    fs.mkdirSync(this.#authDir, { recursive: true, mode: 0o700 });
    const { state, saveCreds } = await useMultiFileAuthState(this.#authDir);
    if (this.#stopped) return;
    this.#keys = state.keys;
    // version du client web annoncée : celle que sert WhatsApp Web (une version trop ancienne
    // est refusée à la connexion), gardée en base ; à défaut la plus récente entre la dernière
    // lue et celle publiée par Baileys
    const web = await fetchLatestWaWebVersion().catch(() => ({ version: undefined, isLatest: false }));
    const fromWeb = web.isLatest && web.version !== undefined ? parseVersion(JSON.stringify(web.version)) : null;
    if (fromWeb === null) logger.warn('version de WhatsApp Web illisible : dernière version connue utilisée');
    else this.#store.setMeta('web-version', JSON.stringify(fromWeb));
    const baileys = fromWeb === null ? await fetchLatestBaileysVersion().catch(() => ({ version: undefined })) : { version: undefined };
    const chosen = chooseVersion(
      fromWeb,
      parseVersion(this.#store.meta('web-version')),
      parseVersion(baileys.version === undefined ? null : JSON.stringify(baileys.version)),
    );
    const version: [number, number, number] | undefined = chosen === null ? undefined : [chosen[0], chosen[1], chosen[2]];
    this.#webVersion = version === undefined ? null : [...version];
    if (this.#stopped) return;
    const sock = makeWASocket({
      ...(version === undefined ? {} : { version }),
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
      logger,
      browser: Browsers.ubuntu('wa-gnome'),
      // le téléphone reste la source des notifications tant que l'app n'est pas ouverte
      markOnlineOnConnect: false,
      syncFullHistory: false,
      getMessage: (key) => Promise.resolve(this.#rawMessage(key.remoteJid, key.id)),
    });
    this.#sock = sock;
    this.#setStatus({ state: 'connecting', qr: null, error: null });

    // gestionnaire en erreur : journalisé, les suivants et le lot continuent (sinon l'exception
    // remonte dans Baileys et le lot entier est perdu)
    const on = <E extends keyof BaileysEventMap>(event: E, fn: (arg: BaileysEventMap[E]) => void): void => {
      sock.ev.on(event, (arg) => {
        try {
          fn(arg);
        } catch (error) {
          logger.error({ error, event }, 'événement WhatsApp');
        }
      });
    };

    on('creds.update', () => {
      saveCreds().catch((error: unknown) => logger.error({ error }, 'creds.update'));
    });

    on('connection.update', (u) => {
      if (u.qr !== undefined) this.#setStatus({ state: 'qr', qr: u.qr });
      if (u.connection === 'open') {
        this.#failures = 0;
        const me = sock.user;
        // mes identifiants : citations de mes propres messages reconnues
        if (me !== undefined) this.#store.setMe([jidNormalizedUser(me.id), ...(me.lid === undefined || me.lid === null ? [] : [jidNormalizedUser(me.lid)])]);
        this.#connectedAt = Math.floor(Date.now() / 1000);
        this.#setStatus({
          state: 'open',
          qr: null,
          error: null,
          me: me === undefined ? null : { id: jidNormalizedUser(me.id), name: me.name ?? me.notify ?? null },
        });
        void this.#resolveLids(sock);
        // reconnexion pendant que l'app est au premier plan : de nouveau en ligne
        if (this.#online) void sock.sendPresenceUpdate('available').catch((error: unknown) => logger.warn({ error }, 'présence'));
        void this.#fetchGroups(sock);
        // messages programmés pendant une coupure : envoyés à la reconnexion
        void this.sendDue();
        void this.#resyncChatState(sock);
      }
      if (u.connection === 'close') {
        const code = statusCode(u.lastDisconnect?.error);
        this.#sock = null;
        if (code === DisconnectReason.loggedOut) {
          this.#forget();
          this.#setStatus({ state: 'logged-out', qr: null, me: null, error: null });
          // nouvel appairage : QR code suivant
          if (!this.#stopped) this.#restart(0);
          return;
        }
        // 515 (redémarrage demandé) juste après l'appairage : pas une coupure
        if (code !== DisconnectReason.restartRequired) {
          this.#disconnectedAt = Math.floor(Date.now() / 1000);
          this.#disconnects += 1;
        }
        // session ouverte ailleurs avec ces identifiants : pas de reconnexion (les deux se
        // délogeraient sans fin) ; reprise au prochain démarrage du démon
        if (code === DisconnectReason.connectionReplaced) {
          this.#setStatus({ state: 'closed', error: 'Session remplacée par une autre connexion de ce poste : redémarrez le démon pour la reprendre' });
          return;
        }
        // refus expliqué (code de WhatsApp) et journalisé
        const error = u.lastDisconnect?.error === undefined ? null : failureText(errorText(u.lastDisconnect.error), code);
        if (error !== null && code !== DisconnectReason.restartRequired) logger.warn({ code }, `connexion fermée : ${error}`);
        this.#setStatus({ state: 'closed', error });
        // 515 (restartRequired) : normal juste après l'appairage
        if (!this.#stopped) this.#restart(code === DisconnectReason.restartRequired ? 0 : reconnectDelay(this.#failures++));
      }
    });

    on('lid-mapping.update', (mapping) => {
      this.#learn([mapping]);
    });

    on('messaging-history.set', ({ chats, contacts, messages, lidPnMappings, syncType }) => {
      this.#store.transaction(() => {
        // correspondances d'abord : les données suivantes sont rangées directement sous le numéro
        this.#learn(lidPnMappings ?? [], false);
        for (const m of messages) this.#learnFromKey(m.key);
        for (const c of contacts) this.#saveContact(c);
        for (const c of chats) {
          if (c.id === null || c.id === undefined) continue;
          this.#store.upsertChat(this.#chatPatch(c, c.id));
        }
        for (const m of messages) {
          const change = changeOf(m);
          if (change !== null) {
            this.#applyChange(change, false);
            continue;
          }
          const reaction = reactionOf(m);
          if (reaction === null) this.#saveMessage(m, false);
          else this.#react(reaction, false);
        }
      });
      // statuts reçus avec l'historique : liste relue par l'app
      if (messages.some((m) => m.key.remoteJid === STATUS_CHAT)) this.#emit({ type: 'statuses' });
      // épinglages reçus avec l'historique : discussion ouverte rafraîchie
      for (const id of new Set(
        messages.flatMap((m) => (pinOf(m) !== null && m.key.remoteJid !== null && m.key.remoteJid !== undefined ? [this.#jid(m.key.remoteJid)] : [])),
      ))
        this.#emit({ type: 'pins', chatId: id });
      this.#emit({ type: 'chats', chats: this.#store.chats() });
      // historique : messages éphémères déjà expirés retirés aussitôt
      this.purgeExpired();
      // réponse à une demande d'historique : discussions concernées rechargées par l'app
      if (syncType === proto.HistorySync.HistorySyncType.ON_DEMAND) {
        const ids = [...new Set(messages.map((m) => this.#jid(m.key.remoteJid)))];
        this.#emit({ type: 'history', ids });
      }
    });

    on('chats.upsert', (chats) => {
      for (const c of chats) {
        if (c.id === null || c.id === undefined) continue;
        this.#store.upsertChat(this.#chatPatch(c, c.id));
      }
      this.#emitChats(chats.map((c) => c.id));
    });

    on('chats.update', (updates) => {
      for (const c of updates) {
        if (c.id === null || c.id === undefined) continue;
        this.#store.upsertChat(this.#chatPatch(c, c.id));
      }
      this.#emitChats(updates.map((c) => c.id));
    });

    on('chats.delete', (deleted) => {
      const ids = deleted.map((id) => this.#jid(id));
      this.#dropMedia(this.#store.mediaIds(ids));
      this.#store.deleteChats(ids);
      this.#emit({ type: 'chats.delete', ids });
    });

    on('contacts.upsert', (contacts) => {
      for (const c of contacts) this.#saveContact(c);
    });

    on('contacts.update', (contacts) => {
      for (const c of contacts) {
        if (c.id === undefined) continue;
        this.#saveContact({ ...c, id: c.id });
        // photo changée ou retirée (personne ou groupe)
        if (c.imgUrl !== undefined) {
          const id = this.#jid(c.id);
          this.#pictures.invalidate(id);
          this.#emit({ type: 'picture', id });
        }
      }
    });

    on('messages.upsert', ({ messages, type }) => {
      for (const wa of messages) {
        this.#learnFromKey(wa.key);
        // modification, suppression pour tous : appliquées au message visé
        const change = changeOf(wa);
        if (change !== null) {
          this.#applyChange(change);
          continue;
        }
        // message gardé ou plus gardé (discussion éphémère) : il ne disparaît plus, ou de nouveau
        const keep = keepOf(normalizeContent(wa));
        if (keep !== null && wa.key.remoteJid !== null && wa.key.remoteJid !== undefined) {
          this.#keep(this.#jid(wa.key.remoteJid), keep.id, keep.kept);
          continue;
        }
        // vote à un sondage (chiffré) : rattaché au sondage, pas de bulle ni de notification
        if (normalizeContent(wa)?.pollUpdateMessage !== null && normalizeContent(wa)?.pollUpdateMessage !== undefined) {
          this.#receiveVote(wa);
          continue;
        }
        // réaction : rattachée au message visé, pas de bulle ni de notification
        const reaction = reactionOf(wa);
        if (reaction !== null) {
          this.#react(reaction);
          continue;
        }
        const m = this.#saveMessage(wa);
        if (m === null) continue;
        // statut : pas une discussion (ni non-lu ni notification), liste des statuts à relire
        if (m.chatId === STATUS_CHAT) {
          this.#emit({ type: 'statuses' });
          continue;
        }
        if (type === 'notify' && !m.fromMe) this.#store.incrementUnread(m.chatId);
        this.#emit({ type: 'message', message: m });
        this.#emitChats([m.chatId]);
      }
    });

    // appels reçus : sonnerie et fin (on ne peut ni décrocher ni appeler)
    on('call', (events) => {
      for (const c of events) this.#onCall(c);
    });

    // supprimé pour moi sur un autre appareil (synchronisation de l'état WhatsApp)
    on('messages.delete', (d) => {
      if (!('keys' in d)) {
        logger.info(`suppression de toute la discussion ${d.jid} : ignorée`);
        return;
      }
      const chats = new Set<string>();
      for (const key of d.keys) {
        if (key.id === null || key.id === undefined || key.remoteJid === null || key.remoteJid === undefined) continue;
        const chatId = this.#jid(key.remoteJid);
        if (!this.#store.deleteForMe(chatId, key.id)) continue;
        this.#dropMedia([{ chatId, id: key.id }]);
        this.#emit({ type: 'message.delete', chatId, id: key.id });
        chats.add(chatId);
      }
      if (chats.size > 0) this.#emitChats([...chats]);
    });

    // listes (étiquettes) : favoris, listes personnalisées
    on('labels.edit', (l) => {
      this.#store.upsertLabel({ id: l.id, name: l.name, color: l.color, listType: l.listType ?? null, orderIndex: l.orderIndex ?? null, deleted: l.deleted });
      this.#emit({ type: 'lists', lists: this.#store.lists() });
    });
    on('labels.association', ({ type, association }) => {
      // associations à un message : non gérées
      if ('messageId' in association) return;
      const id = this.#jid(association.chatId);
      this.#store.setChatLabel(id, association.labelId, type === 'add');
      this.#emitChats([id]);
    });
    on('favorites.set', ({ ids, index, collection, version: apiVersion }) => {
      this.#store.setFavorites(ids.map((id) => this.#jid(id)));
      // forme de l'action telle que WhatsApp l'écrit : reprise pour modifier les favoris
      this.#store.setMeta('favorites-patch', JSON.stringify({ index, collection: collection ?? null, version: apiVersion ?? null, ids }));
      this.#emit({ type: 'chats', chats: this.#store.chats() });
    });

    // accusés : envoyé, reçu, lu, écouté (messages envoyés)
    on('messages.update', (updates) => {
      for (const { key, update } of updates) {
        // modification (nouveau contenu) ou suppression pour tous (contenu retiré)
        if (key.id !== null && key.id !== undefined && key.remoteJid !== null && key.remoteJid !== undefined) {
          const edited = update.message?.editedMessage?.message;
          if (edited !== null && edited !== undefined) {
            const e = editedContent(edited);
            // clé : celle du message technique (auteur du changement), id du message visé
            const by = key.fromMe === true ? 'me' : jidNormalizedUser(key.participant ?? key.remoteJid);
            if (e !== null) this.#applyChange({ kind: 'edit', chatId: key.remoteJid, targetId: key.id, text: e.text, msgKind: e.kind, by });
          } else if (update.message === null && update.messageStubType === proto.WebMessageInfo.StubType.REVOKE) {
            const revoker = update.key ?? key;
            this.#applyChange({
              kind: 'revoke',
              chatId: key.remoteJid,
              targetId: key.id,
              by: revoker.fromMe === true ? 'me' : jidNormalizedUser(revoker.participant ?? revoker.remoteJid ?? key.remoteJid),
            });
          }
        }
        const status = statusOf(update.status);
        // message reçu lu sur un autre de mes appareils (accusé « read-self ») : discussion lue
        if ((status === 'read' || status === 'played') && key.fromMe !== true && key.id !== null && key.id !== undefined) {
          this.#readElsewhere(this.#jid(key.remoteJid), key.id);
          continue;
        }
        if (status === null || key.fromMe !== true || key.id === null || key.id === undefined) continue;
        const chatId = this.#jid(key.remoteJid);
        // discussion directe : dates d'accusé du destinataire (les groupes ont message-receipt.update)
        if (!chatId.endsWith('@g.us')) {
          const now = Math.floor(Date.now() / 1000);
          this.#store.setReceipt({
            chatId,
            messageId: key.id,
            user: chatId,
            delivered: statusRank(status) >= statusRank('delivered') ? now : null,
            read: status === 'read' || status === 'played' ? now : null,
            played: status === 'played' ? now : null,
          });
        }
        if (!this.#store.setStatus(chatId, key.id, status)) continue;
        const m = this.#store.message(chatId, key.id);
        if (m !== null) this.#emit({ type: 'message.update', message: m });
      }
    });

    // présence : en ligne, vu, en train d'écrire (discussions suivies par l'app)
    on('presence.update', ({ id, presences }) => {
      const chatId = this.#jid(id);
      const known = this.#presence.get(chatId) ?? new Map<string, { data: PresenceData; at: number }>();
      for (const [who, data] of Object.entries(presences)) known.set(this.#jid(who), { data, at: Date.now() });
      this.#presence.set(chatId, known);
      this.#emit({ type: 'presence', chatId, presence: this.presenceOf(chatId) });
    });

    // accusés par participant (groupes) : dates de distribution, de lecture, d'écoute
    on('message-receipt.update', (updates) => {
      for (const { key, receipt } of updates) {
        // groupe lu sur un autre de mes appareils
        const reader = receipt.userJid;
        if (key.fromMe !== true && reader !== null && reader !== undefined && this.#store.isMe(this.#jid(reader)) && key.id !== null && key.id !== undefined) {
          if (receipt.readTimestamp !== null && receipt.readTimestamp !== undefined) this.#readElsewhere(this.#jid(key.remoteJid), key.id);
          continue;
        }
        this.#saveReceipt(key, receipt);
      }
    });

    // groupe renommé, ou réservé aux administrateurs (ou plus)
    on('groups.update', (groups) => {
      const changed = groups.filter((g): g is typeof g & { id: string } => g.id !== undefined && (g.subject !== undefined || g.announce !== undefined));
      for (const g of changed) this.#store.upsertChat({ id: g.id, name: g.subject ?? null, announce: g.announce ?? null });
      this.#emitChats(changed.map((g) => g.id));
    });

    // je deviens administrateur d'un groupe, ou ne le suis plus
    // ou je suis retiré du groupe, ou ajouté de nouveau
    on('group-participants.update', ({ id, participants, action }) => {
      if (!participants.some((p) => this.#isMeIn(p))) return;
      if (action === 'promote' || action === 'demote') this.#store.upsertChat({ id, admin: action === 'promote' });
      else if (action === 'remove' || action === 'add') this.#store.upsertChat({ id, left: action === 'remove' });
      else return;
      this.#emitChats([id]);
    });

    // noms de groupes : pas toujours présents dans l'historique
    on('groups.upsert', (groups) => {
      for (const g of groups)
        this.#store.upsertChat({
          id: this.#jid(g.id),
          name: g.subject,
          left: false,
          ...this.#roleIn(g),
          ...(g.ephemeralDuration === undefined ? {} : { ephemeral: g.ephemeralDuration }),
        });
      this.#emitChats(groups.map((g) => g.id));
    });
  }

  /** Discussion lue sur un autre appareil (jusqu'au message `id`) : compteur remis à zéro, app prévenue. */
  #readElsewhere(chatId: string, id: string): void {
    // statut vu sur le téléphone : vu ici aussi
    if (chatId === STATUS_CHAT) {
      if (this.#store.setStatusSeen(id)) this.#emit({ type: 'statuses' });
      return;
    }
    if (this.#store.readUpTo(chatId, id)) this.#emitChats([chatId]);
  }

  /** Modification ou suppression appliquée ; message visé renvoyé à l'app s'il est connu. */
  #applyChange(c: Change, notify = true): void {
    const chatId = this.#jid(c.chatId);
    // statut modifié ou supprimé par son auteur : liste à relire
    if (chatId === STATUS_CHAT && notify) setImmediate(() => this.#emit({ type: 'statuses' }));
    const by = c.by === 'me' ? 'me' : this.#jid(c.by);
    // modification : par l'auteur seulement ; suppression : par l'auteur, ou un admin dans un groupe
    // (rôle non vérifié ici : tout membre d'un groupe est accepté)
    if ((c.kind === 'edit' || !chatId.endsWith('@g.us')) && !this.#store.isAuthor(chatId, c.targetId, by)) {
      logger.warn(`changement ignoré : ${c.kind} d'un message par quelqu'un d'autre que son auteur`);
      return;
    }
    const known = c.kind === 'edit' ? this.#store.applyEdit(chatId, c.targetId, c.text) : this.#store.applyRevoke(chatId, c.targetId);
    // supprimé pour tous : son média ne reste pas en clair sur le disque
    if (c.kind === 'revoke') this.#dropMedia([{ chatId, id: c.targetId }]);
    if (!known || !notify) return;
    const m = this.#store.message(chatId, c.targetId);
    if (m !== null) {
      this.#emit({ type: 'message.update', message: m });
      // aperçu de la discussion (dernier message modifié ou supprimé)
      this.#emitChats([chatId]);
    }
  }

  /** Modifier, supprimer pour tous ou pour moi un message (les miens pour les deux premiers). */
  async messageAction(chatId: string, id: string, a: MessageAction): Promise<void> {
    const raw = this.#store.raw(chatId, id);
    const target = raw === null ? null : this.#parseRaw(raw);
    if (target === null) throw new Error('message introuvable');
    const sock = this.#open();
    const jid = target.key.remoteJid ?? chatId;
    switch (a.action) {
      case 'edit':
        if (target.key.fromMe !== true) throw new Error('seuls vos messages peuvent être modifiés');
        if (Date.now() / 1000 - seconds(target.messageTimestamp) >= EDIT_WINDOW_S) throw new Error('modification impossible après 15 minutes');
        await this.#sendEdit(sock, jid, target, a.text);
        this.#applyChange({ kind: 'edit', chatId, targetId: id, text: a.text, msgKind: 'text', by: 'me' });
        break;
      case 'revoke':
        if (target.key.fromMe !== true) throw new Error('seuls vos messages peuvent être supprimés pour tous');
        await sock.sendMessage(jid, { delete: target.key });
        this.#applyChange({ kind: 'revoke', chatId, targetId: id, by: 'me' });
        break;
      case 'delete-for-me':
        await sock.chatModify({ deleteForMe: { deleteMedia: true, key: target.key, timestamp: seconds(target.messageTimestamp) } }, jid);
        this.#store.deleteForMe(chatId, id);
        this.#dropMedia([{ chatId, id }]);
        this.#emit({ type: 'message.delete', chatId, id });
        this.#emitChats([chatId]);
        break;
      case 'vote': {
        const poll = this.#pollKey(target);
        if (poll === null) throw new Error('sondage introuvable');
        const hashes = a.options.map((o) => createHash('sha256').update(o).digest());
        // chiffré comme le téléphone : clé tirée du secret du sondage, de son auteur et de moi ;
        // identifiants sous la forme du groupe (adressé par lid ou par numéro)
        const lid = chatId.endsWith('@g.us')
          ? await sock
              .groupMetadata(chatId)
              .then((g) => g.addressingMode === WAMessageAddressingMode.LID)
              .catch(() => isLidGroupKey(target.key))
          : isLidGroupKey(target.key);
        const me = this.#myJid(lid);
        const creator = target.key.fromMe === true ? me : this.#authorJid(target.key, lid);
        const enc = encryptPollVote(proto.Message.PollVoteMessage.encode({ selectedOptions: hashes }).finish(), {
          pollEncKey: poll.secret,
          pollCreatorJid: creator,
          pollMsgId: id,
          voterJid: me,
        });
        // enveloppe identique à celle du téléphone : nœud « meta polltype=vote content_type=add_on »,
        // et « decrypt-fail=hide » sur le contenu chiffré (patch de Baileys)
        // clé du sondage telle que le protocole la décrit (sans participant vide ni champs ajoutés par Baileys)
        const pollKey: proto.IMessageKey = {
          remoteJid: target.key.remoteJid ?? jid,
          fromMe: target.key.fromMe === true,
          id,
          ...(target.key.participant !== null && target.key.participant !== undefined && target.key.participant !== ''
            ? { participant: target.key.participant }
            : {}),
        };
        logger.debug(`vote envoyé (sondage ${id}) : créateur ${creator}, votant ${me}`);
        const voteId = generateMessageIDV2(sock.user?.id);
        await sock.relayMessage(
          jid,
          { pollUpdateMessage: { pollCreationMessageKey: pollKey, vote: enc, senderTimestampMs: Date.now() } },
          { messageId: voteId, additionalNodes: [{ tag: 'meta', attrs: { polltype: 'vote', content_type: 'add_on' } }] },
        );
        if (
          this.#store.setVote(
            chatId,
            id,
            'me',
            hashes.map((h) => h.toString('base64')),
            Date.now(),
          )
        ) {
          const m = this.#store.message(chatId, id);
          if (m !== null) this.#emit({ type: 'message.update', message: m });
        }
        break;
      }
      case 'pin': {
        // durées de WhatsApp seulement (7 jours sinon) : même valeur ici et chez les autres
        const duration = a.duration === 86_400 || a.duration === 2_592_000 ? a.duration : 604_800;
        await sock.sendMessage(
          jid,
          a.value ? { pin: target.key, type: proto.PinInChat.Type.PIN_FOR_ALL, time: duration } : { pin: target.key, type: proto.PinInChat.Type.UNPIN_FOR_ALL },
        );
        // appliqué tout de suite (le message technique revient aussi par messages.upsert)
        // date locale un peu en arrière : un retrait fait ensuite ailleurs (date du serveur) n'est pas ignoré
        this.#pin(chatId, { targetId: id, pinned: a.value, at: Math.floor(Date.now() / 1000) - 60, duration, action: true });
        break;
      }
      case 'forward':
        // un destinataire après l'autre (médias réutilisés, pas de nouvel envoi de fichier)
        for (const to of a.to) {
          const ephemeral = this.#store.ephemeralOf(to);
          // oxlint-disable-next-line no-await-in-loop -- envois successifs
          this.#sent(await sock.sendMessage(to, { forward: target }, ephemeral > 0 ? { ephemeralExpiration: ephemeral } : {}));
        }
        break;
      default:
        a satisfies never;
    }
  }

  /**
   * Modification : texte, ou légende d'un média. Pour un média, le nouveau contenu ne porte que la
   * légende (Baileys ne sait construire que des modifications de texte, qui remplaceraient le média).
   */
  async #sendEdit(sock: WASocket, jid: string, target: WAMessage, text: string): Promise<void> {
    const content = normalizeMessageContent(target.message);
    const type = (['imageMessage', 'videoMessage', 'documentMessage'] as const).find((t) => content?.[t] !== null && content?.[t] !== undefined);
    if (type === undefined) {
      await sock.sendMessage(jid, { text, edit: target.key });
      return;
    }
    await sock.relayMessage(
      jid,
      {
        protocolMessage: {
          key: target.key,
          type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
          editedMessage: { [type]: { caption: text } },
          timestampMs: Date.now(),
        },
      },
      { messageId: generateMessageIDV2(sock.user?.id) },
    );
  }

  /** Réaction enregistrée (auteur rattaché au numéro) ; message visé renvoyé à l'app s'il existe. */
  #react(r: RawReaction, notify = true): void {
    const chatId = this.#jid(r.chatId);
    this.#store.setReaction({ ...r, chatId, sender: r.sender === 'me' ? 'me' : this.#jid(r.sender) });
    if (!notify) return;
    const target = this.#store.message(chatId, r.targetId);
    if (target !== null) this.#emit({ type: 'message.update', message: target });
  }

  /** Accusé d'un destinataire pour un message envoyé. */
  #saveReceipt(key: WAMessageKey, r: proto.IUserReceipt): void {
    if (key.fromMe !== true || key.id === null || key.id === undefined || r.userJid === null || r.userJid === undefined) return;
    this.#store.setReceipt({
      chatId: this.#jid(key.remoteJid),
      messageId: key.id,
      user: this.#jid(r.userJid),
      delivered: seconds(r.receiptTimestamp),
      read: seconds(r.readTimestamp),
      played: seconds(r.playedTimestamp),
    });
  }

  /** Messages reçus par liste de diffusion (base antérieure) : rangés chez leur expéditeur. */
  moveBroadcasts(): void {
    if (!this.#store.flag('move-broadcasts')) return;
    const rows = this.#store.broadcastMessages();
    let moved = 0;
    this.#store.transaction(() => {
      for (const row of rows) {
        const wa = this.#parseRaw(row.raw);
        const who = wa?.key.participant ?? wa?.participant;
        if (who === null || who === undefined || who === '') continue;
        this.#store.moveMessage(row.chatId, row.id, this.#jid(who), row.timestamp);
        moved += 1;
      }
      this.#store.dropEmptyBroadcasts();
    });
    this.#store.setFlag('move-broadcasts', false);
    logger.info(`diffusions : ${moved} message(s) rangé(s) chez leur expéditeur`);
  }

  /** Accusés des messages envoyés déjà enregistrés (base antérieure). */
  backfillReceipts(): void {
    if (!this.#store.flag('backfill-receipts')) return;
    const rows = this.#store.messagesWithReceipts();
    this.#store.transaction(() => {
      for (const row of rows) {
        const wa = this.#parseRaw(row.raw);
        for (const r of wa?.userReceipt ?? []) if (wa !== null) this.#saveReceipt(wa.key, r);
      }
    });
    this.#store.setFlag('backfill-receipts', false);
    logger.info(`accusés : ${rows.length} message(s) de l'historique`);
  }

  /** Infos d'un message envoyé : accusés par destinataire. */
  messageInfo(chatId: string, id: string): MessageInfo {
    return { receipts: this.#store.receipts(chatId, id) };
  }

  #saveMessage(wa: WAMessage, notify = true): Message | null {
    // épingler / désépingler : état du message visé, pas de bulle ; état porté par le message : noté
    const pin = pinOf(wa);
    if (pin !== null && wa.key.remoteJid !== null && wa.key.remoteJid !== undefined) {
      // historique : pas d'événement par épinglage (liste relue à l'ouverture)
      this.#pin(this.#jid(wa.key.remoteJid), pin, notify);
      if (pin.action) return null;
    }
    const converted = toMessage(wa);
    // accusés portés par un message envoyé (historique)
    for (const r of wa.userReceipt ?? []) this.#saveReceipt(wa.key, r);
    // réactions de l'historique portées par le message lui-même
    for (const r of reactionsOf(wa)) this.#react(r, false);
    // votes déjà déchiffrés portés par un sondage de l'historique
    if (wa.key.remoteJid !== null && wa.key.remoteJid !== undefined)
      for (const v of votesOf(wa)) this.#store.setVote(this.#jid(wa.key.remoteJid), v.pollId, v.voter === 'me' ? 'me' : this.#jid(v.voter), v.options, v.at);
    if (converted === null) return null;
    // discussion et auteurs (message, citation) rangés sous le numéro quand il est connu
    const q = converted.quoted;
    const m = {
      ...converted,
      chatId: this.#jid(converted.chatId),
      sender: converted.sender === null ? null : this.#jid(converted.sender),
      quoted: q === null ? null : { ...q, sender: q.sender === null ? null : this.#jid(q.sender) },
    };
    // nom public de l'auteur : nom de repli d'un contact absent du carnet
    if (!m.fromMe) this.#store.upsertContact(m.sender ?? m.chatId, { notify: wa.pushName ?? null });
    this.#store.upsertMessage(m, JSON.stringify(wa, BufferJSON.replacer));
    // relu : noms résolus comme dans les réponses de l'API
    return this.#store.message(m.chatId, m.id);
  }

  // ------------------------------------------------------------------ identifiants lid / numéro

  /** Identifiant retenu pour une discussion ou une personne (numéro si connu). */
  #jid(jid: string | null | undefined): string {
    return this.#store.canonical(jidNormalizedUser(jid ?? ''));
  }

  #saveContact(c: Partial<Contact> & { id: string }): void {
    // un contact peut porter ses deux identifiants
    const lid = [c.id, c.lid].find((j) => j?.endsWith('@lid') === true);
    const pn = [c.id, c.phoneNumber].find((j) => j?.endsWith('@s.whatsapp.net') === true);
    if (lid !== undefined && pn !== undefined) this.#learn([{ lid, pn }]);
    this.#store.upsertContact(this.#jid(c.id), { name: c.name ?? c.verifiedName ?? null, notify: c.notify ?? null });
  }

  /** Correspondances portées par la clé d'un message (identifiant « alternatif » de l'auteur). */
  #learnFromKey(key: WAMessageKey): void {
    const pairs = [
      [key.remoteJid, key.remoteJidAlt],
      [key.participant, key.participantAlt],
    ].flatMap(([a, b]) => {
      const lid = [a, b].find((j) => j?.endsWith('@lid') === true);
      const pn = [a, b].find((j) => j?.endsWith('@s.whatsapp.net') === true);
      return lid === undefined || lid === null || pn === undefined || pn === null ? [] : [{ lid, pn }];
    });
    if (pairs.length > 0) this.#learn(pairs);
  }

  /**
   * Nouvelles correspondances : fusion des discussions en double, signalée à l'app
   * (`notify` faux pendant la synchronisation de l'historique : liste complète envoyée ensuite).
   */
  #learn(pairs: readonly { lid: string; pn: string }[], notify = true): void {
    const normalized = pairs.flatMap((p) => {
      const lid = jidNormalizedUser(p.lid.includes('@') ? p.lid : `${p.lid}@lid`);
      const pn = jidNormalizedUser(p.pn.includes('@') ? p.pn : `${p.pn}@s.whatsapp.net`);
      return lid.endsWith('@lid') && pn.endsWith('@s.whatsapp.net') ? [{ lid, pn }] : [];
    });
    const { removed, updated } = this.#store.addMappings(normalized);
    if (!notify || removed.length === 0) return;
    logger.info(`lid : ${removed.length} discussion(s) fusionnée(s)`);
    this.#emit({ type: 'chats.delete', ids: removed });
    this.#emitChats(updated);
  }

  /**
   * État des discussions (archivée, silencieux, épinglée, non lue) relu depuis WhatsApp : base
   * antérieure à son enregistrement. Les versions locales de l'« app state » sont oubliées pour
   * recevoir un instantané complet, rejoué comme des mises à jour (`chats.update`).
   */
  async #resyncChatState(sock: WASocket): Promise<void> {
    if (!this.#store.flag('resync-chat-state') || this.#keys === null) return;
    try {
      await this.#keys.set({ 'app-state-sync-version': Object.fromEntries(ALL_WA_PATCH_NAMES.map((n) => [n, null])) });
      await sock.resyncAppState(ALL_WA_PATCH_NAMES, false);
      this.#store.setFlag('resync-chat-state', false);
      this.#emit({ type: 'chats', chats: this.#store.chats() });
      logger.info('état des discussions resynchronisé');
    } catch (error) {
      logger.warn({ error }, 'resynchronisation de l’état des discussions');
    }
  }

  /** Discussion Baileys (historique ou mise à jour) → champs du Store ; champs absents inchangés. */
  #chatPatch(c: Partial<ChatUpdate>, id: string): ChatPatch {
    const patch: ChatPatch = { id: this.#jid(id), name: c.name ?? null, timestamp: seconds(c.conversationTimestamp) || null };
    // -1 : « marquée comme non lue » (synchronisation), 0 : lue
    if (c.unreadCount === -1) patch.markedUnread = true;
    else if (c.unreadCount !== null && c.unreadCount !== undefined) {
      patch.unread = c.unreadCount;
      if (c.unreadCount === 0) patch.markedUnread = false;
    }
    if (typeof c.markedAsUnread === 'boolean') patch.markedUnread = c.markedAsUnread;
    if (typeof c.archived === 'boolean') patch.archived = c.archived;
    if ('muteEndTime' in c) patch.mutedUntil = muteEnd(c.muteEndTime);
    if ('pinned' in c) patch.pinned = c.pinned === null || c.pinned === undefined ? 0 : seconds(c.pinned);
    // messages éphémères (réglage changé, ou historique)
    if ('ephemeralExpiration' in c) patch.ephemeral = c.ephemeralExpiration ?? 0;
    return patch;
  }

  /** Moi parmi ces participants (identifiant, numéro ou lid). */
  #isMeIn(p: GroupParticipant): boolean {
    return [p.id, p.phoneNumber, p.lid].some((j) => typeof j === 'string' && j !== '' && this.#store.isMe(this.#jid(j)));
  }

  /** Réglage du groupe (seuls les administrateurs écrivent) et mon rôle. */
  #roleIn(g: GroupMetadata): { announce: boolean; admin: boolean } {
    const me = g.participants.find((p) => this.#isMeIn(p));
    return { announce: g.announce === true, admin: me?.admin !== undefined && me.admin !== null };
  }

  /** Noms des groupes (absents de l'historique pour les groupes sans message récent). */
  async #fetchGroups(sock: WASocket): Promise<void> {
    try {
      const groups = Object.values(await sock.groupFetchAllParticipating());
      this.#store.transaction(() => {
        for (const g of groups) {
          this.#store.upsertChat({ id: g.id, name: g.subject, ephemeral: g.ephemeralDuration ?? 0, ...this.#roleIn(g) });
          // participants : correspondances lid / numéro et noms publics éventuels
          for (const p of g.participants) this.#saveContact(p);
        }
        // liste complète (jamais vide si j'ai des groupes) : les autres groupes connus sont quittés
        if (groups.length > 0) this.#store.setParticipating(groups.map((g) => g.id));
      });
      this.#emitChats(this.#store.chats().flatMap((c) => (c.group ? [c.id] : [])));
    } catch (error) {
      logger.warn({ error }, 'groupes');
    }
  }

  /** Identifiants anonymes de la base sans numéro connu : demandés à Baileys (table locale). */
  async #resolveLids(sock: WASocket): Promise<void> {
    const lids = this.#store.unresolvedLids();
    const CHUNK = 500;
    try {
      for (let i = 0; i < lids.length; i += CHUNK) {
        // oxlint-disable-next-line no-await-in-loop -- lots successifs, sans saturer le magasin de clés
        const found = await sock.signalRepository.lidMapping.getPNsForLIDs(lids.slice(i, i + CHUNK));
        if (found !== null) this.#learn(found);
      }
    } catch (error) {
      logger.warn({ error }, 'résolution des lid');
    }
  }

  #parseRaw(raw: string): WAMessage | null {
    let wa: unknown;
    try {
      wa = JSON.parse(raw, BufferJSON.reviver);
    } catch (error) {
      // ligne corrompue : ignorée (sinon les reprises du démarrage échouent et le démon redémarre en boucle)
      logger.warn({ error }, 'message brut illisible');
      return null;
    }
    if (typeof wa !== 'object' || wa === null || !('key' in wa)) return null;
    const msg = proto.WebMessageInfo.fromObject(wa);
    const { key } = msg;
    if (key === null || key === undefined) return null;
    return Object.assign(msg, { key });
  }

  /**
   * Réactions des bases antérieures : messages de réaction convertis puis retirés de la liste,
   * réactions portées par les messages bruts (historique) enregistrées.
   */
  backfillReactions(): void {
    if (!this.#store.flag('backfill-reactions')) return;
    const asMessages = this.#store.reactionMessagesToBackfill();
    const carried = this.#store.messagesWithReactions();
    this.#store.transaction(() => {
      for (const row of carried) {
        const wa = this.#parseRaw(row.raw);
        if (wa !== null) for (const r of reactionsOf(wa)) this.#react(r, false);
      }
      for (const row of asMessages) {
        const wa = this.#parseRaw(row.raw);
        const r = wa === null ? null : reactionOf(wa);
        if (r !== null) this.#react(r, false);
        this.#store.deleteMessage(row.chatId, row.id);
      }
    });
    this.#store.setFlag('backfill-reactions', false);
    logger.info(`réactions : ${carried.length} message(s) de l'historique, ${asMessages.length} ancienne(s) bulle(s) de réaction`);
  }

  /** Réagit à un message (émoji vide : réaction retirée). */
  async react(chatId: string, messageId: string, emoji: string): Promise<void> {
    const raw = this.#store.raw(chatId, messageId);
    const target = raw === null ? null : this.#parseRaw(raw);
    if (target === null) throw new Error('message introuvable');
    await this.#open().sendMessage(target.key.remoteJid ?? chatId, { react: { text: emoji, key: target.key } });
    // la réaction revient aussi par messages.upsert ; appliquée ici sans attendre
    this.#react({ chatId, targetId: messageId, sender: 'me', emoji, timestamp: Date.now() });
  }

  /**
   * Citations manquantes recalculées depuis les messages bruts (base antérieure, ou messages
   * envoyés avant le correctif du format de leur citation). Peu de lignes après le premier passage.
   */
  backfillQuoted(): void {
    const rows = this.#store.quotedToBackfill();
    this.#store.transaction(() => {
      for (const r of rows) {
        const content = normalizeContent(this.#parseRaw(r.raw));
        const q = content === undefined ? null : quotedOf(content);
        if (q !== null) this.#store.setQuoted(r.chatId, r.id, { ...q, sender: q.sender === null ? null : this.#jid(q.sender) });
      }
    });
    this.#store.setFlag('backfill-quoted', false);
    if (rows.length > 0) logger.info(`citations : ${rows.length} message(s) reconverti(s)`);
  }

  /** Base antérieure aux médias : `media` recalculé depuis les messages bruts. */
  backfillMedia(): void {
    const rows = this.#store.mediaToBackfill();
    this.#store.transaction(() => {
      for (const r of rows) {
        const content = normalizeContent(this.#parseRaw(r.raw));
        if (content !== undefined) this.#store.setMedia(r.chatId, r.id, mediaOf(content));
      }
    });
    if (rows.length > 0) logger.info(`médias : ${rows.length} message(s) reconverti(s)`);
  }

  /**
   * Contenu d'un média, téléchargé depuis WhatsApp (déchiffré) puis gardé en cache sur disque.
   * Média expiré sur les serveurs : renvoi demandé au téléphone (connexion ouverte nécessaire).
   */
  async media(chatId: string, id: string): Promise<{ mimetype: string; data: Buffer }> {
    const info = this.#store.media(chatId, id);
    const raw = this.#store.raw(chatId, id);
    if (info === null || raw === null) throw new Error('média introuvable');
    const file = this.#mediaFile(chatId, id);
    try {
      const data = await fs.promises.readFile(file);
      // dernière utilisation (nettoyage du cache : les moins récemment lus partent d'abord)
      const now = new Date();
      fs.promises.utimes(file, now, now).catch((error: unknown) => logger.debug({ error }, 'date du média'));
      return { mimetype: info.mimetype, data };
    } catch {
      // absent du cache : téléchargé ci-dessous
    }
    // même média demandé deux fois en même temps : un seul téléchargement
    let pending = this.#downloads.get(file);
    if (pending === undefined) {
      pending = this.#download(chatId, id, raw, file).finally(() => {
        this.#downloads.delete(file);
      });
      this.#downloads.set(file, pending);
    }
    return { mimetype: info.mimetype, data: await pending };
  }

  /** Téléchargements en cours, par fichier du cache. */
  readonly #downloads = new Map<string, Promise<Buffer>>();

  async #download(chatId: string, id: string, raw: string, file: string): Promise<Buffer> {
    const wa = this.#parseRaw(raw);
    if (wa === null) throw new Error('message illisible');
    const sock = this.#sock;
    const data = await downloadMediaMessage(wa, 'buffer', {}, sock === null ? undefined : { logger, reuploadRequest: (m) => sock.updateMediaMessage(m) });
    await fs.promises.mkdir(this.#mediaDir, { recursive: true, mode: 0o700 });
    // écrit à côté puis renommé : un arrêt pendant l'écriture ne laisse pas de fichier tronqué servi ensuite
    const tmp = `${file}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, data, { mode: 0o600 });
    await fs.promises.rename(tmp, file);
    // message supprimé pendant le téléchargement : son média ne reste pas sur le disque
    if (this.#store.media(chatId, id) === null) fs.rmSync(file, { force: true });
    this.#trimMedia();
    return data;
  }

  /** Fichier du cache d'un média (nom dérivé de son identifiant : pas de chemin venu du réseau). */
  #mediaFile(chatId: string, id: string): string {
    return path.join(this.#mediaDir, createHash('sha256').update(`${chatId}/${id}`).digest('hex'));
  }

  /** Médias de messages disparus (supprimés, discussion effacée) : fichiers en cache supprimés. */
  #dropMedia(items: readonly { chatId: string; id: string }[]): void {
    for (const m of items) fs.rmSync(this.#mediaFile(m.chatId, m.id), { force: true });
  }

  #trimming = false;
  /** Cache plus gros que MEDIA_CACHE_MAX : fichiers les moins récemment lus supprimés. */
  #trimMedia(): void {
    if (this.#trimming) return;
    this.#trimming = true;
    try {
      const files = fs.readdirSync(this.#mediaDir).flatMap((name) => {
        try {
          const full = path.join(this.#mediaDir, name);
          const st = fs.statSync(full);
          if (name.endsWith('.tmp')) {
            // fichier temporaire d'un ancien arrêt : supprimé ; en cours d'écriture : laissé
            if (Date.now() - st.mtimeMs > 3_600_000) fs.rmSync(full, { force: true });
            return [];
          }
          return [{ name, size: st.size, used: st.mtimeMs }];
        } catch {
          return [];
        }
      });
      for (const name of evictions(files, MEDIA_CACHE_MAX, MEDIA_CACHE_TARGET)) fs.rmSync(path.join(this.#mediaDir, name), { force: true });
    } catch {
      // dossier absent : rien à faire
    } finally {
      this.#trimming = false;
    }
  }

  #rawMessage(jid: string | null | undefined, id: string | null | undefined): proto.IMessage | undefined {
    if (jid === null || jid === undefined || id === null || id === undefined) return undefined;
    const raw = this.#store.raw(this.#jid(jid), id);
    return raw === null ? undefined : (this.#parseRaw(raw)?.message ?? undefined);
  }

  #emitChats(ids: readonly (string | null | undefined)[]): void {
    const chats = ids.flatMap((id) => {
      if (id === null || id === undefined) return [];
      const c = this.#store.chat(this.#jid(id));
      return c === null || c.timestamp === 0 ? [] : [c];
    });
    if (chats.length > 0) this.#emit({ type: 'chats', chats });
  }

  #restart(delay: number): void {
    if (this.#restartTimer !== null) clearTimeout(this.#restartTimer);
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null;
      this.start().catch((error: unknown) => {
        this.#setStatus({ state: 'closed', error: errorText(error) });
        this.#restart(reconnectDelay(this.#failures++));
      });
    }, delay);
  }

  /** Session et données locales effacées. */
  #forget(): void {
    fs.rmSync(this.#authDir, { recursive: true, force: true });
    fs.rmSync(this.#mediaDir, { recursive: true, force: true });
    this.#pictures.clear();
    this.#store.clear();
  }

  #open(): WASocket {
    if (this.#sock === null || this.#status.state !== 'open') throw new Error('WhatsApp non connecté');
    return this.#sock;
  }

  async send(chatId: string, text: string, replyTo?: string, mentions?: readonly string[]): Promise<void> {
    const sock = this.#open();
    if (mentions === undefined || mentions.length === 0) {
      this.#sent(await sock.sendMessage(chatId, { text }, this.#quoteOptions(chatId, replyTo)));
      return;
    }
    // groupe adressé par lid (cas courant) : mentions par lid, comme le téléphone (`@lid` dans le texte)
    let body = text;
    let jids = [...mentions];
    if (chatId.endsWith('@g.us')) {
      const lidGroup = await sock
        .groupMetadata(chatId)
        .then((g) => g.addressingMode === WAMessageAddressingMode.LID)
        .catch(() => false);
      if (lidGroup) {
        jids = mentions.map((jid) => {
          const lid = this.#store.lidOf(jid);
          if (lid === null) return jid;
          body = replaceMention(body, jid.split('@')[0] ?? '', lid.split('@')[0] ?? '');
          return lid;
        });
      }
    }
    this.#sent(await sock.sendMessage(chatId, { text: body, mentions: jids }, this.#quoteOptions(chatId, replyTo)));
  }

  /** Option d'envoi « en réponse à » : message cité tel qu'il est stocké (brut). */
  /** Options d'envoi : message cité, durée éphémère de la discussion (mes messages disparaissent aussi). */
  #quoteOptions(chatId: string, replyTo: string | undefined): { quoted?: WAMessage; ephemeralExpiration?: number } {
    const ephemeral = this.#store.ephemeralOf(chatId);
    const options = ephemeral > 0 ? { ephemeralExpiration: ephemeral } : {};
    if (replyTo === undefined || replyTo === '') return options;
    const raw = this.#store.raw(chatId, replyTo);
    const quoted = raw === null ? null : this.#parseRaw(raw);
    if (quoted === null) throw new Error('message cité introuvable');
    return { ...options, quoted };
  }

  /** Vue unique et durée éphémère des messages existants (migration v14), puis réglage des discussions. */
  backfillEphemeral(): void {
    if (!this.#store.flag('backfill-ephemeral')) return;
    const rows = this.#store.ephemeralToBackfill();
    this.#store.transaction(() => {
      for (const r of rows) {
        const wa = this.#parseRaw(r.raw);
        const content = normalizeContent(wa);
        if (content !== undefined)
          this.#store.setEphemeralFields(r.chatId, r.id, viewOnceOf(wa?.message, content), isKept(wa?.keepInChat?.keepType) ? 0 : expirationOf(content));
      }
      this.#store.ephemeralFromLastMessages();
    });
    this.#store.setFlag('backfill-ephemeral', false);
    logger.info(`messages éphémères et à vue unique : ${rows.length} message(s) relus`);
  }

  // ------------------------------------------------------------------ sondages

  /** Secret de chiffrement des votes d'un sondage (message de création), ou null. */
  #pollKey(poll: WAMessage): { secret: Uint8Array } | null {
    const secret = poll.message?.messageContextInfo?.messageSecret;
    return secret === null || secret === undefined || secret.length === 0 ? null : { secret };
  }

  /** Mon identifiant pour un sondage (lid dans un groupe adressé par lid). */
  #myJid(lid: boolean): string {
    const me = this.#sock?.user;
    const id = lid && me?.lid !== undefined && me.lid !== null ? me.lid : (me?.id ?? '');
    return jidNormalizedUser(id);
  }

  /** Auteur d'un message tel qu'il apparaît dans sa clé (lid ou numéro), forme demandée si connue. */
  #authorJid(key: proto.IMessageKey, lid: boolean): string {
    const raw = jidNormalizedUser(keyAuthor(key));
    if (lid && raw.endsWith('@s.whatsapp.net')) return this.#store.lidOf(raw) ?? raw;
    if (!lid && raw.endsWith('@lid')) return this.#store.canonical(raw);
    return raw;
  }

  /** Vote reçu (chiffré) : déchiffré avec le secret du sondage, enregistré, app prévenue. */
  #receiveVote(wa: WAMessage, tries = 0): void {
    const u = normalizeContent(wa)?.pollUpdateMessage;
    const key = u?.pollCreationMessageKey;
    const vote = u?.vote;
    const remote = wa.key.remoteJid;
    if (key?.id === null || key?.id === undefined || vote === null || vote === undefined || remote === null || remote === undefined) return;
    const chatId = this.#jid(remote);
    const raw = this.#store.raw(chatId, key.id);
    const poll = raw === null ? null : this.#parseRaw(raw);
    const secret = poll === null ? null : this.#pollKey(poll);
    // sondage pas encore reçu (historique dans le désordre) : vote gardé pour plus tard
    const keep = (): void => {
      if (wa.key.id !== null && wa.key.id !== undefined)
        this.#store.addPendingVote(chatId, wa.key.id, key.id ?? '', JSON.stringify(wa, BufferJSON.replacer), tries + 1);
    };
    if (poll === null || secret === null) {
      logger.info(`vote à un sondage inconnu ${key.id}`);
      keep();
      return;
    }
    // identifiants possibles (lid ou numéro) de l'auteur du sondage et du votant : le bon déchiffre
    const forms = (...js: (string | null | undefined)[]): string[] => [
      ...new Set(
        js
          .flatMap((j) => (j === null || j === undefined || j === '' ? [] : [j, this.#store.canonical(j), this.#store.lidOf(j) ?? j]))
          .map((x) => jidNormalizedUser(x)),
      ),
    ];
    const mine = (): string[] => [this.#myJid(true), this.#myJid(false)];
    const creators = poll.key.fromMe === true ? mine() : forms(...keyAuthors(poll.key));
    const voters = wa.key.fromMe === true ? mine() : forms(...keyAuthors(wa.key));
    for (const pollCreatorJid of creators) {
      for (const voterJid of voters) {
        try {
          const decoded = decryptPollVote(
            { encPayload: vote.encPayload ?? new Uint8Array(), encIv: vote.encIv ?? new Uint8Array() },
            { pollCreatorJid, pollMsgId: key.id, pollEncKey: secret.secret, voterJid },
          );
          const options = (decoded.selectedOptions ?? []).map((h) => Buffer.from(h).toString('base64'));
          const voter = wa.key.fromMe === true ? 'me' : this.#jid(voterJid);
          const at = Number(u?.senderTimestampMs ?? 0) || seconds(wa.messageTimestamp) * 1000;
          logger.debug(`vote déchiffré (sondage ${key.id}) : créateur ${pollCreatorJid}, votant ${voterJid}`);
          if (this.#store.setVote(chatId, key.id, voter, options, at)) {
            const m = this.#store.message(chatId, key.id);
            if (m !== null) this.#emit({ type: 'message.update', message: m });
          }
          return;
        } catch {
          // mauvaise combinaison d'identifiants : suivante
        }
      }
    }
    // gardé : nouvel essai au prochain démarrage (correspondance lid ↔ numéro apprise entre-temps)
    keep();
    logger.warn(`vote indéchiffrable pour le sondage ${key.id} (créateurs essayés : ${creators.join(', ')} ; votants : ${voters.join(', ')})`);
  }

  /** Sondages et votes de l'historique (migration v17) ; votes restés indéchiffrables : nouvel essai. */
  backfillPolls(): void {
    for (const p of this.#store.takePendingVotes()) {
      const wa = this.#parseRaw(p.raw);
      if (wa !== null) this.#receiveVote(wa, p.tries);
    }
    if (!this.#store.flag('backfill-polls')) return;
    const rows = this.#store.pollsToBackfill();
    this.#store.transaction(() => {
      for (const r of rows) {
        const wa = this.#parseRaw(r.raw);
        const content = normalizeContent(wa);
        const def = content === undefined ? null : pollOf(content);
        if (wa === null || content === undefined || def === null) continue;
        const question = content.pollCreationMessage?.name ?? content.pollCreationMessageV2?.name ?? content.pollCreationMessageV3?.name ?? '';
        this.#store.setPollDefinition(r.chatId, r.id, question, def);
        for (const v of votesOf(wa)) this.#store.setVote(r.chatId, v.pollId, v.voter === 'me' ? 'me' : this.#jid(v.voter), v.options, v.at);
      }
    });
    this.#store.setFlag('backfill-polls', false);
    logger.info(`sondages : ${rows.length} relus`);
  }

  /** Épinglage appliqué (s'il est plus récent que l'état connu), app prévenue. */
  #pin(chatId: string, p: RawPin, notify = true): void {
    // durée inconnue : la plus longue de WhatsApp (30 jours)
    const expires = p.at + (p.duration > 0 ? p.duration : 30 * 24 * 3600);
    if (this.#store.setPin(chatId, p.targetId, p.pinned, p.at, expires) && notify) this.#emit({ type: 'pins', chatId });
  }

  /** Épinglages de l'historique (migration v15) : appliqués, messages techniques retirés. */
  backfillPins(): void {
    if (!this.#store.flag('backfill-pins')) return;
    const rows = this.#store.pinsToBackfill();
    this.#store.transaction(() => {
      for (const r of rows) {
        const wa = this.#parseRaw(r.raw);
        const pin = wa === null ? null : pinOf(wa);
        if (pin === null) continue;
        this.#pin(r.chatId, pin, false);
        if (pin.action) this.#store.dropMessage(r.chatId, r.id);
      }
    });
    this.#store.setFlag('backfill-pins', false);
    logger.info(`messages épinglés : ${rows.length} message(s) relus`);
  }

  // ------------------------------------------------------------------ messages programmés

  /** Message programmé ; identifiant. */
  schedule(chatId: string, text: string, at: number, replyTo?: string, mentions: readonly string[] = []): string {
    const id = randomUUID();
    this.#store.addScheduled({ id, chatId, text, at, replyTo: replyTo ?? null, mentions });
    this.#emit({ type: 'scheduled', chatId });
    return id;
  }

  cancelScheduled(id: string): void {
    const chatId = this.#store.removeScheduled(id);
    if (chatId !== null) this.#emit({ type: 'scheduled', chatId });
  }

  #sendingDue = false;

  /** Messages dont l'heure est passée : envoyés (connecté seulement), un échec est retenté plus tard. */
  async sendDue(): Promise<void> {
    if (this.#sendingDue || this.#status.state !== 'open') return;
    this.#sendingDue = true;
    try {
      const now = Math.floor(Date.now() / 1000);
      for (const s of this.#store.dueScheduled(now)) {
        // annulé pendant l'envoi des précédents, ou compte retiré : pas envoyé
        if (this.#stopped || !this.#store.hasScheduled(s.id)) continue;
        try {
          // message cité disparu (supprimé) : envoyé sans citation plutôt que jamais
          const replyTo = s.replyTo !== null && this.#store.raw(s.chatId, s.replyTo) !== null ? s.replyTo : undefined;
          // oxlint-disable-next-line no-await-in-loop -- envois dans l'ordre prévu
          await this.send(s.chatId, s.text, replyTo, s.mentions);
          this.#store.removeScheduled(s.id);
        } catch (error) {
          logger.warn({ error }, `message programmé ${s.id}`);
          if (!this.#stopped) this.#store.setScheduledError(s.id, errorText(error), now);
        }
        if (!this.#stopped) this.#emit({ type: 'scheduled', chatId: s.chatId });
      }
    } catch (error) {
      logger.warn({ error }, 'messages programmés');
    } finally {
      this.#sendingDue = false;
    }
  }

  /** Diagnostic de la connexion et des données du compte. */
  diagnostics(id: string): AccountDiagnostics {
    return {
      id,
      status: this.#status,
      webVersion: this.#webVersion,
      connectedAt: this.#connectedAt,
      disconnectedAt: this.#disconnectedAt,
      disconnects: this.#disconnects,
      ...this.#store.sizes(),
      mediaSize: dirSize(this.#mediaDir),
    };
  }

  /** Statut vu : noté ici, et accusé de lecture à son auteur (comme le téléphone). */
  async seeStatus(id: string): Promise<void> {
    if (this.#store.setStatusSeen(id)) this.#emit({ type: 'statuses' });
    const raw = this.#store.raw(STATUS_CHAT, id);
    const wa = raw === null ? null : this.#parseRaw(raw);
    if (wa === null || wa.key.fromMe === true || this.#sock === null || this.#status.state !== 'open') return;
    await this.#sock.readMessages([wa.key]);
  }

  /** Message gardé : n'expire plus ; plus gardé : durée de son message brut rétablie. */
  #keep(chatId: string, id: string, kept: boolean): void {
    const raw = this.#store.raw(chatId, id);
    const content = raw === null ? undefined : normalizeContent(this.#parseRaw(raw));
    this.#store.setExpiration(chatId, id, kept || content === undefined ? 0 : expirationOf(content));
  }

  /** Messages éphémères expirés retirés (comme sur le téléphone), médias en cache compris. */
  purgeExpired(): void {
    // passage périodique : cache des médias ramené sous sa taille maximale
    this.#trimMedia();
    const gone = this.#store.purgeExpired(Math.floor(Date.now() / 1000));
    this.#dropMedia(gone);
    for (const g of gone) {
      this.#emit({ type: 'message.delete', chatId: g.chatId, id: g.id });
    }
    if (gone.some((g) => g.chatId === STATUS_CHAT)) this.#emit({ type: 'statuses' });
    if (gone.length > 0) {
      this.#emitChats([...new Set(gone.map((g) => g.chatId))]);
      logger.info(`messages éphémères : ${gone.length} expiré(s)`);
    }
  }

  /**
   * Messages antérieurs au plus ancien connu, demandés au téléphone (qui doit être en ligne) ;
   * ils arrivent plus tard par `messaging-history.set` (type ON_DEMAND).
   */
  async requestHistory(chatId: string): Promise<boolean> {
    const raw = this.#store.oldestRaw(chatId);
    const oldest = raw === null ? null : this.#parseRaw(raw);
    if (oldest === null) return false;
    await this.#open().fetchMessageHistory(50, oldest.key, seconds(oldest.messageTimestamp) * 1000);
    return true;
  }

  /** Fichier envoyé : photo, vidéo, audio ou document selon son type (légende sauf pour l'audio). */
  async sendMedia(chatId: string, f: Upload): Promise<void> {
    const caption = f.caption === '' ? {} : { caption: f.caption };
    const kind = uploadKind(f.mimetype, f.asDocument);
    const content =
      kind === 'image'
        ? { image: f.data, mimetype: f.mimetype, ...caption }
        : kind === 'video'
          ? { video: f.data, mimetype: f.mimetype, ...caption }
          : kind === 'audio'
            ? voiceContent(f)
            : { document: f.data, mimetype: f.mimetype, fileName: f.fileName, ...caption };
    this.#sent(await this.#open().sendMessage(chatId, content, this.#quoteOptions(chatId, f.replyTo)));
  }

  #sent(sent: WAMessage | undefined): void {
    // le message envoyé revient aussi par messages.upsert ; enregistré ici sans attendre
    if (sent !== undefined) {
      let m = this.#saveMessage(sent);
      // envoi de l'app pas encore accusé par le serveur : en attente
      if (m !== null && statusOf(sent.status) === 'pending' && this.#store.forceStatus(m.chatId, m.id, 'pending')) m = this.#store.message(m.chatId, m.id);
      if (m !== null) {
        this.#emit({ type: 'message', message: m });
        this.#emitChats([m.chatId]);
      }
    }
  }

  /** Discussion lue : accusés de lecture des derniers messages reçus, compteur remis à zéro. */
  /** Identifiant d'une discussion tel que WhatsApp le connaît (lid ou numéro) et ses derniers messages. */
  #target(chatId: string): { jid: string; lastMessages: { key: WAMessageKey; messageTimestamp: number }[] } {
    const raw = this.#store.lastRaw(chatId);
    const last = raw === null ? null : this.#parseRaw(raw);
    if (last === null) return { jid: chatId, lastMessages: [] };
    return { jid: last.key.remoteJid ?? chatId, lastMessages: [{ key: last.key, messageTimestamp: seconds(last.messageTimestamp) }] };
  }

  /** Identifiant d'une discussion dans les listes de WhatsApp : lid si connu (forme actuelle), sinon tel quel. */
  #listJid(chatId: string, fallback: string): string {
    return chatId.endsWith('@s.whatsapp.net') ? (this.#store.lidOf(chatId) ?? fallback) : fallback;
  }

  /**
   * Favoris : WhatsApp garde une seule action (`favoritesAction`, liste complète et ordonnée) ;
   * réécrite avec la discussion ajoutée ou retirée, sous la forme reçue (index, collection, version).
   */
  async #setFavorite(sock: WASocket, chatId: string, on: boolean): Promise<void> {
    const saved = FavoritesPatch.safeParse(JSON.parse(this.#store.meta('favorites-patch') ?? 'null'));
    const shape = saved.success ? saved.data : { index: ['favorites'], collection: 'regular_high' as const, version: 7, ids: [] };
    const kept = shape.ids.filter((id) => this.#jid(id) !== chatId);
    const ids = on ? [...kept, this.#listJid(chatId, this.#target(chatId).jid)] : kept;
    await sock.appPatch({
      syncAction: { favoritesAction: { favorites: ids.map((id) => ({ id })) }, timestamp: Date.now() },
      index: shape.index,
      type: shape.collection,
      apiVersion: shape.version,
      operation: proto.SyncdMutation.SyncdOperation.SET,
    });
    this.#store.setMeta('favorites-patch', JSON.stringify({ ...shape, ids }));
    this.#store.setFavorites(ids.map((id) => this.#jid(id)));
  }

  // ------------------------------------------------------------------ présence

  /** Présence d'une discussion, telle que l'app l'affiche. */
  presenceOf(chatId: string): Presence {
    const known = this.#presence.get(chatId) ?? new Map<string, { data: PresenceData; at: number }>();
    const typing = [...known].flatMap(([who, { data, at }]) =>
      (data.lastKnownPresence === 'composing' || data.lastKnownPresence === 'recording') && fresh(at)
        ? [{ name: this.#store.chat(who)?.name ?? this.#store.displayName(who), recording: data.lastKnownPresence === 'recording' }]
        : [],
    );
    // discussion directe : la seule présence est celle de l'autre personne
    const other = chatId.endsWith('@g.us') ? undefined : known.get(chatId);
    const state = other?.data.lastKnownPresence;
    const typingStale = (state === 'composing' || state === 'recording') && other !== undefined && !fresh(other.at);
    return {
      online: !typingStale && (state === 'available' || state === 'composing' || state === 'recording'),
      lastSeen: other?.data.lastSeen ?? null,
      typing,
    };
  }

  /** Suit la présence d'une discussion (ouverte dans l'app) ; renvoie ce qui est connu. */
  async subscribe(chatId: string): Promise<Presence> {
    const { jid } = this.#target(chatId);
    await this.#open().presenceSubscribe(jid);
    return this.presenceOf(chatId);
  }

  /** Fiches déjà demandées (WhatsApp limite les requêtes) : valables 10 minutes. */
  readonly #infos = new Map<string, { at: number; info: ChatInfo }>();

  /** Fiche d'un contact (numéro, nom public, « À propos ») ou d'un groupe (description, participants). */
  async info(chatId: string): Promise<ChatInfo> {
    const cached = this.#infos.get(chatId);
    if (cached !== undefined && Date.now() - cached.at < 10 * 60_000) return cached.info;
    const sock = this.#open();
    const name = this.#store.chat(chatId)?.name ?? this.#store.displayName(chatId);
    const base: ChatInfo = {
      id: chatId,
      name,
      group: false,
      phone: null,
      publicName: null,
      about: null,
      aboutAt: null,
      description: null,
      created: null,
      participants: [],
      commonGroups: [],
      canAdd: false,
    };
    let info: ChatInfo;
    if (chatId.endsWith('@g.us')) {
      const g = await sock.groupMetadata(chatId);
      for (const p of g.participants) this.#saveContact(p);
      // réglage et rôle à jour (fiche ouverte : la discussion l'est souvent aussi)
      const role = this.#roleIn(g);
      this.#store.upsertChat({ id: chatId, ...role });
      this.#emitChats([chatId]);
      const participants = g.participants
        .map((p) => {
          // numéro plutôt que lid quand il est connu (membres actuels exclus du choix des ajouts)
          const id = this.#store.canonical(this.#jid(p.phoneNumber ?? p.id));
          const me = this.#store.isMe(id);
          return { id, name: me ? 'Vous' : this.#store.displayName(id), admin: p.admin ?? null, me };
        })
        // moi d'abord, puis administrateurs, puis par nom
        .toSorted((a, b) => Number(b.me) - Number(a.me) || Number(b.admin !== null) - Number(a.admin !== null) || a.name.localeCompare(b.name, 'fr'));
      // ajout de membres : administrateur, ou réglage « tous les membres peuvent ajouter »
      const canAdd = this.#store.readOnly(chatId) !== 'left' && participants.some((p) => p.me) && (role.admin || g.memberAddMode === true);
      info = { ...base, name: g.subject || name, group: true, description: g.desc ?? null, created: g.creation ?? null, participants, canAdd };
    } else {
      const phone = chatId.endsWith('@s.whatsapp.net') ? (chatId.split('@')[0] ?? null) : null;
      let about: string | null = null;
      let aboutAt: number | null = null;
      try {
        const [r] = (await sock.fetchStatus(this.#target(chatId).jid)) ?? [];
        const st: unknown = r?.['status'];
        if (typeof st === 'object' && st !== null && 'status' in st && typeof st.status === 'string' && st.status !== '') {
          about = st.status;
          aboutAt = 'setAt' in st && st.setAt instanceof Date && st.setAt.getTime() > 0 ? Math.floor(st.setAt.getTime() / 1000) : null;
        }
      } catch (error) {
        // « À propos » masqué par la confidentialité du contact : fiche sans
        logger.debug(`à propos de ${chatId} : ${errorMessage(error)}`);
      }
      info = { ...base, phone, publicName: this.#store.publicNameOf(chatId), about, aboutAt, commonGroups: await this.#commonGroups(sock, chatId) };
    }
    this.#infos.set(chatId, { at: Date.now(), info });
    return info;
  }

  /** Ajoute des personnes à un groupe ; résultat par personne (codes de WhatsApp). */
  async addParticipants(chatId: string, ids: readonly string[]): Promise<AddResult[]> {
    const sock = this.#open();
    const results = await sock.groupParticipantsUpdate(chatId, [...ids], 'add');
    // fiche du groupe et groupes en commun à relire (participants)
    this.#infos.delete(chatId);
    this.#groups = null;
    // réponse rapprochée par identifiant (lid ramené au numéro connu) ; à défaut par position,
    // seulement si la réponse a une ligne par personne demandée
    const key = (jid: string): string => this.#store.canonical(this.#jid(jid));
    return ids.map((id, i) => {
      const r = results.find((x) => x.jid !== undefined && key(x.jid) === key(id)) ?? (results.length === ids.length ? results[i] : undefined);
      const status = r?.status ?? '';
      // 200 : ajoutée ; 409 : déjà membre ; 403 : confidentialité (invitation à envoyer)
      const outcome: AddResult['outcome'] = status === '200' ? 'added' : status === '409' ? 'already' : status === '403' ? 'invite' : 'error';
      return { id, outcome };
    });
  }

  /** Groupes dont je fais partie, avec leurs participants (une requête, gardée 10 minutes). */
  #groups: { at: number; list: { id: string; name: string; members: Set<string> }[] } | null = null;

  /** Groupes en commun avec une personne, par nom. */
  async #commonGroups(sock: WASocket, chatId: string): Promise<ChatInfo['commonGroups']> {
    if (this.#groups === null || Date.now() - this.#groups.at > 10 * 60_000) {
      try {
        const all = Object.values(await sock.groupFetchAllParticipating());
        this.#groups = {
          at: Date.now(),
          list: all.map((g) => ({ id: this.#jid(g.id), name: g.subject, members: new Set(g.participants.map((p) => this.#jid(p.phoneNumber ?? p.id))) })),
        };
      } catch (error) {
        logger.debug(`groupes en commun : ${errorMessage(error)}`);
        return [];
      }
    }
    return this.#groups.list
      .filter((g) => g.members.has(chatId))
      .map((g) => ({ id: g.id, name: this.#store.chat(g.id)?.name ?? g.name, size: g.members.size }))
      .toSorted((a, b) => a.name.localeCompare(b.name, 'fr'));
  }

  /** JID d'un numéro s'il a un compte WhatsApp (vérifié auprès de WhatsApp). */
  async lookup(digits: string): Promise<string | null> {
    const [found] = (await this.#open().onWhatsApp(digits)) ?? [];
    return found?.exists === true ? this.#jid(found.jid) : null;
  }

  /** Ma présence : en ligne pendant que la fenêtre de l'app a le focus (comme WhatsApp Web). */
  async setOnline(online: boolean): Promise<void> {
    this.#online = online;
    await this.#open().sendPresenceUpdate(online ? 'available' : 'unavailable');
  }

  /** Ma saisie dans une discussion (en train d'écrire, d'enregistrer, ou pause). */
  async typing(chatId: string, state: 'composing' | 'recording' | 'paused'): Promise<void> {
    const { jid } = this.#target(chatId);
    await this.#open().sendPresenceUpdate(state, jid);
  }

  /** Photo de profil d'une discussion (personne ou groupe), null sans photo. */
  picture(chatId: string): Promise<Buffer | null> {
    return this.#pictures.get(chatId);
  }

  /** Action du menu d'une discussion : appliquée sur WhatsApp, puis localement. */
  async chatAction(chatId: string, a: ChatAction): Promise<void> {
    const sock = this.#open();
    const { jid, lastMessages } = this.#target(chatId);
    switch (a.action) {
      case 'archive':
        await sock.chatModify({ archive: a.value, lastMessages }, jid);
        this.#store.upsertChat({ id: chatId, archived: a.value });
        break;
      case 'mute':
        // WhatsApp : fin du silence en ms, -1 pour toujours ; null réactive
        await sock.chatModify({ mute: a.until }, jid);
        this.#store.upsertChat({ id: chatId, mutedUntil: a.until ?? 0 });
        break;
      case 'pin':
        if (a.value && this.#store.pinnedCount() >= MAX_PINNED) throw new Error(`${MAX_PINNED} discussions épinglées au plus`);
        await sock.chatModify({ pin: a.value }, jid);
        this.#store.upsertChat({ id: chatId, pinned: a.value ? Date.now() : 0 });
        break;
      case 'unread':
        await sock.chatModify({ markRead: !a.value, lastMessages }, jid);
        if (a.value) this.#store.upsertChat({ id: chatId, markedUnread: true });
        else this.#store.markRead(chatId);
        break;
      case 'clear':
        await sock.chatModify({ clear: true, lastMessages }, jid);
        this.#dropMedia(this.#store.mediaIds([chatId]));
        this.#store.clearMessages(chatId);
        this.#emit({ type: 'chat.cleared', id: chatId });
        break;
      case 'delete':
        await sock.chatModify({ delete: true, lastMessages }, jid);
        this.#dropMedia(this.#store.mediaIds([chatId]));
        this.#store.deleteChats([chatId]);
        this.#emit({ type: 'chats.delete', ids: [chatId] });
        return;
      case 'leave':
        await sock.groupLeave(chatId);
        this.#store.upsertChat({ id: chatId, left: true });
        break;
      case 'favorite':
        await this.#setFavorite(sock, chatId, a.value);
        break;
      case 'label':
        await sock.chatModify(a.value ? { addChatLabel: { labelId: a.labelId } } : { removeChatLabel: { labelId: a.labelId } }, this.#listJid(chatId, jid));
        this.#store.setChatLabel(chatId, a.labelId, a.value);
        break;
      default:
        a satisfies never;
    }
    this.#emitChats([chatId]);
  }

  async markRead(chatId: string): Promise<void> {
    const marked = this.#store.chat(chatId)?.markedUnread === true;
    this.#store.markRead(chatId);
    this.#emitChats([chatId]);
    const sock = this.#sock;
    if (sock === null || this.#status.state !== 'open') return;
    // clés d'origine des messages (identifiants tels que reçus : lid ou numéro)
    const keys = this.#store
      .messages(chatId, 20)
      .filter((m) => !m.fromMe)
      .flatMap((m) => {
        const raw = this.#store.raw(chatId, m.id);
        const key = raw === null ? null : (this.#parseRaw(raw)?.key ?? null);
        return key === null ? [] : [key];
      });
    if (keys.length > 0) await sock.readMessages(keys);
    // « marquée comme non lue » sur un appareil : levée partout
    if (marked) {
      const { jid, lastMessages } = this.#target(chatId);
      await sock.chatModify({ markRead: true, lastMessages }, jid);
    }
  }

  // ------------------------------------------------------------------ appels

  #onCall(c: WACallEvent): void {
    // appel ancien reçu en différé (appareil hors ligne) : ligne « manqué » de Baileys (discussion
    // directe ; appel de groupe en différé : pas de ligne)
    if (c.offline) return;
    if (c.status === 'offer') {
      // appelant en lid avec son numéro : correspondance apprise (lignes d'appel de Baileys au même endroit)
      if (c.callerPn !== undefined && c.chatId.endsWith('@lid')) this.#learn([{ lid: c.chatId, pn: c.callerPn }]);
      const chatId = this.#jid(c.groupJid ?? c.callerPn ?? c.chatId);
      const call: RingingCall = {
        id: c.id,
        chatId,
        from: c.from,
        video: c.isVideo === true,
        group: c.isGroup === true,
        at: Math.floor(c.date.getTime() / 1000),
        outcome: null,
      };
      this.#calls.set(c.id, call);
      this.#emitCall(call, 'ringing');
      // fin jamais reçue (connexion coupée) : notification retirée après la durée d'une sonnerie
      setTimeout(() => {
        if (this.#stopped || this.#calls.get(c.id) !== call) return;
        this.#calls.delete(c.id);
        this.#emitCall(call, 'ended');
      }, RING_MAX_MS);
      return;
    }
    const call = this.#calls.get(c.id);
    if (call === undefined) return;
    // pris sur un autre appareil, refusé ailleurs, ou terminé
    if (c.status === 'accept') call.outcome = 'answered';
    else if (c.status === 'reject' && call.outcome === null) call.outcome = 'rejected';
    // timeout : ligne « manqué » créée par Baileys (même identifiant) ; groupe : la nôtre, dans le groupe
    else if (c.status === 'timeout') call.outcome ??= call.group ? 'missed' : 'logged';
    else if (c.status !== 'terminate') return;
    this.#calls.delete(c.id);
    this.#emitCall(call, 'ended');
    // raccroché avant la fin de la sonnerie : manqué (pas de ligne de Baileys dans ce cas)
    const outcome = call.outcome ?? 'missed';
    if (outcome !== 'logged') this.#logCall(call, outcome);
  }

  #emitCall(call: RingingCall, state: 'ringing' | 'ended'): void {
    this.#emit({ type: 'call', call: { id: call.id, chatId: call.chatId, video: call.video, group: call.group, state } });
  }

  /** Ligne d'appel dans la discussion (identifiant de l'appel : pas de doublon avec Baileys). */
  #logCall(call: RingingCall, outcome: CallOutcome): void {
    this.#store.upsertMessage(
      {
        id: call.id,
        chatId: call.chatId,
        fromMe: false,
        sender: call.group ? this.#jid(call.from) : null,
        senderName: null,
        timestamp: call.at,
        kind: 'call',
        text: callText(call.video, outcome),
        media: null,
        quoted: null,
        status: null,
      },
      '{}',
    );
    if (outcome === 'missed') this.#store.incrementUnread(call.chatId);
    const m = this.#store.message(call.chatId, call.id);
    if (m !== null) this.#emit({ type: 'message', message: m });
    this.#emitChats([call.chatId]);
  }

  /** Refuse un appel qui sonne ; `message` envoyé à l'appelant. */
  async rejectCall(callId: string, message?: string): Promise<void> {
    const call = this.#calls.get(callId);
    if (call === undefined) throw new Error('appel terminé');
    await this.#open().rejectCall(callId, call.from);
    // refusé ici : terminé tout de suite (le serveur ne renvoie pas forcément de fin à ce poste)
    this.#calls.delete(callId);
    this.#emitCall(call, 'ended');
    this.#logCall(call, 'rejected');
    if (message === undefined) return;
    try {
      await this.send(call.chatId, message);
    } catch (error) {
      throw new Error(`appel refusé, mais message non envoyé : ${errorText(error)}`, { cause: error });
    }
  }

  /** Déconnexion du compte (l'appareil disparaît de la liste du téléphone). */
  async logout(): Promise<void> {
    await this.#open().logout();
  }

  /** Compte en cours de retrait : plus aucune reconnexion (la déconnexion suit). */
  retire(): void {
    this.#stopped = true;
    if (this.#restartTimer !== null) clearTimeout(this.#restartTimer);
    this.#restartTimer = null;
  }

  stop(): void {
    this.#stopped = true;
    if (this.#restartTimer !== null) clearTimeout(this.#restartTimer);
    this.#restartTimer = null;
    // oxlint-disable-next-line unicorn/no-useless-undefined -- paramètre obligatoire (erreur de fermeture)
    void this.#sock?.end(undefined);
    this.#sock = null;
  }
}

/** Forme de l'action des favoris reçue de WhatsApp (voir le patch de Baileys). */
const FavoritesPatch = z.object({
  index: z.array(z.string()),
  collection: z.enum(ALL_WA_PATCH_NAMES),
  version: z.number(),
  ids: z.array(z.string()),
});

/** Fin du mode silencieux en ms (-1 : toujours, 0 : non) ; certaines sources la donnent en secondes. */
const muteEnd = (t: number | { toNumber: () => number } | null | undefined): number => {
  const v = seconds(t);
  if (v === -1 || v <= 0) return v === -1 ? -1 : 0;
  return v < 1e12 ? v * 1000 : v;
};

const normalizeContent = (wa: WAMessage | null): proto.IMessage | undefined => (wa === null ? undefined : normalizeMessageContent(wa.message));
