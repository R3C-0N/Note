<script lang="ts">
  // Galerie de modèles de diagrammes : une vignette rendue par modèle ; un clic
  // (ou Entrée) insère le modèle au curseur.
  import { onMount } from "svelte";
  import { swallowLinkClick, trapTab } from "../../lib/markdown/mermaid/dom";
  import { renderMermaid, watchTheme } from "../../lib/markdown/mermaid/render";
  import { MERMAID_TEMPLATES, type MermaidTemplate } from "../../lib/markdown/mermaid/templates";

  interface Props {
    onPick: (t: MermaidTemplate) => void;
    onClose: () => void;
  }
  let { onPick, onClose }: Props = $props();

  let thumbs = $state<Record<string, string | null>>({});
  let grid: HTMLElement | undefined = $state();
  let win: HTMLElement | undefined = $state();
  let token = 0;

  /** Vignettes rendues l'une après l'autre (file de rendu : la fenêtre s'affiche tout de suite). */
  async function renderAll() {
    const t = ++token;
    for (const tpl of MERMAID_TEMPLATES) {
      const r = await renderMermaid(tpl.code);
      if (t !== token) return;
      thumbs[tpl.id] = r.ok ? r.svg : null;
    }
  }

  function key(e: KeyboardEvent) {
    // Capture + stopImmediatePropagation : ne ferme pas les menus de l'app en même temps.
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    } else trapTab(e, win);
  }

  onMount(() => {
    grid?.querySelector<HTMLButtonElement>("button.card")?.focus();
    void renderAll();
    const stop = watchTheme(() => void renderAll());
    return () => {
      token++;
      stop();
    };
  });
</script>

<svelte:window onkeydowncapture={key} />

<div class="scrim" role="presentation" onmousedown={(e) => e.target === e.currentTarget && onClose()}>
  <div class="win" bind:this={win} role="dialog" aria-modal="true" aria-labelledby="mmd-gal-title" data-testid="mermaid-gallery">
    <header>
      <h2 id="mmd-gal-title">Insérer un diagramme</h2>
      <button type="button" class="u btn" onclick={onClose}>Fermer</button>
    </header>
    <div class="grid" bind:this={grid} onclickcapture={swallowLinkClick} onauxclickcapture={swallowLinkClick}>
      {#each MERMAID_TEMPLATES as t (t.id)}
        <button type="button" class="u card" onclick={() => onPick(t)} data-template={t.id}>
          <span class="thumb">{#if thumbs[t.id]}{@html thumbs[t.id]}{:else}<span class="ph">{t.id in thumbs ? "Aperçu indisponible" : "…"}</span>{/if}</span>
          <span class="name">{t.name}</span>
          <span class="hint">{t.hint}</span>
        </button>
      {/each}
    </div>
  </div>
</div>

<style>
  .scrim {
    position: fixed;
    inset: 0;
    z-index: 85;
    background: rgba(15, 17, 19, 0.32);
    display: grid;
    place-items: center;
    padding: 24px;
  }
  .win {
    width: min(980px, 100%);
    max-height: 100%;
    background: var(--surface);
    border-radius: 14px;
    box-shadow: var(--shadow-pop);
    padding: 16px 18px 18px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-height: 0;
  }
  header {
    display: flex;
    align-items: center;
  }
  h2 {
    margin: 0 auto 0 0;
    font-size: 16px;
    font-weight: 700;
  }
  .btn {
    min-height: 32px;
    padding: 0 14px;
    border-radius: 8px;
    background: var(--surface-2);
    font-weight: 600;
    font-size: 13px;
    display: inline-flex;
    align-items: center;
  }
  .grid {
    overflow: auto;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
    gap: 12px;
  }
  .card {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding: 10px;
    border-radius: 12px;
    border: 1px solid var(--border);
    background: var(--surface);
  }
  .card:hover,
  .card:focus-visible {
    border-color: var(--accent-line);
    background: var(--soft);
  }
  .thumb {
    height: 140px;
    display: grid;
    place-items: center;
    overflow: hidden;
    border-radius: 8px;
    background: var(--surface);
    pointer-events: none;
  }
  .thumb :global(svg) {
    max-width: 100%;
    max-height: 140px;
    height: auto;
  }
  .ph {
    color: var(--muted);
    font-size: 12px;
  }
  .name {
    font-weight: 600;
    font-size: 14px;
    color: var(--text);
  }
  .hint {
    font-size: 12px;
    color: var(--muted);
  }
</style>
