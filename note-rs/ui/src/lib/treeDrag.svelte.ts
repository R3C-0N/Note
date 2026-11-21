// Contrôleur du glisser-déposer dans l'arbre (runes Svelte 5). Événements
// pointeur (pas le DnD HTML5 : Échap et E2E maîtrisés) ; les règles sont dans
// `dnd.ts`, l'exécution dans `app.applyDrop`.
//
// Dépôt de fichiers depuis l'Explorateur (DnD HTML5, l'OS gère Échap) :
// `externalOver` / `externalLeave` / `externalDrop`, appelés par la zone
// `[data-file-drop="tree"]` sur `dragover` / `dragleave` / `drop`. Mêmes
// indications, même dépliage au survol et même défilement automatique que le
// glisser interne ; cible calculée en mode « cible seule » (`planTargetOnly`).
// `externalDrop` renvoie l'emplacement visé ; l'appel du backend est à l'appelant.
import { app } from "./app.svelte";
import { type DropSlot, type DropTarget, type WsDropPlan, planDrop, planTargetOnly, zoneOf } from "./dnd";
import { hasFiles } from "./dropGuard";

/** Indication affichée sur la ligne visée (`data-drop`) ; `id: null` = zone « fin de racine ». */
export interface DropHint {
  id: string | null;
  zone: "before" | "after" | "inside" | "refuse";
}

/** Emplacement visé par un dépôt de fichiers, lié au workspace du survol. */
export type ExternalDropTarget = DropSlot & { W: string };

/** Pilule qui suit le pointeur. */
export interface Ghost {
  x: number;
  y: number;
  title: string;
  icon: string;
  isFolder: boolean;
}

const THRESHOLD = 4; // px avant de considérer que c'est un glisser (sinon : clic)
const EXPAND_DELAY = 400; // ms de survol « dedans » d'un dossier replié avant de le déplier
const EDGE = 24; // px du bord de `.scroll` où l'arbre défile tout seul
const SCROLL_STEP = 8; // px par image
const UNFOLD_MS = 280; // durée du dépliage animé (.kids : .26s) avant de remesurer la cible
const CLICK_TRAP_MS = 300; // après le relâché : délai de secours du piège à `click`

export class TreeDrag {
  /** Page en cours de glisser (seuil franchi), sinon `null`. */
  dragId = $state<string | null>(null);
  hint = $state<DropHint | null>(null);
  ghost = $state<Ghost | null>(null);
  /** Des fichiers de l'Explorateur survolent l'arbre. */
  externalActive = $state(false);

  private start: { id: string; x: number; y: number; pointerId: number; W: string } | null = null;
  private plan: WsDropPlan = { kind: "noop", W: "" };
  private last = { x: 0, y: 0 };
  private expandTimer: ReturnType<typeof setTimeout> | null = null;
  private expandFor: string | null = null;
  private raf = 0;
  private unfoldTimer: ReturnType<typeof setTimeout> | null = null;
  /** Workspace au début du survol externe, et emplacement visé (`null` : aucune cible). */
  private extW: string | null = null;
  private extSlot: DropSlot | null = null;

  constructor(private readonly scrollEl: () => HTMLElement | null) {}

  get active(): boolean {
    return this.dragId !== null;
  }

  /** Glisser interne ou survol de fichiers en cours : le pointeur pilote indication, dépliage et défilement. */
  private get tracking(): boolean {
    return this.active || this.externalActive;
  }

  /** Indication pour la ligne `id` (`undefined` : rien). */
  hintFor(id: string | null): DropHint["zone"] | undefined {
    return this.hint && this.hint.id === id ? this.hint.zone : undefined;
  }

