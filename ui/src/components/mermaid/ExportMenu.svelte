<script lang="ts">
  // Menu « Copier / Exporter » d'un diagramme (SVG ou PNG). Échap est géré par
  // la fenêtre qui le contient (`bind:open`) : il ne ferme que le menu.
  import { copyDiagram, exportDiagram, type ExportFormat } from "../../lib/markdown/mermaid/render";

  interface Props {
    /** SVG rendu ; `null` : diagramme invalide, menu inactif. */
    svg: string | null;
    onStatus: (msg: string) => void;
    /** Menu ouvert (lié par la fenêtre : Échap ferme d'abord le menu, pas la fenêtre). */
    open?: boolean;
  }
  let { svg, onStatus, open = $bindable(false) }: Props = $props();
  let root: HTMLElement | undefined = $state();

  async function act(kind: "copy" | "export", fmt: ExportFormat) {
    open = false;
    if (!svg) return onStatus("Rien à copier : diagramme invalide");
    onStatus(await (kind === "copy" ? copyDiagram(svg, fmt) : exportDiagram(svg, fmt)));
  }
  function outside(e: MouseEvent) {
    if (open && root && !root.contains(e.target as Node)) open = false;
  }
</script>

<svelte:window onmousedown={outside} />

<div class="xm" bind:this={root}>
  <button type="button" class="u mbtn" aria-haspopup="menu" aria-expanded={open} disabled={!svg} onclick={() => (open = !open)}>Copier / exporter ▾</button>
  {#if open}
    <div class="menu" role="menu">
      <button type="button" class="u item" role="menuitem" onclick={() => act("copy", "svg")}>Copier en SVG</button>
      <button type="button" class="u item" role="menuitem" onclick={() => act("copy", "png")}>Copier en PNG</button>
      <button type="button" class="u item" role="menuitem" onclick={() => act("export", "svg")}>Exporter en SVG…</button>
      <button type="button" class="u item" role="menuitem" onclick={() => act("export", "png")}>Exporter en PNG…</button>
    </div>
  {/if}
</div>

<style>
  .xm {
    position: relative;
  }
  .mbtn {
    min-height: 32px;
    padding: 0 12px;
    border-radius: 8px;
    background: var(--surface-2);
    font-weight: 600;
    font-size: 13px;
    display: inline-flex;
    align-items: center;
  }
  .mbtn:hover:not(:disabled) {
    background: var(--tile-hover);
  }
  .mbtn:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .menu {
    position: absolute;
    right: 0;
    top: calc(100% + 6px);
    z-index: 2;
    min-width: 180px;
    padding: 4px;
    border-radius: 10px;
    background: var(--surface);
    box-shadow: var(--shadow-pop);
    display: flex;
    flex-direction: column;
  }
  .item {
    padding: 7px 10px;
    border-radius: 6px;
    font-size: 13px;
    color: var(--text);
  }
  .item:hover,
  .item:focus-visible {
    background: var(--hover);
  }
</style>
