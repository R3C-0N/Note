// Zones de la vue scindée (fonctions pures, testées). La fenêtre est faite de
// N zones côte à côte (colonnes horizontales, façon VS Code), chacune avec sa
// barre d'onglets (`Group`). La zone active (`focused`) est celle sur laquelle
// agissent Ctrl+W, Ctrl+Tab, Ctrl+N, l'arbre et la recherche. Il y a toujours
// au moins une zone ; une zone vidée se ferme (sauf la dernière).
//
// `tabs.ts` garde les opérations internes à une zone (une zone EST un `Tabs`
// avec un identifiant et une part de largeur) ; ce module les applique à la
// bonne zone et gère ce qui traverse les zones.

import type { SessionState, TabGroupState, TabState } from "$bindings";
import * as T from "./tabs";
import type { Tab } from "./tabs";

export interface Group extends T.Tabs {
  /** Identifiant stable de la zone (front seulement, recréé à chaque chargement de session). */
  id: string;
  /** Part de la largeur des zones (poids flex ; somme des zones = 1). */
  size: number;
}

export interface Layout {
  /** Zones de gauche à droite (au moins une). */
  groups: Group[];
  /** Index de la zone active. */
  focused: number;
}

/** Nombre maximal de zones (Ctrl+1…8 ; borne aussi côté Rust). */
export const MAX_GROUPS = 8;
/** Part minimale d'une zone au redimensionnement (bornes Rust : [0,05 ; 0,95]). */
export const MIN_GROUP_SIZE = 0.05;

/** Largeur minimale d'une zone affichée (px) ; en dessous, la rangée de zones défile. */
export const MIN_ZONE_PX = 320;
/** Largeur d'une zone (px) à partir de laquelle elle montre deux colonnes pleines (sinon une). */
export const TWO_COLUMNS_PX = 2 * 360;

/** Part minimale d'une zone pour `total` px partagés (MIN_ZONE_PX, au plus la moitié). */
export function minGroupShare(total: number): number {
  if (!(total > 0)) return MIN_GROUP_SIZE;
  return Math.min(0.5, Math.max(MIN_GROUP_SIZE, MIN_ZONE_PX / total));
}

/** Seuils (px) de la règle « deux colonnes pleines » avec hystérésis : passer à 1 sous 700, revenir à 2 au-dessus de 740. */
export const TWO_COLUMNS_LOW = 700;
export const TWO_COLUMNS_HIGH = 740;

/**
 * Nombre de colonnes pleines d'une zone de `width` px. `prev` : valeur
 * actuelle (hystérésis, pour ne pas détruire l'éditeur actif à chaque pixel
 * d'un glisser de séparateur) ; sans valeur, seuil TWO_COLUMNS_PX.
 */
export function fullColumns(width: number, prev?: 1 | 2): 1 | 2 {
  if (prev === 2) return width < TWO_COLUMNS_LOW ? 1 : 2;
  if (prev === 1) return width > TWO_COLUMNS_HIGH ? 2 : 1;
  return width >= TWO_COLUMNS_PX ? 2 : 1;
}

/** Espace (px) entre deux zones, entre le panneau latéral et les zones, et marge de la fenêtre. */
export const ZONE_GAP = 8;

/** Largeur (px) qu'il faut aux `n` zones pour tenir à MIN_ZONE_PX chacune. */
export const zonesNeed = (n: number): number => n * MIN_ZONE_PX + Math.max(0, n - 1) * ZONE_GAP;

/**
 * Largeur maximale (px) du panneau latéral pour que les `n` zones tiennent à
 * côté de lui dans une fenêtre de `shellWidth` px (marges comprises) ;
 * `Infinity` pour une seule zone ou une largeur inconnue.
 */
export function navFitMax(shellWidth: number, n: number): number {
  if (n <= 1 || !(shellWidth > 0)) return Infinity;
  return shellWidth - 3 * ZONE_GAP - zonesNeed(n);
}

/** Les zones ne tiennent pas à côté d'un panneau latéral de `navWidth` px. */
export const isSqueezed = (shellWidth: number, navWidth: number, n: number): boolean => navWidth > navFitMax(shellWidth, n);

/**
 * Panneau latéral ouvert ? Replié par des panneaux empilés, par le réglage, ou
 * par une fenêtre trop étroite pour les zones ; dans ce dernier cas, une
 * demande explicite de l'utilisateur (`forced` : dos, Ctrl+K, dépliage) gagne
 * (les zones défilent).
 */
