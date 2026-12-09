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
   * Rendu affiché : `pending` disque sombre neutre (sans animation) pendant le
   * chargement du WebGL ; `gl` orbe WebGL ; `css` secours CSS.
   */
  export type OrbRenderer = "pending" | "gl" | "css";

  export const ORB_MIN = 14;
  export const ORB_MAX = 148;
  /** OrbGl monté mais jamais prêt au bout de ce délai ⇒ secours CSS. */
  export const GL_READY_TIMEOUT_MS = 4000;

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
    { c: "--ai-teal", w: 40, l: 52, a: 150, k: -1.3, g: 0.85 },
    { c: "--ai-teal-2", w: 20, l: 50, a: 250, k: 0.8, g: 0.7 },
    { c: "--ai-violet", w: 54, l: 54, a: 300, k: -0.9, g: 0.55 },
    { c: "--ai-rose-glint", w: 34, l: 44, a: 95, k: 1.15, g: 0.5 },
    { c: "--ai-teal-deep", w: 48, l: 58, a: 205, k: -1.1, g: 0.75 },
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
  const style = $derived(Object.entries(vars).map(([k, v]) => `${k}:${v}`).join(";"));
  const ariaLabel = $derived(label ?? ORB_LABELS[orbState] ?? ORB_LABELS.idle);
  // Lu au montage (le réglage change rarement) ; les règles CSS globales couvrent un
  // changement en cours de route.
  const still = reducedMotion();

  let GlComp = $state<Component<OrbGlProps> | null>(null);
  let glReady = $state(false);
  let glFailed = $state(false);

  // WebGL = rendu principal : disque sombre neutre pendant le chargement, puis OrbGl
  // à `onready`. Secours CSS si WebGL est désactivé, indisponible, en échec
  // (`onerror` : perte de contexte…) ou jamais prêt (GL_READY_TIMEOUT_MS).
  $effect(() => {
    if (!gl || glFailed) {
      GlComp = null;
      glReady = false;
      return;
    }
    const loader = loadGl;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    Promise.resolve()
      .then(() => loader())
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

  function onGlReady() {
    glReady = true;
  }
  function onGlError() {
    glFailed = true;
    glReady = false;
    GlComp = null;
  }

  const renderer: OrbRenderer = $derived(!gl || glFailed ? "css" : GlComp && glReady ? "gl" : "pending");
</script>

<span
  class="ai-orb"
  class:still
  data-state={orbState}
  data-renderer={renderer}
  role="img"
  aria-label={ariaLabel}
  {style}
>
  {#if renderer !== "gl"}
    <span class="orb" class:pending={renderer === "pending"} aria-hidden="true">
      {#if renderer === "css"}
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
      {/if}
    </span>
  {/if}
  {#if GlComp}
    <span class="gl" class:shown={glReady} aria-hidden="true">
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
     bord presque noir), ombre portée, contour fin. Sert aussi de disque d'attente. */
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
  /* Attente du WebGL : même disque, sans pétales ni animation. */
  .orb.pending {
    background: radial-gradient(circle at 50% 45%, var(--ai-core-1) 0%, var(--ai-core-2) 100%);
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
     (bas-droite) : seule place du rose avec le pétale pondéré à 0,4. */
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
    transition: opacity 0.3s ease;
  }
  .gl.shown {
    opacity: 1;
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
