// Redimensionnement du panneau latéral à la souris (décisions du 27/11, § 2).
// Poignée sur le bord droit : plage libre SIDEBAR_MIN–SIDEBAR_MAX ; relâcher sous
// SIDEBAR_COLLAPSE_BELOW replie vers le « dos » de SIDEBAR_SPINE px (mode réduit
// existant), entre les deux la largeur revient à SIDEBAR_MIN. Clic simple (sans
// glisser) = replier / déplier. Patron pointeur de `treeDrag.svelte.ts` : seuil,
// écoute sur `window` en capture, Échap annule. Logique de calcul pure, testée.

export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 480;
export const SIDEBAR_DEFAULT = 264;
/** Relâcher sous cette largeur replie le panneau vers son dos. */
export const SIDEBAR_COLLAPSE_BELOW = 160;
/** Largeur du dos (panneau replié). */
export const SIDEBAR_SPINE = 52;
const THRESHOLD = 4; // px avant de considérer que c'est un glisser (sinon : clic)

/** Largeur affichée du panneau déplié, depuis la valeur de session (`null` : défaut). */
export function sidebarWidthOf(stored: number | null | undefined): number {
  if (stored == null || !Number.isFinite(stored)) return SIDEBAR_DEFAULT;
  return Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, stored)));
}

/**
 * Largeur montrée pendant le glisser (sans transition). Panneau déplié : jamais
 * sous le seuil de repli (le contenu reste lisible ; l'annonce du repli est
 * visuelle) ; depuis le dos : à partir de sa largeur.
 */
export function liveWidth(raw: number, fromCollapsed: boolean): number {
  const lo = fromCollapsed ? SIDEBAR_SPINE : SIDEBAR_COLLAPSE_BELOW;
  return Math.round(Math.min(SIDEBAR_MAX, Math.max(lo, raw)));
}

/** Le relâché à cette largeur replierait le panneau. */
export function wouldCollapse(raw: number): boolean {
  return raw < SIDEBAR_COLLAPSE_BELOW;
}

export type ResizeRelease = { kind: "collapse" } | { kind: "width"; width: number };

/** Effet du relâché : repli sous le seuil, sinon largeur ramenée dans la plage libre. */
export function releaseOf(raw: number): ResizeRelease {
  if (wouldCollapse(raw)) return { kind: "collapse" };
  return { kind: "width", width: sidebarWidthOf(raw) };
}

export interface ResizeHooks {
  /** Clic simple sur la poignée. */
  toggle(): void;
  /** Fin d'un glisser ; `fromCollapsed` : parti du dos. */
  commit(r: ResizeRelease, fromCollapsed: boolean): void;
  /** Clé de contexte (workspace) : changée pendant le glisser ⇒ annulé. */
  key?(): unknown;
}

/** Ce que les crochets de la poignée pilotent (sous-ensemble de `app`). */
export interface SidebarHost {
  collapseSidebar(): void;
  expandSidebar(): unknown;
  setSidebarWidth(width: number): void;
}

/**
 * Câblage de la poignée : clic = replier si ouvert, sinon déplier ; relâché sous
 * le seuil = replier (sans effet depuis le dos) ; sinon largeur, puis dépliage
 * si le glisser partait du dos. La largeur mémorisée n'est pas touchée par un
 * repli : redéplier rend la dernière largeur.
 */
export function resizeHooks(host: SidebarHost, navOpen: () => boolean, key?: () => unknown): ResizeHooks {
  return {
    toggle: () => {
      if (navOpen()) host.collapseSidebar();
      else void host.expandSidebar();
    },
    commit: (r, fromCollapsed) => {
      if (r.kind === "collapse") {
        if (!fromCollapsed) host.collapseSidebar();
        return;
      }
      host.setSidebarWidth(r.width);
      if (fromCollapsed) void host.expandSidebar();
    },
    key,
  };
}

export class SidebarResize {
  /** Largeur montrée pendant un glisser (seuil franchi), sinon `null`. */
  live = $state<number | null>(null);
  /** Le relâché courant replierait le panneau. */
  collapsing = $state(false);

