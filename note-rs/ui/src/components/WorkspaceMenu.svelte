<script lang="ts">
  // Menu du sélecteur de workspace (bouton « Personal ⌄ » de la maquette).
  import { app } from "../lib/app.svelte";
  import Svg from "./Svg.svelte";
  import WsAvatar from "./WsAvatar.svelte";

  let { onClose }: { onClose: () => void } = $props();
  let root: HTMLDivElement;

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

  const run = (f: () => unknown) => () => {
    onClose();
    void f();
  };
</script>

<div class="menu picker" role="menu" bind:this={root} data-testid="workspace-menu">
  <div class="label">Espaces de travail</div>
  {#each app.workspaces as w (w.id)}
    <button type="button" class="u item" role="menuitemradio" aria-checked={w.id === app.W} disabled={w.missing} onclick={run(() => app.switchWorkspace(w.id))}>
      <WsAvatar name={w.name} icon={w.icon} size={22} />
      <span class="name">{w.name}</span>
      {#if w.missing}<span class="miss">introuvable</span>{/if}
      {#if w.id === app.W}<Svg name="check" size={14} color="var(--accent)" />{/if}
    </button>
  {/each}
  <div class="sep"></div>
  <button type="button" class="u item" role="menuitem" onclick={run(() => app.addExistingWorkspace())}>Ouvrir un dossier…</button>
  <button type="button" class="u item" role="menuitem" onclick={run(() => app.createWorkspace())}>Créer un espace…</button>
  <button type="button" class="u item" role="menuitem" onclick={run(() => (app.pickerOpen = true))}>Gérer les espaces…</button>
</div>

<style>
  .menu {
    position: absolute;
    z-index: 40;
    top: 50px;
    left: 0;
    width: 260px;
    padding: 6px;
    border-radius: 12px;
    background: var(--surface);
    box-shadow: var(--shadow-pop);
    display: flex;
    flex-direction: column;
  }
  .label {
    font-size: 11px;
    font-weight: 600;
    color: var(--muted);
    padding: 6px 10px 4px;
  }
  .item {
    min-height: 36px;
    padding: 0 10px;
    border-radius: 8px;
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 13px;
  }
  .item:hover:not(:disabled) {
    background: var(--hover);
  }
  .item:disabled {
    opacity: 0.55;
    cursor: default;
  }
  .name {
    flex: 1;
    font-weight: 600;
  }
  .miss {
    font-size: 11px;
    color: var(--danger);
  }
  .sep {
    height: 1px;
    background: var(--border);
    margin: 4px 6px;
  }
</style>
