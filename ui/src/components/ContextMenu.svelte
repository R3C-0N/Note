<script lang="ts" module>
  export interface MenuItem {
    label: string;
    action?: () => void;
    danger?: boolean;
    separator?: boolean;
    submenu?: { label: string; depth: number; action: () => void }[];
  }
</script>

<script lang="ts">
  let { x, y, items, onClose }: { x: number; y: number; items: MenuItem[]; onClose: () => void } = $props();
  let root: HTMLDivElement;
  let open = $state<number | null>(null);
  let pos = $state({ left: 0, top: 0 });

  $effect(() => {
    const w = root?.offsetWidth ?? 220;
    const h = root?.offsetHeight ?? 200;
    pos = { left: Math.min(x, window.innerWidth - w - 8), top: Math.min(y, window.innerHeight - h - 8) };
  });

  $effect(() => {
    const down = (e: MouseEvent) => !root?.contains(e.target as Node) && onClose();
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    setTimeout(() => document.addEventListener("mousedown", down), 0);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  });
</script>

<div class="menu picker" role="menu" bind:this={root} style:left="{pos.left}px" style:top="{pos.top}px" data-testid="context-menu">
  {#each items as it, i}
    {#if it.separator}
      <div class="sep"></div>
    {:else if it.submenu}
      <button type="button" class="u item" role="menuitem" aria-haspopup="true" onclick={() => (open = open === i ? null : i)}>
        {it.label}<span class="arrow">›</span>
      </button>
      {#if open === i}
        <div class="sub">
          {#each it.submenu as s}
            <button type="button" class="u item small" role="menuitem" style:padding-left="{12 + s.depth * 14}px" onclick={() => (s.action(), onClose())}>{s.label}</button>
          {/each}
        </div>
      {/if}
    {:else}
      <button type="button" class="u item" class:danger={it.danger} role="menuitem" onclick={() => (it.action?.(), onClose())}>{it.label}</button>
    {/if}
  {/each}
</div>

<style>
  .menu {
    position: fixed;
    z-index: 60;
    min-width: 220px;
    max-height: 70vh;
    overflow: auto;
    padding: 6px;
    border-radius: 12px;
    background: var(--surface);
    box-shadow: var(--shadow-pop);
    display: flex;
    flex-direction: column;
  }
  .item {
    min-height: 32px;
    padding: 0 12px;
    border-radius: 8px;
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    color: var(--text);
  }
  .item:hover,
  .item:focus-visible {
    background: var(--hover);
  }
  .item.small {
    min-height: 28px;
    color: var(--text-2);
  }
  .danger {
    color: var(--danger);
  }
  .arrow {
    margin-left: auto;
    color: var(--muted);
  }
  .sep {
    height: 1px;
    background: var(--border);
    margin: 4px 6px;
  }
  .sub {
    display: flex;
    flex-direction: column;
    border-left: 2px solid var(--border);
    margin: 2px 0 4px 12px;
  }
</style>