export function navOpenFor(p: { anyStacked: boolean; collapsed: boolean; squeezed: boolean; forced: boolean }): boolean {
  return !p.anyStacked && !p.collapsed && (!p.squeezed || p.forced);
}

let groupSeq = 0;
/** Nouvel identifiant de zone, unique dans la session de l'app. */
export const newGroupId = (): string => `g${++groupSeq}`;
/** Remet le compteur des identifiants de zone à zéro (tests). */
export const resetGroupIds = () => {
  groupSeq = 0;
};

export const newGroup = (tabs: Tab[] = [], active = tabs.length ? 0 : -1, size = 1): Group => ({ id: newGroupId(), tabs, active, size });

/** Une seule zone, vide. */
export const emptyLayout = (): Layout => ({ groups: [newGroup()], focused: 0 });

/** Une seule zone faite de ces onglets (anciennes sessions, tests). */
export const singleGroup = (s: T.Tabs): Layout => ({ groups: [newGroup(s.tabs, s.active)], focused: 0 });

export const focusedGroup = (l: Layout): Group => l.groups[l.focused];

/** Onglet actif de la zone active (`null` si elle n'en a pas). */
export function activeTab(l: Layout): Tab | null {
  const g = focusedGroup(l);
  return g && g.active >= 0 ? (g.tabs[g.active] ?? null) : null;
}

/** Index de la zone `groupId` (`undefined` = zone active) ; -1 si elle n'existe plus. */
export function groupIndex(l: Layout, groupId?: string): number {
  return groupId === undefined ? l.focused : l.groups.findIndex((g) => g.id === groupId);
}

/** Tous les onglets, toutes zones confondues (de gauche à droite). */
export const allTabs = (l: Layout): Tab[] => l.groups.flatMap((g) => g.tabs);

/** Parts ramenées à une somme de 1 (parts invalides : partage égal). */
export function normalizeSizes(sizes: readonly number[]): number[] {
  const n = sizes.length;
  if (!n) return [];
  if (sizes.some((s) => !Number.isFinite(s) || s <= 0)) return sizes.map(() => 1 / n);
  const sum = sizes.reduce((a, b) => a + b, 0);
  return sizes.map((s) => s / sum);
}

/** Zone `gi` passée par `fn` (une opération de `tabs.ts`) ; `l` inchangé si `fn` ne change rien. */
function withGroup(l: Layout, gi: number, fn: (s: T.Tabs) => T.Tabs): Layout {
  const g = l.groups[gi];
  if (!g) return l;
  const r = fn(g);
  if (r === g) return l;
  const groups = l.groups.slice();
  groups[gi] = { ...g, tabs: r.tabs, active: r.active };
  return { groups, focused: l.focused };
}

/** Rend la zone `gi` active. */
export function focus(l: Layout, gi: number): Layout {
  if (gi < 0 || gi >= l.groups.length || gi === l.focused) return l;
  return { groups: l.groups, focused: gi };
}

/**
 * Retire la zone `gi` (vidée) sauf si c'est la dernière ; sa part est
 * redistribuée au prorata entre toutes les zones restantes (parts ramenées à
 * une somme de 1). La zone active suit sa zone, ou passe à la voisine de gauche
 * (de droite pour la première) si c'est elle qui part.
 */
function dropGroup(l: Layout, gi: number): Layout {
  if (l.groups.length <= 1) return l;
  const rest = l.groups.filter((_, i) => i !== gi);
  const sizes = normalizeSizes(rest.map((g) => g.size));
  const groups = rest.map((g, i) => (g.size === sizes[i] ? g : { ...g, size: sizes[i] }));
  const focused = l.focused > gi ? l.focused - 1 : l.focused === gi ? Math.max(0, gi - 1) : l.focused;
  return { groups, focused };
}

/** Retire les zones vidées (sauf s'il n'en reste qu'une). */
function dropEmptyGroups(l: Layout): Layout {
  let cur = l;
  for (let i = cur.groups.length - 1; i >= 0 && cur.groups.length > 1; i--) {
    if (cur.groups[i].tabs.length === 0) cur = dropGroup(cur, i);
  }
  return cur;
}

/**
 * Ouvre une page (arbre, recherche, Ctrl+N…) : active l'onglet qui l'affiche
 * déjà dans la zone active ; sinon dans une autre zone, qui devient active ;
 * sinon ajoute un onglet à la zone active. Un doublon ne se crée que par
 * glisser ou « nouvelle colonne » (`openIn`, `split`).
 */
