<script lang="ts">
  // Une zone de la vue scindée (décisions du 27/11, § 6) : sa barre d'onglets, les
  // colonnes de son onglet actif (page + panneaux empilés), les copies des
  // panneaux qui se replient, le panneau des commentaires s'il y a été ouvert,
  // et l'état vide. La zone devient la zone active au focus ou à l'appui ; la
  // zone active est signalée par un léger contour (s'il y a plusieurs zones).
  import { untrack } from "svelte";
  import { app, motionReduced, slideDirection } from "../lib/app.svelte";
  import { fullColumns, MIN_ZONE_PX, type Group } from "../lib/layout";
  import { columnsOf } from "../lib/tabs";
  import CommentsPanel from "./CommentsPanel.svelte";
  import PageIcon from "./PageIcon.svelte";
  import PagePane from "./PagePane.svelte";
  import TabBar from "./TabBar.svelte";

  let {
    group,
    index,
    caps,
    multi,
  }: {
    group: Group;
    /** Position de la zone (0 = la plus à gauche). */
    index: number;
    /** Boutons de fenêtre dans la barre d'onglets (zone la plus à droite). */
    caps: boolean;
    /** Plusieurs zones affichées (contour de la zone active, largeur minimale). */
    multi: boolean;
  } = $props();

  const tab = $derived(group.active >= 0 ? (group.tabs[group.active] ?? null) : null);
  const cols = $derived(tab ? columnsOf(tab) : []);
  const focused = $derived(app.layout.groups[app.layout.focused]?.id === group.id);

  // Largeur de la zone : deux colonnes pleines à partir de 2 × 360 px, sinon une ;
  // les précédentes sont repliées en dos (cliquables). Hystérésis (700 / 740 px) :
  // un glisser de séparateur autour du seuil ne détruit pas l'éditeur à chaque
  // pixel. Tant que la largeur n'est pas mesurée, aucune colonne n'est montée
  // (pas d'éditeur créé puis détruit au premier rendu) ; sans ResizeObserver, 2.
  const canMeasure = typeof ResizeObserver !== "undefined";
  let zoneEl = $state<HTMLElement | null>(null);
  let fullCols = $state<1 | 2 | null>(canMeasure ? null : 2);
  $effect(() => {
    const el = zoneEl;
    if (!el || !canMeasure) return;
    const measure = () => {
      const w = el.clientWidth;
      if (w > 0) fullCols = fullColumns(w, untrack(() => fullCols) ?? undefined);
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  });
  const firstFull = $derived(Math.max(0, cols.length - (fullCols ?? 2)));

  // ---------------------------------------------------------------- animations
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

  // Sens du glissement de la page principale au changement d'onglet de CETTE zone
  // (inR / inL), lu par PagePane à son montage, puis oublié. Onglets repérés par
  // leur identifiant. Pas réactif (lu une fois).
  const slide: { dir: -1 | 0 | 1 } = { dir: 0 };
  let prevTabs: { ids: string[]; active: number } | null = null;
  $effect.pre(() => {
    const ids = group.tabs.map((t) => t.id);
    const active = group.active;
    untrack(() => {
      const before = prevTabs;
      prevTabs = { ids, active };
      slide.dir = before && !motionReduced() ? slideDirection(before.ids, before.active, ids, active) : 0;
      if (slide.dir) setTimeout(() => (slide.dir = 0), 0);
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
    const w = el.offsetWidth;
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
    node.style.flex = `0 0 ${w}px`;
    node.style.width = `${w}px`;
    return { id: ++ghostSeq, node, width: w, scrolls };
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
    const active = group.active;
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

  // Onglet glissé hors de sa barre au-dessus de cette zone (app.dropPreview) :
  // aperçu fantôme de la colonne à venir (moitié gauche ou droite : elle prendra
  // la moitié de la zone), ou de la zone entière qui recevra l'onglet (centre).
  const ghost = $derived.by((): "left" | "right" | "center" | null => {
    const t = app.dropPreview?.target;
    if (!t || t.groupId !== group.id) return null;
    if (t.kind === "edge") return t.side;
    return t.kind === "center" ? "center" : null;
  });

  /** Zone touchée (focus, appui) : elle devient la zone active. */
  const take = () => app.focusGroup(index);
</script>

<div
  class="zone"
  class:multi
  class:focused={multi && focused}
  style:flex-grow={multi ? group.size : undefined}
  style:min-width={multi ? `${MIN_ZONE_PX}px` : undefined}
  role="group"
  aria-label="Colonne {index + 1}"
  data-group={group.id}
  data-testid="zone"
  bind:this={zoneEl}
  onfocusin={take}
  onpointerdowncapture={take}
>
  <TabBar {group} {caps} />
  {#if ghost}<div class="dropghost {ghost}" aria-hidden="true" data-testid="drop-ghost" data-side={ghost}></div>{/if}
  <div class="cols" bind:this={colsEl}>
    <!-- Clé : onglet + page + colonne. Une même page à la même colonne de deux
         onglets donne deux panneaux distincts (curseur, défilement et
         historique propres à chaque onglet, voir viewStates.ts). -->
    {#each fullCols === null ? [] : cols as id, i ((tab?.id ?? "") + ":" + id + ":" + i)}
      {#if i < firstFull}
        {@const m = app.meta(id)}
        <button type="button" class="u colspine" onclick={() => app.closePane(i + (fullCols ?? 2), group.id)} aria-label="Revenir à {m?.title}" title={m?.title}>
          <PageIcon icon={m?.icon ?? ""} folder={m?.isFolder} size={16} />
          <span class="vert">{m?.title}</span>
        </button>
      {:else}
        <PagePane pageId={id} column={i} tabId={tab?.id ?? ""} groupId={group.id} variant={i === 0 ? "main" : "stacked"} slide={slide.dir} />
      {/if}
    {/each}
    {#each paneGhosts as g (g.id)}
      <div class="paneghost paneOut" data-ghost style:width="{g.width}px" style:max-width="{g.width}px" inert aria-hidden="true" use:adopt={g}></div>
    {/each}
    {#if app.commentsPage && app.commentsHost === group.id}
      {#key app.commentsPage}<CommentsPanel pageId={app.commentsPage} />{/key}
    {/if}
    {#if !cols.length && app.ws && (app.restoring || app.loading)}
      <!-- Session en cours de restauration : zone de note vide (pas l'invitation à
           créer une note, qui disparaîtrait aussitôt les onglets rouverts). -->
      <div class="emptystate" role="status" aria-busy="true" aria-label="Restauration des onglets" data-testid="zone-loading"></div>
    {:else if !cols.length && app.ws}
      <div class="emptystate fadein">
        <div class="ecard">
          <h1>{app.ws.name}</h1>
          <p>Ouvrez une note dans la barre latérale, cherchez avec <b>Ctrl K</b>, ou commencez une nouvelle note.</p>
          <button type="button" class="u primary" onclick={() => app.newNote(null, group.id)}>Nouvelle note</button>
        </div>
      </div>
    {/if}
  </div>
</div>

<style>
  .zone {
    position: relative;
    flex: 1 1 0;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
    border-radius: 16px;
  }
  /* Plusieurs zones : largeur minimale MIN_ZONE_PX (style en ligne ; au-delà, la
     rangée défile) ; part de chacune en flex-grow. */
  .zone.multi {
    outline: 1px solid transparent;
    outline-offset: 2px;
    transition: outline-color 0.15s;
  }
  .zone.focused {
    outline-color: var(--accent-line);
  }
  /* Aperçu fantôme du dépôt d'un onglet (au-dessus des panneaux, sans capter le pointeur). */
  .dropghost {
    position: absolute;
    top: 0;
    bottom: 0;
    z-index: 5;
    pointer-events: none;
    border-radius: 14px;
    border: 2px dashed var(--accent);
    background: color-mix(in srgb, var(--accent) 12%, transparent);
    animation: ghostIn 0.14s ease-out;
  }
  .dropghost.left {
    left: 0;
    width: 50%;
  }
  .dropghost.right {
    right: 0;
    width: 50%;
  }
  .dropghost.center {
    left: 0;
    right: 0;
    background: color-mix(in srgb, var(--accent) 6%, transparent);
  }
  @keyframes ghostIn {
    from {
      opacity: 0;
    }
  }
  .cols {
    flex: 1;
    min-height: 0;
    display: flex;
    gap: 8px;
  }
  .paneghost {
    flex: 0 0 auto;
    min-height: 0;
    display: flex;
    overflow: hidden;
    border-radius: 14px;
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
