<script module lang="ts">
  import type { Component } from "svelte";

  /** États de l'assistant (machine d'états de lib/ai/service.svelte.ts). */
  export type OrbState = "idle" | "listen" | "search" | "write" | "done" | "error";

  /** Interface d'OrbGl.svelte (lot 6, 🩷) : fixée dans le plan IA §7 « Petites orbes ». */
  export type OrbGlProps = {
    state: OrbState;
    size: number;
    onready: () => void;
    onerror: (e: unknown) => void;
  };
  export type OrbGlModule = { default: Component<OrbGlProps> };
  /** Charge le moteur WebGL ; `null` = indisponible (secours CSS). */
  export type OrbGlLoader = () => Promise<OrbGlModule | null>;

  /**
   * Rendu affiché : `pending` orbe CSS en attendant le WebGL (moteur différé ou en
   * chargement) ; `gl` orbe WebGL ; `css` secours CSS définitif.
   */
  export type OrbRenderer = "pending" | "gl" | "css";

  export const ORB_MIN = 14;
  export const ORB_MAX = 148;
  /** OrbGl monté mais jamais prêt au bout de ce délai ⇒ secours CSS (marge pour les
   *  machines sans GPU rapide). */
  export const GL_READY_TIMEOUT_MS = 6000;

  /** Le moteur WebGL (three.js, chunk `engine-*.js`) n'est pas chargé avant ce délai
   *  depuis le début de la page : il ne concurrence pas le premier affichage utile. */
  export const GL_DEFER_MIN_MS = 1500;
  /** Échéance de `requestIdleCallback` (au-delà, le chargement part quand même). */
  export const GL_IDLE_TIMEOUT_MS = 1000;
  /** Repli sans `requestIdleCallback` (WebView2 l'a, jsdom non). */
  export const GL_IDLE_FALLBACK_MS = 200;
  /** Fondu CSS ⇒ WebGL (aucun sous mouvement réduit). */
  export const GL_FADE_MS = 300;

  /** Libellés lus par les lecteurs d'écran (role="img"). */
  export const ORB_LABELS: Record<OrbState, string> = {
    idle: "Assistant prêt",
    listen: "Assistant à l'écoute",
    search: "Assistant : lecture des notes",
    write: "Assistant : rédaction en cours",
    done: "Assistant : réponse terminée",
    error: "Assistant : erreur",
  };

  /**
   * Réglages du secours CSS par état : `op` opacité des pétales, `sp` durée d'un tour
   * de pétale (s), `co` éclat du cœur, `sw` balayage « lecture », `br` respiration du
   * cœur (écriture). Sous mouvement réduit, seules les opacités distinguent les états.
   */
  export const ORB_STATES: Record<OrbState, { op: number; sp: number; co: number; sw: number; br: boolean }> = {
    idle: { op: 0.55, sp: 36, co: 0.55, sw: 0, br: false },
    listen: { op: 0.8, sp: 18, co: 0.85, sw: 0, br: false },
    search: { op: 0.45, sp: 14, co: 0.7, sw: 0.7, br: false },
    write: { op: 0.95, sp: 8, co: 1, sw: 0, br: true },
    done: { op: 0.7, sp: 30, co: 0.75, sw: 0, br: false },
    error: { op: 0.25, sp: 60, co: 0.3, sw: 0, br: false },
  };

  /**
   * Pétales du secours CSS : mêmes couleurs, ordre et poids que le moteur WebGL
   * (lib/ai/orb/palette.ts, PETALS). `w` largeur (≈ demi-angle du cône), `l` longueur
   * (% du diamètre, le lobe passe un peu au-delà du centre), `a` angle
   * initial, `k` facteur de vitesse (signe = sens), `g` gain.
   */
  export const ORB_PETALS = [
    { c: "--ai-violet-2", w: 46, l: 56, a: 20, k: 1, g: 1 },
    { c: "--ai-teal", w: 40, l: 52, a: 92, k: -1.3, g: 0.85 },
    { c: "--ai-teal-2", w: 20, l: 50, a: 164, k: 0.8, g: 0.7 },
    { c: "--ai-violet", w: 54, l: 54, a: 236, k: -0.9, g: 0.55 },
    { c: "--ai-teal-deep", w: 48, l: 58, a: 308, k: -1.1, g: 0.75 },
  ] as const;

  export function clampSize(size: number): number {
    if (!Number.isFinite(size)) return 24;
    return Math.min(ORB_MAX, Math.max(ORB_MIN, Math.round(size)));
  }

  /** Variables CSS de l'orbe pour un état et une taille (px, bornée à 14-148). */
  export function orbVars(state: OrbState, size: number): Record<string, string> {
    const s = clampSize(size);
    const st = ORB_STATES[state] ?? ORB_STATES.idle;
    // Liseré net : 1 px en petit, 2 px à 148 px.
    const rw = Math.max(1, Math.min(2, s / 74));
    return {
      "--sz": `${s}px`,
      "--op": String(st.op),
      "--sp": `${st.sp}s`,
      "--co": String(st.co),
      "--sw": String(st.sw),
      "--rw": `${+rw.toFixed(2)}px`,
      "--shadow": s <= 32 ? "var(--ai-shadow-sm)" : "var(--ai-shadow)",
    };
  }

  // Le module WebGL est cherché par import.meta.glob : équivalent d'un
  // `import("./OrbGl.svelte")` (chunk séparé, chargé à la demande), mais qui ne casse
  // ni la compilation ni les tests si le fichier manque.
  const glModules = import.meta.glob<OrbGlModule>("./OrbGl.svelte");

  // Porte unique du chargement WebGL, partagée par toutes les orbes : un seul contexte
  // (lib/ai/orb/hub.ts) et un seul instant de chargement. Elle s'ouvre au premier temps
  // mort après le premier rendu (rAF, puis requestIdleCallback ou setTimeout), pas
  // avant GL_DEFER_MIN_MS ; ou tout de suite dès qu'une orbe devient active
  // (openGlGate : panneau IA ouvert, génération en cours).
  let gate: Promise<void> | null = null;
  let releaseGate: (() => void) | null = null;
  let gateOpen = false;
  /** Annulations des rappels en attente (rAF, minuteries, idle) de la porte courante. */
  let cancels: (() => void)[] = [];

  function cancelScheduled(): void {
    for (const c of cancels) c();
    cancels = [];
  }

  function later(fn: () => void, ms: number): void {
    const id = setTimeout(fn, ms);
    cancels.push(() => clearTimeout(id));
  }

  function scheduleGate(): void {
    if (typeof window === "undefined") return;
    const idle = () => {
      if (gateOpen) return;
      if (typeof requestIdleCallback === "function") {
        const id = requestIdleCallback(() => openGlGate(), { timeout: GL_IDLE_TIMEOUT_MS });
        cancels.push(() => typeof cancelIdleCallback === "function" && cancelIdleCallback(id));
      } else {
        later(() => openGlGate(), GL_IDLE_FALLBACK_MS);
      }
    };
    const afterPaint = () => {
      const since = typeof performance !== "undefined" ? performance.now() : GL_DEFER_MIN_MS;
      later(idle, Math.max(0, GL_DEFER_MIN_MS - since));
    };
    // rAF puis tâche suivante : après la peinture de la première image.
    if (typeof requestAnimationFrame === "function") {
      const id = requestAnimationFrame(() => later(afterPaint, 0));
      cancels.push(() => typeof cancelAnimationFrame === "function" && cancelAnimationFrame(id));
    } else {
      later(afterPaint, 0);
    }
  }

  function createGate(): Promise<void> {
    gate ??= new Promise<void>((r) => (releaseGate = r));
    return gate;
  }

  /** Promesse résolue quand le moteur WebGL peut être chargé. */
  export function glGate(): Promise<void> {
    if (!gate) {
      createGate();
      scheduleGate();
    }
    return gate!;
  }

  /** Ouvre la porte tout de suite (orbe active), sans rien planifier. Idempotent. */
  export function openGlGate(): void {
    createGate();
    gateOpen = true;
    cancelScheduled();
    releaseGate?.();
  }

  /** Tests : referme la porte et annule les rappels en attente (état du module partagé). */
  export function resetGlGate(): void {
    cancelScheduled();
    gate = null;
    releaseGate = null;
    gateOpen = false;
  }

  /** États qui ouvrent la porte : l'assistant travaille (écoute, lecture, rédaction). */
  const ACTIVE_STATES: ReadonlySet<OrbState> = new Set(["listen", "search", "write"]);

  /** Orbe « active » : l'assistant travaille, ou grande orbe (panneau IA ouvert). Une
   *  petite orbe au repos, terminée ou en erreur (assistant indisponible) ne compte pas. */
  export function isActiveOrb(state: OrbState, size: number): boolean {
    return ACTIVE_STATES.has(state) || clampSize(size) > 32;
  }

  /** Chargeur par défaut : rien sans WebGL ni module ; tout échec ⇒ `null` (secours CSS). */
  export const defaultGlLoader: OrbGlLoader = async () => {
    if (typeof window === "undefined" || typeof WebGLRenderingContext === "undefined") return null;
    const load = glModules["./OrbGl.svelte"];
    if (!load) return null;
    try {
      return await load();
    } catch {
      return null;
    }
  };

  /** Mouvement réduit : réglage « Animations » de l'app (html[data-motion]) ou système. */
  function reducedMotion(): boolean {
    if (typeof document === "undefined") return false;
    const m = document.documentElement.dataset.motion;
    if (m === "off") return true;
    if (m === "on") return false;
    return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  }