export function openPage(l: Layout, pageId: string): Layout {
  const has = (g: Group) => g.tabs.some((t) => t.pageId === pageId);
  const gi = has(l.groups[l.focused]) ? l.focused : l.groups.findIndex(has);
  const target = gi >= 0 ? gi : l.focused;
  return focus(withGroup(l, target, (s) => T.openPage(s, pageId)), target);
}

/**
 * Ouvre un NOUVEL onglet sur `pageId` dans la zone `gi`, à la position `index`
 * (bornée ; au bout par défaut), même si la page est déjà ouverte : il devient
 * l'onglet actif de cette zone, qui devient active.
 */
export function openIn(l: Layout, gi: number, pageId: string, index?: number, panes: string[] = []): Layout {
  const g = l.groups[gi];
  if (!g) return l;
  const at = Math.max(0, Math.min(g.tabs.length, index ?? g.tabs.length));
  const tabs = g.tabs.slice();
  tabs.splice(at, 0, T.newTab(pageId, [...panes]));
  return focus(
    withGroup(l, gi, () => ({ tabs, active: at })),
    gi,
  );
}

/**
 * Remplace la page de l'onglet actif de la zone active (ou ouvre un onglet s'il
 * n'y en a pas). Règle « page déjà ouverte » : si la page est déjà ouverte, son
 * onglet est activé (zone active d'abord, sinon l'autre zone, qui devient
 * active) au lieu d'en faire un doublon.
 */
export function replaceActive(l: Layout, pageId: string): Layout {
  if (l.groups.some((g) => g.tabs.some((t) => t.pageId === pageId))) return openPage(l, pageId);
  return withGroup(l, l.focused, (s) => T.replaceActive(s, pageId));
}

/** Suit un lien depuis la colonne `fromColumn` de l'onglet actif de la zone `gi` (zone active par défaut). */
export const openPane = (l: Layout, fromColumn: number, pageId: string, gi = l.focused): Layout =>
  withGroup(l, gi, (s) => T.openPane(s, fromColumn, pageId));

/** Ferme la colonne `column` (≥ 1) de l'onglet actif de la zone `gi` et celles qui la suivent. */
export const closePane = (l: Layout, column: number, gi = l.focused): Layout => withGroup(l, gi, (s) => T.closePane(s, column));

/** Active l'onglet `index` de la zone `gi`, qui devient active. */
export function activate(l: Layout, gi: number, index: number): Layout {
  const g = l.groups[gi];
  if (!g || index < 0 || index >= g.tabs.length) return l;
  return focus(
    withGroup(l, gi, (s) => T.activate(s, index)),
    gi,
  );
}

/** Onglet suivant / précédent de la zone active (Ctrl+Tab, Ctrl+Maj+Tab), en boucle. */
export const cycle = (l: Layout, delta: number): Layout => withGroup(l, l.focused, (s) => T.cycle(s, delta));

/** Ferme l'onglet `index` de la zone `gi` ; une zone vidée se ferme (sauf la dernière). */
export function closeTab(l: Layout, gi: number, index: number): Layout {
  const next = withGroup(l, gi, (s) => T.closeTab(s, index));
  if (next === l) return l;
  return next.groups[gi].tabs.length === 0 ? dropGroup(next, gi) : next;
}

/**
 * Déplace l'onglet `from` de la zone `fromGroup` à la position `to` (index dans
 * la liste finale, borné) de la zone `toGroup`. Dans une même zone : comme
 * `tabs.moveTab` (l'onglet actif reste le même onglet). Vers une autre zone :
 * l'onglet garde son identifiant, devient l'onglet actif de la zone d'arrivée,
 * qui devient active ; la zone de départ vidée se ferme.
 */
export function moveTab(l: Layout, fromGroup: number, from: number, toGroup: number, to: number): Layout {
  if (fromGroup === toGroup) return withGroup(l, fromGroup, (s) => T.moveTab(s, from, to));
  const src = l.groups[fromGroup];
  const dst = l.groups[toGroup];
  if (!src || !dst || from < 0 || from >= src.tabs.length) return l;
  const tab = src.tabs[from];
  const at = Math.max(0, Math.min(dst.tabs.length, to));
  const tabs = dst.tabs.slice();
  tabs.splice(at, 0, tab);
  let next = withGroup(l, fromGroup, (s) => T.closeTab(s, from));
  next = focus(
    withGroup(next, toGroup, () => ({ tabs, active: at })),
    toGroup,
  );
  return next.groups[fromGroup].tabs.length === 0 ? dropGroup(next, fromGroup) : next;
}

