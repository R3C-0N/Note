<script lang="ts">
  // Orbe WebGL (lot 6). Interface fixée par le plan IA §7 : state, size, onready, onerror.
  // Monté par AiOrb.svelte (import dynamique) par-dessus l'orbe CSS, qui reste affichée
  // jusqu'à `onready` et revient sur `onerror`.
  //
  // Ce composant n'a pas de contexte WebGL : c'est un canvas 2D dans lequel le moteur
  // partagé (lib/ai/orb/hub.ts, un seul contexte pour toute l'app) copie l'image de
  // l'état courant. Mini (≤ 32 px) : rendu sans bloom.
  import { untrack } from "svelte";
  import { MINI_MAX, orbHub, type OrbClient } from "../../lib/ai/orb/hub";
  import { normState, type OrbState } from "../../lib/ai/orb/sim";

  let {
    state: orbState = "idle",
    size = 24,
    onready,
    onerror,
  }: {
    state?: OrbState;
    size?: number;
    onready?: () => void;
    onerror?: (e: unknown) => void;
  } = $props();

  let canvas: HTMLCanvasElement | undefined = $state();
  let client: OrbClient | null = null;

  const cssSize = $derived(Math.max(1, Math.round(Number.isFinite(size) ? size : 24)));

  $effect(() => {
    const el = canvas;
    if (!el) return;
    const hub = orbHub();
    let ctx: CanvasRenderingContext2D | null = null;
    let failed = false;
    const c: OrbClient = {
      state: normState(untrack(() => orbState)),
      size: untrack(() => cssSize),
      visible: true,
      blit(src, px) {
        const dpr = Math.min(typeof devicePixelRatio === "number" ? devicePixelRatio : 1, 2);
        const w = Math.max(1, Math.round(c.size * dpr));
        if (el.width !== w || el.height !== w) {
          el.width = w;
          el.height = w;
        }
        ctx ??= el.getContext("2d");
        if (!ctx) throw new Error("canvas 2D indisponible");
        ctx.clearRect(0, 0, w, w);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(src, 0, 0, px, px, 0, 0, w, w);
      },
      ready() {
        if (!failed) onready?.();
      },
      fail(e) {
        if (failed) return;
        failed = true;
        onerror?.(e);
      },
    };
    client = c;
    let io: IntersectionObserver | null = null;
    if (typeof IntersectionObserver === "function") {
      io = new IntersectionObserver((entries) => {
        const vis = entries[entries.length - 1]?.isIntersecting ?? true;
        if (vis !== c.visible) {
          c.visible = vis;
          hub.update(c);
        }
      });
      io.observe(el);
    }
    hub.attach(c);
    return () => {
      io?.disconnect();
      hub.detach(c);
      client = null;
    };
  });

  // Changement d'état ou de taille : le moteur rend le nouvel état (transition continue
  // depuis l'état précédent) ou une nouvelle image fixe.
  $effect(() => {
    const s = normState(orbState);
    const z = cssSize;
    const c = client;
    if (!c || (c.state === s && c.size === z)) return;
    const prev = c.state;
    c.state = s;
    c.size = z;
    orbHub().update(c, prev);
  });
</script>

<canvas
  bind:this={canvas}
  class="orb-gl"
  class:mini={cssSize <= MINI_MAX}
  style:width="{cssSize}px"
  style:height="{cssSize}px"
  aria-hidden="true"
></canvas>

<style>
  /* Fond transparent rogné en cercle par le shader ; ombre portée de la bille comme
     l'orbe CSS (--ai-shadow, --ai-shadow-sm en petit). */
  .orb-gl {
    display: block;
    border-radius: 50%;
    box-shadow: var(--ai-shadow);
    pointer-events: none;
  }
  .orb-gl.mini {
    box-shadow: var(--ai-shadow-sm);
  }
</style>
