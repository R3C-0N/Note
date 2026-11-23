<script lang="ts">
  // Écran de choix / création d'espace de travail (aucun actif, ou « Changer d'espace »).
  import { app } from "../lib/app.svelte";
  import { displayPath } from "../lib/search";
  import Svg from "./Svg.svelte";
  import WindowControls from "./WindowControls.svelte";
  import WsAvatar from "./WsAvatar.svelte";
</script>

<!-- Pas de barre de titre native (`decorations: false`) : bande de déplacement en haut
     (dans le flux, au-dessus de la zone qui défile : elle ne masque ni contenu ni barre
     de défilement), boutons de fenêtre à droite. -->
<div class="picker">
  <div class="titlebar" data-tauri-drag-region>
    <WindowControls />
  </div>
  <div class="screen fadein" data-testid="workspace-picker">
    <div class="card">
      <header>
        <div class="brand"><span class="logo" aria-hidden="true">N</span>Note</div>
        {#if app.ws}
          <button type="button" class="u back" onclick={() => (app.pickerOpen = false)}>Retour aux notes</button>
        {/if}
      </header>
      <h1>Espaces de travail</h1>
      <p class="lead">Un espace est un dossier de notes Markdown sur votre disque. Les fichiers restent la source de vérité.</p>

      {#if app.workspaces.length}
        <ul class="list" aria-label="Espaces enregistrés">
          {#each app.workspaces as w (w.id)}
            <li class:missing={w.missing}>
              <button type="button" class="u open" disabled={w.missing || app.switching} onclick={() => app.switchWorkspace(w.id)} data-ws={w.name}>
                <WsAvatar name={w.name} icon={w.icon} size={36} />
                <span class="txt">
                  <span class="name">{w.name}{#if w.id === app.W}<span class="tag">Ouvert</span>{/if}{#if w.missing}<span class="tag warn">Dossier introuvable</span>{/if}</span>
                  <span class="path" title={w.root}>{displayPath(w.root, app.home)}</span>
                </span>
                {#if !w.missing}<span class="go" aria-hidden="true">›</span>{/if}
              </button>
              <button type="button" class="u rm" aria-label="Retirer {w.name} de la liste" title="Retirer de la liste (le dossier reste sur le disque)" onclick={() => app.removeWorkspace(w)}>
                <Svg name="trash" size={15} color="var(--muted)" />
              </button>
            </li>
          {/each}
        </ul>
      {:else}
        <div class="empty">Aucun espace pour l'instant. Choisissez un dossier de notes existant ou créez-en un.</div>
      {/if}

      <div class="actions">
        <button type="button" class="u tile" onclick={() => app.addExistingWorkspace()}>
          <span class="ic"><Svg name="folder" size={20} color="var(--text-2)" /></span>
          <span><b>Ouvrir un dossier…</b><small>Un dossier contenant déjà des notes .md</small></span>
        </button>
        <button type="button" class="u tile primary" onclick={() => app.createWorkspace()}>
          <span class="ic"><Svg name="plus" size={20} color="currentColor" /></span>
          <span><b>Créer un espace…</b><small>Nouveau dossier de notes</small></span>
        </button>
      </div>
    </div>
  </div>
</div>

<style>
  .picker {
    height: 100%;
    display: flex;
    flex-direction: column;
    background: var(--bg);
  }
  .titlebar {
    flex: 0 0 44px;
    display: flex;
    justify-content: flex-end;
  }
  .screen {
    flex: 1;
    min-height: 0;
    overflow: auto;
    display: grid;
    place-items: center;
    padding: 0 16px 24px;
    background: var(--bg);
  }
  .card {
    width: min(600px, 100%);
    background: var(--surface);
    border-radius: 14px;
    padding: 22px 28px 28px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  header {
    display: flex;
    align-items: center;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    font-weight: 700;
    font-size: 15px;
  }
  .logo {
    width: 28px;
    height: 28px;
    border-radius: 8px;
    background: var(--primary);
    color: var(--primary-text);
    display: grid;
    place-content: center;
    font-size: 13px;
  }
  .back {
    margin-left: auto;
    min-height: 34px;
    padding: 0 12px;
    border-radius: 9px;
    background: var(--surface-2);
    font-size: 13px;
    font-weight: 600;
  }
  .back:hover {
    background: var(--tile-hover);
  }
  h1 {
    margin: 18px 0 0;
    font-size: 34px;
    line-height: 1.05;
    letter-spacing: -0.025em;
  }
  .lead {
    margin: 0;
    color: var(--muted);
    font-size: 15px;
    line-height: 1.5;
  }
  .list {
    list-style: none;
    margin: 6px 0 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  li {
    display: flex;
    align-items: center;
    gap: 4px;
    border-radius: 12px;
  }
  li:hover {
    background: var(--hover);
  }
  .open {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 12px;
    border-radius: 12px;
  }
  .open:disabled {
    cursor: default;
  }
  .txt {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .name {
    font-weight: 700;
    font-size: 15px;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .path {
    font-size: 12px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .tag {
    font-size: 11px;
    font-weight: 600;
    color: var(--accent);
    background: var(--accent-soft);
    padding: 1px 8px;
    border-radius: 999px;
  }
  .tag.warn {
    color: var(--danger);
    background: var(--surface-2);
  }
  .missing .name {
    color: var(--muted);
  }
  .go {
    color: var(--muted);
    font-size: 20px;
  }
  .rm {
    width: 36px;
    height: 36px;
    border-radius: 9px;
    display: grid;
    place-content: center;
    opacity: 0;
  }
  li:hover .rm,
  .rm:focus-visible {
    opacity: 1;
  }
  .rm:hover {
    background: var(--tile-hover);
  }
  .empty {
    padding: 18px;
    border-radius: 12px;
    background: var(--soft);
    color: var(--text-2);
    font-size: 14px;
  }
  .actions {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 8px;
    margin-top: 10px;
  }
  .tile {
    display: flex;
    align-items: center;
    gap: 12px;
    min-height: 68px;
    padding: 12px 14px;
    border-radius: 12px;
    background: var(--surface-2);
  }
  .tile:hover {
    background: var(--tile-hover);
  }
  .tile > span:last-child {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .tile small {
    font-size: 12px;
    color: var(--muted);
  }
  .tile.primary {
    background: var(--primary);
    color: var(--primary-text);
  }
  .tile.primary small {
    color: inherit;
    opacity: 0.65;
  }
  .ic {
    width: 36px;
    height: 36px;
    border-radius: 10px;
    display: grid;
    place-content: center;
    background: var(--surface);
  }
  .primary .ic {
    background: rgba(255, 255, 255, 0.12);
  }
</style>
