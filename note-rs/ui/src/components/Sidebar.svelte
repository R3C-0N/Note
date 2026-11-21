<script lang="ts">
  // Barre latérale de la maquette : workspace, recherche, récents, épinglées, arbre, « Nouvelle note ».
  import { app } from "../lib/app.svelte";
  import type { TreeNode } from "../lib/api";
  import { shortAgo } from "../lib/time";
  import { moveTargets } from "../lib/tree";
  import ContextMenu, { type MenuItem } from "./ContextMenu.svelte";
  import PageIcon from "./PageIcon.svelte";
  import SearchBox from "./SearchBox.svelte";
  import Svg from "./Svg.svelte";
  import TreeItem from "./TreeItem.svelte";
  import WorkspaceMenu from "./WorkspaceMenu.svelte";
  import WsAvatar from "./WsAvatar.svelte";

  let wsMenu = $state(false);
  let menu = $state<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const activeId = $derived(app.activeTab?.pageId ?? null);
  const width = $derived(Math.min(400, Math.max(232, app.sidebarWidth ?? 264)));

  function nodeMenu(e: MouseEvent, n: TreeNode) {
    const items: MenuItem[] = [
      { label: "Ouvrir", action: () => app.openPage(n.id) },
      { label: "Ouvrir à côté", action: () => app.openPane(app.activeTab ? app.activeTab.panes.length : 0, n.id) },
      { separator: true, label: "" },
    ];
    if (n.isFolder) {
      items.push(
        { label: "Nouvelle page dans ce dossier", action: () => app.newPage(n.id) },
        { label: "Nouveau sous-dossier", action: () => app.newFolder(n.id) },
        { separator: true, label: "" },
      );
    }
    items.push(
      { label: "Renommer…", action: () => app.renamePrompt(n.id) },
      { label: n.isFavorite ? "Retirer des épinglées" : "Épingler", action: () => app.toggleFavorite(n.id) },
      {
        label: "Déplacer vers",
        submenu: moveTargets(app.tree, n.id)
          .filter((t) => t.id !== n.parentId)
          .map((t) => ({ label: t.title, depth: t.depth, action: () => app.move(n.id, t.id) })),
      },
      { separator: true, label: "" },
      { label: "Supprimer…", danger: true, action: () => app.remove(n.id) },
    );
    menu = { x: e.clientX, y: e.clientY, items };
  }

  function addMenu(e: MouseEvent) {
    menu = {
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: "Nouvelle page", action: () => app.newPage(null) },
        { label: "Nouveau dossier", action: () => app.newFolder(null) },
      ],
    };
  }
</script>