</script>

<script lang="ts">
  // `state` est renommé localement : `$state` désignerait sinon le store `state`.
  let {
    state: orbState = "idle",
    size = 24,
    label,
    gl = true,
    loadGl = defaultGlLoader,
  }: {
    state?: OrbState;
    size?: number;
    /** Libellé accessible ; défaut : celui de l'état (ORB_LABELS). */
    label?: string;
    /** false : secours CSS seul (tests, réglage, WebGL désactivé). */
    gl?: boolean;
    /** Chargeur du moteur WebGL (injectable pour les tests). */
    loadGl?: OrbGlLoader;
  } = $props();

  const vars = $derived(orbVars(orbState, size));
  // --fade : durée du fondu CSS ⇒ WebGL, la même que GL_FADE_MS (une seule constante).
  const style = $derived(
    Object.entries({ ...vars, "--fade": `${GL_FADE_MS}ms` })
      .map(([k, v]) => `${k}:${v}`)
      .join(";"),
  );
  const ariaLabel = $derived(label ?? ORB_LABELS[orbState] ?? ORB_LABELS.idle);
  // Lu au montage (le réglage change rarement) ; les règles CSS globales couvrent un
  // changement en cours de route.
  const still = reducedMotion();

  let GlComp = $state<Component<OrbGlProps> | null>(null);
  let glReady = $state(false);
  let glFailed = $state(false);

  // Orbe active ⇒ le moteur est chargé sans attendre le temps mort.
  $effect(() => {
    if (gl && isActiveOrb(orbState, size)) openGlGate();
  });

  // WebGL = rendu principal, chargé après le premier affichage (glGate) : orbe CSS en
  // attendant, puis OrbGl en fondu à `onready`. Secours CSS si WebGL est désactivé,
  // indisponible, en échec (`onerror` : perte de contexte…) ou jamais prêt
  // (GL_READY_TIMEOUT_MS).
  $effect(() => {
    if (!gl || glFailed) {
      GlComp = null;
      glReady = false;
      return;
    }
    const loader = loadGl;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    glGate()
      .then(() => (alive ? loader() : null))
      .then((mod) => {
        if (!alive) return;
        if (!mod?.default) {
          glFailed = true;
          return;
        }
        GlComp = mod.default;
        timer = setTimeout(() => {
          if (alive && !glReady) onGlError();
        }, GL_READY_TIMEOUT_MS);
      })
      .catch(() => {
        if (alive) glFailed = true;
      });
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  });

  // L'orbe CSS reste sous le canevas pendant son fondu (GL_FADE_MS) puis disparaît :
  // ni flash ni disque vide au passage CSS ⇒ WebGL. Mouvement réduit : bascule directe.
  let cssUnder = $state(true);
  $effect(() => {
    if (!glReady) {
      cssUnder = true;
      return;
    }
    if (still) {
      cssUnder = false;
      return;
    }
    const t = setTimeout(() => (cssUnder = false), GL_FADE_MS);
    return () => clearTimeout(t);
  });

  function onGlReady() {
    glReady = true;
  }
  function onGlError() {
    glFailed = true;
    glReady = false;
    GlComp = null;
  }

  const renderer: OrbRenderer = $derived(!gl || glFailed ? "css" : GlComp && glReady ? "gl" : "pending");
  const showCss = $derived(renderer !== "gl" || cssUnder);
  // Orbe CSS d'attente (et sous le fondu) : animations en pause, aucun travail de
  // composition pendant le démarrage ; elles ne tournent que pour le secours définitif.
