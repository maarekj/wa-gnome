// Connexion à WhatsApp : choix de la version du client web annoncée, et texte des refus de
// connexion (code `reason` du nœud <failure> ou de la fermeture du flux).

/** Version du client web : [majeure, mineure, révision]. */
export type WebVersion = readonly [number, number, number];

/** Élément d'une version : entier positif. */
const isPart = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0;

/** Lecture d'une version gardée en base (JSON) ; null si absente ou invalide. */
export function parseVersion(text: string | null): WebVersion | null {
  if (text === null) return null;
  try {
    const v: unknown = JSON.parse(text);
    if (Array.isArray(v) && v.length === 3) {
      const parts: unknown[] = Array.from(v as unknown[]);
      const [a, b, c] = parts;
      if (isPart(a) && isPart(b) && isPart(c)) return [a, b, c];
    }
  } catch {
    // version illisible : ignorée
  }
  return null;
}

/** Comparaison de deux versions (négatif si `a` est plus ancienne). */
const compare = (a: WebVersion, b: WebVersion): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/**
 * Version à annoncer : celle que sert WhatsApp Web si elle a pu être lue ; sinon la plus récente
 * entre la dernière lue (gardée en base) et celle publiée par Baileys (peut-être périmée).
 */
export function chooseVersion(web: WebVersion | null, saved: WebVersion | null, baileys: WebVersion | null): WebVersion | null {
  if (web !== null) return web;
  const known = [saved, baileys].filter((v): v is WebVersion => v !== null);
  return known.length === 0 ? null : known.reduce((a, b) => (compare(a, b) >= 0 ? a : b));
}

/** Explication des codes de refus de WhatsApp (attribut `reason`, ou code de fermeture). */
const REASONS: Readonly<Record<number, string>> = {
  401: 'session déconnectée par le téléphone',
  402: 'compte temporairement suspendu',
  403: 'accès refusé par WhatsApp (compte bloqué ?)',
  405: 'version du client refusée par WhatsApp (trop ancienne)',
  406: 'compte banni par WhatsApp',
  409: 'session en conflit avec une autre connexion',
  411: 'appareil lié incompatible : appairer de nouveau',
  428: 'connexion fermée',
  429: 'trop de connexions : WhatsApp limite les tentatives',
  440: 'session remplacée par une autre connexion',
  500: 'session invalide côté WhatsApp',
  501: 'fonction non prise en charge par WhatsApp (mettre à jour Baileys ?)',
  503: 'service WhatsApp indisponible',
  515: 'redémarrage demandé',
};

/** Texte d'une erreur de connexion : message, code et explication quand il est connu. */
export function failureText(message: string, code?: number): string {
  if (code === undefined) return message;
  const why = REASONS[code];
  return why === undefined ? `${message} (code ${code})` : `${message} (code ${code} : ${why})`;
}