/** L'onglet `source` est déplacé et c'est le seul de sa zone (elle se fermera). */
export function freesGroup(l: Layout, source: SplitSource): boolean {
  return source.group !== undefined && l.groups[source.group]?.tabs.length === 1;
}

/**
 * Largeur (px) disponible pour la rangée de zones si le panneau latéral est
 * replié en dos (il se replie d'abord quand les zones ne tiennent pas) :
 * contenu de la fenêtre, moins le dos et l'espace qui le suit, moins les marges
 * et la marge intérieure de la rangée. `Infinity` si la fenêtre n'est pas mesurée.
 */
export function rowRoom(p: { shellInner: number; spine: number; gap: number; marginX: number; paddingX: number }): number {
  if (!(p.shellInner > 0)) return Infinity;
  return p.shellInner - p.spine - p.gap - p.marginX - p.paddingX;
}

/** Une zone de plus (`n` → `n + 1`) tiendrait-elle à MIN_ZONE_PX dans `room` px ? */
export const fitsAnother = (n: number, room: number): boolean => zonesNeed(n + 1) <= room;

/** Onglet à placer dans une nouvelle zone : déplacé (`group`, `index`) ou nouveau sur une page. */
export type SplitSource = { group: number; index: number } | (TabState & { group?: undefined });

/**
 * Crée une zone à gauche ou à droite de la zone `target`, qui reçoit l'onglet
 * `source` : déplacé depuis une zone (glisser ; il garde son identifiant), ou
 * nouvel onglet sur une page (« nouvelle colonne », doublon permis). La
 * nouvelle zone prend la moitié de la part de `target` (au moins
 * `MIN_GROUP_SIZE`, parts ramenées à une somme de 1) et devient active.
 * Sans effet au-delà de `MAX_GROUPS` zones (le seul onglet d'une zone déplacé
 * ne compte pas : sa zone se ferme), ou pour déplacer le seul onglet d'une zone
 * à côté d'elle-même.
 */
export function split(l: Layout, source: SplitSource, target: number, side: "left" | "right"): Layout {
  const tg = l.groups[target];
  if (!tg || l.groups.length - (freesGroup(l, source) ? 1 : 0) >= MAX_GROUPS) return l;
  let tab: Tab;
  let next = l;
  if (source.group !== undefined) {
    const sg = l.groups[source.group];
    if (!sg || source.index < 0 || source.index >= sg.tabs.length) return l;
    if (source.group === target && sg.tabs.length === 1) return l;
    tab = sg.tabs[source.index];
    next = withGroup(l, source.group, (s) => T.closeTab(s, source.index));
  } else {
    tab = T.newTab(source.pageId, [...source.panes]);
  }
  const half = Math.max(MIN_GROUP_SIZE, tg.size / 2);
  const groups = next.groups.slice();
  groups[target] = { ...groups[target], size: half };
  const at = side === "left" ? target : target + 1;
  groups.splice(at, 0, newGroup([tab], 0, half));
  const sizes = normalizeSizes(groups.map((g) => g.size));
  next = { groups: groups.map((g, i) => (g.size === sizes[i] ? g : { ...g, size: sizes[i] })), focused: at };
  // Zone de départ vidée (onglet déplacé) : fermée.
  if (source.group !== undefined) {
    const from = source.group >= at ? source.group + 1 : source.group;
    if (next.groups[from].tabs.length === 0) next = dropGroup(next, from);
  }
  return next;
}

/**
 * Déplace la frontière entre les zones `sep` et `sep + 1` de `delta` (part de
 * la largeur totale ; positif = vers la droite), chaque zone gardant au moins
 * `min`.
 */
export function resize(l: Layout, sep: number, delta: number, min = MIN_GROUP_SIZE): Layout {
  const a = l.groups[sep];
  const b = l.groups[sep + 1];
  if (!a || !b || !Number.isFinite(delta)) return l;
  const total = a.size + b.size;
  const lo = Math.min(min, total / 2);
  const sa = Math.max(lo, Math.min(total - lo, a.size + delta));
  if (sa === a.size) return l;
  const groups = l.groups.slice();
  groups[sep] = { ...a, size: sa };
  groups[sep + 1] = { ...b, size: total - sa };
  return { groups, focused: l.focused };
}

/** Parts égales pour toutes les zones (double-clic sur un séparateur). */
export function equalize(l: Layout): Layout {
  const n = l.groups.length;
  if (l.groups.every((g) => g.size === 1 / n)) return l;
  return { groups: l.groups.map((g) => ({ ...g, size: 1 / n })), focused: l.focused };
}

