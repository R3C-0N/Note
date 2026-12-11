<script lang="ts">
  // Boutons de fenêtre dessinés par l'app (barre native retirée : `decorations: false`).
  // Fermer passe par `close()` : l'écouteur `onCloseRequested` envoie d'abord
  // les modifications en attente (jamais `destroy()` ici).
  import { onMount } from "svelte";
  import { getCurrentWindow, type Window } from "@tauri-apps/api/window";

  let maximized = $state(false);
  let win: Window | null = null;

  onMount(() => {
    try {
      win = getCurrentWindow();
    } catch {
      return; // hors de Tauri
    }
    const w = win;
    let unlisten: (() => void) | null = null;
    let gone = false;
    let raf = 0;
    const sync = () => void w.isMaximized().then((m) => (maximized = m), () => {});
    // Un seul appel par image : un redimensionnement à la souris émet des dizaines d'évènements.
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(() => ((raf = 0), sync()));
    };
    sync();
    // Agrandie / restaurée par double-clic, Win+Flèche ou Snap : l'icône suit.
    void w.onResized(schedule).then((u) => (gone ? u() : (unlisten = u)), () => {});
    return () => {
      gone = true;
      cancelAnimationFrame(raf);
      unlisten?.();
    };
  });
</script>

<div role="group" aria-label="Fenêtre" class="caps">
  <button type="button" class="cap" aria-label="Réduire" title="Réduire" onclick={() => void win?.minimize()}>
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M0 5.5h10" stroke="currentColor" stroke-width="1"></path></svg>
  </button>
  <button type="button" class="cap" aria-label={maximized ? "Restaurer" : "Agrandir"} title={maximized ? "Restaurer" : "Agrandir"} onclick={() => void win?.toggleMaximize()}>
    {#if maximized}
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><rect x="0.5" y="2.5" width="7" height="7" rx="1.5" fill="none" stroke="currentColor" stroke-width="1"></rect><path d="M2.5 2.5v-.5a1.5 1.5 0 011.5-1.5h4a1.5 1.5 0 011.5 1.5v4a1.5 1.5 0 01-1.5 1.5h-.5" fill="none" stroke="currentColor" stroke-width="1"></path></svg>
    {:else}
      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><rect x="0.5" y="0.5" width="9" height="9" rx="1.5" fill="none" stroke="currentColor" stroke-width="1"></rect></svg>
    {/if}
  </button>
  <button type="button" class="cap close" aria-label="Fermer" title="Fermer" onclick={() => void win?.close()}>
    <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M0.5 0.5l9 9M9.5 0.5l-9 9" stroke="currentColor" stroke-width="1"></path></svg>
  </button>
</div>

<style>
  .caps {
    display: flex;
    flex: 0 0 auto;
  }
  .cap {
    all: unset;
    cursor: default;
    box-sizing: border-box;
    width: 46px;
    height: 44px;
    display: grid;
    place-content: center;
    color: var(--text);
    transition:
      background 0.12s,
      color 0.12s;
  }
  .cap svg {
    display: block;
  }
  .cap:hover {
    background: rgba(21, 24, 28, 0.07);
  }
  .cap:active {
    background: rgba(21, 24, 28, 0.12);
  }
  :global(:root[data-theme="dark"]) .cap:hover {
    background: rgba(255, 255, 255, 0.08);
  }
  :global(:root[data-theme="dark"]) .cap:active {
    background: rgba(255, 255, 255, 0.14);
  }
  .cap:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .cap.close:hover {
    background: #c42b1c;
    color: #ffffff;
  }
  .cap.close:active {
    background: #b3271a;
    color: #ffffff;
  }
  :global(html[data-motion="off"]) .cap {
    transition: none;
  }
</style>