</script>

<span
  class="ai-orb"
  class:still
  class:paused={renderer !== "css"}
  data-state={orbState}
  data-renderer={renderer}
  role="img"
  aria-label={ariaLabel}
  {style}
>
  {#if showCss}
    <span class="orb" aria-hidden="true">
      <span class="petals">
        {#each ORB_PETALS as p, i (i)}
          <span class="pw" style="--a0:{p.a}deg;--k:{Math.abs(p.k)};--dir:{p.k < 0 ? 'reverse' : 'normal'}">
            <span class="p" style="--pc:var({p.c});--pw:{p.w}%;--pl:{p.l}%;--pg:{p.g}"></span>
          </span>
        {/each}
      </span>
      <span class="sweep"></span>
      <span class="core" class:breathe={ORB_STATES[orbState]?.br}></span>
      <span class="fresnel"></span>
      <span class="rim"></span>
      <span class="glass"></span>
    </span>
  {/if}
  {#if GlComp}
    <span class="gl" class:shown={glReady} class:still aria-hidden="true">
      <GlComp state={orbState} size={clampSize(size)} onready={onGlReady} onerror={onGlError} />
    </span>
  {/if}
</span>

<style>
  .ai-orb {
    position: relative;
    display: inline-block;
    flex: 0 0 auto;
    width: var(--sz);
    height: var(--sz);
    border-radius: 50%;
    vertical-align: middle;
  }
  /* Bille de verre sombre (corps du moteur : violet nuit en haut, teal nuit en bas,
     bord presque noir), ombre portée, contour fin. Affichée aussi en attendant le
     WebGL (chargement différé), puis sous le canevas pendant son fondu. */
  .orb {
    position: absolute;
    inset: 0;
    border-radius: 50%;
    overflow: hidden;
    isolation: isolate;
    background:
      radial-gradient(circle at 50% 50%, transparent 55%, color-mix(in srgb, var(--ai-core-2) 75%, transparent) 100%),
      linear-gradient(180deg, var(--ai-body-top) 0%, var(--ai-body-bottom) 100%);
    box-shadow:
      0 0 0 1px var(--ai-rim),
      var(--shadow);
  }

  /* Pétales : lobes elliptiques nets partant du centre, translucides, additifs
     (screen), bord plus lumineux ; chacun tourne à sa vitesse (comme les cônes). */
  .petals {
    position: absolute;
    inset: 0;
    opacity: var(--op);
    transition: opacity 0.9s ease;
  }
  .pw {
    position: absolute;
    inset: 0;
    rotate: var(--a0);
    mix-blend-mode: screen;
    animation: ai-turn calc(var(--sp) / var(--k)) linear infinite;
    animation-direction: var(--dir);
  }
  .p {
    position: absolute;
    left: calc(50% - var(--pw) / 2);
    top: calc(50% - var(--pl) * 0.12);
    width: var(--pw);
    height: var(--pl);
    border-radius: 50% 50% 50% 50% / 30% 30% 70% 70%;
    opacity: var(--pg);
    background: linear-gradient(
      180deg,
      color-mix(in srgb, var(--pc) 15%, transparent) 0%,
      color-mix(in srgb, var(--pc) 40%, transparent) 50%,
      color-mix(in srgb, var(--pc) 70%, transparent) 100%
    );
    box-shadow: inset 0 0 0 var(--rw) color-mix(in srgb, var(--pc) 90%, white 10%);
  }
  .ai-orb[data-state="error"] .petals {
    filter: saturate(0.3);
  }
  /* « Lecture des notes » : faisceau teal tournant, visible seulement en search. */
  .sweep {
    position: absolute;
    inset: 0;
    border-radius: 50%;
    mix-blend-mode: screen;
    background: conic-gradient(from 0deg, transparent 0 78%, color-mix(in srgb, var(--ai-teal-2) 55%, transparent) 97%, transparent 100%);
    opacity: var(--sw);
    animation: ai-turn 2.4s linear infinite;
    transition: opacity 0.6s ease;
  }
  /* Cœur lumineux : point blanc + brume teal. */
  .core {
    position: absolute;
    inset: 20%;
    border-radius: 50%;
    mix-blend-mode: screen;
    opacity: var(--co);
    background: radial-gradient(
      circle,
      var(--ai-core) 0%,
      color-mix(in srgb, var(--ai-core) 70%, transparent) 7%,
      color-mix(in srgb, var(--ai-mist) 40%, transparent) 20%,
      transparent 55%
    );
    transition: opacity 0.9s ease;
  }
  .core.breathe {
    animation: ai-breathe 0.9s ease-in-out infinite;
  }
  /* Fresnel : épaisseur de verre, halo interne pervenche vers le bord. */
  .fresnel {
    position: absolute;
    inset: 0;
    border-radius: 50%;
    background: radial-gradient(
      circle,
      transparent 58%,
      color-mix(in srgb, var(--ai-fresnel) 14%, transparent) 80%,
      color-mix(in srgb, var(--ai-fresnel) 42%, transparent) 96%,
      transparent 100%
    );
  }
  /* Liseré net au bord : teal en haut, pervenche sur les côtés, teal clair en bas. */
  .rim {
    position: absolute;
    inset: 0;
    border-radius: 50%;
    background: conic-gradient(
      from 0deg,
      var(--ai-rim-light),
      var(--ai-fresnel) 25%,
      var(--ai-teal-2) 50%,
      var(--ai-fresnel) 75%,
      var(--ai-rim-light)
    );
    -webkit-mask: radial-gradient(farthest-side, transparent calc(100% - var(--rw) - 0.5px), #000 calc(100% - var(--rw)));
    mask: radial-gradient(farthest-side, transparent calc(100% - var(--rw) - 0.5px), #000 calc(100% - var(--rw)));
  }
  .ai-orb[data-state="error"] .rim {
    background: var(--ai-error);
  }
  /* Verre : reflet spéculaire blanc (haut-gauche) et reflet rose secondaire
     (bas-droite) : seule place du rose (aucun pétale rose). */
  .glass {
    position: absolute;
    inset: 0;
    border-radius: 50%;
    pointer-events: none;
    background:
      radial-gradient(ellipse 30% 20% at 34% 22%, var(--ai-specular) 0, rgba(255, 255, 255, 0.12) 55%, transparent 100%),
      radial-gradient(circle at 70% 80%, var(--ai-rose-glint) 0, transparent 16%);
  }

  .gl {
    position: absolute;
    inset: 0;
    border-radius: 50%;
    opacity: 0;
    transition: opacity var(--fade) ease;
  }
  .gl.shown {
    opacity: 1;
  }
  /* Mouvement réduit : bascule directe, sans fondu. */
  .gl.still,
  :global(html[data-motion="off"]) .gl {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    :global(html[data-motion="system"]) .gl {
      transition: none;
    }
  }

  /* Attente du WebGL : orbe CSS figée (pas de travail d'animation au démarrage). */
  .paused .pw,
  .paused .sweep,
  .paused .core {
    animation-play-state: paused;
  }

  /* Mouvement réduit : aucune rotation ni respiration, les états ne se lisent plus
     qu'à l'opacité (--op, --co, --sw). */
  .still .pw,
  .still .sweep,
  .still .core,
  :global(html[data-motion="off"]) .pw,
  :global(html[data-motion="off"]) .sweep,
  :global(html[data-motion="off"]) .core {
    animation: none;
  }
  @media (prefers-reduced-motion: reduce) {
    :global(html[data-motion="system"]) .pw,
    :global(html[data-motion="system"]) .sweep,
    :global(html[data-motion="system"]) .core {
      animation: none;
    }
  }

  @keyframes ai-turn {
    from {
      rotate: var(--a0, 0deg);
    }
    to {
      rotate: calc(var(--a0, 0deg) + 360deg);
    }
  }
  @keyframes ai-breathe {
    0%,
    100% {
      scale: 1;
    }
    50% {
      scale: 1.18;
    }
  }
</style>
