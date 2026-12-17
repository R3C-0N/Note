<script lang="ts">
  // Fenêtre « Fichiers » : mode fichier simple (décisions du 16/12/2026,
  // docs/decisions-2026-12-16-fichier-simple.md). Barre de titre (nom et
  // dossier du fichier actif), onglets, éditeur seul ; bouton Assistant si
  // Claude Code est accessible (§ 10) ; « Ajouter à un espace » (§ 11).
  // Ni espace, ni index, ni orbe au démarrage (§ 3).
  import { onMount, untrack } from "svelte";
  import { getCurrentWindow } from "@tauri-apps/api/window";
  import WindowControls from "../WindowControls.svelte";
  import FileEditor from "./FileEditor.svelte";
  import { FilesStore } from "../../lib/files/store.svelte";
  import type { EditorMode } from "../../lib/markdown/editor";
  import { call, commands, errorText } from "../../lib/api";
  import type { FileTransferMode, WorkspaceInfo } from "../../lib/api";
  import { ai } from "../../lib/ai/service.svelte";
  import { serveFlushRequests } from "../../lib/files/flushBridge";

  const store = new FilesStore();

  // ------------------------------------------------------------------ thème
  // Réglage partagé avec la fenêtre principale ; avant sa lecture, celui que
  // Rust a lu au lancement (window_theme.rs).
  const bootTheme = (window as { __NOTE_BOOT_THEME__?: "light" | "dark" }).__NOTE_BOOT_THEME__;
  let systemDark = $state(false);
  try {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    systemDark = mq.matches;
    mq.addEventListener("change", (e) => (systemDark = e.matches));
  } catch {
    /* pas de matchMedia */
  }
  const theme = $derived.by(() => {
    const t = store.settings?.theme;
    if (!t) return bootTheme ?? (systemDark ? "dark" : "light");
    return t === "system" ? (systemDark ? "dark" : "light") : t;
  });
  $effect(() => {
    document.documentElement.dataset.theme = theme;
  });

  // Mode Riche / Markdown : même mémoire que la fenêtre principale.
  function loadMode(): EditorMode {
    try {
      return localStorage.getItem("note.editorMode") === "markdown" ? "markdown" : "rich";
    } catch {
      return "rich";
    }
  }
  let mode = $state<EditorMode>(loadMode());
  function setMode(m: EditorMode) {
    mode = m;
    try {
      localStorage.setItem("note.editorMode", m);
    } catch {
      /* stockage indisponible */
    }
  }

  const active = $derived(store.active);
  const spellcheck = $derived(store.settings?.spellcheckEnabled ?? true);
  const lang = $derived(store.settings?.spellcheckLanguage ?? "fr");

  $effect(() => {
    const t = active;
    document.title = t ? `${t.view.name} — Note` : "Note — Fichiers";
  });

  // ---------------------------------------------------------------- assistant
  // Bouton seulement si Claude Code est installé (§ 10) : non connecté ou
  // connecté par clé API, le panneau montre la carte de connexion. Le panneau
  // n'est chargé qu'à sa première ouverture.
  const aiAvailable = $derived(ai.enabled && (ai.cli === "ok" || ai.cli === "notLoggedIn" || ai.cli === "apiKey"));
  const aiOpen = $derived(aiAvailable && ai.open && !!active);
  // L'assistant ne lit que le fichier ouvert : portée « note » imposée.
  $effect(() => {
    if (ai.scope !== "note") untrack(() => (ai.scope = "note"));
  });

  // ------------------------------------------------------------ « Ajouter à un espace »
  let transfer = $state<{ list: WorkspaceInfo[] | null; ws: string | null; busy: boolean } | null>(null);
  async function openTransfer() {
    if (!active) return;
    transfer = { list: null, ws: null, busy: false };
    try {
      const list = (await store.workspaces()).filter((w) => !w.missing);
      if (transfer) transfer = { ...transfer, list, ws: list.find((w) => w.active)?.id ?? list[0]?.id ?? null };
    } catch (e) {
      transfer = null;
      store.toast("error", errorText(e));
    }
  }
  async function runTransfer(mode: FileTransferMode) {
    const t = active;
    const ws = transfer?.ws;
    if (!t || !transfer || !ws || transfer.busy) return;
    transfer = { ...transfer, busy: true };
    const report = await store.addToWorkspace(t.id, ws, mode);
    transfer = null;
    if (report && store.tabs.length === 0) closeWindow();
  }

  // ------------------------------------------------------------------ onglets
  async function closeTab(id: string) {
    if ((await store.close(id)) && store.tabs.length === 0) closeWindow();
  }

  function closeWindow() {
    try {
      void getCurrentWindow().close();
    } catch {
      /* hors de Tauri */
    }
  }

  const modalOpen = () => !!transfer || ai.consentPending;

  function onKey(e: KeyboardEvent) {
    if (e.key === "Escape" && transfer && !transfer.busy) {
      transfer = null;
      e.preventDefault();
      return;
    }
    if (!e.ctrlKey || e.altKey || e.metaKey) return;
    const k = e.key.toLowerCase();
    if (k === "s" && !e.shiftKey) {
      e.preventDefault();
      void store.saveNow();
    } else if (k === "w" && !e.shiftKey) {
      e.preventDefault();
      if (store.activeId) void closeTab(store.activeId);
    } else if (k === "tab") {
      e.preventDefault();
      store.cycle(e.shiftKey ? -1 : 1);
    } else if (k === "o" && !e.shiftKey) {
      e.preventDefault();
      void store.openDialog();
    } else if (k === "j" && !e.shiftKey) {
      // Ctrl+J = téléchargements dans WebView2 : toujours neutralisé.
      e.preventDefault();
      if (aiAvailable && !modalOpen()) ai.togglePanel();
    }
  }

  // ---------------------------------------------------------------- démarrage
  onMount(() => {
    const settingsP = call(commands.getSettings());
    settingsP.catch(() => {});
    ai.setWriter((patch) => store.writeSettings(patch));
    ai.setStarter((request) => commands.fileAiStart(request));
    let off: (() => void) | null = null;
    let offFlush: (() => void) | null = null;
    let gone = false;
    // Mise à jour installée depuis la fenêtre principale : tampon vidé avant.
    serveFlushRequests(() => store.flushAll()).then(
      (u) => (gone ? u() : (offFlush = u)),
      () => {},
    );
    void (async () => {
      await store.init();
      ai.setWorkspace(store.aiWorkspaceId);
      try {
        await ai.init(settingsP);
      } catch {
        /* événement absent (tests) */
      }
      document.documentElement.dataset.ready = "1";
      // État de Claude Code lu après le premier affichage (le bouton apparaît ensuite).
      ai.scheduleStatusCheck(800);
      try {
        const win = getCurrentWindow();
        let closing = false;
        const u = await win.onCloseRequested(async (ev) => {
          if (closing) {
            ev.preventDefault();
            return;
          }
          closing = true;
          try {
            const saved = await Promise.race([store.flushAll(), new Promise<boolean>((r) => setTimeout(() => r(false), 3000))]);
            if (saved) return;
            ev.preventDefault();
            const names = store.unsavedNames();
            const quit = window.confirm(`Des modifications n'ont pas pu être enregistrées${names.length ? ` (${names.join(", ")})` : ""}. Fermer quand même ?`);
            if (quit) await win.destroy();
          } finally {
            closing = false;
          }
        });
        if (gone) u();
        else off = u;
      } catch {
        /* hors de Tauri */
      }
    })();
    return () => {
      gone = true;
      off?.();
      offFlush?.();
      store.dispose();
      ai.setStarter(null);
    };
  });