  /** `pointerdown` sur une ligne de l'arbre. */
  down(e: PointerEvent, id: string) {
    if (e.button !== 0 || e.ctrlKey || e.shiftKey || e.altKey) return;
    if ((e.target as Element | null)?.closest(".emobtn, .more")) return;
    // Un déplacement est encore en cours d'envoi (flush, commande, relecture) : pas de second glisser.
    if (app.dropping || !app.W) return;
    this.reset();
    this.start = { id, x: e.clientX, y: e.clientY, pointerId: e.pointerId, W: app.W };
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

  private onMove = (e: PointerEvent) => {
    if (!this.start || this.foreign(e)) return;
    if (app.W !== this.start.W) return this.onCancel();
    this.last = { x: e.clientX, y: e.clientY };
    if (!this.active) {
      if (Math.hypot(e.clientX - this.start.x, e.clientY - this.start.y) < THRESHOLD) return;
      const m = app.index.get(this.start.id);
      if (!m) return this.cleanup();
      this.dragId = m.id;
      document.documentElement.classList.add("dragging");
      window.getSelection()?.removeAllRanges();
      this.ghost = { x: e.clientX, y: e.clientY, title: m.title, icon: m.icon, isFolder: m.isFolder };
    }
    e.preventDefault();
    if (this.ghost) this.ghost = { ...this.ghost, x: e.clientX, y: e.clientY };
    this.track();
    this.autoScroll();
  };

  private onUp = (e: PointerEvent) => {
    if (this.foreign(e)) return;
    if (!this.active) return this.cleanup();
    const plan = this.plan;
    const stale = !this.start || app.W !== this.start.W;
    this.swallowClick(false);
    this.cleanup();
    if (!stale && (plan.kind === "reorder" || plan.kind === "move")) void app.applyDrop(plan);
  };

  /** `pointercancel` (pointeur perdu : aucun `click` ne suivra), `blur`, bascule de workspace. */
  private onCancel = (e?: Event) => {
    if (e instanceof PointerEvent && this.foreign(e)) return;
    if (this.active) this.swallowClick(e?.type !== "pointercancel");
    this.cleanup();
  };

  /** Le workspace actif a changé : un glisser en cours (plan calculé sur l'ancien arbre) est annulé. */
  workspaceChanged(W: string | null) {
    if (this.start && this.start.W !== W) this.onCancel();
    if (this.externalActive && this.extW !== W) this.cleanup();
  }

  // ------------------------------------------------------------ fichiers externes

  /**
   * `dragover` de fichiers sur l'arbre (`files` est vide à ce stade : décision
   * sur `types`). Met à jour l'indication, arme le dépliage, fait défiler.
   * `dropEffect` est réglé par la garde (`dropGuard.ts`). Ignoré pendant un
   * glisser interne (appui en cours) ou sans workspace.
   */
  externalOver(e: DragEvent) {
    if (!hasFiles(e.dataTransfer) || this.start || this.active || !app.W) return;
    if (this.externalActive && this.extW !== app.W) return this.cleanup();
    if (!this.externalActive) {
      this.externalActive = true;
      this.extW = app.W;
    }
    this.last = { x: e.clientX, y: e.clientY };
    this.track();
    this.autoScroll();
  }

  /**
   * `dragleave` sur la zone de l'arbre : fin du survol seulement si le pointeur
   * quitte vraiment la zone : `relatedTarget` hors de `currentTarget` ; ou
   * `relatedTarget` `null` (sortie de la fenêtre, Échap dans l'Explorateur,
   * mais aussi passage d'un enfant à l'autre dans WebView2 pour un glisser venu
   * de l'OS) avec un pointeur hors du rectangle de la zone.
   */
  externalLeave(e: DragEvent) {
    if (!this.externalActive) return;
    const zone = e.currentTarget instanceof Node ? e.currentTarget : null;
    const to = e.relatedTarget instanceof Node ? e.relatedTarget : null;
    if (zone && to && zone.contains(to)) return;
    if (zone instanceof Element && !to) {
      const r = zone.getBoundingClientRect();
      if (e.clientX >= r.left && e.clientX < r.right && e.clientY >= r.top && e.clientY < r.bottom) return;
    }
    this.cleanup();
  }

  /**
   * `drop` de fichiers sur l'arbre : emplacement visé (parent + index, mode
   * « cible seule ») et workspace, ou `null` (aucune cible, workspace changé,
   * pas de fichiers). Nettoie l'état du survol. N'appelle aucun backend.
   */
  externalDrop(e: DragEvent): ExternalDropTarget | null {
    if (!hasFiles(e.dataTransfer) || this.start || this.active || !app.W) {
      if (this.externalActive) this.cleanup();
      return null;
    }
    const W = this.extW ?? app.W;
    if (W !== app.W) {
      this.cleanup();
      return null;
    }
    this.externalActive = true;
    this.extW = W;
    this.last = { x: e.clientX, y: e.clientY };
    this.track();
    const slot = this.extSlot;
    this.cleanup();
    return slot ? { ...slot, W } : null;
  }

  private onKey = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !this.active) return;
    // Seulement pendant un glisser : ContextMenu, Dialogs et PagePane écoutent aussi Échap.
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    this.swallowClick(true);
    this.cleanup();
  };

  /**
   * Le `click` qui suit un glisser (relâché, Échap, perte du focus) ne doit ni
   * ouvrir ni replier la ligne de départ. `buttonDown` : le bouton est encore
   * enfoncé (Échap, `blur`), le piège attend le prochain `pointerup` puis le
   * `click` qui le suit. Retiré au premier `click`, au prochain `pointerdown`
   * (nouvel appui : son clic est légitime) ou CLICK_TRAP_MS après le relâché
   * (aucun clic ne suit : relâché hors de la ligne de départ).
   */
  private swallowClick(buttonDown: boolean) {
    let t: ReturnType<typeof setTimeout> | undefined;
    const stop = (ev: Event) => {
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation();
      done();
    };
    const released = () => {
      window.removeEventListener("pointerup", released, true);
      clearTimeout(t);
      t = setTimeout(done, CLICK_TRAP_MS);
    };
    const done = () => {
      window.removeEventListener("click", stop, true);
      window.removeEventListener("pointerup", released, true);
      window.removeEventListener("pointerdown", done, true);
      clearTimeout(t);
    };
    window.addEventListener("click", stop, true);
    window.addEventListener("pointerdown", done, true);
    if (buttonDown) window.addEventListener("pointerup", released, true);
    else released();
  }

  /** Recalcule la cible sous le pointeur, l'indication et le plan (ou l'emplacement d'un dépôt externe). */
  private track() {
    const dragId = this.dragId;
    if (!dragId && !this.externalActive) return;
    const { x, y } = this.last;
    const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-id], [data-drop-end]");
    let target: DropTarget | null = null;
    if (el && el.dataset.dropEnd !== undefined) target = { id: null, zone: "end" };
    else if (el?.dataset.id) {
      const n = app.index.get(el.dataset.id);
      if (n) {
        const r = el.getBoundingClientRect();
        target = { id: n.id, zone: zoneOf(n.isFolder, r.height ? (y - r.top) / r.height : 0.5) };
      }
    }
    const W = this.start?.W ?? "";
    if (!target) {
      this.plan = { kind: "noop", W };
      this.extSlot = null;
      this.hint = null;
      document.documentElement.classList.remove("drag-refuse");
      this.armExpand(null);
      return;
    }
    if (!dragId) {
      // Fichiers externes : aucun refus possible (rien n'est glissé depuis l'arbre).
      this.extSlot = planTargetOnly({ tree: app.tree, index: app.index, target, isExpanded: (id) => app.expanded.includes(id) });
      const zone = target.zone === "end" ? "after" : target.zone;
      if (!this.extSlot) this.hint = null;
      else if (this.hint?.id !== target.id || this.hint?.zone !== zone) this.hint = { id: target.id, zone };
      const folder = this.extSlot && target.id !== null && target.zone === "inside" && !app.expanded.includes(target.id) ? target.id : null;
      this.armExpand(folder);
      return;
    }
    this.plan = { ...planDrop({ tree: app.tree, index: app.index, dragId, target, isExpanded: (id) => app.expanded.includes(id) }), W };
    const zone = this.plan.kind === "refuse" ? "refuse" : target.zone === "end" ? "after" : target.zone;
    if (this.hint?.id !== target.id || this.hint?.zone !== zone) this.hint = { id: target.id, zone };
    document.documentElement.classList.toggle("drag-refuse", this.plan.kind === "refuse");
    // Dossier replié survolé « dedans » : déplié après un instant.
    const folder = target.id !== null && target.zone === "inside" && this.plan.kind !== "refuse" && !app.expanded.includes(target.id) ? target.id : null;
    this.armExpand(folder);
  }

  private armExpand(id: string | null) {
    if (id === this.expandFor) return;
    if (this.expandTimer) clearTimeout(this.expandTimer);
    this.expandTimer = null;
    this.expandFor = id;
    if (id === null) return;
    this.expandTimer = setTimeout(() => {
      this.expandTimer = null;
      if (this.tracking && this.expandFor === id) {
        app.expandFolder(id);
        this.expandFor = null;
        // Les lignes bougent sous le pointeur : nouvelle mesure une fois le DOM à jour,
        // puis à la fin du dépliage animé (le pointeur immobile n'émet pas de pointermove).
        requestAnimationFrame(() => this.track());
        if (this.unfoldTimer) clearTimeout(this.unfoldTimer);
        this.unfoldTimer = setTimeout(() => {
          this.unfoldTimer = null;
          this.track();
        }, UNFOLD_MS);
      }
    }, EXPAND_DELAY);
  }

  /** Près du bord haut ou bas de `.scroll` : défilement continu tant que le pointeur y reste. */
  private autoScroll() {
    if (this.raf) return;
    const tick = () => {
      this.raf = 0;
      const sc = this.scrollEl();
      if (!this.tracking || !sc) return;
      const r = sc.getBoundingClientRect();
      const { x, y } = this.last;
      if (x < r.left || x > r.right) return;
      let dy = 0;
      if (y < r.top + EDGE && y >= r.top - EDGE) dy = -SCROLL_STEP;
      else if (y > r.bottom - EDGE && y <= r.bottom + EDGE) dy = SCROLL_STEP;
      if (!dy) return;
      const before = sc.scrollTop;
      sc.scrollTop += dy;
      if (sc.scrollTop === before) return; // déjà en butée
      this.track();
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  private reset() {
    if (this.start || this.active || this.externalActive) this.cleanup();
  }

  private cleanup() {
    window.removeEventListener("pointermove", this.onMove, true);
    window.removeEventListener("pointerup", this.onUp, true);
    window.removeEventListener("pointercancel", this.onCancel, true);
    window.removeEventListener("keydown", this.onKey, true);
    window.removeEventListener("blur", this.onCancel);
    if (this.expandTimer) clearTimeout(this.expandTimer);
    if (this.raf) cancelAnimationFrame(this.raf);
    if (this.unfoldTimer) clearTimeout(this.unfoldTimer);
    this.unfoldTimer = null;
    this.expandTimer = null;
    this.expandFor = null;
    this.raf = 0;
    this.start = null;
    this.plan = { kind: "noop", W: "" };
    this.dragId = null;
    this.hint = null;
    this.ghost = null;
    this.externalActive = false;
    this.extW = null;
    this.extSlot = null;
    document.documentElement.classList.remove("dragging", "drag-refuse");
  }

  /** À appeler quand la barre latérale disparaît. */
  destroy() {
    this.cleanup();
  }
}
