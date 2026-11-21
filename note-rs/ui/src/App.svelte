<script lang="ts">
  import { onMount } from "svelte";
  import { app } from "./lib/app.svelte";
  import { columnsOf } from "./lib/tabs";
  import CommentsPanel from "./components/CommentsPanel.svelte";
  import Dialogs from "./components/Dialogs.svelte";
  import PageIcon from "./components/PageIcon.svelte";
  import PagePane from "./components/PagePane.svelte";
  import SettingsDialog from "./components/SettingsDialog.svelte";
  import Sidebar from "./components/Sidebar.svelte";
  import TabBar from "./components/TabBar.svelte";
  import WorkspacePicker from "./components/WorkspacePicker.svelte";
  import WsAvatar from "./components/WsAvatar.svelte";

  onMount(() => void app.init());

  // Thème appliqué à la racine (réglage, ou celui de Windows pour « Système »).
  $effect(() => {
    document.documentElement.dataset.theme = app.theme;
  });

  // Nombre de brouillons non enregistrés gardés (observable par les tests E2E).
  $effect(() => {
    document.documentElement.dataset.drafts = String(Object.keys(app.drafts).length);
  });

  const tab = $derived(app.activeTab);
  const cols = $derived(tab ? columnsOf(tab) : []);
  // Au plus deux colonnes pleines ; les précédentes sont repliées en dos (cliquables).
  const firstFull = $derived(Math.max(0, cols.length - 2));
  const navOpen = $derived(!(tab && tab.panes.length) && !app.sidebarCollapsed);
  const showPicker = $derived(app.booted && (!app.ws || app.pickerOpen));

  function keydown(e: KeyboardEvent) {
    if (!app.ws || showPicker) return;
    const k = e.key.toLowerCase();
    if (e.ctrlKey && k === "k") {
      e.preventDefault();
      if (!navOpen) app.expandSidebar();
      setTimeout(() => app.searchFocus++, 0);
    } else if (e.ctrlKey && k === "n") {
      e.preventDefault();
      void app.newNote(null);
    } else if (e.ctrlKey && e.key === "Tab") {
      e.preventDefault();
      app.cycleTab(e.shiftKey ? -1 : 1);
    } else if (e.ctrlKey && k === "w") {
      e.preventDefault();
      if (app.tabs.active >= 0) app.closeTab(app.tabs.active);
    } else if (e.ctrlKey && e.key === ",") {
      e.preventDefault();
      app.settingsOpen = true;
    }
  }
</script>

<svelte:window onkeydown={keydown} />

{#if !app.booted}
  <div class="boot" aria-busy="true"></div>
{:else if showPicker}
  <WorkspacePicker />
{:else if app.ws}
  <div class="shell">
    {#if navOpen}
      <Sidebar />
    {:else}
      <button type="button" class="u spine fadein" onclick={() => app.expandSidebar()} aria-label="Déplier la navigation" data-testid="spine">
        <WsAvatar name={app.ws.name} icon={app.ws.icon} />
        <span class="vert">{app.ws.name} · Notes</span>
      </button>
    {/if}

    <div class="work">
      <TabBar />
      <div class="cols">
        {#each cols as id, i (id + ":" + i)}
          {#if i < firstFull}
            {@const m = app.meta(id)}
            <button type="button" class="u colspine" onclick={() => app.closePane(i + 2)} aria-label="Revenir à {m?.title}" title={m?.title}>
              <PageIcon icon={m?.icon ?? ""} folder={m?.isFolder} size={16} />
              <span class="vert">{m?.title}</span>
            </button>
          {:else}
            <PagePane pageId={id} column={i} variant={i === 0 ? "main" : "stacked"} />
          {/if}
        {/each}
        {#if app.commentsPage && cols.includes(app.commentsPage)}
          {#key app.commentsPage}<CommentsPanel pageId={app.commentsPage} />{/key}
        {/if}
        {#if !cols.length}
          <div class="emptystate fadein">
            <div class="ecard">
              <h1>{app.ws.name}</h1>
              <p>Ouvrez une note dans la barre latérale, cherchez avec <b>Ctrl K</b>, ou commencez une nouvelle note.</p>
              <button type="button" class="u primary" onclick={() => app.newNote(null)}>Nouvelle note</button>
            </div>
          </div>
        {/if}
      </div>
    </div>
  </div>
{/if}

{#if app.settingsOpen}<SettingsDialog />{/if}
<Dialogs />

<style>
  .boot {
    height: 100%;
    background: var(--bg);
  }
  .shell {
    height: 100%;
    display: flex;
    gap: 8px;
    padding: 8px;
    background: var(--bg);
    color: var(--text);
  }
  .spine {
    flex: 0 0 52px;
    background: var(--surface);
    border-radius: 14px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 14px;
    padding: 16px 0;
  }
  .spine:hover,
  .colspine:hover {
    background: var(--spine-hover);
  }
  .vert {
    writing-mode: vertical-rl;
    transform: rotate(180deg);
    font-weight: 600;
    color: var(--text-2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-height: 70vh;
  }
  .work {
    flex: 999 1 560px;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .cols {
    flex: 1;
    min-height: 0;
    display: flex;
    gap: 8px;
  }
  .colspine {
    flex: 0 0 44px;
    background: var(--surface);
    border-radius: 14px;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
    padding: 16px 0;
  }
  .emptystate {
    flex: 1;
    background: var(--surface);
    border-radius: 14px;
    display: grid;
    place-items: center;
    padding: 24px;
  }
  .ecard {
    max-width: 420px;
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 12px;
  }
  .ecard h1 {
    margin: 0;
    font-size: 34px;
    letter-spacing: -0.02em;
  }
  .ecard p {
    margin: 0;
    color: var(--muted);
    line-height: 1.55;
  }
  .primary {
    margin-top: 8px;
    min-height: 42px;
    padding: 0 20px;
    border-radius: 10px;
    background: var(--primary);
    color: var(--primary-text);
    font-weight: 600;
    display: flex;
    align-items: center;
  }
</style>
