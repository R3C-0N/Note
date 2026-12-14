<script lang="ts">
  // Barre latérale de la maquette : workspace, recherche, récents, épinglées, arbre, « Nouvelle note ».
  import { untrack } from "svelte";
  import { flip } from "svelte/animate";
  import { scale } from "svelte/transition";
  import { app, motionReduced } from "../lib/app.svelte";
  import type { TreeNode } from "../lib/api";
  import { attachmentMenu } from "../lib/attachmentMenu";
  import { modeOf } from "../lib/fileDrop";
  import { fileIcon } from "../lib/fileIcon";
  import { floatingOpen } from "../lib/floating";
  import { shortAgo } from "../lib/time";
  import { moveTargets } from "../lib/tree";
  import { TruncTip } from "../lib/tooltip.svelte";
  import { TreeDrag } from "../lib/treeDrag.svelte";
  import ContextMenu, { type MenuItem } from "./ContextMenu.svelte";
  import PageIcon from "./PageIcon.svelte";
  import SearchBox from "./SearchBox.svelte";
  import Svg from "./Svg.svelte";
  import Tooltip from "./Tooltip.svelte";
  import TreeItem, { openIconPicker } from "./TreeItem.svelte";
  import WorkspaceMenu from "./WorkspaceMenu.svelte";
  import WsAvatar from "./WsAvatar.svelte";

  // Animations des tuiles « Récents » : coupées si html[data-motion="off"] (réglage « Animations »).
  const motionMs = (ms: number) => (motionReduced() ? 0 : ms);

  let wsMenu = $state(false);
  let menu = $state<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const activeId = $derived(app.activeTab?.pageId ?? null);
  // Largeur fournie par App (session ou glisser de la poignée en cours, `sidebarResize.svelte.ts`).
  let { width, resizing = false }: { width: number; resizing?: boolean } = $props();
  // Panneau étroit : la pastille « Ctrl N » de « Nouvelle note » ne tient plus.
  const narrow = $derived(width < 228);

  // Glisser-déposer dans l'arbre (« Déplacer vers » du menu reste l'alternative au clavier).
  let scrollEl = $state<HTMLElement | null>(null);
  const drag = new TreeDrag(() => scrollEl);
  $effect(() => () => drag.destroy());
  // Bascule de workspace pendant un glisser : plan calculé sur l'ancien arbre ⇒ annulé.
  $effect(() => {
    const W = app.W;
    untrack(() => drag.workspaceChanged(W));
  });

  // Surbrillance de survol unique qui glisse d'une ligne à l'autre (maquette) ;
  // au premier survol elle apparaît sur place, sans glisser ; masquée pendant un glisser.
  let treeEl = $state<HTMLElement | null>(null);
  let hl = $state<HTMLElement | null>(null);
  let hlRow: Element | null = null;
  function hover(e: PointerEvent) {
    if (!hl || !treeEl || drag.active) return;
    const row = (e.target as Element | null)?.closest(".row");
    if (!row || !treeEl.contains(row)) return unhover();
    if (row === hlRow && hl.style.opacity === "1") return;
    hlRow = row;
    const r = row.getBoundingClientRect();
    const b = treeEl.getBoundingClientRect();
    const snap = hl.style.opacity !== "1";
    if (snap) hl.style.transition = "opacity .15s";
    hl.style.height = r.height + "px";
    hl.style.transform = `translateY(${r.top - b.top}px)`;
    hl.style.opacity = "1";
    if (snap) {
      void hl.offsetWidth;
      hl.style.transition = "";
    }
  }
  function unhover() {
    hlRow = null;
    if (hl) hl.style.opacity = "0";
  }
  $effect(() => {
    if (drag.active) unhover();
  });

  // Infobulle des noms tronqués : masquée pendant un glisser (arbre ou poignée) et
  // tant qu'un sélecteur d'icône flottant est ouvert.
  const tip = new TruncTip(() => drag.active || resizing || floatingOpen());
  $effect(() => () => tip.destroy());
  $effect(() => {
    if (drag.active || resizing) tip.dismiss();
  });

  // Fichiers de l'Explorateur déposés sur l'arbre (zone `data-file-drop="tree"`,
  // fin de racine comprise) : emplacement en mode « cible seule », puis import.
  // `importDropped` transmet les fichiers de façon synchrone (pendant l'événement).
  function fileDrop(e: DragEvent) {
    const target = drag.externalDrop(e);
    if (target) void app.importDropped(e.dataTransfer?.files, target, modeOf(e));
  }

  /** « Déplacer vers » : dossiers cibles (hors parent actuel), même chemin que le glisser-déposer. */
  function moveSubmenu(n: TreeNode): NonNullable<MenuItem["submenu"]> {
    return moveTargets(app.tree, n.id)
      .filter((t) => t.id !== n.parentId)
      .map((t) => ({ label: t.title, depth: t.depth, action: () => app.move(n.id, t.id) }));
  }

  function nodeMenu(e: MouseEvent, n: TreeNode) {
    if (n.attachment) {
      // Pièce jointe : ni ouverture en onglet, ni épingle, ni sous-page, ni icône.
      menu = {
        x: e.clientX,
        y: e.clientY,
        items: attachmentMenu(n.attachment, {
          open: () => void app.openAttachment(n.id),
          reveal: () => void app.revealAttachment(n.id),
          rename: () => void app.renameAttachmentPrompt(n.id),
          remove: () => void app.removeAttachment(n.id),
          moveTargets: moveSubmenu(n),
        }),
      };
      return;
    }
    const items: MenuItem[] = [
      { label: "Ouvrir", action: () => app.openPage(n.id) },
      { label: "Ouvrir à côté", action: () => app.openPane(app.activeTab ? app.activeTab.panes.length : 0, n.id) },
      { label: "Ouvrir dans une nouvelle colonne", action: () => app.openInNewColumn(n.id) },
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
      // Page : même sélecteur que le clic sur son icône dans l'arbre (sans l'ouvrir).
      ...(n.isFolder ? [] : [{ label: "Changer l'icône…", action: () => openIconPicker(n.id) }]),
      { label: n.isFavorite ? "Retirer des épinglées" : "Épingler", action: () => app.toggleFavorite(n.id) },
      { label: "Déplacer vers", submenu: moveSubmenu(n) },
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

<nav
  aria-label="Notes"
  class="nav fadein"
  style:flex-basis="{width}px"
  data-testid="sidebar"
  onpointerover={tip.over}
  onpointerleave={tip.leave}
  onpointerdowncapture={tip.dismiss}
  onwheelcapture={tip.dismiss}
>
  <div class="relative">
    <button type="button" class="u ws" onclick={() => (wsMenu = !wsMenu)} aria-haspopup="menu" aria-expanded={wsMenu} data-testid="ws-button" data-tip-host>
      <WsAvatar name={app.ws?.name ?? ""} icon={app.ws?.icon} />
      <span class="wsname" data-trunc>{app.ws?.name}</span>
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
          <button
            type="button"
            class="u tile"
            animate:flip={{ duration: motionMs(320) }}
            in:scale={{ start: 0.9, duration: motionMs(320) }}
            onclick={() => app.openPage(r.id)} data-recent={r.title} data-tip-host>
            <span class="tic"><PageIcon icon={r.icon} folder={r.isFolder} size={20} /></span>
            <span class="tt">
              <span class="ttl" data-trunc>{r.title}</span>
              <span class="meta">{shortAgo(r.openedAt ?? r.updatedAt)}</span>
            </span>
          </button>
        {/each}
      </div>
    </section>
  {/if}

  <div
    class="scroll"
    bind:this={scrollEl}
    onscroll={tip.dismiss}
    data-file-drop="tree"
    role="presentation"
    ondragover={(e) => drag.externalOver(e)}
    ondragleave={(e) => drag.externalLeave(e)}
    ondrop={fileDrop}
  >
    {#if app.favorites.length}
      <section class="sec list">
        <div class="h">Épinglées</div>
        {#each app.favorites as f (f.id)}
          <button type="button" class="u fav" class:active={activeId === f.id} onclick={() => app.openPage(f.id)} data-fav={f.title} data-tip-host>
            <span class="pic"><PageIcon icon={f.icon} folder={f.isFolder} size={15} /></span>
            <span class="ell" data-trunc>{f.title}</span>
          </button>
        {/each}
      </section>
    {/if}

    <section
      class="sec list tree"
      aria-label="Arborescence des notes"
      aria-busy={app.treeLoading}
      bind:this={treeEl}
      onpointermove={hover}
      onpointerleave={unhover}
      onclickcapture={unhover}
    >
      <div class="hl" bind:this={hl} aria-hidden="true"></div>
      <div class="h row-h">
        Notes
        <button type="button" class="u add" aria-label="Nouvelle page ou dossier" onclick={addMenu}><Svg name="plus" size={13} color="var(--muted)" /></button>
      </div>
      {#each app.tree as n (n.id)}
        <TreeItem node={n} depth={0} {activeId} onMenu={nodeMenu} {drag} />
      {/each}
      {#if app.treeLoading && !app.tree.length}
        <!-- Arbre en cours de lecture (démarrage, changement d'espace) : squelette discret. -->
        <div class="skelrows" aria-hidden="true" data-testid="tree-skeleton">
          {#each [62, 48, 70, 40, 56] as w, i (i)}<span class="skel" style:width="{w}%"></span>{/each}
        </div>
      {:else if !app.tree.length}
        <div class="empty">Aucune note. Créez la première avec « Nouvelle note ».</div>
      {/if}
    </section>
    <!-- Sous la dernière ligne : dépôt en fin de racine. -->
    <div class="drop-end" data-drop-end data-drop={drag.hintFor(null)} aria-hidden="true"></div>
  </div>

  <div class="foot">
    <button type="button" class="u newnote" onclick={() => app.newNote(null)} data-testid="new-note">Nouvelle note {#if !narrow}<span class="kb">Ctrl N</span>{/if}</button>
    <button type="button" class="u gear" aria-label="Réglages" onclick={() => (app.settingsOpen = true)} data-testid="settings-button">
      <Svg name="gear" size={16} color="var(--text-2)" />
    </button>
  </div>
</nav>

{#if drag.ghost}
  {@const g = drag.ghost}
  <div class="ghost" style:transform="translate({g.x + 12}px, {g.y + 12}px)" aria-hidden="true" data-testid="drag-ghost">
    <!-- Pièce jointe : icône du type de fichier, comme sa ligne de l'arbre. -->
    <PageIcon icon={drag.dragId && app.isAttachment(drag.dragId) ? fileIcon(g.title) : g.icon} folder={g.isFolder} size={14} />
    <span class="ell">{g.title}</span>
  </div>
{/if}

{#if tip.tip}<Tooltip text={tip.tip.text} anchor={tip.tip.anchor} />{/if}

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
    transition:
      transform 0.12s ease-out,
      background 0.15s;
  }
  .tile:hover {
    background: var(--tile-hover);
  }
  .tile:active {
    transform: scale(0.97);
  }
  :global(html[data-motion="off"]) .tile {
    transition: none;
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
  .tree {
    position: relative;
  }
  .hl {
    position: absolute;
    left: 0;
    right: 0;
    top: 0;
    height: 34px;
    border-radius: 8px;
    background: var(--hover);
    opacity: 0;
    pointer-events: none;
    z-index: 0;
    transition:
      transform 0.2s cubic-bezier(0.2, 0.8, 0.2, 1),
      height 0.2s cubic-bezier(0.2, 0.8, 0.2, 1),
      opacity 0.15s;
  }
  .drop-end {
    flex: 1 0 32px;
    margin-top: -18px; /* contre le gap de .scroll : collée à la dernière ligne */
    position: relative;
    border-radius: 8px;
  }
  .drop-end[data-drop="after"]::before {
    content: "";
    position: absolute;
    left: 1px;
    right: 4px;
    top: -3px;
    height: 6px;
    pointer-events: none;
    background:
      radial-gradient(circle at 3px 50%, var(--accent) 2.6px, transparent 3.1px) left center / 6px 6px no-repeat,
      linear-gradient(var(--accent), var(--accent)) left 3px center / calc(100% - 3px) 2px no-repeat;
  }
  .ghost {
    position: fixed;
    left: 0;
    top: 0;
    z-index: 1000;
    pointer-events: none;
    display: flex;
    align-items: center;
    gap: 6px;
    max-width: 220px;
    padding: 4px 10px 4px 8px;
    border-radius: 999px;
    background: var(--surface);
    border: 1px solid var(--border);
    box-shadow: 0 4px 14px rgb(0 0 0 / 0.18);
    font-size: 13px;
    font-weight: 500;
    color: var(--text);
    white-space: nowrap;
  }
  .skelrows {
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 6px 10px;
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
    white-space: nowrap;
    overflow: hidden;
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
