<script lang="ts">
  // Onglets de la maquette : actif blanc avec ombre, inactifs transparents, « + », aide Ctrl+Tab.
  import { app } from "../lib/app.svelte";
  import PageIcon from "./PageIcon.svelte";
  import Svg from "./Svg.svelte";
</script>

<div role="tablist" aria-label="Pages ouvertes" class="bar" data-testid="tabbar">
  {#each app.tabs.tabs as t, i (t.pageId + ":" + i)}
    {@const m = app.shownMeta(t.pageId)}
    {@const active = i === app.tabs.active}
    <div class="tab" class:active role="presentation" onauxclick={(e) => e.button === 1 && app.closeTab(i)}>
      <button type="button" role="tab" aria-selected={active} class="u lbl" onclick={() => app.activateTab(i)}>
        <span class="ti"><PageIcon icon={m?.icon ?? ""} folder={m?.isFolder} size={15} /></span>
        <span class="ell">{m?.title ?? "…"}</span>
      </button>
      <button type="button" class="u x" aria-label="Fermer {m?.title ?? 'l’onglet'}" onclick={() => app.closeTab(i)}>
        <Svg name="close" size={10} color="var(--muted)" />
      </button>
    </div>
  {/each}
  <button type="button" aria-label="Nouvel onglet (nouvelle note)" class="u plus" onclick={() => app.newNote(null)}>+</button>
  <span class="hint">Ctrl+Tab pour changer</span>
</div>

<style>
  .bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    padding: 2px 4px 0;
  }
  .tab {
    display: flex;
    align-items: center;
    min-height: 36px;
    padding-right: 4px;
    border-radius: 10px;
    max-width: 240px;
  }
  .tab:not(.active):hover {
    background: rgba(255, 255, 255, 0.55);
  }
  :global(:root[data-theme="dark"]) .tab:not(.active):hover {
    background: rgba(255, 255, 255, 0.06);
  }
  .tab.active {
    background: var(--surface);
    box-shadow: var(--shadow-tab);
  }
  .lbl {
    min-height: 36px;
    padding: 0 6px 0 12px;
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--text-2);
    min-width: 0;
  }
  .active .lbl {
    color: var(--text);
    font-weight: 600;
  }
  .ti {
    display: grid;
    opacity: 0.85;
  }
  .active .ti {
    opacity: 1;
  }
  .ell {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .x {
    width: 24px;
    height: 24px;
    border-radius: 6px;
    display: grid;
    place-content: center;
    flex: 0 0 auto;
  }
  .x:hover {
    background: var(--tabx-hover);
  }
  .plus {
    width: 36px;
    height: 36px;
    border-radius: 10px;
    display: grid;
    place-content: center;
    color: var(--muted);
    font-size: 18px;
  }
  .plus:hover {
    background: rgba(255, 255, 255, 0.55);
  }
  :global(:root[data-theme="dark"]) .plus:hover {
    background: rgba(255, 255, 255, 0.06);
  }
  .hint {
    margin-left: auto;
    font-size: 12px;
    color: var(--muted);
    padding-right: 8px;
  }
</style>
