// Moteur partagé de toutes les orbes WebGL de l'app (bouton d'onglet, pilule, panneau…).
// Un seul contexte WebGL (engine.ts, chargé à la demande) ; chaque OrbGl n'est qu'un
// canvas 2D qui reçoit une copie de l'image (drawImage). Les instances dans le même état
// partagent un seul rendu (fait à la plus grande taille visible, réduit pour les autres) ;
// des états différents sont rendus l'un après l'autre dans le même contexte.
//
// Toute orbe visible reste animée : pleine cadence en listen/search/write et pendant une
// transition, « respiration lente » au repos (idle, done posé, error) à ~20 i/s et
// mouvement ralenti (sim.ts). Aucun rendu hors écran (IntersectionObserver côté OrbGl)
// ni onglet caché. Mouvement réduit : jamais de boucle, une image par changement. Perte de contexte ou moteur
// indisponible ⇒ toutes les instances passent en CSS (`fail`), pour toute la session.
// Ce module n'importe pas three (seulement engine.ts, dynamiquement).

import type { OrbTheme } from "./palette";
import type { OrbBackend } from "./engine";
import { isActive, newSim, settled, stepSim, type OrbSim, type OrbState } from "./sim";

/** Intervalle entre deux images d'un état au repos (ms) : ~20 i/s. */
export const REST_FRAME_MS = 50;

/** Taille (px CSS) jusqu'à laquelle une orbe est « mini » : pas de bloom. */
export const MINI_MAX = 32;

export interface OrbClient {
  state: OrbState;
  /** Taille affichée en px CSS. */
  size: number;
  /** Dans la fenêtre (IntersectionObserver). */
  visible: boolean;
  /** Copie l'image rendue (carré de `px` pixels) dans le canvas de l'instance. */
  blit(src: CanvasImageSource, px: number): void;
  /** Première image copiée : l'orbe CSS peut être masquée. */
  ready(): void;
  /** WebGL indisponible ou perdu : revenir au CSS. */
  fail(e: unknown): void;
}

export type BackendFactory = (onLost: (e: unknown) => void, theme: OrbTheme) => Promise<OrbBackend>;

export type HubDeps = {
  loadBackend: BackendFactory;
  raf: (cb: (t: number) => void) => number;
  caf: (id: number) => void;
  now: () => number;
  dpr: () => number;
  reduced: () => boolean;
  theme: () => OrbTheme;
  /** Document observé (visibilité, thème, mouvement) ; null hors navigateur. */
  doc: Document | null;
  /** Délai avant de libérer le contexte quand il n'y a plus aucune orbe (ms). */
  releaseMs?: number;
};

/** Taille de rendu : multiple de 32 px, entre 64 et 512 (sur-échantillonnage des petites). */
export function renderPx(cssPx: number, dpr: number): number {
  const px = Math.ceil((cssPx * Math.max(1, dpr)) / 32) * 32;
  return Math.min(512, Math.max(64, px));
}

type Entry = { dirty: boolean; readied: boolean };

export class OrbHub {
  private clients = new Map<OrbClient, Entry>();
  private sims = new Map<OrbState, OrbSim>();
  private backend: OrbBackend | null = null;
  private status: "off" | "loading" | "ready" | "failed" = "off";
  private error: unknown = null;
  private raf = 0;
  /** Dernière avance de la simulation de chaque état (horloge rAF). */
  private simAt = new Map<OrbState, number>();
  private releaseTimer: ReturnType<typeof setTimeout> | null = null;
  private watching: (() => void) | null = null;
  /** Nombre d'images rendues (tests, mesures). */
  frames = 0;
  renders = 0;

  constructor(private deps: HubDeps) {}

  get state(): "off" | "loading" | "ready" | "failed" {
    return this.status;
  }

  get stats(): { frames: number; renders: number; backend: OrbBackend["stats"] | null } {
    return { frames: this.frames, renders: this.renders, backend: this.backend?.stats ?? null };
  }