</script>

<svelte:window onkeydown={onKey} />

<div class="win">
  <header class="bar" data-tauri-drag-region>
    <div class="title" data-tauri-drag-region data-testid="files-title">
      {#if active}
        <span class="name" data-tauri-drag-region>{active.view.name}</span>
        <span class="dir" data-tauri-drag-region title={active.view.path}>{active.view.dir}</span>
      {:else}
        <span class="name" data-tauri-drag-region>Note</span>
      {/if}
    </div>
    <div class="actions">
      {#if active?.view.kind === "markdown"}
        <div class="seg" role="group" aria-label="Affichage">
          <button type="button" class="u segb" class:on={mode === "rich"} aria-pressed={mode === "rich"} onclick={() => setMode("rich")}>Riche</button>
          <button type="button" class="u segb" class:on={mode === "markdown"} aria-pressed={mode === "markdown"} onclick={() => setMode("markdown")}>Markdown</button>
        </div>
      {/if}
      <button type="button" class="u act" onclick={() => void store.openDialog()} title="Ouvrir un fichier (Ctrl+O)">Ouvrir…</button>
      {#if active}
        <button type="button" class="u act" onclick={() => void openTransfer()} data-testid="files-add-to-ws">Ajouter à un espace</button>
      {/if}
      {#if aiAvailable && active}
        <button type="button" class="u act ai" class:on={ai.open} aria-pressed={ai.open} onclick={() => ai.togglePanel()} title="Assistant (Ctrl+J)" data-testid="files-ai">Assistant</button>
      {/if}
    </div>
    <WindowControls />
  </header>

  {#if store.tabs.length}
    <div class="tabs" role="tablist" aria-label="Fichiers ouverts">
      {#each store.tabs as t (t.id)}
        <div class="tab" class:on={t.id === store.activeId} role="presentation">
          <button
            type="button"
            class="u tlabel"
            role="tab"
            aria-selected={t.id === store.activeId}
            title={t.view.path}
            onclick={() => store.activate(t.id)}
            onauxclick={(e) => e.button === 1 && void closeTab(t.id)}
            data-testid="files-tab"
          >
            {t.view.name}{#if store.dirty(t)}<span class="dot" aria-label="modifié">•</span>{/if}
          </button>
          <button type="button" class="u tclose" aria-label="Fermer {t.view.name}" title="Fermer (Ctrl+W)" onclick={() => void closeTab(t.id)}>
            <svg width="9" height="9" viewBox="0 0 14 14" aria-hidden="true"><path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"></path></svg>
          </button>
        </div>
      {/each}
    </div>
  {/if}

  <div class="body">
    <main class="main">
      {#if active}
        {#if active.view.readOnly}
          <div class="banner" role="status" data-testid="files-readonly">{active.view.readOnly}</div>
        {/if}
        {#if active.banner?.kind === "conflict"}
          <div class="banner" role="alert" data-testid="conflict-banner">
            <span>Ce fichier a été modifié hors de Note pendant que vous écriviez.</span>
            <button type="button" class="u btn" onclick={() => void store.reload(active.id)} data-testid="conflict-reload">Recharger</button>
            <button type="button" class="u btn ghost" onclick={() => void store.keepMine(active.id)} data-testid="conflict-keep">Garder ma version</button>
          </div>
        {:else if active.banner?.kind === "removed"}
          <div class="banner" role="alert" data-testid="files-removed">
            <span>Ce fichier a été supprimé ou renommé hors de Note. Votre texte est gardé ici.</span>
            <button type="button" class="u btn" onclick={() => void store.keepMine(active.id)} data-testid="files-save-here">Enregistrer ici</button>
          </div>
        {:else if active.banner?.kind === "error"}
          <div class="banner err" role="alert" data-testid="save-error">
            <span>Non enregistré : {active.banner.message}</span>
            <button type="button" class="u btn" onclick={() => void store.flush(active.id)}>Réessayer</button>
          </div>
        {/if}
      {/if}
      <div class="scroll">
        {#each store.tabs as t (t.id)}
          <FileEditor {store} tab={t} {mode} {spellcheck} {lang} active={t.id === store.activeId} />
        {/each}
        {#if store.loaded && !store.tabs.length}
          <div class="empty">
            <p>Aucun fichier ouvert.</p>
            <button type="button" class="u btn" onclick={() => void store.openDialog()}>Ouvrir un fichier</button>
          </div>
        {/if}
      </div>
    </main>
    {#if aiOpen}
      {#await import("../ai/AiPanel.svelte") then m}
        <m.default onOpenPage={() => {}} {modalOpen} pageTitle={(id) => store.tab(id)?.view.name} noteOnly />
      {/await}
    {/if}
  </div>

  {#if store.toasts.length}
    <div class="toasts" role="status">
      {#each store.toasts as t (t.id)}
        <button type="button" class="u toast {t.kind}" onclick={() => store.dismiss(t.id)}>{t.text}</button>
      {/each}
    </div>
  {/if}
</div>

{#if transfer}
  <div class="scrim" role="presentation" onclick={() => !transfer?.busy && (transfer = null)}></div>
  <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="files-transfer-title" data-testid="files-transfer">
    <h2 id="files-transfer-title">Ajouter « {active?.view.name} » à un espace</h2>
    {#if !transfer.list}
      <p class="muted">Lecture des espaces…</p>
    {:else if !transfer.list.length}
      <p class="muted">Aucun espace : créez-en un depuis la fenêtre principale de Note.</p>
    {:else}
      <div class="wslist" role="radiogroup" aria-label="Espace">
        {#each transfer.list as w (w.id)}
          <label class="ws">
            <input type="radio" name="files-ws" value={w.id} checked={transfer.ws === w.id} onchange={() => transfer && (transfer = { ...transfer, ws: w.id })} />
            <span class="wsname">{w.name}</span>
            <span class="wspath muted">{w.root}</span>
          </label>
        {/each}
      </div>
      <p class="hint muted">
        « Copier » laisse le fichier où il est et crée une page dans l'espace. « Déplacer » range le fichier dans l'espace
        {#if active?.view.kind === "markdown"}(avec son dossier d'images, s'il existe){/if}.
      </p>
    {/if}
    <div class="dbtns">
      <button type="button" class="u btn ghost" disabled={transfer.busy} onclick={() => (transfer = null)}>Annuler</button>
      <button type="button" class="u btn" disabled={!transfer.ws || transfer.busy} onclick={() => void runTransfer("copy")} data-testid="files-copy">Copier</button>
      <button type="button" class="u btn" disabled={!transfer.ws || transfer.busy} onclick={() => void runTransfer("move")} data-testid="files-move">Déplacer</button>
    </div>
  </div>
{/if}

{#if ai.enabled && ai.consentPending}
  {#await import("../ai/AiConsent.svelte") then m}<m.default />{/await}
{/if}

<style>
  .win {
    position: fixed;
    inset: 0;
    display: flex;
    flex-direction: column;
    background: var(--surface);
    color: var(--text);
    font-family: var(--font);
  }
  .bar {
    flex: none;
    height: 40px;
    display: flex;
    align-items: center;
    gap: 12px;
    padding-left: 14px;
    border-bottom: 1px solid var(--border);
    background: var(--bg);
  }
  .title {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: baseline;
    gap: 10px;
    white-space: nowrap;
    overflow: hidden;
  }
  .name {
    font-weight: 600;
    font-size: 13.5px;
  }
  .dir {
    color: var(--muted);
    font-size: 12px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .act {
    padding: 4px 10px;
    border-radius: 6px;
    font-size: 12.5px;
    color: var(--text-2);
  }
  .act:hover,
  .act.on {
    background: var(--hover);
    color: var(--text);
  }
  .act.ai.on {
    color: var(--accent);
  }
  .seg {
    display: flex;
    background: var(--surface-2);
    border-radius: 7px;
    padding: 2px;
  }
  .segb {
    padding: 3px 9px;
    border-radius: 5px;
    font-size: 12px;
    color: var(--muted);
  }
  .segb.on {
    background: var(--surface);
    color: var(--text);
    box-shadow: var(--shadow-tab);
  }
  .tabs {
    flex: none;
    display: flex;
    gap: 2px;
    padding: 6px 10px 0;
    background: var(--bg);
    border-bottom: 1px solid var(--border);
    overflow-x: auto;
  }
  .tab {
    display: flex;
    align-items: center;
    max-width: 240px;
    border-radius: 7px 7px 0 0;
    color: var(--muted);
  }
  .tab.on {
    background: var(--surface);
    color: var(--text);
  }
  .tab:hover:not(.on) {
    background: var(--hover);
  }
  .tlabel {
    padding: 6px 4px 7px 12px;
    font-size: 12.5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .dot {
    margin-left: 5px;
    color: var(--accent);
  }
  .tclose {
    display: grid;
    place-items: center;
    width: 20px;
    height: 20px;
    margin-right: 6px;
    border-radius: 4px;
  }
  .tclose:hover {
    background: var(--tabx-hover);
  }
  .body {
    flex: 1;
    min-height: 0;
    display: flex;
  }
  .main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .scroll {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
  .banner {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 16px;
    font-size: 13px;
    background: var(--accent-soft);
    color: var(--text);
  }
  .banner.err {
    background: var(--danger-soft);
    color: var(--danger);
  }
  .banner span {
    flex: 1;
  }
  .btn {
    padding: 5px 12px;
    border-radius: 6px;
    font-size: 12.5px;
    background: var(--primary);
    color: var(--primary-text);
  }
  .btn.ghost {
    background: transparent;
    color: var(--text);
    box-shadow: inset 0 0 0 1px var(--border);
  }
  .btn:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .empty {
    display: grid;
    justify-items: center;
    gap: 12px;
    margin-top: 18vh;
    color: var(--muted);
  }
  .toasts {
    position: fixed;
    right: 16px;
    bottom: 16px;
    display: grid;
    gap: 8px;
    max-width: 420px;
    z-index: 30;
  }
  .toast {
    padding: 10px 14px;
    border-radius: 8px;
    font-size: 13px;
    background: var(--pill);
    color: var(--pill-text);
    box-shadow: var(--pill-shadow);
  }
  .toast.error {
    background: var(--danger);
  }
  .scrim {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.25);
    z-index: 40;
  }
  .dialog {
    position: fixed;
    top: 14vh;
    left: 50%;
    transform: translateX(-50%);
    width: min(520px, calc(100vw - 32px));
    max-height: 70vh;
    overflow: auto;
    padding: 20px 22px;
    border-radius: 12px;
    background: var(--surface);
    color: var(--text);
    box-shadow: var(--shadow-pop);
    z-index: 41;
  }
  .dialog h2 {
    margin: 0 0 14px;
    font-size: 15px;
  }
  .wslist {
    display: grid;
    gap: 4px;
  }
  .ws {
    display: grid;
    grid-template-columns: auto 1fr;
    column-gap: 10px;
    padding: 8px 10px;
    border-radius: 8px;
    cursor: pointer;
  }
  .ws:hover {
    background: var(--hover);
  }
  .ws input {
    grid-row: span 2;
    align-self: center;
  }
  .wsname {
    font-weight: 500;
    font-size: 13.5px;
  }
  .wspath {
    font-size: 12px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .hint {
    font-size: 12.5px;
    line-height: 1.45;
  }
  .dbtns {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 16px;
  }
</style>
