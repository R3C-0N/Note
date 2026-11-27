// Contrôleur du réordonnancement des onglets par glisser (runes Svelte 5).
// Événements pointeur, comme l'arbre (treeDrag.svelte.ts) : seuil avant de
// glisser, Échap, perte du focus, pointeur étranger, piège à `click`. La
// géométrie est dans `tabSlots.ts`, le rendu (décalages, pose) dans TabBar.
//
// Pendant le glisser, l'onglet tenu suit le pointeur (`dx`) et les onglets
// qu'il croise s'écartent d'un pas pour lui faire la place (`shift(i)`). Au
// relâché, `host.drop` reçoit l'onglet et sa position finale ; à l'annulation
// (Échap, perte du focus), tout revient en place (`returning`).
import { swallowClick } from "./clickTrap";
import { type Slot, clampDx, gapOf, shiftOf, targetIndex } from "./tabSlots";

const THRESHOLD = 4; // px avant de considérer que c'est un glisser (sinon : clic)
const EDGE = 24; // px du bord de la barre où elle défile toute seule
const SCROLL_STEP = 8; // px par image
/** Durée du retour en place après une annulation (transition des onglets : 180 ms) + marge. */
export const RETURN_MS = 200;

export interface TabDragHost {
  /** Barre qui défile (repère des positions : son contenu). */
  bar(): HTMLElement | null;
  /** Onglets réels (sans les fantômes de fermeture), dans l'ordre de la barre. */
  tabEls(): HTMLElement[];
  /** Identifiants des onglets, dans l'ordre (pour détecter un changement pendant le glisser). */
  ids(): readonly string[];
  /** Fin du glisser : onglet `id` à poser à l'index `to` ; `left` : sa position visuelle (contenu de la barre). */
  drop(id: string, to: number, left: number): void;
}

export class TabDrag {
  /** Onglet en cours de glisser (seuil franchi), sinon `null`. */
  dragId = $state<string | null>(null);
  /** Index de départ de l'onglet tenu (pendant le glisser et le retour). */
  from = $state(-1);
  /** Position visée (index dans la liste finale). */
  to = $state(-1);
  /** Décalage horizontal de l'onglet tenu par rapport à sa place. */
  dx = $state(0);
  /** Retour en place animé après une annulation. */
  returning = $state(false);

