<script lang="ts">
  // Diagramme en plein écran : molette = zoom (autour du pointeur), glisser =
  // déplacer, Échap = fermer. Re-rendu au changement de thème.
  import { onMount } from "svelte";
  import { swallowLinkClick, trapTab } from "../../lib/markdown/mermaid/dom";
  import { renderMermaid, standaloneSvg, svgSize, watchTheme } from "../../lib/markdown/mermaid/render";
  import ExportMenu from "./ExportMenu.svelte";

  interface Props {
    code: string;
    onClose: () => void;
  }
  let { code, onClose }: Props = $props();

  let svg = $state<string | null>(null);
  let error = $state("");
  let status = $state("");
  let scale = $state(1);
  let x = $state(0);
  let y = $state(0);
  let size = $state({ width: 0, height: 0 });
  let box: HTMLElement | undefined = $state();
  let root: HTMLElement | undefined = $state();
  let menuOpen = $state(false);
  let drag: { px: number; py: number; x: number; y: number } | null = null;
  let token = 0;
  let statusTimer: ReturnType<typeof setTimeout> | undefined;

  const MIN = 0.1;
  const MAX = 8;
  /** SVG à sa taille naturelle (Mermaid le met à 100 % de la largeur). */
  const shown = $derived(svg ? standaloneSvg(svg, null) : "");

  async function render(fit: boolean) {
    const t = ++token;
    const r = await renderMermaid(code);
    if (t !== token) return;
    if (r.ok) {
      svg = r.svg;
      error = "";
      size = svgSize(r.svg);
      if (fit) fitView();
    } else {
      svg = null;
      error = r.error;
    }
  }

  function fitView() {
    if (!box || !size.width) return;
    const r = box.getBoundingClientRect();
    const s = Math.min((r.width - 48) / size.width, (r.height - 48) / size.height, 2);
    scale = Math.max(MIN, s);
    x = (r.width - size.width * scale) / 2;
    y = (r.height - size.height * scale) / 2;
  }

  /** Zoom de facteur `k` autour du point (cx, cy) de la zone. */
  function zoomAt(k: number, cx: number, cy: number) {
    const next = Math.min(MAX, Math.max(MIN, scale * k));
    const f = next / scale;
    x = cx - (cx - x) * f;
    y = cy - (cy - y) * f;
    scale = next;
  }
  function zoomCenter(k: number) {
    if (!box) return;
    const r = box.getBoundingClientRect();
    zoomAt(k, r.width / 2, r.height / 2);
  }
  function actual() {
    if (!box) return;
    const r = box.getBoundingClientRect();
    zoomAt(1 / scale, r.width / 2, r.height / 2);
  }

  function wheel(e: WheelEvent) {
    if (!box) return;
    e.preventDefault();
    const r = box.getBoundingClientRect();
    zoomAt(Math.exp(-e.deltaY * 0.0015), e.clientX - r.left, e.clientY - r.top);
  }
  function down(e: PointerEvent) {
    if (e.button !== 0) return;
    drag = { px: e.clientX, py: e.clientY, x, y };
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  }
  function move(e: PointerEvent) {
    if (!drag) return;
    x = drag.x + e.clientX - drag.px;
    y = drag.y + e.clientY - drag.py;
  }
  function up() {
    drag = null;
  }

  // Phase de capture + stopImmediatePropagation : Échap ne ferme pas en même
  // temps les menus de l'app ; avec le menu d'export ouvert, il ne ferme que lui.
  function key(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (menuOpen) menuOpen = false;
      else onClose();
    } else if (e.key === "Tab") trapTab(e, root);
    else if ((e.target as Element | null)?.closest?.("button, select, input, textarea")) return;
    else if (e.key === "+" || e.key === "=") zoomCenter(1.25);
    else if (e.key === "-") zoomCenter(0.8);
    else if (e.key === "0") fitView();
  }

  function flash(msg: string) {
    status = msg;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => (status = ""), 2200);
  }

  onMount(() => {
    void render(true);
    return watchTheme(() => void render(false));
  });
</script>

<svelte:window onkeydowncapture={key} />

<div class="full" bind:this={root} role="dialog" aria-modal="true" aria-label="Diagramme en plein écran" data-testid="mermaid-viewer">
  <header>
    <button type="button" class="u btn" onclick={() => zoomCenter(0.8)} aria-label="Zoom arrière">−</button>
    <span class="pct" aria-live="polite">{Math.round(scale * 100)} %</span>
    <button type="button" class="u btn" onclick={() => zoomCenter(1.25)} aria-label="Zoom avant">+</button>
    <button type="button" class="u btn" onclick={fitView}>Ajuster</button>
    <button type="button" class="u btn" onclick={actual}>100 %</button>
    <span class="status" role="status">{status}</span>
    <ExportMenu {svg} onStatus={flash} bind:open={menuOpen} />
    <button type="button" class="u btn primary" onclick={onClose}>Fermer</button>
  </header>
  <div
    class="area"
    class:grab={!!svg}
    bind:this={box}
    role="presentation"
    onwheel={wheel}
    onpointerdown={down}
    onpointermove={move}
    onpointerup={up}
    onpointercancel={up}
    onclickcapture={swallowLinkClick}
    onauxclickcapture={swallowLinkClick}
  >
    {#if error}
      <div class="err"><strong>Erreur de syntaxe Mermaid</strong><pre>{error}</pre></div>
    {:else if svg}
      <div class="canvas" style="transform: translate({x}px, {y}px) scale({scale})">{@html shown}</div>
    {/if}
  </div>
</div>

<style>
  .full {
    position: fixed;
    inset: 0;
    z-index: 85;
    background: var(--surface);
    display: flex;
    flex-direction: column;
  }
  header {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--border);
  }
  .pct {
    min-width: 52px;
    text-align: center;
    font-variant-numeric: tabular-nums;
    font-size: 13px;
    color: var(--muted);
  }
  .status {
    margin-left: auto;
    font-size: 12px;
    color: var(--muted);
  }
  .btn {
    min-height: 32px;
    min-width: 32px;
    padding: 0 12px;
    border-radius: 8px;
    background: var(--surface-2);
    font-weight: 600;
    font-size: 13px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .btn:hover {
    background: var(--tile-hover);
  }
  .btn.primary {
    background: var(--primary);
    color: var(--primary-text);
  }
  .area {
    position: relative;
    flex: 1;
    overflow: hidden;
    touch-action: none;
    user-select: none;
  }
  .area.grab {
    cursor: grab;
  }
  .area.grab:active {
    cursor: grabbing;
  }
  .canvas {
    position: absolute;
    left: 0;
    top: 0;
    transform-origin: 0 0;
  }
  .canvas :global(svg) {
    display: block;
    max-width: none;
  }
  .err {
    margin: 24px;
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--danger);
    background: var(--danger-soft);
    color: var(--text-2);
    font-size: 13px;
  }
  .err strong {
    color: var(--danger);
  }
  .err pre {
    margin: 6px 0 0;
    font-family: var(--mono);
    font-size: 12px;
    white-space: pre-wrap;
  }
</style>