<nav aria-label="Notes" class="nav fadein" style:flex-basis="{width}px" data-testid="sidebar">
  <div class="relative">
    <button type="button" class="u ws" onclick={() => (wsMenu = !wsMenu)} aria-haspopup="menu" aria-expanded={wsMenu} data-testid="ws-button">
      <WsAvatar name={app.ws?.name ?? ""} icon={app.ws?.icon} />
      <span class="wsname">{app.ws?.name}</span>
      <span class="chev"><Svg name="chevron" size={12} color="var(--muted)" /></span>
    </button>
    {#if wsMenu}<WorkspaceMenu onClose={() => (wsMenu = false)} />{/if}
  </div>

  <SearchBox />

  {#if app.recent.length}
    <section class="sec">
      <div class="h">Récents</div>
      <div class="tiles">
        {#each app.recent as r (r.id)}
          <button type="button" class="u tile" onclick={() => app.openPage(r.id)} title={r.title} data-recent={r.title}>
            <span class="tic"><PageIcon icon={r.icon} folder={r.isFolder} size={20} /></span>
            <span class="tt">
              <span class="ttl">{r.title}</span>
              <span class="meta">{shortAgo(r.openedAt ?? r.updatedAt)}</span>
            </span>
          </button>
        {/each}
      </div>
    </section>
  {/if}

  <div class="scroll">
    {#if app.favorites.length}
      <section class="sec list">
        <div class="h">Épinglées</div>
        {#each app.favorites as f (f.id)}
          <button type="button" class="u fav" class:active={activeId === f.id} onclick={() => app.openPage(f.id)} data-fav={f.title}>
            <span class="pic"><PageIcon icon={f.icon} folder={f.isFolder} size={15} /></span>
            <span class="ell">{f.title}</span>
          </button>
        {/each}
      </section>
    {/if}

    <section class="sec list" aria-label="Arborescence des notes">
      <div class="h row-h">
        Notes
        <button type="button" class="u add" aria-label="Nouvelle page ou dossier" onclick={addMenu}><Svg name="plus" size={13} color="var(--muted)" /></button>
      </div>
      {#each app.tree as n (n.id)}
        <TreeItem node={n} depth={0} {activeId} onMenu={nodeMenu} />
      {/each}
      {#if !app.tree.length}
        <div class="empty">Aucune note. Créez la première avec « Nouvelle note ».</div>
      {/if}
    </section>
  </div>

  <div class="foot">
    <button type="button" class="u newnote" onclick={() => app.newNote(null)} data-testid="new-note">Nouvelle note <span class="kb">Ctrl N</span></button>
    <button type="button" class="u gear" aria-label="Réglages" onclick={() => (app.settingsOpen = true)} data-testid="settings-button">
      <Svg name="gear" size={16} color="var(--text-2)" />
    </button>
  </div>
</nav>

{#if menu}<ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => (menu = null)} />{/if}

<style>
  .nav {
    flex: 0 0 264px;
    min-width: 0;
    min-height: 0;
    background: var(--surface);
    border-radius: 14px;
    padding: 16px 12px 12px;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }
  .relative {
    position: relative;
  }
  .ws {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 44px;
    padding: 0 6px;
    width: 100%;
    border-radius: 10px;
  }
  .ws:hover {
    background: var(--hover);
  }
  .wsname {
    font-weight: 700;
    font-size: 16px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .chev {
    margin-left: auto;
    display: grid;
  }
  .sec {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .sec.list {
    gap: 1px;
  }
  .h {
    padding: 0 10px;
    font-size: 12px;
    font-weight: 600;
    color: var(--muted);
  }
  .list .h {
    padding-bottom: 6px;
  }
  .row-h {
    display: flex;
    align-items: center;
  }
  .add {
    margin-left: auto;
    width: 22px;
    height: 22px;
    border-radius: 6px;
    display: grid;
    place-content: center;
  }
  .add:hover {
    background: var(--hover);
  }
  .tiles {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px;
  }
  .tile {
    min-height: 68px;
    padding: 10px 12px;
    border-radius: 12px;
    background: var(--surface-2);
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    gap: 6px;
    min-width: 0;
  }
  .tile:hover {
    background: var(--tile-hover);
  }
  .tic {
    display: flex;
    height: 20px;
    align-items: center;
  }
  .tt {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .ttl {
    font-weight: 700;
    font-size: 13px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .meta {
    font-size: 11px;
    color: var(--muted);
  }
  .scroll {
    flex: 1;
    min-height: 0;
    overflow: auto;
    display: flex;
    flex-direction: column;
    gap: 18px;
    margin: 0 -4px;
    padding: 0 4px;
  }
  .fav {
    min-height: 34px;
    padding: 0 10px 0 4px;
    border-radius: 8px;
    display: flex;
    align-items: center;
    gap: 4px;
    color: var(--text-2);
  }
  .fav:hover,
  .fav.active {
    background: var(--hover);
  }
  .fav.active {
    color: var(--text);
    font-weight: 600;
  }
  .pic {
    width: 28px;
    display: grid;
    place-content: center;
    flex: 0 0 auto;
  }
  .ell {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .empty {
    padding: 6px 10px;
    font-size: 13px;
    color: var(--muted);
  }
  .foot {
    display: flex;
    gap: 6px;
  }
  .newnote {
    flex: 1;
    min-height: 42px;
    border-radius: 10px;
    background: var(--primary);
    color: var(--primary-text);
    font-weight: 600;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
  }
  .newnote:hover {
    opacity: 0.92;
  }
  .kb {
    font-weight: 400;
    opacity: 0.6;
    font-size: 12px;
  }
  .gear {
    width: 42px;
    height: 42px;
    border-radius: 10px;
    background: var(--surface-2);
    display: grid;
    place-content: center;
  }
  .gear:hover {
    background: var(--tile-hover);
  }
</style>