  private step = 0;
  private slots: Slot[] = [];
  private ids: string = "";
  private start: { id: string; index: number; x: number; y: number; pointerId: number; scroll: number } | null = null;
  private lastX = 0;
  private raf = 0;
  /** Barre écoutée (`scroll`) pendant le glisser. */
  private scrollEl: HTMLElement | null = null;
  private returnTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly host: TabDragHost) {}

  get active(): boolean {
    return this.dragId !== null;
  }

  /** Décalage à appliquer à l'onglet d'index `i` (0 hors glisser). */
  shift(i: number): number {
    if (this.from < 0) return 0;
    if (i === this.from) return this.dx;
    return shiftOf(i, this.from, this.to, this.step);
  }

  /** `pointerdown` sur l'onglet `id` (hors bouton de fermeture : à l'appelant de filtrer). */
  down(e: PointerEvent, id: string) {
    // Un appui est déjà suivi (second doigt, stylet) : il garde la main.
    if (this.start) return;
    if (e.button !== 0 || e.ctrlKey || e.shiftKey || e.altKey || e.metaKey) return;
    const ids = this.host.ids();
    const index = ids.indexOf(id);
    if (index < 0 || ids.length < 2) return;
    this.cleanup();
    this.finishReturn();
    this.start = { id, index, x: e.clientX, y: e.clientY, pointerId: e.pointerId, scroll: this.host.bar()?.scrollLeft ?? 0 };
    this.ids = ids.join("\n");
    this.lastX = e.clientX;
    window.addEventListener("pointermove", this.onMove, true);
    window.addEventListener("pointerup", this.onUp, true);
    window.addEventListener("pointercancel", this.onCancel, true);
    window.addEventListener("keydown", this.onKey, true);
    window.addEventListener("blur", this.onCancel);
  }

  /** Événement d'un autre pointeur (second doigt, stylet…) que celui de l'appui : ignoré. */
  private foreign(e: PointerEvent): boolean {
    return !!this.start && e.pointerId !== this.start.pointerId;
  }

  /** Les onglets ont changé depuis l'appui (fermeture, page supprimée, bascule d'espace). */
  private stale(): boolean {
    return this.host.ids().join("\n") !== this.ids;
  }

  private onMove = (e: PointerEvent) => {
    if (!this.start || this.foreign(e)) return;
    if (this.stale()) return this.onCancel();
    this.lastX = e.clientX;
    if (!this.active) {
      if (Math.hypot(e.clientX - this.start.x, e.clientY - this.start.y) < THRESHOLD) return;
      if (!this.measure()) return this.cleanup();
      this.from = this.start.index;
      this.to = this.start.index;
      this.dragId = this.start.id;
      document.documentElement.classList.add("dragging");
      window.getSelection()?.removeAllRanges();
      // Défilement de la barre (molette, défilement automatique) : nouvelle cible.
      this.scrollEl = this.host.bar();
      this.scrollEl?.addEventListener("scroll", this.onScroll, { passive: true });
    }
    e.preventDefault();
    this.track();
    this.autoScroll();
  };

  /**
   * Mesure les emplacements des onglets (positions de mise en page : les
   * décalages `transform` du glisser n'y entrent pas). Refaite à chaque
   * recalcul plutôt qu'une fois au seuil : un onglet fermé qui se replie
   * (fantôme), un onglet ouvert qui s'élargit (tabIn) ou un titre qui change
   * déplacent les autres pendant le glisser ; quelques onglets, coût négligeable.
   * `false` si les onglets affichés ne correspondent plus à la liste.
   */
  private measure(): boolean {
    if (!this.start) return false;
    const els = this.host.tabEls();
    if (els.length !== this.host.ids().length) return false;
    this.slots = els.map((el) => ({ left: el.offsetLeft, width: el.offsetWidth }));
    this.step = (this.slots[this.start.index]?.width ?? 0) + gapOf(this.slots);
    return true;
  }

  private onScroll = () => this.track();

  /** Recalcule le décalage de l'onglet tenu et la position visée. */
  private track() {
    if (!this.start || !this.active) return;
    if (!this.measure()) return;
    const scroll = this.host.bar()?.scrollLeft ?? this.start.scroll;
    const raw = this.lastX - this.start.x + (scroll - this.start.scroll);
    this.dx = clampDx(this.slots, this.from, raw);
    this.to = targetIndex(this.slots, this.from, this.dx);
  }

  private onUp = (e: PointerEvent) => {
    if (this.foreign(e)) return;
    if (!this.active || !this.start) return this.cleanup();
    if (this.stale()) {
      // Bouton relâché : le piège n'attend que le `click` de ce relâché.
      swallowClick(false);
      return this.cleanup(true);
    }
    const id = this.start.id;
    const to = this.to;
    const left = (this.slots[this.from]?.left ?? 0) + this.dx;
    swallowClick(false);
    this.cleanup();
    this.host.drop(id, to, left);
  };

  /** `pointercancel` (aucun `click` ne suivra), `blur`, onglets changés : retour en place. */
  private onCancel = (e?: Event) => {
    if (e instanceof PointerEvent && this.foreign(e)) return;
    const was = this.active;
    if (was) swallowClick(e?.type !== "pointercancel");
    this.cleanup(was);
  };

  private onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !this.active) return;
    // Seulement pendant un glisser : PagePane, Dialogs et les menus écoutent aussi Échap.
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    swallowClick(true);
    this.cleanup(true);
  };

  /** Près du bord gauche ou droit de la barre : défilement continu tant que le pointeur y reste. */
  private autoScroll() {
    if (this.raf) return;
    const tick = () => {
      this.raf = 0;
      const bar = this.host.bar();
      if (!this.active || !bar) return;
      const r = bar.getBoundingClientRect();
      const x = this.lastX;
      let d = 0;
      if (x < r.left + EDGE) d = -SCROLL_STEP;
      else if (x > r.right - EDGE) d = SCROLL_STEP;
      if (!d) return;
      const before = bar.scrollLeft;
      bar.scrollLeft += d;
      if (bar.scrollLeft === before) return; // déjà en butée
      this.track();
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  private finishReturn() {
    if (this.returnTimer) clearTimeout(this.returnTimer);
    this.returnTimer = null;
    if (this.returning) {
      this.returning = false;
      this.from = -1;
      this.to = -1;
    }
  }

  /** Fin du glisser ; `animateBack` : les onglets reviennent en place (annulation) au lieu d'être posés. */
  private cleanup(animateBack = false) {
    window.removeEventListener("pointermove", this.onMove, true);
    window.removeEventListener("pointerup", this.onUp, true);
    window.removeEventListener("pointercancel", this.onCancel, true);
    window.removeEventListener("keydown", this.onKey, true);
    window.removeEventListener("blur", this.onCancel);
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.scrollEl?.removeEventListener("scroll", this.onScroll);
    this.scrollEl = null;
    this.start = null;
    this.dragId = null;
    this.dx = 0;
    if (animateBack && this.from >= 0) {
      // Même onglet tenu, cible = sa place : décalages à 0, avec transition.
      this.to = this.from;
      this.returning = true;
      if (this.returnTimer) clearTimeout(this.returnTimer);
      this.returnTimer = setTimeout(() => this.finishReturn(), RETURN_MS);
    } else {
      this.from = -1;
      this.to = -1;
    }
    document.documentElement.classList.remove("dragging");
  }

  /** À appeler quand la barre disparaît. */
  destroy() {
    this.cleanup();
    this.finishReturn();
  }
}
