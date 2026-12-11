<script lang="ts">
  // Infobulle maison (nom complet d'un nom tronqué du panneau latéral) : placée
  // après mesure de sa taille (`placeTip`), invisible jusque-là. Le nom complet est
  // déjà dans le DOM (troncature visuelle seulement) : bulle masquée aux lecteurs d'écran.
  import { placeTip, type Rect } from "../lib/tooltip.svelte";

  let { text, anchor }: { text: string; anchor: Rect } = $props();

  let el = $state<HTMLDivElement | null>(null);
  let pos = $state<{ x: number; y: number } | null>(null);

  $effect(() => {
    if (!el) return;
    void text;
    const r = el.getBoundingClientRect();
    pos = placeTip(anchor, { width: r.width, height: r.height }, { width: window.innerWidth, height: window.innerHeight });
  });
</script>

<div
  class="tip"
  bind:this={el}
  style:visibility={pos ? "visible" : "hidden"}
  style:transform="translate({pos?.x ?? 0}px, {pos?.y ?? 0}px)"
  aria-hidden="true"
  data-testid="trunc-tip"
>
  {text}
</div>

<style>
  .tip {
    position: fixed;
    left: 0;
    top: 0;
    z-index: 1100;
    pointer-events: none;
    max-width: min(360px, calc(100vw - 16px));
    padding: 5px 10px;
    border-radius: 8px;
    background: var(--pill);
    color: var(--pill-text);
    box-shadow: var(--shadow-pop);
    font-size: 12.5px;
    font-weight: 500;
    line-height: 1.4;
    white-space: normal;
    overflow-wrap: anywhere;
    animation: tipIn 0.12s ease-out;
  }
  @keyframes tipIn {
    from {
      opacity: 0;
    }
  }
  :global(html[data-motion="off"]) .tip {
    animation: none;
  }
</style>
