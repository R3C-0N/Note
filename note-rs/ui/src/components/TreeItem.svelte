<script lang="ts">
  // Ligne de l'arbre : dossier (icône modifiable + nom + compteur, maquette) ou page.
  import { app } from "../lib/app.svelte";
  import { DEFAULT_FOLDER_ICON, type TreeNode } from "../lib/api";
  import EmojiPicker from "./EmojiPicker.svelte";
  import PageIcon from "./PageIcon.svelte";
  import Self from "./TreeItem.svelte";

  let {
    node,
    depth,
    activeId,
    onMenu,
  }: { node: TreeNode; depth: number; activeId: string | null; onMenu: (e: MouseEvent, n: TreeNode) => void } = $props();

  let picker = $state(false);
  const expanded = $derived(app.expanded.includes(node.id));
  const containsActive = $derived(!!activeId && activeId !== node.id && isAncestor(node, activeId));

  function isAncestor(n: TreeNode, id: string): boolean {
    return n.children.some((c) => c.id === id || isAncestor(c, id));
  }

  function openClick(e: MouseEvent) {
    app.openPage(node.id, { newTab: e.ctrlKey ? true : undefined });
  }
</script>

{#if node.isFolder}
  <div class="relative">
    <div
      class="row folder"
      class:active={activeId === node.id}
      style:padding-left="{4 + depth * 22}px"
      oncontextmenu={(e) => (e.preventDefault(), onMenu(e, node))}
      role="presentation"
      data-node={node.title}
    >
      <button type="button" class="u emobtn" onclick={() => (picker = !picker)} aria-label="Changer l'icône de {node.title}">
        <PageIcon icon={node.icon} folder size={16} />
      </button>
      <button
        type="button"
        class="u name"
        class:strong={expanded || containsActive}
        aria-expanded={expanded}
        onclick={() => app.toggleExpanded(node.id)}
        ondblclick={openClick}
      >
        <span class="ell">{node.title}</span>
        <span class="count">{node.childCount}</span>
      </button>
      <button type="button" class="u more" aria-label="Actions pour {node.title}" onclick={(e) => onMenu(e, node)}>⋯</button>
    </div>
    {#if picker}
      <EmojiPicker
        style="top: 38px; left: {depth * 22}px"
        onPick={(e) => ((picker = false), app.setIcon(node.id, e))}
        onRemove={() => ((picker = false), app.setIcon(node.id, DEFAULT_FOLDER_ICON))}
        onClose={() => (picker = false)}
      />
    {/if}
  </div>
  {#if expanded}
    {#each node.children as c (c.id)}
      <Self node={c} depth={depth + 1} {activeId} {onMenu} />
    {/each}
  {/if}
{:else}
  <div
    class="row page"
    class:active={activeId === node.id}
    style:padding-left="{depth === 0 ? 4 : 36 + (depth - 1) * 22}px"
    oncontextmenu={(e) => (e.preventDefault(), onMenu(e, node))}
    role="presentation"
    data-node={node.title}
  >
    <button type="button" class="u name pagebtn" class:root={depth === 0} onclick={openClick}>
      <span class="pic" class:wide={depth === 0}><PageIcon icon={node.icon} size={depth === 0 ? 16 : 15} /></span>
      <span class="ell">{node.title}</span>
    </button>
    <button type="button" class="u more" aria-label="Actions pour {node.title}" onclick={(e) => onMenu(e, node)}>⋯</button>
  </div>
{/if}

<style>
  .relative {
    position: relative;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 4px;
    border-radius: 8px;
    padding-right: 4px;
  }
  .row:hover {
    background: var(--hover);
  }
  .row.active {
    background: var(--hover);
  }
  .folder {
    min-height: 36px;
  }
  .page {
    min-height: 34px;
    color: var(--text-2);
  }
  .page.active {
    color: var(--text);
    font-weight: 600;
  }
  .emobtn {
    width: 28px;
    height: 28px;
    border-radius: 6px;
    display: grid;
    place-content: center;
    flex: 0 0 auto;
  }
  .emobtn:hover {
    background: var(--tile-hover);
  }
  .name {
    flex: 1;
    min-width: 0;
    min-height: 34px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-right: 6px;
  }
  .pagebtn {
    justify-content: flex-start;
  }
  .ell {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .strong {
    font-weight: 600;
  }
  .count {
    font-size: 12px;
    color: var(--muted);
    font-weight: 400;
  }
  .pic {
    width: 18px;
    display: grid;
    place-content: center;
    flex: 0 0 auto;
  }
  .pic.wide {
    width: 28px;
  }
  .root {
    gap: 4px;
    color: var(--text);
  }
  .more {
    width: 24px;
    height: 24px;
    border-radius: 6px;
    display: none;
    place-content: center;
    color: var(--muted);
    font-size: 16px;
    flex: 0 0 auto;
  }
  .row:hover .more,
  .more:focus-visible {
    display: grid;
  }
  .row:hover .count {
    display: none;
  }
  .more:hover {
    background: var(--tile-hover);
  }
</style>
