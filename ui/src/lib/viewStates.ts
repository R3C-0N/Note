// Mémoire de l'affichage par onglet : curseur, sélection, historique
// d'annulation (instantané de l'éditeur) et défilement de chaque colonne d'un
// onglet, repris quand l'onglet redevient visible. En mémoire seulement (rien
// sur disque) ; nombre d'entrées borné (les plus anciennes oubliées).

import type { EditorSnapshot } from "./markdown/editor";
import { columnsOf, type Tab } from "./tabs";

/** Défilement d'une colonne : position brute et point d'ancrage dans le texte. */
export interface PaneScroll {
  /** `scrollTop` du conteneur qui défile. */
  top: number;
  /** Position du texte en haut de la zone visible et son écart (px) avec le haut du conteneur. */
  anchor: { pos: number; delta: number } | null;
}

/**
 * Dernier défilement noté d'une colonne. Noté pendant la vie du panneau
 * seulement (élément affiché) : à la destruction d'un composant, Svelte retire
 * le DOM AVANT `onDestroy` (scrollTop à 0, rectangles vides) ; on garde alors
 * la dernière valeur notée.
 */
export class ScrollKeeper {
  value: PaneScroll = { top: 0, anchor: null };

  /** Note le défilement si l'élément est affiché (`connected`), sinon garde l'ancien. */
  note(connected: boolean, capture: () => PaneScroll) {
    if (connected) this.value = capture();
  }
}

export interface PaneView {
  editor: EditorSnapshot | null;
  scroll: PaneScroll;
  /** Espace de travail de l'éditeur noté (jetons de collage à relâcher dans cet espace). */
  W?: string;
}

/**
 * État jeté sans être repris (débordement, remplacement, `forgetTab`,
 * `clear`). `replacedBy` : nouvel état de la même colonne (remplacement),
 * dont les jetons de collage ne sont pas à relâcher. Branché par l'app sur
 * `releasePastes` (jetons de `pasteTokens(view.editor.state)`).
 */
export type DiscardListener = (view: PaneView, replacedBy: PaneView | null) => void;

/** Clé d'une colonne : onglet, colonne (0 = page de l'onglet), page affichée. */
export const viewKey = (tabId: string, column: number, pageId: string) => `${tabId}|${column}|${pageId}`;

export const MAX_VIEWS = 50;

export class ViewStates {
  private readonly map = new Map<string, PaneView>();
  /** Rappel des états jetés sans être repris (voir `DiscardListener`). */
  onDiscard: DiscardListener | null = null;

  private discard(view: PaneView | undefined, replacedBy: PaneView | null = null) {
    if (!view || !this.onDiscard) return;
    try {
      this.onDiscard(view, replacedBy);
    } catch (e) {
      console.error(e);
    }
  }

  constructor(private readonly max = MAX_VIEWS) {}

  get size(): number {
    return this.map.size;
  }

  /** Enregistre (ou remplace) l'état d'une colonne ; la plus ancienne entrée part au-delà du maximum. */
  save(key: string, view: PaneView) {
    const old = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, view);
    if (old && old !== view) this.discard(old, view);
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      const v = this.map.get(oldest);
      this.map.delete(oldest);
      this.discard(v);
    }
  }

  /**
   * Reprend (et retire) l'état gardé pour cette colonne. Retiré : il ne sert
   * qu'une fois ; l'éditeur qui le reprend en enregistre un neuf en partant.
   * Sinon un état périmé pourrait revenir (onglet passé à une autre page sans
   * enregistrement, puis revenu sur celle-ci : Ctrl+Z annulerait des saisies
   * déjà enregistrées).
   */
  take(key: string): PaneView | null {
    const v = this.map.get(key);
    if (!v) return null;
    this.map.delete(key);
    return v;
  }

  /** Présence d'un état pour cette colonne (tests). */
  has(key: string): boolean {
    return this.map.has(key);
  }

  /** Oublie les colonnes de l'onglet `tabId` (toutes, ou à partir de `fromColumn`). */
  forgetTab(tabId: string, fromColumn = 0) {
    for (const k of [...this.map.keys()]) {
      const [t, c] = k.split("|");
      if (t === tabId && Number(c) >= fromColumn) {
        const v = this.map.get(k);
        this.map.delete(k);
        this.discard(v);
      }
    }
  }

  clear() {
    const all = [...this.map.values()];
    this.map.clear();
    for (const v of all) this.discard(v);
  }
}

/**
 * L'état d'une colonne détruite est-il à garder ? Oui seulement si la colonne
 * existe toujours (onglet quitté, pas fermé ; panneau pas refermé ; même page)
 * dans le même espace de travail, et si l'utilisateur n'a pas écarté le texte
 * de cette page (« Fermer sans enregistrer » : Ctrl+Z ne doit pas le ramener).
 */
export function shouldRemember(p: {
  tabs: readonly Tab[];
  tabId: string;
  column: number;
  pageId: string;
  sameWorkspace: boolean;
  abandoned: boolean;
}): boolean {
  if (!p.sameWorkspace || p.abandoned) return false;
  const t = p.tabs.find((x) => x.id === p.tabId);
  return !!t && columnsOf(t)[p.column] === p.pageId;
}

/** Mémoire de l'app (une seule fenêtre). */
export const viewStates = new ViewStates();
