// Onglets et panneaux empilés (fonctions pures, testées). Un onglet = une page
// + la pile des panneaux ouverts à sa droite en suivant des liens (`TabState`
// du backend). Les « colonnes » d'un onglet sont [page, ...panes].
//
// Chaque onglet porte un identifiant `id` propre au front (non persisté) : clé
// stable de la barre d'onglets (une même page peut être ouverte deux fois, les
// onglets peuvent être réordonnés), créé à l'ouverture et au chargement de session.

import type { SessionState, TabState } from "$bindings";

export interface Tab extends TabState {
  /** Identifiant stable de l'onglet (front seulement, recréé à chaque chargement de session). */
  id: string;
}

export interface Tabs {
  tabs: Tab[];
  active: number; // -1 si aucun onglet
}

let tabSeq = 0;
/** Nouvel identifiant d'onglet, unique dans la session de l'app. */
export const newTabId = (): string => `t${++tabSeq}`;

/** Nouvel onglet sur `pageId` (identifiant neuf). */
export const newTab = (pageId: string, panes: string[] = []): Tab => ({ id: newTabId(), pageId, panes });

export const emptyTabs = (): Tabs => ({ tabs: [], active: -1 });

export const columnsOf = (t: TabState): string[] => [t.pageId, ...t.panes];

/** Ouvre une page : active l'onglet qui l'affiche déjà, sinon en ajoute un (comme la maquette). */
export function openPage(s: Tabs, pageId: string): Tabs {
  const i = s.tabs.findIndex((t) => t.pageId === pageId);
  if (i >= 0) return { tabs: s.tabs, active: i };
  return { tabs: [...s.tabs, newTab(pageId)], active: s.tabs.length };
}

/** Remplace la page de l'onglet actif (ou en crée un s'il n'y en a pas) ; l'onglet garde son identifiant. */
export function replaceActive(s: Tabs, pageId: string): Tabs {
  if (s.active < 0) return openPage(s, pageId);
  const tabs = s.tabs.map((t, i) => (i === s.active ? { id: t.id, pageId, panes: [] } : t));
  return { tabs, active: s.active };
}

/**
 * Déplace l'onglet `from` à la position `to` (index dans la liste finale, borné).
 * L'onglet actif reste le même onglet : il suit l'onglet déplacé s'il l'était,
 * sinon son index se recale.
 */
export function moveTab(s: Tabs, from: number, to: number): Tabs {
  const n = s.tabs.length;
  if (from < 0 || from >= n) return s;
  const dest = Math.max(0, Math.min(n - 1, to));
  if (dest === from) return s;
  const activeTab = s.active >= 0 ? s.tabs[s.active] : null;
  const tabs = s.tabs.slice();
  const [moved] = tabs.splice(from, 1);
  tabs.splice(dest, 0, moved);
  return { tabs, active: activeTab ? tabs.indexOf(activeTab) : s.active };
}

export function activate(s: Tabs, index: number): Tabs {
  if (index < 0 || index >= s.tabs.length) return s;
  return { tabs: s.tabs, active: index };
}

/** Onglet suivant / précédent (Ctrl+Tab, Ctrl+Maj+Tab), en boucle. */
export function cycle(s: Tabs, delta: number): Tabs {
  if (s.tabs.length === 0) return s;
  const n = s.tabs.length;
  return { tabs: s.tabs, active: (((s.active + delta) % n) + n) % n };
}

export function closeTab(s: Tabs, index: number): Tabs {
  if (index < 0 || index >= s.tabs.length) return s;
  const tabs = s.tabs.filter((_, i) => i !== index);
  let active = s.active;
  if (tabs.length === 0) active = -1;
  else if (index < s.active) active = s.active - 1;
  else if (index === s.active) active = Math.min(index, tabs.length - 1);
  return { tabs, active };
}

/**
 * Suit un lien depuis la colonne `fromColumn` de l'onglet actif : les panneaux
 * situés après cette colonne sont remplacés par la cible (pile « à la Matuschak »).
 * Si la cible est déjà la colonne suivante, rien ne change.
 */
export function openPane(s: Tabs, fromColumn: number, pageId: string): Tabs {
  if (s.active < 0) return openPage(s, pageId);
  const t = s.tabs[s.active];
  const cols = columnsOf(t);
  if (cols[fromColumn + 1] === pageId) return s;
  const panes = [...t.panes.slice(0, fromColumn), pageId];
  return { tabs: s.tabs.map((x, i) => (i === s.active ? { ...t, panes } : x)), active: s.active };
}

/** Ferme la colonne `column` (≥ 1) de l'onglet actif et celles qui la suivent. */
export function closePane(s: Tabs, column: number): Tabs {
  if (s.active < 0 || column < 1) return s;
  const t = s.tabs[s.active];
  const panes = t.panes.slice(0, column - 1);
  return { tabs: s.tabs.map((x, i) => (i === s.active ? { ...t, panes } : x)), active: s.active };
}

/** Ferme tous les panneaux empilés de l'onglet actif. */
export const closeAllPanes = (s: Tabs): Tabs => closePane(s, 1);

/**
 * Retire les pages qui n'existent plus : onglet fermé si sa page a disparu,
 * panneaux disparus retirés de la pile (avec ceux qui les suivent).
 */
export function prune(s: Tabs, exists: (id: string) => boolean): Tabs {
  let cur = s;
  for (let i = cur.tabs.length - 1; i >= 0; i--) {
    if (!exists(cur.tabs[i].pageId)) cur = closeTab(cur, i);
  }
  const tabs = cur.tabs.map((t) => {
    const k = t.panes.findIndex((p) => !exists(p));
    return k < 0 ? t : { ...t, panes: t.panes.slice(0, k) };
  });
  const changed = tabs.some((t, i) => t !== cur.tabs[i]);
  return changed ? { tabs, active: cur.active } : cur;
}

export function fromSession(sess: SessionState): Tabs {
  const tabs = sess.openTabs.map((t) => newTab(t.pageId, [...t.panes]));
  let active = sess.activeTab ?? (tabs.length ? 0 : -1);
  if (active >= tabs.length || active < 0) active = tabs.length ? 0 : -1;
  return { tabs, active };
}

export function toSession(
  s: Tabs,
  rest: Pick<SessionState, "sidebarCollapsed" | "sidebarWidth" | "expandedNodes">,
): SessionState {
  const cur = s.active >= 0 ? s.tabs[s.active] : null;
  return {
    openTabs: s.tabs.map((t) => ({ pageId: t.pageId, panes: [...t.panes] })),
    activeTab: s.active >= 0 ? s.active : null,
    sidebarCollapsed: rest.sidebarCollapsed,
    sidebarWidth: rest.sidebarWidth,
    expandedNodes: [...rest.expandedNodes],
    lastPageId: cur ? cur.pageId : null,
  };
}
