<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { app, motionReduced, slideDirection } from "./lib/app.svelte";
  import { resizeHooks, SIDEBAR_SPINE, SidebarResize, sidebarWidthOf } from "./lib/sidebarResize.svelte";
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

  // ---------------------------------------------------------------- animations
  // Maquette « Panneaux — stacked panes ». Toutes coupées si motionReduced()
  // (réglage « Jamais », ou « Système » + mouvement réduit de Windows).
  const timers = new Set<ReturnType<typeof setTimeout>>();
  function later(fn: () => void, ms: number) {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
  }
  $effect(() => () => {
    for (const t of timers) clearTimeout(t);
    timers.clear();
  });

  // Repli de la navigation vers son dos : un seul conteneur dont la largeur passe
  // de celle de la barre latérale à 52 px (.32 s). Au repli, la navigation s'efface
  // (.14 s) puis le dos apparaît (.18 s après .16 s) ; au dépliage, le dos s'efface
  // (.1 s) et la navigation réapparaît (.2 s après .14 s). L'élément qui s'efface
  // reste monté (inerte) le temps de son fondu seulement : ensuite, comme avant,
  // un seul des deux existe (`data-testid="sidebar"` ou `"spine"`).
  const NAV_FADE_MS = 150; // fondu de la navigation (140 ms) + marge
  const SPINE_FADE_MS = 110; // fondu du dos (100 ms) + marge
  const NAV_MS = 360; // changement de largeur (320 ms) + marge
  const navWidth = $derived(sidebarWidthOf(app.sidebarWidth));
  let navLeaving = $state(false);
  let spineLeaving = $state(false);
  let navEntering = $state(false);
  let navMoving = $state(false);
  let prevNavOpen: boolean | null = null;
  let navGen = 0;

  $effect.pre(() => {
    const open = navOpen;
    // Session pas encore chargée (démarrage, changement d'espace) : repli ou dépliage
    // restaurés tels quels, sans animation.
    const ready = app.booted && !!app.ws && !app.switching;
    untrack(() => {
      const before = prevNavOpen;
      prevNavOpen = open;
      if (before === null || before === open) return;
      const gen = ++navGen;
      if (!ready || motionReduced()) {
        navLeaving = spineLeaving = navEntering = navMoving = false;
        return;
      }
      navMoving = true;
      navLeaving = !open;
      spineLeaving = open;
      navEntering = open;
      later(() => gen === navGen && ((navLeaving = false), (spineLeaving = false)), open ? SPINE_FADE_MS : NAV_FADE_MS);
      later(() => gen === navGen && ((navMoving = false), (navEntering = false)), NAV_MS);
    });
  });

  // Poignée du bord droit (décisions du 27/11, § 2) : glisser = largeur (sans
  // transition), relâcher sous 160 px = repli vers le dos, clic simple = replier /
  // déplier. Depuis le dos, glisser vers la droite redéplie à la largeur relâchée
  // (pas quand le dos est imposé par des panneaux empilés : clic seulement).
  const stacked = $derived(!!(tab && tab.panes.length));
  const resize = new SidebarResize(resizeHooks(app, () => navOpen, () => app.W));
  $effect(() => () => resize.destroy());
  // Bascule de workspace pendant un appui sur la poignée : annulé sans attendre le prochain mouvement.
  $effect(() => {
    void app.W;
    untrack(() => resize.keyChanged());
  });
  // Largeur de la boîte (dos compris) et de la barre latérale pendant un glisser.
  const navBasis = $derived(resize.live ?? (navOpen ? navWidth : SIDEBAR_SPINE));
  const sideWidth = $derived(navOpen && resize.live !== null ? resize.live : navWidth);
  function gripDown(e: PointerEvent) {
    resize.down(e, { width: navOpen ? navWidth : SIDEBAR_SPINE, collapsed: !navOpen, canDrag: navOpen || !stacked });
  }

  /** Navigation montée par un dépliage : un seul fondu (celui de `.navlayer.enter`), pas aussi le `fadein` de Sidebar. */
  function singleFade(layer: HTMLElement) {
    if (navEntering) layer.querySelector<HTMLElement>(":scope > .nav")?.style.setProperty("animation", "none");
  }

  // Sens du glissement de la page principale au changement d'onglet (inR / inL),
  // lu par PagePane à son montage, puis oublié. Onglets repérés par leur identifiant.
  let prevTabs: { ids: string[]; active: number } | null = null;
  $effect.pre(() => {
    const ids = app.focusedGroup.tabs.map((t) => t.id);
    const active = app.focusedGroup.active;
    untrack(() => {
      const before = prevTabs;
      prevTabs = { ids, active };
      app.slideDir = before && !motionReduced() ? slideDirection(before.ids, before.active, ids, active) : 0;
      if (app.slideDir) setTimeout(() => (app.slideDir = 0), 0);
    });
  });

  // Panneau empilé refermé : retiré tout de suite de l'état (envoi des
  // modifications, session, seconde fermeture : rien ne change, comme les onglets
  // de TabBar) ; une copie inerte du panneau, à largeur figée, se replie ~220 ms
  // à sa place (paneOut).
  const PANE_OUT_MS = 230; // paneOut (220 ms) + marge
  type PaneGhost = { id: number; node: HTMLElement; width: number; scrolls: [number, number, number][] };
  let colsEl = $state<HTMLDivElement | null>(null);
  let paneGhosts = $state<PaneGhost[]>([]);
  let prevCols: { active: number; ids: string[]; firstFull: number } | null = null;
  let ghostSeq = 0;

  /**
   * Copie inerte d'un panneau, que tests et sélecteurs écartent : racine `div`
   * (plus de `section.pane-stacked` ; la classe reste pour le style), marquée
   * `data-ghost`, sans identifiants (data-testid, data-page…) ni rôles ou libellés
   * ARIA. Position de défilement notée pour la lui rendre.
   */
  const STRIP = new Set(["id", "role", "data-testid", "data-page", "data-col", "data-save-state", "data-id", "data-node"]);
  function ghostOf(el: HTMLElement): PaneGhost {
    const width = el.offsetWidth;
    const scrolls: [number, number, number][] = [];
    [el, ...el.querySelectorAll<HTMLElement>("*")].forEach((n, i) => {
      if (n.scrollTop || n.scrollLeft) scrolls.push([i, n.scrollTop, n.scrollLeft]);
    });
    const copy = el.cloneNode(true) as HTMLElement;
    const node = document.createElement("div");
    node.className = copy.className;
    node.append(...copy.childNodes);
    for (const n of [node, ...node.querySelectorAll<HTMLElement>("*")]) {
      for (const a of [...n.attributes]) {
        if (STRIP.has(a.name) || a.name.startsWith("aria-")) n.removeAttribute(a.name);
      }
    }
    node.classList.remove("paneIn");
    node.dataset.ghost = "";
    node.style.flex = `0 0 ${width}px`;
    node.style.width = `${width}px`;
    return { id: ++ghostSeq, node, width, scrolls };
  }

  /** Insère la copie et lui rend la position de défilement de l'original. */
  function adopt(host: HTMLElement, g: PaneGhost) {
    host.appendChild(g.node);
    const all = [g.node, ...g.node.querySelectorAll<HTMLElement>("*")];
    for (const [i, top, left] of g.scrolls) {
      const n = all[i];
      if (n) {
        n.scrollTop = top;
        n.scrollLeft = left;
      }
    }
  }

  // Avant la mise à jour du DOM : les panneaux refermés sont encore là.
  $effect.pre(() => {
    const ids = cols;
    const ff = firstFull;
    const active = app.focusedGroup.active;
    untrack(() => {
      const before = prevCols;
      prevCols = { active, ids: [...ids], firstFull: ff };
      if (!before || !colsEl || motionReduced()) return;
      // Même onglet, colonnes de droite retirées (la pile restante est un préfixe).
      if (before.active !== active || ids.length >= before.ids.length || !ids.every((x, i) => before.ids[i] === x)) return;
      const out: PaneGhost[] = [];
      for (let k = Math.max(ids.length, before.firstFull); k < before.ids.length; k++) {
        const el = colsEl.querySelector<HTMLElement>(`:scope > section[data-col="${k}"]`);
        if (el) out.push(ghostOf(el));
      }
      if (!out.length) return;
      paneGhosts = [...paneGhosts, ...out];
      const gone = new Set(out.map((g) => g.id));
      later(() => (paneGhosts = paneGhosts.filter((g) => !gone.has(g.id))), PANE_OUT_MS);
    });
  });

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
    } else if (e.ctrlKey && e.shiftKey && !e.altKey && (e.key === "PageUp" || e.key === "PageDown")) {
      // Déplace l'onglet actif d'un cran (alternative clavier au glisser).
      e.preventDefault();
      app.moveActiveTab(e.key === "PageUp" ? -1 : 1);
    } else if (e.ctrlKey && k === "w") {
      e.preventDefault();
      if (app.focusedGroup.active >= 0) app.closeTab(app.focusedGroup.active);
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
    <div class="navbox" class:moving={navMoving} class:clip={navMoving || !navOpen} style:flex-basis="{navBasis}px">
      {#if navOpen || navLeaving}
        <div class="navlayer" class:leave={!navOpen} class:enter={navOpen && navEntering} class:dim={navOpen && resize.collapsing} inert={!navOpen} use:singleFade>
          <Sidebar width={sideWidth} resizing={resize.active} />
        </div>
      {/if}
      {#if !navOpen || spineLeaving}
        <button
          type="button"
          class="u spine"
          class:leave={navOpen}
          class:enter={!navOpen}
          inert={navOpen}
          onclick={() => app.expandSidebar()}
          aria-label="Déplier la navigation"
          data-testid="spine"
        >
          <WsAvatar name={app.ws.name} icon={app.ws.icon} />
          <span class="vert">{app.ws.name} · Notes</span>
        </button>
      {/if}
      {#if !navMoving}
        <!-- Ouverte : dans l'espace de 8 px entre panneau et éditeur (hors de la boîte, pas
             rognée, sans mordre sur la glissière de l'arbre) ; repliée : dans le dos.
             Séparateur au pointeur seulement (pas de raccourci clavier, décisions du 27/11). -->
        <div
          class="grip"
          class:in={!navOpen}
          class:on={resize.active}
          class:nodrag={!navOpen && stacked}
          role="separator"
          aria-orientation="vertical"
          aria-label={navOpen ? "Redimensionner ou replier la navigation" : "Déplier la navigation"}
          onpointerdown={gripDown}
          data-testid="sidebar-grip"
        ></div>
      {/if}
    </div>

    <div class="work">
      <TabBar />
      <div class="cols" bind:this={colsEl}>
        <!-- Clé : onglet + page + colonne. Une même page à la même colonne de deux
             onglets donne deux panneaux distincts (curseur, défilement et
             historique propres à chaque onglet, voir viewStates.ts). -->
        {#each cols as id, i ((tab?.id ?? "") + ":" + id + ":" + i)}
          {#if i < firstFull}
            {@const m = app.meta(id)}
            <button type="button" class="u colspine" onclick={() => app.closePane(i + 2)} aria-label="Revenir à {m?.title}" title={m?.title}>
              <PageIcon icon={m?.icon ?? ""} folder={m?.isFolder} size={16} />
              <span class="vert">{m?.title}</span>
            </button>
          {:else}
            <PagePane pageId={id} column={i} tabId={tab?.id ?? ""} variant={i === 0 ? "main" : "stacked"} />
          {/if}
        {/each}
        {#each paneGhosts as g (g.id)}
          <div class="paneghost paneOut" data-ghost style:width="{g.width}px" style:max-width="{g.width}px" inert aria-hidden="true" use:adopt={g}></div>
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
  /* Navigation et son dos dans un même conteneur dont la largeur s'anime. Contenu
     rogné seulement pendant l'animation et replié (menus de la barre latérale libres). */
  .navbox {
    position: relative;
    flex: 0 0 auto;
    min-width: 0;
    min-height: 0;
    display: flex;
    background: var(--surface);
    border-radius: 14px;
  }
  /* Largeur animée seulement pendant un repli / dépliage (pas au chargement de session). */
  .navbox.moving {
    transition: flex-basis 0.32s cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  .navbox.clip {
    overflow: hidden;
  }
  .navlayer {
    flex: 0 0 auto;
    min-height: 0;
    display: flex;
    transition: opacity 0.12s;
  }
  /* Glisser de la poignée sous le seuil de repli : le relâché repliera. */
  .navlayer.dim {
    opacity: 0.45;
  }
  .grip {
    position: absolute;
    z-index: 5;
    top: 14px;
    bottom: 14px;
    right: -8px; /* = gap de .shell */
    width: 8px;
    cursor: col-resize;
    touch-action: none;
  }
  .grip.in {
    right: 0;
    width: 6px;
  }
  .grip.nodrag {
    cursor: pointer;
  }
  .grip::after {
    content: "";
    position: absolute;
    top: 0;
    bottom: 0;
    left: 3px;
    width: 2px;
    border-radius: 1px;
    background: var(--accent-line);
    opacity: 0;
    transition: opacity 0.15s;
  }
  .grip.in::after {
    left: 2px;
  }
  .grip:hover::after {
    opacity: 1;
    transition-delay: 0.15s;
  }
  .grip.on::after {
    opacity: 1;
    background: var(--accent);
    transition-delay: 0s;
  }
  @keyframes navShow {
    from {
      opacity: 0;
    }
  }
  @keyframes navHide {
    to {
      opacity: 0;
    }
  }
  .navlayer.enter {
    animation: navShow 0.2s ease-out 0.14s both;
  }
  .navlayer.leave {
    animation: navHide 0.14s ease-in forwards;
  }
  .spine.enter {
    animation: navShow 0.18s ease-out 0.16s both;
  }
  .spine.leave {
    animation: navHide 0.1s ease-in forwards;
  }
  .paneghost {
    flex: 0 0 auto;
    min-height: 0;
    display: flex;
    overflow: hidden;
    border-radius: 14px;
  }
  .spine {
    position: absolute;
    inset: 0;
    width: 52px;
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
