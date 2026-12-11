<script lang="ts">
  // Sources citées d'une réponse (portée « Tout l'espace ») : une puce par note
  // citée ; clic ⇒ la page s'ouvre (décision : sources cliquables).
  import type { AiSource } from "$bindings";

  let { sources, onOpen }: { sources: readonly AiSource[]; onOpen: (pageId: string) => void } = $props();
</script>

{#if sources.length}
  <div class="srcs fadein" role="group" aria-label="Sources" data-testid="ai-sources">
    {#each sources as s (s.n)}
      <button type="button" class="u cite" title="Ouvrir « {s.title} »" onclick={() => onOpen(s.pageId)} data-page-id={s.pageId}>
        <span class="n" aria-hidden="true">{s.n}</span>
        <span class="t">{s.title}</span>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M3.5 2l3 3-3 3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"></path></svg>
      </button>
    {/each}
  </div>
{/if}

<style>
  .srcs {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .cite {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: 100%;
    min-height: 30px;
    padding: 0 10px;
    border-radius: 8px;
    background: var(--accent-soft);
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
    transition:
      background 0.15s,
      transform 0.1s;
  }
  .cite:hover {
    background: var(--accent-line);
  }
  .cite:active {
    transform: scale(0.96);
  }
  .n {
    font-size: 11px;
    color: var(--muted);
  }
  .t {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
