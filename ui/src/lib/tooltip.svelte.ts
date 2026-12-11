// Infobulle maison des noms tronqués du panneau latéral (décisions du 27/11, § 1).
// Affichée seulement si le nom est réellement tronqué (`scrollWidth > clientWidth`),
// après TIP_DELAY ms de survol, à droite de l'élément survolé (peut déborder du
// panneau) ; masquée au clic, au défilement et pendant un glisser.
//
// Balisage (délégation : un seul écouteur sur le panneau) :
// - `data-tip-host` : élément survolé (bouton du nom) ;
// - `data-trunc` : le texte, descendant de l'hôte, qui peut être tronqué ;
// - `data-tip-anchor` (facultatif, ancêtre de l'hôte) : rectangle d'ancrage
//   (la ligne entière de l'arbre, pour ne pas masquer « ⋯ »), sinon l'hôte.

export const TIP_DELAY = 400;
export const TIP_GAP = 8; // px entre l'ancre et la bulle
export const TIP_MARGIN = 8; // px minimum au bord de la fenêtre
/** Bulle affichée : intervalle de vérification que l'hôte est toujours dans le DOM. */
export const TIP_WATCH_MS = 200;

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Le texte déborde de sa boîte (points de suspension affichés). */
export function isTruncated(el: { scrollWidth: number; clientWidth: number }): boolean {
  return el.scrollWidth > el.clientWidth;
}

/**
 * Position (coin haut gauche, `position: fixed`) de la bulle : à droite de
 * l'ancre, centrée verticalement ; si elle ne tient pas à droite, sous l'ancre,
 * calée sur son bord gauche. Toujours dans la fenêtre.
 */
export function placeTip(anchor: Rect, tip: { width: number; height: number }, view: { width: number; height: number }): { x: number; y: number; side: "right" | "below" } {
  const clampY = (y: number) => Math.max(TIP_MARGIN, Math.min(y, view.height - TIP_MARGIN - tip.height));
  const clampX = (x: number) => Math.max(TIP_MARGIN, Math.min(x, view.width - TIP_MARGIN - tip.width));
  const right = anchor.right + TIP_GAP;
  if (right + tip.width <= view.width - TIP_MARGIN) {
    return { x: right, y: clampY((anchor.top + anchor.bottom - tip.height) / 2), side: "right" };
  }
  return { x: clampX(anchor.left), y: clampY(anchor.bottom + 4), side: "below" };
}

export interface TipState {
  text: string;
  anchor: Rect;
}

/** Infobulles vivantes (une par barre latérale montée), pour `dismissTips`. */
const live = new Set<TruncTip>();

/** Masque toute infobulle affichée ou en attente (ouverture d'un panneau flottant). */
export function dismissTips() {
  for (const t of live) t.dismiss();
}

export class TruncTip {
  tip = $state<TipState | null>(null);
  /** Hôte survolé (même masquée au clic : pas de réaffichage avant d'en sortir). */
  private host: Element | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private watch: ReturnType<typeof setInterval> | null = null;

  /**
   * `blocked()` : un glisser (arbre, redimensionnement) est en cours. Touche
   * (Ctrl N, F2, Ctrl K…) ou perte du focus de la fenêtre (Alt Tab) : masquée.
   */
  constructor(private readonly blocked: () => boolean = () => false) {
    if (typeof window !== "undefined") {
      window.addEventListener("keydown", this.dismiss, true);
      window.addEventListener("blur", this.dismiss);
    }
    live.add(this);
  }

  /** `pointerover` (délégué) sur le panneau. */
  over = (e: PointerEvent) => {
    if (e.pointerType === "touch") return;
    const host = e.target instanceof Element ? e.target.closest("[data-tip-host]") : null;
    if (host === this.host) return;
    this.hide();
    this.host = host;
    if (!host || this.blocked()) return;
    this.timer = setTimeout(() => this.show(host), TIP_DELAY);
  };

  /** Le pointeur quitte le panneau. */
  leave = () => {
    this.hide();
    this.host = null;
  };

  /** Clic, défilement, début de glisser : masquée jusqu'au survol d'un autre nom. */
  dismiss = () => {
    this.hide();
  };

  private show(host: Element) {
    this.timer = null;
    if (this.blocked() || !host.isConnected || host !== this.host) return;
    const el = host.matches("[data-trunc]") ? host : host.querySelector("[data-trunc]");
    if (!el || !isTruncated(el)) return;
    const text = (el.textContent ?? "").trim();
    if (!text) return;
    const a = (host.closest("[data-tip-anchor]") ?? host).getBoundingClientRect();
    this.tip = { text, anchor: { left: a.left, top: a.top, right: a.right, bottom: a.bottom } };
    // Hôte retiré du DOM (renommage, relecture de l'arbre…) : aucun `pointerleave` ne suivra.
    this.watch = setInterval(() => {
      if (!host.isConnected) this.leave();
    }, TIP_WATCH_MS);
  }

  private hide() {
    if (this.timer) clearTimeout(this.timer);
    if (this.watch) clearInterval(this.watch);
    this.timer = null;
    this.watch = null;
    this.tip = null;
  }

  destroy() {
    this.hide();
    this.host = null;
    live.delete(this);
    if (typeof window !== "undefined") {
      window.removeEventListener("keydown", this.dismiss, true);
      window.removeEventListener("blur", this.dismiss);
    }
  }
}
