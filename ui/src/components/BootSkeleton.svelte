<script lang="ts">
  // Structure de l'app affichée au démarrage dès les réglages connus, pendant
  // l'ouverture de l'espace actif (côté Rust) : barre latérale, barre d'onglets
  // et zone de note en squelette, aux mêmes dimensions que la vraie coquille
  // (App.svelte, Sidebar, EditorGroup). Rien d'interactif hormis les boutons de
  // fenêtre et la bande de déplacement.
  import { app } from "../lib/app.svelte";
  import { sidebarWidthOf } from "../lib/sidebarResize.svelte";
  import WindowControls from "./WindowControls.svelte";
  import WsAvatar from "./WsAvatar.svelte";

  // Espace déjà ouvert d'après le registre : son nom et son avatar, sinon des barres.
  const known = $derived(app.ws ?? app.workspaces.find((w) => w.active) ?? null);
</script>

<div class="shell" aria-busy="true" data-testid="boot-skeleton">
  <!-- Annoncé aux lecteurs d'écran (les barres, elles, sont décoratives). -->
  <span class="sr" role="status">Ouverture de l'espace…</span>
  <div class="nav" style:flex-basis="{sidebarWidthOf(app.sidebarWidth)}px" aria-hidden="true">
    <div class="ws">
      {#if known}
        <WsAvatar name={known.name} icon={known.icon} />
        <span class="wsname">{known.name}</span>
      {:else}
        <span class="skel avatar"></span>
        <span class="skel" style:width="45%"></span>
      {/if}
    </div>
    <span class="skel search"></span>
    <div class="rows">
      {#each [62, 48, 70, 40, 56, 66, 44] as w, i (i)}
        <span class="skel" style:width="{w}%"></span>
      {/each}
    </div>
  </div>
  <div class="work">
    <header class="titlebar" data-tauri-drag-region="deep">
      <span class="skel tab" aria-hidden="true"></span>
    </header>
    <div class="page" aria-hidden="true"></div>
  </div>
  <div class="caps"><WindowControls /></div>
</div>

<style>
  .shell {
    position: relative;
    height: 100%;
    display: flex;
    gap: 8px;
    padding: 8px;
    background: var(--bg);
    color: var(--text);
  }
  .nav {
    flex: 0 0 auto;
    min-width: 0;
    background: var(--surface);
    border-radius: 14px;
    padding: 16px 12px 12px;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .ws {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 32px;
    padding: 0 4px;
  }
  .wsname {
    font-weight: 600;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .avatar {
    width: 28px;
    height: 28px;
    border-radius: 8px;
    flex: 0 0 auto;
  }
  .search {
    height: 34px;
    border-radius: 10px;
  }
  .rows {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 6px 10px;
  }
  .work {
    flex: 1 1 0;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .titlebar {
    display: flex;
    align-items: center;
    min-height: 36px;
    margin-top: -4px;
    padding: 0 4px;
  }
  .tab {
    width: 140px;
    height: 14px;
  }
  .page {
    flex: 1;
    background: var(--surface);
    border-radius: 14px;
  }
  .sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  .caps {
    position: absolute;
    z-index: 6;
    top: 0;
    right: 0;
  }
</style>