  private start: { x: number; width: number; fromCollapsed: boolean; pointerId: number; key: unknown; canDrag: boolean } | null = null;
  private raw = 0;
  /** Calque plein écran (curseur `col-resize` partout, au-dessus des boutons et de l'éditeur). */
  private shield: HTMLDivElement | null = null;

  constructor(private readonly hooks: ResizeHooks) {}

  /** Glisser en cours (seuil franchi). */
  get active(): boolean {
    return this.live !== null;
  }

  /**
   * `pointerdown` sur la poignée. `width` : largeur de départ (celle du dos si
   * replié) ; `canDrag: false` : clic seulement (dos imposé par des panneaux empilés).
   */
  down(e: PointerEvent, opts: { width: number; collapsed: boolean; canDrag?: boolean }) {
    if (e.button !== 0 || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault(); // ni sélection de texte ni focus
    this.cleanup();
    this.start = {
      x: e.clientX,
      width: opts.width,
      fromCollapsed: opts.collapsed,
      pointerId: e.pointerId,
      key: this.hooks.key?.(),
      canDrag: opts.canDrag ?? true,
    };
    this.raw = opts.width;
    window.addEventListener("pointermove", this.onMove, true);
    window.addEventListener("pointerup", this.onUp, true);
    window.addEventListener("pointercancel", this.onCancel, true);
    window.addEventListener("keydown", this.onKey, true);
    window.addEventListener("blur", this.onCancel);
  }

  private foreign(e: PointerEvent): boolean {
    return !!this.start && e.pointerId !== this.start.pointerId;
  }

  private stale(): boolean {
    return !!this.start && this.hooks.key !== undefined && this.hooks.key() !== this.start.key;
  }

  private onMove = (e: PointerEvent) => {
    const s = this.start;
    if (!s || this.foreign(e)) return;
    if (this.stale()) return this.cleanup();
    const dx = e.clientX - s.x;
    if (!this.active) {
      if (!s.canDrag || Math.abs(dx) < THRESHOLD) return;
      this.raiseShield();
      window.getSelection()?.removeAllRanges();
    }
    e.preventDefault();
    this.raw = s.width + dx;
    this.live = liveWidth(this.raw, s.fromCollapsed);
    this.collapsing = wouldCollapse(this.raw);
  };

  private onUp = (e: PointerEvent) => {
    const s = this.start;
    if (!s || this.foreign(e)) return;
    const stale = this.stale();
    const wasDrag = this.active;
    const raw = this.raw;
    this.cleanup();
    if (stale) return;
    if (!wasDrag) return this.hooks.toggle();
    this.hooks.commit(releaseOf(raw), s.fromCollapsed);
  };

  private onCancel = (e?: Event) => {
    if (e instanceof PointerEvent && this.foreign(e)) return;
    this.cleanup();
  };

  private onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !this.start) return;
    // Seulement pendant un appui sur la poignée : d'autres composants écoutent aussi Échap.
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    this.cleanup();
  };

  private cleanup() {
    window.removeEventListener("pointermove", this.onMove, true);
    window.removeEventListener("pointerup", this.onUp, true);
    window.removeEventListener("pointercancel", this.onCancel, true);
    window.removeEventListener("keydown", this.onKey, true);
    window.removeEventListener("blur", this.onCancel);
    this.shield?.remove();
    this.shield = null;
    this.start = null;
    this.live = null;
    this.collapsing = false;
  }

  /** Clé de contexte changée (workspace) : un appui ou glisser en cours est annulé tout de suite. */
  keyChanged() {
    if (this.stale()) this.cleanup();
  }

  /** Styles posés par le CSSOM (compatibles avec la CSP, sans feuille de style injectée). */
  private raiseShield() {
    const d = document.createElement("div");
    d.setAttribute("aria-hidden", "true");
    d.dataset.testid = "resize-shield";
    Object.assign(d.style, { position: "fixed", inset: "0", zIndex: "2000", cursor: "col-resize", userSelect: "none" });
    document.body.appendChild(d);
    this.shield = d;
  }

  destroy() {
    this.cleanup();
  }
}