  attach(c: OrbClient): void {
    if (this.status === "failed") {
      const e = this.error;
      queueMicrotask(() => c.fail(e));
      return;
    }
    if (this.releaseTimer) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }
    this.clients.set(c, { dirty: true, readied: false });
    if (!this.sims.has(c.state)) this.sims.set(c.state, newSim(c.state));
    this.watch();
    this.load();
    this.request();
  }

  /** À appeler après un changement de `state`, `size` ou `visible` du client. */
  update(c: OrbClient, prevState?: OrbState): void {
    const e = this.clients.get(c);
    if (!e) return;
    if (!this.sims.has(c.state)) {
      const from = prevState ? this.sims.get(prevState) : undefined;
      this.sims.set(c.state, newSim(c.state, from ?? null));
    }
    e.dirty = true;
    this.gcSims();
    this.request();
  }

  detach(c: OrbClient): void {
    if (!this.clients.delete(c)) return;
    this.gcSims();
    if (this.clients.size === 0) {
      if (this.raf) this.deps.caf(this.raf);
      this.raf = 0;
      this.unwatch();
      if (this.status === "ready") {
        this.releaseTimer = setTimeout(() => {
          this.releaseTimer = null;
          if (this.clients.size === 0) this.release();
        }, this.deps.releaseMs ?? 15000);
      }
    }
  }

  /** Simulation d'un état (tests). */
  simOf(state: OrbState): OrbSim | undefined {
    return this.sims.get(state);
  }

  get running(): boolean {
    return this.raf !== 0;
  }

  private release() {
    this.backend?.dispose();
    this.backend = null;
    if (this.status === "ready") this.status = "off";
  }

  private gcSims() {
    const used = new Set<OrbState>();
    for (const c of this.clients.keys()) used.add(c.state);
    for (const s of [...this.sims.keys()])
      if (!used.has(s)) {
        this.sims.delete(s);
        this.simAt.delete(s);
      }
  }

  private load() {
    if (this.status !== "off") return;
    this.status = "loading";
    this.deps
      .loadBackend((e) => this.fail(e), this.deps.theme())
      .then((b) => {
        if (this.status !== "loading") {
          b.dispose();
          return;
        }
        this.backend = b;
        this.status = "ready";
        for (const e of this.clients.values()) e.dirty = true;
        this.request();
      })
      .catch((e) => this.fail(e));
  }

  /** Bascule définitive en CSS (moteur indisponible, shader refusé, contexte perdu). */
  fail(e: unknown): void {
    if (this.status === "failed") return;
    this.status = "failed";
    this.error = e;
    if (this.raf) this.deps.caf(this.raf);
    this.raf = 0;
    const list = [...this.clients.keys()];
    this.clients.clear();
    this.sims.clear();
    this.unwatch();
    try {
      this.backend?.dispose();
    } catch {
      /* contexte déjà perdu */
    }
    this.backend = null;
    for (const c of list) c.fail(e);
  }

  private docVisible(): boolean {
    return !this.deps.doc || this.deps.doc.visibilityState !== "hidden";
  }

  private request() {
    if (this.raf || this.status !== "ready" || this.clients.size === 0 || !this.docVisible()) return;
    this.raf = this.deps.raf(this.frame);
  }

  private frame = (t: number) => {
    this.raf = 0;
    const b = this.backend;
    if (this.status !== "ready" || !b) return;
    const now = Number.isFinite(t) ? t : this.deps.now();
    const reduced = this.deps.reduced();
    const dpr = this.deps.dpr();
    this.frames++;

    // Regroupe les instances par état.
    const groups = new Map<OrbState, OrbClient[]>();
    for (const c of this.clients.keys()) {
      const g = groups.get(c.state);
      if (g) g.push(c);
      else groups.set(c.state, [c]);
    }
    // Taille de rendu commune à toute l'image : changer de taille entre deux états
    // réallouerait les cibles du post-traitement à chaque image.
    let frameCss = 0;
    for (const c of this.clients.keys()) if (c.visible) frameCss = Math.max(frameCss, c.size);
    const px = renderPx(frameCss, dpr);
    let again = false;
    for (const [state, list] of groups) {
      let sim = this.sims.get(state);
      if (!sim) this.sims.set(state, (sim = newSim(state)));
      const shown = list.filter((c) => c.visible);
      const prev = this.simAt.get(state);
      if (shown.length === 0) {
        // Rien à l'écran : la simulation attend (pas de saut au retour).
        this.simAt.delete(state);
        continue;
      }
      const dirty = shown.some((c) => this.clients.get(c)?.dirty);
      if (reduced) {
        // Image fixe : valeurs cibles, rendue seulement après un changement.
        stepSim(sim, state, 0, true);
        if (!dirty) continue;
      } else {
        again = true;
        const fast = isActive(state) || !settled(sim, state);
        const elapsed = prev === undefined ? 0 : now - prev;
        // Tolérance d'une demi-image à 60 Hz : 3 vsyncs (~50 ms) suffisent.
        if (!fast && !dirty && elapsed < REST_FRAME_MS - 8) continue;
        stepSim(sim, state, Math.min(Math.max(elapsed, 0), 100), false);
      }
      this.simAt.set(state, now);
      const targets = shown;
      // Un seul rendu pour l'état ; bloom seulement s'il y a une orbe plus grande que « mini ».
      const maxCss = Math.max(...shown.map((c) => c.size));
      let src: CanvasImageSource;
      try {
        src = b.render(sim, px, { bloom: maxCss > MINI_MAX });
      } catch (e) {
        this.fail(e);
        return;
      }
      this.renders++;
      for (const c of targets) {
        const e = this.clients.get(c);
        try {
          c.blit(src, px);
        } catch (err) {
          this.fail(err);
          return;
        }
        if (e) {
          e.dirty = false;
          if (!e.readied) {
            e.readied = true;
            c.ready();
          }
        }
      }
    }
    if (again) {
      if (this.docVisible()) this.raf = this.deps.raf(this.frame);
    }
  };

  private markAll = () => {
    for (const e of this.clients.values()) e.dirty = true;
    this.request();
  };

  private watch() {
    if (this.watching || !this.deps.doc) return;
    const doc = this.deps.doc;
    const onVis = () => {
      if (doc.visibilityState === "hidden") {
        if (this.raf) this.deps.caf(this.raf);
        this.raf = 0;
      } else this.markAll();
    };
    doc.addEventListener("visibilitychange", onVis);
    let mo: MutationObserver | null = null;
    if (typeof MutationObserver === "function") {
      mo = new MutationObserver(() => {
        this.backend?.setTheme(this.deps.theme());
        this.markAll();
      });
      mo.observe(doc.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-motion"] });
    }
    const mq = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
    mq?.addEventListener?.("change", this.markAll);
    this.watching = () => {
      doc.removeEventListener("visibilitychange", onVis);
      mo?.disconnect();
      mq?.removeEventListener?.("change", this.markAll);
    };
  }

  private unwatch() {
    this.watching?.();
    this.watching = null;
  }
}

/** Mouvement réduit : réglage « Animations » de l'app (html[data-motion]) ou système. */
export function reducedMotion(): boolean {
  if (typeof document === "undefined") return false;
  const m = document.documentElement.dataset.motion;
  if (m === "off") return true;
  if (m === "on") return false;
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function currentTheme(): OrbTheme {
  if (typeof document === "undefined") return "light";
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

let shared: OrbHub | null = null;

/** Moteur unique de l'app (créé au premier usage). */
export function orbHub(): OrbHub {
  if (!shared) {
    shared = new OrbHub({
      loadBackend: async (onLost, theme) => (await import("./engine")).createOrbBackend(onLost, theme),
      raf: (cb) => requestAnimationFrame(cb),
      caf: (id) => cancelAnimationFrame(id),
      now: () => performance.now(),
      dpr: () => Math.min(typeof devicePixelRatio === "number" ? devicePixelRatio : 1, 2),
      reduced: reducedMotion,
      theme: currentTheme,
      doc: typeof document === "undefined" ? null : document,
    });
  }
  return shared;
}
