<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { app, motionReduced } from "./lib/app.svelte";
  import { isSqueezed, navFitMax, navOpenFor, ZONE_GAP } from "./lib/layout";
  import { resizeHooks, SIDEBAR_MIN, SIDEBAR_SPINE, SidebarResize, sidebarWidthOf } from "./lib/sidebarResize.svelte";
  import Dialogs from "./components/Dialogs.svelte";
  import EditorGroup from "./components/EditorGroup.svelte";
  import SettingsDialog from "./components/SettingsDialog.svelte";
  import Sidebar from "./components/Sidebar.svelte";
  import Splitter from "./components/Splitter.svelte";
  import UpdateBanner from "./components/UpdateBanner.svelte";
  import WindowControls from "./components/WindowControls.svelte";
  import WorkspacePicker from "./components/WorkspacePicker.svelte";
  import WsAvatar from "./components/WsAvatar.svelte";
  import AiPanel, { aiPanelWidth, aiShortcut, commentsFit, shellWidthBeside } from "./components/ai/AiPanel.svelte";
  import AiConsent from "./components/ai/AiConsent.svelte";
  import BootSkeleton from "./components/BootSkeleton.svelte";
  import { ai } from "./lib/ai/service.svelte";

  onMount(() => void app.init());

  // Thème appliqué à la racine (réglage, ou celui de Windows pour « Système »).
  // Avant le chargement des réglages : celui que Rust a lu au lancement
  // (window_theme.rs), comme la couleur de la fenêtre, sans éclair d'un autre thème.
  // Réglages chargés = objet `app.settings` remplacé (ou démarrage fini, même en échec).
  const bootTheme = (window as { __NOTE_BOOT_THEME__?: "light" | "dark" }).__NOTE_BOOT_THEME__;
  const defaultSettings = untrack(() => app.settings);
  $effect(() => {
    const loaded = app.booted || app.settings !== defaultSettings;
    document.documentElement.dataset.theme = loaded || !bootTheme ? app.theme : bootTheme;
  });

  // Nombre de brouillons non enregistrés gardés (observable par les tests E2E).
  $effect(() => {
    document.documentElement.dataset.drafts = String(Object.keys(app.drafts).length);
  });

  // Zones de la vue scindée (colonnes côte à côte, chacune avec sa barre d'onglets).
  const groups = $derived(app.layout.groups);

  // Fenêtre étroite : si les zones ne tiennent pas à MIN_ZONE_PX à côté de la
  // barre latérale, celle-ci se replie d'abord (sans toucher au réglage) ; si
  // elles ne tiennent toujours pas, la rangée de zones défile. Aucune zone n'est
  // fermée d'office. Une demande de l'utilisateur (dos, Ctrl+K, dépliage) gagne :
  // le panneau se rouvre et les zones défilent (`app.navForced`).
  let shellEl = $state<HTMLElement | null>(null);
  let shellWidth = $state(0);
  $effect(() => {
    const el = shellEl;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => (shellWidth = el.clientWidth));
    ro.observe(el);
    shellWidth = el.clientWidth;
    return () => ro.disconnect();
  });
  // Panneau Assistant (global, à droite des zones) : sa largeur est retirée de
  // celle de la fenêtre pour la navigation et les zones.
  const aiWidth = $derived(aiPanelWidth(shellWidth));
  // Assistant désactivé dans les réglages : aucun point d'entrée (`ai.enabled`).
  const aiOpen = $derived(ai.enabled && ai.open && !!app.ws);
  const layoutWidth = $derived(aiOpen && shellWidth > 0 ? shellWidthBeside(shellWidth, aiWidth) : shellWidth);
  /** Largeur maximale du panneau latéral pour que les zones tiennent (Infinity : une zone). */
  const fitMax = $derived(navFitMax(layoutWidth, groups.length));
  const squeezed = $derived(isSqueezed(layoutWidth, sidebarWidthOf(app.sidebarWidth), groups.length));
  // Les zones tiennent de nouveau : la demande d'ouverture est oubliée (le repli automatique reviendra).
  $effect(() => {
    if (!squeezed && !aiOpen) untrack(() => app.navForced && (app.navForced = false));
  });

  // Repli automatique vers le dos dès qu'une zone a des panneaux empilés, et
  // pendant que l'Assistant est ouvert (le dos le redéplie : demande explicite).
  const navOpen = $derived(navOpenFor({ anyStacked: app.anyStacked, collapsed: app.sidebarCollapsed, squeezed: squeezed || aiOpen, forced: app.navForced }));

  // Commentaires et Assistant ensemble si la largeur le permet (décision Q17) :
  // sinon, l'Assistant qui s'ouvre (ou la fenêtre qui rétrécit) ferme les
  // commentaires ; des commentaires ouverts ensuite masquent l'Assistant (sa
  // réponse en cours continue, Ctrl+J le rouvre).
  let prevAiOpen = false;
  let prevComments: string | null = null;
  $effect(() => {
    const open = aiOpen;
    const page = app.commentsPage;
    const w = shellWidth;
    const n = groups.length;
    untrack(() => {
      const opened = open && !prevAiOpen;
      const commentsOpened = page !== null && page !== prevComments;
      prevAiOpen = open;
      prevComments = page;
      // L'Assistant replie la navigation : une ancienne demande de dépliage est oubliée.
      if (opened) app.navForced = false;
      if (!open || page === null || commentsFit(w, n)) return;
      if (commentsOpened && !opened) ai.open = false;
      else app.commentsPage = null;
    });
  });
  // Sélecteur décidé une fois le démarrage terminé (espace actif ouvert ou absent).
  const showPicker = $derived(app.booted && !app.loading && (!app.ws || app.pickerOpen));
  // Démarrage ou restauration de session en cours : coquille inerte (clics, glisser,
  // raccourcis) pour qu'aucune action ne se perde sous la session restaurée.
  const busy = $derived(app.loading || app.restoring);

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
    const ready = app.booted && !app.loading && !!app.ws && !app.switching;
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
  const stacked = $derived(app.anyStacked);
  // Largeur bornée à ce que les zones tolèrent (si c'est possible) : relâcher la
  // poignée ne replie pas le panneau sous le curseur ; sinon les zones défilent.
  const clampNav = (w: number) => (fitMax >= SIDEBAR_MIN ? Math.min(w, fitMax) : w);
  const resize = new SidebarResize(
    resizeHooks(
      {
        collapseSidebar: () => app.collapseSidebar(),
        expandSidebar: () => app.expandSidebar(),
        setSidebarWidth: (w) => app.setSidebarWidth(clampNav(w)),
      },
      () => navOpen,
      () => app.W,
    ),
  );
  $effect(() => () => resize.destroy());
  // Bascule de workspace pendant un appui sur la poignée : annulé sans attendre le prochain mouvement.
  $effect(() => {
    void app.W;
    untrack(() => resize.keyChanged());
  });
  // Largeur de la boîte (dos compris) et de la barre latérale pendant un glisser.
  const live = $derived(resize.live === null ? null : clampNav(resize.live));
  const navBasis = $derived(live ?? (navOpen ? navWidth : SIDEBAR_SPINE));
  const sideWidth = $derived(navOpen && live !== null ? live : navWidth);
  function gripDown(e: PointerEvent) {
    resize.down(e, { width: navOpen ? navWidth : SIDEBAR_SPINE, collapsed: !navOpen, canDrag: navOpen || !stacked });
  }

  /** Navigation montée par un dépliage : un seul fondu (celui de `.navlayer.enter`), pas aussi le `fadein` de Sidebar. */
  function singleFade(layer: HTMLElement) {
    if (navEntering) layer.querySelector<HTMLElement>(":scope > .nav")?.style.setProperty("animation", "none");
  }

  /** Largeur (px) partagée entre les zones (séparateurs exclus), pour les séparateurs. */
  let workEl = $state<HTMLElement | null>(null);
  const zonesWidth = () => [...(workEl?.querySelectorAll<HTMLElement>(":scope > .zone") ?? [])].reduce((n, z) => n + z.offsetWidth, 0);

  /** Un dialogue de l'app est ouvert (raccourcis neutralisés, Échap lui revient). */
  const modalOpen = () => !!(app.settingsOpen || app.confirmReq || app.promptReq || ai.consentPending);

  function keydown(e: KeyboardEvent) {
    // Ctrl+J d'abord : toujours neutralisé (téléchargements de WebView2), même sans espace.
    // Démarrage ou restauration de session en cours : la coquille est inerte (`busy`).
    if (aiShortcut(e, !app.ws || busy || showPicker || modalOpen())) return;
    if (!app.ws || busy || showPicker) return;
    // Ctrl+Alt+→ / Ctrl+\ (touche physique) / Ctrl+1…8 ; rien sous un dialogue modal.
    if (app.zoneKey(e)) return;
    const k = e.key.toLowerCase();
    if (e.ctrlKey && k === "k") {
      e.preventDefault();
      // Toujours accès à la recherche : panneau rouvert s'il le faut (panneaux
      // empilés refermés, réglage de repli, fenêtre étroite).
      if (navOpen) app.searchFocus++;
      else void app.openSearch();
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

<!-- Démarrage progressif : fond uni tant que les réglages (thème, mise en page) ne
     sont pas lus, puis la structure en squelette pendant l'ouverture de l'espace
     (aucun espace enregistré : le sélecteur suivra, pas de squelette). -->
{#if !app.booted || (app.loading && !app.ws && !app.workspaces.length)}
  <div class="boot" aria-busy="true"></div>
{:else if showPicker}
  <WorkspacePicker />
{:else if app.ws && !(app.loading && app.sessionPending)}
  <div class="shell" class:busy bind:this={shellEl}>
    <div class="navbox" class:moving={navMoving} class:clip={navMoving || !navOpen} inert={busy} style:flex-basis="{navBasis}px">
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

    <div class="work" class:multi={groups.length > 1} inert={busy} aria-busy={busy} bind:this={workEl}>
      {#each groups as g, i (g.id)}
        {#if i > 0}<Splitter sep={i - 1} total={zonesWidth} />{/if}
        <EditorGroup group={g} index={i} caps={!aiOpen && i === groups.length - 1} multi={groups.length > 1} />
      {/each}
    </div>
    {#if aiOpen}
      <AiPanel width={aiWidth} onOpenPage={(id) => app.openPage(id)} {modalOpen} pageTitle={(id) => app.shownMeta(id)?.title} />
    {/if}
    <!-- Boutons de fenêtre : coin haut-droit de la fenêtre, hors de la rangée de zones
         qui défile (toujours visibles) ; la barre d'onglets de droite leur garde la place. -->
    <div class="caps"><WindowControls /></div>
  </div>
{:else if app.loading}
  <BootSkeleton />
{/if}

{#if app.settingsOpen}<SettingsDialog />{/if}
{#if ai.enabled && ai.consentPending}<AiConsent />{/if}
<UpdateBanner />
<Dialogs />

<style>
  .boot {
    height: 100%;
    background: var(--bg);
  }
  /* Chargement : curseur d'attente discret sur la coquille inerte. */
  .shell.busy {
    cursor: progress;
  }
  .shell {
    position: relative;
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
  .spine:hover {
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
  }
  /* Plusieurs zones qui ne tiennent pas à leur largeur minimale : la rangée défile
     (horizontalement seulement ; rien ne déborde verticalement). Marge intérieure
     pour le contour de la zone active (3 px) et la barre d'onglets remontée de 4 px,
     compensée à l'extérieur : rien n'est rogné, pas de barre si tout tient. */
  .work.multi {
    overflow-x: auto;
    overflow-y: hidden;
    padding: 4px 3px 3px;
    margin: -4px -3px -3px;
  }
  .caps {
    position: absolute;
    z-index: 6;
    top: 0;
    right: 0;
  }
</style>
