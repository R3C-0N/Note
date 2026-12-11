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
//
// Vue scindée (lot 7, décisions du 27/11, § 6) : « déposer dans l'arbre range ;
// déposer sur une barre d'onglets ou une zone ouvre », sans touche de
// modification. Quand le pointeur quitte l'arbre (aucune ligne visée, hors du
// panneau latéral) et survole une zone, la cible est calculée par
// `splitTarget.ts` (barre à tel index, bord : nouvelle colonne, centre) : plan
// `open`, aperçu dans `app.dropPreview` (fantôme de EditorGroup, écartement des
// onglets de TabBar) ; au relâché, `app.openPageAt`. Refus (curseur de refus) :
// pièce jointe, 8 zones, place insuffisante. Revenir sur l'arbre redevient un
// rangement.
// « Hors de l'arbre » n'est décidé que sur un déplacement du pointeur
// (`outside`) : le panneau latéral qui se replie sous un pointeur immobile
// (inerte, transparent : `elementFromPoint` le traverse) ne fait jamais
// apparaître un plan « ouvrir ». Pendant son repli, ou dans son emprise, le
// plan reste `noop`. Le défilement de la rangée de zones (molette) recalcule la
// cible ; pas de défilement automatique près de ses bords (contrairement au
// glisser d'onglet, `tabDrag.svelte.ts`) : jugé inutile pour l'instant.
import { app, type DropPreview, type DropTarget as OpenTarget } from "./app.svelte";
import { type DropSlot, type DropTarget, type WsDropPlan, planDrop, planTargetOnly, zoneOf } from "./dnd";
import { swallowClick } from "./clickTrap";
import { hasFiles } from "./dropGuard";
import { splitTarget } from "./splitTarget";
import { byId, measureZones, samePreview, tabStep, zoneRow } from "./zoneMeasure";

/** Indication affichée sur la ligne visée (`data-drop`) ; `id: null` = zone « fin de racine ». */
export interface DropHint {
  id: string | null;
  zone: "before" | "after" | "inside" | "refuse";
}

/**
 * Plan du glisser : rangement dans l'arbre (`dnd.ts`), ouverture dans une zone
 * (`open`), ou ouverture refusée hors de l'arbre (`refuse-open` : pièce jointe,
 * 8 zones, place insuffisante).
 */
export type TreePlan =
  | WsDropPlan
  | { kind: "open"; target: OpenTarget; W: string }
  | { kind: "refuse-open"; reason: "attachment" | "self" | "narrow" | "max"; W: string };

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

export class TreeDrag {
  /** Page en cours de glisser (seuil franchi), sinon `null`. */
  dragId = $state<string | null>(null);
  hint = $state<DropHint | null>(null);
  ghost = $state<Ghost | null>(null);
  /** Des fichiers de l'Explorateur survolent l'arbre. */
  externalActive = $state(false);

  private start: { id: string; x: number; y: number; pointerId: number; W: string } | null = null;
  private plan: TreePlan = { kind: "noop", W: "" };
  /** `app.dropPreview` a été réglé par ce glisser (à effacer en fin de glisser). */
  private previewing = false;
  /** Au dernier déplacement, le pointeur était hors du panneau latéral (voir `pointerOutside`). */
  private outside = false;
  /** Rangée des zones écoutée (`scroll`) pendant un glisser hors de l'arbre. */
  private rowEl: HTMLElement | null = null;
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

  /** Plan courant (lecture : tests, diagnostic). */
  get currentPlan(): TreePlan {
    return this.plan;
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
    this.outside = this.pointerOutside(e.clientX, e.clientY);
    this.track();
    this.autoScroll();
  };

  private onUp = (e: PointerEvent) => {
    if (this.foreign(e)) return;
    if (!this.active) return this.cleanup();
    const plan = this.plan;
    const id = this.dragId;
    const stale = !this.start || app.W !== this.start.W;
    swallowClick(false);
    this.cleanup();
    if (stale) return;
    if (plan.kind === "reorder" || plan.kind === "move") void app.applyDrop(plan);
    else if (plan.kind === "open" && id) app.openPageAt(id, plan.target);
  };

  /** `pointercancel` (pointeur perdu : aucun `click` ne suivra), `blur`, bascule de workspace. */
  private onCancel = (e?: Event) => {
    if (e instanceof PointerEvent && this.foreign(e)) return;
    if (this.active) swallowClick(e?.type !== "pointercancel");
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
    swallowClick(true);
    this.cleanup();
  };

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
    // Hors de l'arbre, au-dessus d'une zone : ouvrir (barre, bord, centre).
    if (!target && dragId && this.outside && this.trackOpen(dragId, x, y, W)) return;
    this.setPreview(null);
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

  /**
   * Page tenue hors de l'arbre : cible dans les zones (`splitTarget`, aucune
   * zone source), plan `open` ou `refuse-open`, aperçu. `false` si le pointeur
   * est hors des zones (le glisser reste un rangement sans cible).
   */
  private trackOpen(dragId: string, x: number, y: number, W: string): boolean {
    const m = measureZones();
    const t = m ? splitTarget({ x, y, zones: m.zones, source: -1, sourceCount: Infinity, rowWidth: app.rowRoom(), view: m.view }) : null;
    if (!m || !t) return false;
    this.listenRow();
    this.hint = null;
    this.armExpand(null);
    const target = byId(t, m.ids);
    if (app.isAttachment(dragId)) {
      this.plan = { kind: "refuse-open", reason: "attachment", W };
      this.setPreview(null);
    } else if (t.kind === "refuse" || target.kind === "refuse") {
      this.plan = { kind: "refuse-open", reason: t.kind === "refuse" ? t.reason : "max", W };
      this.setPreview({ tabId: null, width: 0, target });
    } else {
      this.plan = { kind: "open", target, W };
      this.setPreview({ tabId: null, width: target.kind === "bar" ? tabStep(target.groupId) : 0, target });
    }
    document.documentElement.classList.toggle("drag-refuse", this.plan.kind === "refuse-open");
    return true;
  }

  /**
   * Le point (x, y) est hors du panneau latéral : ni sur lui, ni dans son
   * emprise, et le panneau n'est pas en train de se replier (`.navlayer.leave`,
   * `inert`), où `elementFromPoint` le traverse et vise la zone en dessous.
   */
  private pointerOutside(x: number, y: number): boolean {
    if (document.elementFromPoint(x, y)?.closest("[data-testid='sidebar']")) return false;
    const side = document.querySelector<HTMLElement>("[data-testid='sidebar']");
    if (!side) return true;
    if (side.closest(".navlayer.leave, [inert]")) return false;
    const r = side.getBoundingClientRect();
    return !(r.width > 0 && r.height > 0 && x >= r.left && x < r.right && y >= r.top && y < r.bottom);
  }

  /** Rangée des zones défilée (molette) pendant un glisser hors de l'arbre : nouvelle cible. */
  private onRowScroll = () => {
    if (this.active) this.track();
  };

  private listenRow() {
    if (this.rowEl) return;
    this.rowEl = zoneRow();
    this.rowEl?.addEventListener("scroll", this.onRowScroll, { passive: true });
  }

  /** Règle `app.dropPreview` (seulement s'il change ; jamais effacé s'il ne vient pas de ce glisser). */
  private setPreview(next: DropPreview | null) {
    if (!next && !this.previewing) return;
    this.previewing = next !== null;
    if (!samePreview(app.dropPreview, next)) app.dropPreview = next;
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
    this.setPreview(null);
    this.outside = false;
    this.rowEl?.removeEventListener("scroll", this.onRowScroll);
    this.rowEl = null;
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
