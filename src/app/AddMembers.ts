// Ajout de membres à un groupe (fiche du groupe, « Ajouter des membres ») : contacts du carnet
// cochés (recherche par nom ou numéro), membres actuels exclus, puis récapitulatif par personne.
import Adw from 'gi://Adw?version=1';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import { addSummary, type Contact, formatPhone } from '../shared/api.ts';
import { errorMessage } from '../shared/errors.ts';
import type { Store } from '../shared/store.ts';
import { avatarText } from './ChatList.tsx';
import { matchContacts } from './NewChat.ts';
import { bindAvatar, type Pictures } from './pictures.ts';

/** Contacts affichés au plus (le carnet peut en compter des milliers). */
const MAX_ROWS = 200;

/**
 * Fenêtre de choix des membres à ajouter au groupe `chatId` ; `members` : identifiants déjà dans
 * le groupe ; `done` : après l'ajout (fiche à relire).
 */
export function openAddMembers(
  parent: Gtk.Widget,
  store: Store,
  pictures: Pictures,
  chatId: string,
  members: ReadonlySet<string>,
  toast: (t: string) => void,
  done: () => void,
): void {
  let contacts: Contact[] = [];
  /** cochés (gardés quand la recherche change) */
  const chosen = new Map<string, string>();
  const search = new Gtk.SearchEntry({ placeholderText: 'Nom ou numéro', marginStart: 12, marginEnd: 12, marginTop: 6 });
  const list = new Gtk.ListBox({ selectionMode: Gtk.SelectionMode.NONE, cssClasses: ['boxed-list'], marginStart: 12, marginEnd: 12, marginBottom: 12 });
  const status = new Gtk.Label({ cssClasses: ['dim-label'], marginTop: 24, wrap: true });
  const inner = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 6 });
  inner.append(list);
  inner.append(status);
  const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 6 });
  box.append(search);
  box.append(new Gtk.ScrolledWindow({ child: inner, vexpand: true, hscrollbarPolicy: Gtk.PolicyType.NEVER }));
  const add = new Gtk.Button({ label: 'Ajouter', sensitive: false, cssClasses: ['suggested-action'] });
  const header = new Adw.HeaderBar();
  header.pack_end(add);
  const view = new Adw.ToolbarView({ content: box });
  view.add_top_bar(header);
  const dialog = new Adw.Dialog({ title: 'Ajouter des membres', child: view, contentWidth: 420, contentHeight: 560 });
  const sync = (): void => {
    add.sensitive = chosen.size > 0;
    add.label = chosen.size === 0 ? 'Ajouter' : `Ajouter (${chosen.size})`;
  };

  const render = (): void => {
    for (let c = list.get_first_child(); c !== null; c = list.get_first_child()) list.remove(c);
    const found = matchContacts(
      contacts.filter((c) => !members.has(c.id)),
      search.text,
    );
    for (const c of found.slice(0, MAX_ROWS)) {
      const check = new Gtk.CheckButton({ active: chosen.has(c.id), valign: Gtk.Align.CENTER });
      const row = new Adw.ActionRow({ title: GLib.markup_escape_text(c.name, -1), subtitle: formatPhone(c.id.split('@')[0] ?? ''), activatable: true });
      row.activatableWidget = check;
      const avatar = new Adw.Avatar({ size: 32, text: avatarText(c.name), showInitials: /\p{L}/u.test(c.name) });
      bindAvatar(avatar, pictures.texture(c.id));
      row.add_prefix(avatar);
      row.add_suffix(check);
      check.connect('toggled', () => {
        if (check.active) chosen.set(c.id, c.name);
        else chosen.delete(c.id);
        sync();
      });
      list.append(row);
    }
    list.visible = list.get_first_child() !== null;
    status.label = list.visible ? '' : search.text.trim() === '' ? 'Aucun contact à ajouter' : 'Aucun contact trouvé';
  };
  search.connect('search-changed', render);
  search.connect('stop-search', () => {
    dialog.close();
  });

  add.connect('clicked', () => {
    const ids = [...chosen.keys()];
    add.sensitive = false;
    void (async (): Promise<void> => {
      try {
        const results = await store.client.addParticipants(chatId, ids);
        toast(addSummary(results, (id) => chosen.get(id) ?? formatPhone(id.split('@')[0] ?? '')));
        dialog.close();
        done();
      } catch (error) {
        toast(`Ajout impossible : ${errorMessage(error)}`);
        sync();
      }
    })();
  });

  status.label = 'Chargement des contacts…';
  list.visible = false;
  void (async (): Promise<void> => {
    try {
      contacts = await store.client.contacts();
      render();
    } catch (error) {
      status.label = `Contacts indisponibles : ${errorMessage(error)}`;
    }
  })();
  // frappe n'importe où dans la fenêtre (après avoir coché) : dans la recherche
  search.keyCaptureWidget = view;
  dialog.set_focus(search);
  dialog.present(parent);
}