/** Index de la zone qui affiche la page `pageId` dans son onglet actif (zone `prefer` d'abord, puis la zone active), -1 sinon. */
export function groupShowing(l: Layout, pageId: string, prefer?: string): number {
  const shows = (g: Group | undefined) => !!g && g.active >= 0 && T.columnsOf(g.tabs[g.active]).includes(pageId);
  const p = prefer === undefined ? -1 : l.groups.findIndex((g) => g.id === prefer);
  if (p >= 0 && shows(l.groups[p])) return p;
  if (shows(l.groups[l.focused])) return l.focused;
  return l.groups.findIndex(shows);
}

/**
 * Retire les pages qui n'existent plus, dans toutes les zones (voir
 * `tabs.prune`) ; une zone vidée se ferme (sauf la dernière). `l` inchangé si
 * rien n'a disparu.
 */
export function prune(l: Layout, exists: (id: string) => boolean): Layout {
  let next = l;
  for (let gi = 0; gi < l.groups.length; gi++) next = withGroup(next, gi, (s) => T.prune(s, exists));
  return next === l ? l : dropEmptyGroups(next);
}

/**
 * Zones d'une session. Session d'avant la vue scindée (`groups` vide) : une
 * seule zone faite de `openTabs` (migration). Zones vides ignorées, au plus
 * `MAX_GROUPS` (les onglets des zones en trop rabattus dans la dernière),
 * parts ramenées à une somme de 1, au moins une zone.
 */
export function fromSession(sess: SessionState): Layout {
  const all = sess.groups ?? [];
  // Zone active recalée sur les zones non vides : elle suit sa zone, ou se
  // replie sur la précédente non vide (la première à défaut).
  const wanted = sess.activeGroup ?? 0;
  const kept: TabGroupState[] = [];
  let focused = 0;
  all.forEach((g, i) => {
    if (!g.tabs.length) return;
    if (i <= wanted) focused = kept.length;
    kept.push(g);
  });
  if (!kept.length) return singleGroup(T.fromSession(sess));
  // Au-delà de MAX_GROUPS : onglets des zones en trop rabattus dans la dernière (aucun onglet perdu).
  const stored = kept.slice(0, MAX_GROUPS).map((g) => ({ tabs: [...g.tabs], activeTab: g.activeTab, size: g.size }));
  const last = stored[stored.length - 1];
  kept.slice(MAX_GROUPS).forEach((g, k) => {
    if (focused === MAX_GROUPS + k) last.activeTab = g.activeTab === null ? null : last.tabs.length + Math.max(0, Math.min(g.tabs.length - 1, g.activeTab));
    last.tabs.push(...g.tabs);
  });
  focused = Math.min(focused, stored.length - 1);
  const sizes = normalizeSizes(stored.map((g) => g.size ?? 1 / stored.length));
  const groups = stored.map((g, i) => {
    const s = T.fromSession({ openTabs: g.tabs, activeTab: g.activeTab });
    return newGroup(s.tabs, s.active, sizes[i]);
  });
  return { groups, focused };
}

/**
 * Session des zones. `openTabs` / `activeTab` : miroir hérité (onglets de
 * toutes les zones à la suite, onglet actif de la zone active) lu par une
 * version précédente de l'app.
 */
export function toSession(
  l: Layout,
  rest: Pick<SessionState, "sidebarCollapsed" | "sidebarWidth" | "expandedNodes">,
): SessionState {
  const plain = (t: Tab): TabState => ({ pageId: t.pageId, panes: [...t.panes] });
  const groups: TabGroupState[] = l.groups.map((g) => ({
    tabs: g.tabs.map(plain),
    activeTab: g.active >= 0 ? g.active : null,
    size: l.groups.length > 1 ? g.size : null, // zone seule : toute la largeur
  }));
  const offset = l.groups.slice(0, l.focused).reduce((n, g) => n + g.tabs.length, 0);
  const fg = focusedGroup(l);
  const cur = activeTab(l);
  return {
    openTabs: allTabs(l).map(plain),
    activeTab: fg && fg.active >= 0 ? offset + fg.active : null,
    groups,
    activeGroup: l.focused,
    sidebarCollapsed: rest.sidebarCollapsed,
    sidebarWidth: rest.sidebarWidth,
    expandedNodes: [...rest.expandedNodes],
    lastPageId: cur ? cur.pageId : null,
  };
}
