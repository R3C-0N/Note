<script lang="ts">
  // Barre de titre de la maquette (la barre native est retirée : `decorations: false`) :
  // onglets (inactifs transparents, « + »), zone vide de déplacement de la fenêtre,
  // puis boutons de fenêtre.
  // `data-tauri-drag-region="deep"` : tout clic dans l'en-tête déplace la fenêtre
  // (double-clic : agrandir / restaurer), sauf sur les boutons et onglets.
  //
  // Animations de la maquette :
  // - un fond unique (`.ind`) glisse vers l'onglet actif ;
  // - un onglet ouvert s'élargit (tabIn), un onglet fermé se replie (tabOut) ;
  // - glisser un onglet le déplace : il suit le pointeur, les onglets qu'il croise
  //   s'écartent (tabDrag.svelte.ts) ; au relâché il se pose à sa nouvelle place ;
  // - sorti de la barre (vue scindée), il devient une pilule qui suit le pointeur et
  //   se dépose dans une autre zone ou une nouvelle colonne (`app.dropPreview` : les
  //   onglets de la barre visée s'écartent, EditorGroup montre la colonne à venir).
  // La fermeture est immédiate dans `app.layout` (envoi des modifications, session,
  // indices : rien ne change) ; l'onglet replié est un « fantôme » inerte gardé
  // ~190 ms ici, à son ancienne place. Une seconde fermeture pendant l'animation
  // agit donc sur les vrais onglets. Rien n'est animé si les animations sont coupées
  // (motionReduced : réglage « Jamais », ou « Système » + mouvement réduit), ni lors
  // d'un changement de masse (chargement de session, changement d'espace).
  import { tick, untrack } from "svelte";
  import { app, motionReduced } from "../lib/app.svelte";
  import type { Group } from "../lib/layout";
  import type { DropPreview, DropTarget } from "../lib/app.svelte";
  import type { Box, SplitTarget, ZoneGeom } from "../lib/splitTarget";
  import { TabDrag } from "../lib/tabDrag.svelte";
  import ContextMenu, { type MenuItem } from "./ContextMenu.svelte";
  import PageIcon from "./PageIcon.svelte";
  import Svg from "./Svg.svelte";

  // Une barre par zone de la vue scindée : elle montre et agit sur `group`. Les
  // boutons de fenêtre sont posés par App au coin haut-droit de la fenêtre
  // (toujours visibles) ; la barre de la zone la plus à droite (`caps`) leur
  // garde la place. Chaque barre reste déplaçable par son espace vide.
  let { group, caps = true }: { group: Group; caps?: boolean } = $props();

  const OUT_MS = 190; // durée de tabOut (180 ms) + marge
  const IN_MS = 300; // durée de tabIn (240 ms) + marge
  const IND_MS = 340; // l'indicateur suit les largeurs pendant les animations

  type Ghost = { id: number; key: string; pageId: string; after: string | null; width: number };
  type Item =
    | { ghost: false; key: string; pageId: string; index: number }
    | { ghost: true; key: string; pageId: string; width: number };

  // Clé stable par onglet : son identifiant (`Tab.id`). Une même page peut être
  // ouverte deux fois, et un onglet déplacé garde son nœud (pas d'animation
  // d'ouverture ni de fermeture pour un simple réordonnancement).
  const keys = $derived(group.tabs.map((t) => t.id));

  let bar = $state<HTMLElement | null>(null);
  let ind = $state<HTMLElement | null>(null);
  let ghosts = $state<Ghost[]>([]);
  let entering = $state<string[]>([]);
  let prevKeys: string[] | null = null;
  let prevPage = new Map<string, string>();
  let ghostSeq = 0;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  function later(fn: () => void, ms: number) {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
  }

  // Avant la mise à jour du DOM : l'onglet fermé est encore là, on mesure sa largeur.
  $effect.pre(() => {
    const now = keys;
    untrack(() => {
      const before = prevKeys;
      const pageOf = prevPage;
      prevKeys = now;
      prevPage = new Map(now.map((k, i) => [k, group.tabs[i]?.pageId ?? ""]));
      // Pas d'animation au premier affichage ni au chargement d'une session (0 → n onglets).
      if (!before || before.length === 0 || motionReduced()) return;
      const removed = before.filter((k) => !now.includes(k));
      const added = now.filter((k) => !before.includes(k));
      if (removed.length + added.length !== 1) return; // changement de masse : pas d'animation
      if ((added[0] ?? removed[0]) === app.movedTab) return; // onglet passé d'une zone à l'autre
      if (added.length) {
        const k = added[0];
        entering = [...entering, k];
        later(() => (entering = entering.filter((x) => x !== k)), IN_MS);
        return;
      }
      const k = removed[0];
      const at = before.indexOf(k);
      const el = bar?.querySelector<HTMLElement>(`[data-key="${k}"]`);
      const id = ++ghostSeq;
      ghosts = [...ghosts, { id, key: k, pageId: pageOf.get(k) ?? "", after: at > 0 ? before[at - 1] : null, width: el?.offsetWidth ?? 240 }];
      later(() => (ghosts = ghosts.filter((g) => g.id !== id)), OUT_MS);
    });
  });

  /** Onglets réels + fantômes, chacun après l'onglet qui le précédait. */
  const items = $derived.by((): Item[] => {
    const out: Item[] = [];
    const placed = new Set<number>();
    const place = (after: string | null) => {
      for (const g of ghosts) {
        if (g.after !== after || placed.has(g.id)) continue;
        placed.add(g.id);
        out.push({ ghost: true, key: `~${g.id}`, pageId: g.pageId, width: g.width });
        place(g.key);
      }
    };
    place(null);
    keys.forEach((key, index) => {
      out.push({ ghost: false, key, pageId: group.tabs[index].pageId, index });
      place(key);
    });
    for (const g of ghosts) if (!placed.has(g.id)) out.push({ ghost: true, key: `~${g.id}`, pageId: g.pageId, width: g.width });
    return out;
  });

  // --- Glisser pour réordonner -----------------------------------------------------
  const SETTLE_MS = 180; // pose d'un onglet déplacé (même durée que l'écartement)
  const EASE = "cubic-bezier(0.2, 0.8, 0.2, 1)";
  /** Onglet déplacé par un glisser : sa pose est animée par `drop`, pas par le FLIP générique. */
  let dropped: string | null = null;

  // Zones mesurées au dernier déplacement (identifiants, dans l'ordre de la rangée).
  let zoneIds: string[] = [];
  /** Géométrie des zones pour le mode détaché (positions de mise en page des onglets). */
  function measureZones(): { zones: ZoneGeom[]; source: number; rowWidth: number; view: Box } | null {
    const els = [...document.querySelectorAll<HTMLElement>(".zone[data-group]")];
    if (!els.length) return null;
    zoneIds = els.map((z) => z.dataset.group ?? "");
    const zones = els.map((z): ZoneGeom => {
      const zr = z.getBoundingClientRect();
      const head = z.querySelector<HTMLElement>(".titlebar");
      const hr = head?.getBoundingClientRect() ?? zr;
      const b = z.querySelector<HTMLElement>("[data-testid='tabbar']");
      const br = b?.getBoundingClientRect();
      const mids = b && br ? [...b.querySelectorAll<HTMLElement>(":scope > .tab[data-key]")].map((t) => br.left + t.offsetLeft - b.scrollLeft + t.offsetWidth / 2) : [];
      return { zone: { left: zr.left, right: zr.right, top: zr.top, bottom: zr.bottom }, bar: { left: hr.left, right: hr.right, top: hr.top, bottom: hr.bottom }, mids };
    });
    // Partie visible de la rangée (elle défile si les zones ne tiennent pas) ;
    // largeur disponible comptée panneau latéral replié (app.rowRoom).
    const vr = (els[0].parentElement ?? els[0]).getBoundingClientRect();
    return { zones, source: zoneIds.indexOf(group.id), rowWidth: app.rowRoom(), view: { left: vr.left, right: vr.right, top: vr.top, bottom: vr.bottom } };
  }
  const samePreview = (a: DropPreview | null, b: DropPreview | null): boolean =>
    a === b || (!!a && !!b && a.tabId === b.tabId && a.width === b.width && JSON.stringify(a.target) === JSON.stringify(b.target));
  /** Cible du contrôleur (index de zone) en cible de l'app (identifiant de zone). */
  function byId(t: SplitTarget): DropTarget | { kind: "refuse"; groupId: string } {
    const groupId = zoneIds[t.group] ?? "";
    if (t.kind === "bar") return { kind: "bar", groupId, index: t.index };
    if (t.kind === "edge") return { kind: "edge", groupId, side: t.side };
    if (t.kind === "center") return { kind: "center", groupId };
    return { kind: "refuse", groupId };
  }

  const drag = new TabDrag({
    out: {
      zones: measureZones,
      row: () => bar?.closest<HTMLElement>(".zone")?.parentElement ?? null,
      preview: (t, detached, step) => {
        const next = detached && drag.dragId ? { tabId: drag.dragId, width: step, target: t ? byId(t) : null } : null;
        // Réaffecté seulement si la cible change (pas de mise à jour à chaque déplacement du pointeur).
        if (!samePreview(app.dropPreview, next)) app.dropPreview = next;
      },
      drop: (id, t) => {
        const target = byId(t);
        if (target.kind !== "refuse") app.dropTab(id, target);
      },
    },
    bar: () => bar,
    tabEls: () => (bar ? [...bar.querySelectorAll<HTMLElement>(":scope > .tab[data-key]")] : []),
    ids: () => group.tabs.map((t) => t.id),
    drop: (id, to, left) => {
      const from = group.tabs.findIndex((t) => t.id === id);
      if (from < 0) return;
      dropped = id;
      // Comme Chrome et VS Code : l'onglet glissé devient l'onglet actif.
      app.moveTab(from, to, { activate: true, groupId: group.id });
      // Pose : l'onglet part de là où il a été lâché et glisse jusqu'à sa place.
      void tick().then(() => {
        dropped = null;
        const el = bar?.querySelector<HTMLElement>(`[data-key="${id}"]`);
        const d = el ? left - el.offsetLeft : 0;
        if (el && d) slide(el, d);
      });
    },
  });
  $effect(() => () => drag.destroy());

  /** Glisse `el` de `d` px jusqu'à sa place ; le fond de l'onglet actif suit au même rythme. */
  function slide(el: HTMLElement, d: number) {
    if (motionReduced() || typeof el.animate !== "function") return;
    el.animate([{ transform: `translateX(${d}px)` }, { transform: "none" }], { duration: SETTLE_MS, easing: EASE });
    if (ind) {
      ind.style.transitionDuration = `${SETTLE_MS}ms`;
      later(() => ind && (ind.style.transitionDuration = ""), SETTLE_MS + 40);
    }
    runInd(SETTLE_MS + 40);
  }

  // Déplacement sans glisser (Ctrl+Maj+PgPréc/PgSuiv) : mêmes onglets, autre ordre.
  // Positions notées avant la mise à jour du DOM, puis chaque onglet glisse de
  // l'ancienne à la nouvelle (FLIP).
  let prevOrder: string[] = [];
  $effect.pre(() => {
    const now = keys;
    untrack(() => {
      const before = prevOrder;
      prevOrder = now;
      if (dropped || !bar || motionReduced()) return;
      if (now.length !== before.length || now.every((k, i) => k === before[i]) || !now.every((k) => before.includes(k))) return;
      const from = new Map<string, number>();
      for (const el of bar.querySelectorAll<HTMLElement>(":scope > .tab[data-key]")) from.set(el.dataset.key!, el.offsetLeft);
      void tick().then(() => {
        for (const [k, left] of from) {
          const el = bar?.querySelector<HTMLElement>(`[data-key="${k}"]`);
          const d = el ? left - el.offsetLeft : 0;
          if (el && d) slide(el, d);
        }
      });
    });
  });

  /** Onglet venu d'une autre zone au-dessus de cette barre : les onglets à partir de `index` s'écartent. */
  const incoming = $derived.by(() => {
    const p = app.dropPreview;
    return p && p.target?.kind === "bar" && p.target.groupId === group.id ? { index: p.target.index, width: p.width } : null;
  });
  const inShift = (i: number): number => (incoming && i >= incoming.index ? incoming.width : 0);
  /** Décalage total d'un onglet : glisser dans la barre, ou onglet venu d'ailleurs. */
  const shiftAt = (i: number): number => drag.shift(i) + inShift(i);

  /** Appui sur un onglet : début possible d'un glisser (pas depuis la croix de fermeture). */
  function tabDown(e: PointerEvent, id: string) {
    if ((e.target as Element | null)?.closest?.(".x")) return;
    drag.down(e, id);
  }

  // --- Menu contextuel d'un onglet -------------------------------------------------
  let menu = $state<{ x: number; y: number; items: MenuItem[] } | null>(null);

  function tabMenu(e: MouseEvent, i: number) {
    if (drag.active) return;
    e.preventDefault();
    menu = { x: e.clientX, y: e.clientY, items: app.tabMenuItems(i, group.id) };
  }

  // --- Indicateur glissant et défilement -----------------------------------------
  let indInit = false;
  let raf = 0;

  /** Place l'indicateur sous l'onglet actif ; `snap` : sans glisser. */
  function syncInd(snap = false) {
    if (!ind || !bar) return;
    const a = bar.querySelector<HTMLElement>(".tab.active");
    if (!a) {
      ind.style.opacity = "0";
      return;
    }
    // Première apparition, recalage (redimensionnement) ou animations coupées : sans glisser.
    // Onglet actif tenu : le fond le suit sans retard.
    const held = drag.active && drag.from === group.active;
    if (held && drag.detached) {
      ind.style.opacity = "0"; // onglet actif parti en pilule
      return;
    }
    snap ||= !indInit || ind.style.opacity === "0" || motionReduced() || (held && !drag.detached);
    if (snap) ind.style.transition = "none";
    ind.style.width = `${a.offsetWidth}px`;
    ind.style.height = `${a.offsetHeight}px`;
    ind.style.transform = `translate(${a.offsetLeft + shiftAt(group.active)}px, ${a.offsetTop}px)`;
    ind.style.opacity = "1";
    if (snap) {
      void ind.offsetWidth;
      ind.style.transition = "";
      indInit = true;
    }
  }

  /** Fait défiler la barre pour que l'onglet actif soit entièrement visible. */
  function revealActive() {
    bar?.querySelector<HTMLElement>(".tab.active")?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }

  /** Suit l'onglet actif image par image pendant `ms` (largeurs animées par tabIn/tabOut). */
  function runInd(ms: number) {
    cancelAnimationFrame(raf);
    const end = performance.now() + ms;
    const frame = () => {
      syncInd();
      revealActive();
      if (performance.now() < end) raf = requestAnimationFrame(frame);
    };
    frame();
  }

  // Après la mise à jour du DOM : onglet actif, liste ou titres changés.
  $effect(() => {
    void items;
    void group.active;
    for (const it of items) void app.shownMeta(it.pageId)?.title;
    untrack(() => runInd(motionReduced() ? 0 : IND_MS));
  });

  // Pendant un glisser : le fond suit l'onglet actif (tenu, ou écarté).
  $effect(() => {
    void drag.dx;
    void drag.to;
    void drag.returning;
    void drag.detached;
    void incoming;
    untrack(() => syncInd());
  });

  // Fenêtre redimensionnée (onglets rétrécis) : se recaler sans glisser.
  // Molette verticale ⇒ défilement horizontal des onglets.
  $effect(() => {
    const el = bar;
    if (!el) return;
    const ro = new ResizeObserver(() => syncInd(true));
    ro.observe(el);
    const wheel = (e: WheelEvent) => {
      if (e.deltaY === 0 || Math.abs(e.deltaX) > Math.abs(e.deltaY) || el.scrollWidth <= el.clientWidth) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => {
      ro.disconnect();
      el.removeEventListener("wheel", wheel);
      cancelAnimationFrame(raf);
      for (const t of timers) clearTimeout(t);
      timers.clear();
    };
  });
</script>

<header class="titlebar" data-tauri-drag-region="deep">
  <div class="tabs">
    <div role="tablist" aria-label="Pages ouvertes" class="bar" data-testid="tabbar" bind:this={bar}>
      <div class="ind" aria-hidden="true" bind:this={ind}></div>
      {#each items as it (it.key)}
        {@const m = app.shownMeta(it.pageId)}
        {#if it.ghost}
          <!-- Onglet en cours de fermeture : inerte, sans rôle (absent de l'arbre d'accessibilité). -->
          <div class="tab out" aria-hidden="true" inert style:--w="{it.width}px">
            <span class="u lbl">
              <span class="ti"><PageIcon icon={m?.icon ?? ""} folder={m?.isFolder} size={15} pageId={it.pageId} /></span>
              <span class="ell">{m?.title ?? "…"}</span>
            </span>
            <span class="u x"><Svg name="tab-close" size={16} color="var(--muted)" /></span>
          </div>
        {:else}
          {@const i = it.index}
          {@const active = i === group.active}
          {@const dx = shiftAt(i)}
          {@const held = drag.active && drag.from === i}
          <div
            class="tab"
            class:active
            class:in={entering.includes(it.key)}
            class:held
            class:gone={held && drag.detached}
            class:moving={(drag.active || drag.returning || app.dropPreview !== null) && !(held && !drag.detached)}
            style:transform={dx ? `translateX(${dx}px)` : undefined}
            role="presentation"
            data-key={it.key}
            data-tauri-drag-region="false"
            onpointerdown={(e) => tabDown(e, it.key)}
            onauxclick={(e) => e.button === 1 && app.closeTab(i, group.id)}
            oncontextmenu={(e) => tabMenu(e, i)}
          >
            <button type="button" role="tab" aria-selected={active} class="u lbl" title={m?.title} onclick={() => app.activateTab(i, group.id)}>
              <span class="ti"><PageIcon icon={m?.icon ?? ""} folder={m?.isFolder} size={15} pageId={it.pageId} /></span>
              <span class="ell">{m?.title ?? "…"}</span>
            </button>
            <button type="button" class="u x" aria-label="Fermer {m?.title ?? 'l’onglet'}" title="Fermer (Ctrl+W)" onclick={() => app.closeTab(i, group.id)}>
              <Svg name="tab-close" size={16} color="var(--muted)" />
            </button>
          </div>
        {/if}
      {/each}
    </div>
    <!-- Hors de la zone qui défile : toujours visible. -->
    <button type="button" aria-label="Nouvel onglet (nouvelle note)" title="Nouvelle note (Ctrl+N)" class="u plus" onclick={() => app.newNote(null, group.id)}>+</button>
  </div>
  <div class="drag" aria-hidden="true"></div>
  {#if caps}<div class="capspace" aria-hidden="true"></div>{/if}
</header>

{#if drag.detached && drag.dragId}
  <!-- Onglet sorti de la barre : pilule qui suit le pointeur (vue scindée). -->
  {@const t = group.tabs.find((x) => x.id === drag.dragId)}
  {@const m = t ? app.shownMeta(t.pageId) : undefined}
  <div class="pill" class:refuse={drag.target?.kind === "refuse"} aria-hidden="true" data-testid="tab-drag-pill" style:left="{drag.px}px" style:top="{drag.py}px">
    <span class="ti"><PageIcon icon={m?.icon ?? ""} folder={m?.isFolder} size={15} pageId={t?.pageId} /></span>
    <span class="ell">{m?.title ?? "…"}</span>
  </div>
{/if}
{#if menu}<ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => (menu = null)} />{/if}

<style>
  .titlebar {
    display: flex;
    align-items: center;
    min-width: 0;
    margin-top: -4px;
    flex: 0 0 auto;
  }
  /* Onglets qui défilent + « + » toujours visible à leur droite. */
  .tabs {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    padding-right: 4px;
  }
  /* Sans retour à la ligne : défilement horizontal (molette, onglet actif ramené
     en vue), sans barre visible ; 2 px de marge verticale pour l'ombre de l'indicateur. */
  .bar {
    position: relative;
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    padding: 2px 4px;
    margin: -2px 0;
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
    scroll-padding-inline: 4px;
  }
  .bar::-webkit-scrollbar {
    display: none;
  }
  /* Zone de déplacement : au moins 24 px entre les onglets et les boutons. */
  .drag {
    flex: 1;
    align-self: stretch;
    min-width: 24px;
  }
  /* Place des boutons de fenêtre (3 × 46 px, posés par App au coin de la fenêtre,
     8 px de marge de fenêtre déduits) : déplaçable comme l'espace vide. */
  .capspace {
    flex: 0 0 130px;
    align-self: stretch;
  }
  /* Fond de l'onglet actif : un seul, qui glisse (translate + largeur). */
  .ind {
    position: absolute;
    left: 0;
    top: 0;
    width: 0;
    height: 36px;
    border-radius: 10px;
    background: var(--surface);
    box-shadow: var(--shadow-tab);
    opacity: 0;
    pointer-events: none;
    z-index: 0;
    transition:
      transform 0.28s cubic-bezier(0.2, 0.8, 0.2, 1),
      width 0.28s cubic-bezier(0.2, 0.8, 0.2, 1),
      height 0.28s,
      opacity 0.2s;
  }
  .tab {
    position: relative;
    z-index: 1;
    /* Glisser au doigt ou au stylet : pas de défilement natif pendant l'appui. */
    touch-action: none;
    display: flex;
    align-items: center;
    flex: 0 1 auto;
    min-height: 36px;
    min-width: 72px;
    padding-right: 6px;
    border-radius: 10px;
    max-width: 240px;
    overflow: hidden;
    transition: background 0.15s;
  }
  /* Glisser : les onglets croisés s'écartent (transition), l'onglet tenu suit le pointeur. */
  .tab.moving {
    transition:
      background 0.15s,
      transform 0.18s cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  .tab.held {
    z-index: 2;
  }
  /* Onglet parti en pilule (mode détaché) : sa place se referme (les suivants avancent). */
  .tab.gone {
    opacity: 0;
    pointer-events: none;
  }
  .pill {
    position: fixed;
    z-index: 70;
    transform: translate(-50%, -50%);
    pointer-events: none;
    display: flex;
    align-items: center;
    gap: 8px;
    max-width: 240px;
    min-height: 36px;
    padding: 0 14px 0 12px;
    border-radius: 10px;
    background: var(--surface);
    box-shadow: var(--shadow-pop);
    color: var(--text);
    font-weight: 600;
    white-space: nowrap;
    opacity: 0.95;
    transition: opacity 0.15s;
  }
  .pill.refuse {
    opacity: 0.6;
  }
  .tab.held:not(.active) {
    background: rgba(255, 255, 255, 0.55);
  }
  :global(:root[data-theme="dark"]) .tab.held:not(.active) {
    background: rgba(255, 255, 255, 0.06);
  }
  .tab:not(.active):hover {
    background: rgba(255, 255, 255, 0.55);
  }
  :global(:root[data-theme="dark"]) .tab:not(.active):hover {
    background: rgba(255, 255, 255, 0.06);
  }
  .tab.in {
    min-width: 0;
    animation: tabIn 0.24s cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  .tab.out {
    min-width: 0;
    pointer-events: none;
    animation: tabOut 0.18s cubic-bezier(0.4, 0, 1, 1) forwards;
  }
  /* La marge négative absorbe l'espace (gap) de l'onglet : pas de saut au retrait. */
  @keyframes tabIn {
    from {
      max-width: 0;
      opacity: 0;
      margin-right: -4px;
    }
    to {
      max-width: 240px;
      opacity: 1;
      margin-right: 0;
    }
  }
  @keyframes tabOut {
    from {
      max-width: var(--w, 240px);
    }
    to {
      max-width: 0;
      opacity: 0;
      padding: 0;
      margin-right: -4px;
    }
  }
  .lbl {
    min-height: 36px;
    padding: 0 6px 0 12px;
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--text-2);
    min-width: 0;
    white-space: nowrap;
    transition: color 0.2s;
  }
  .active .lbl {
    color: var(--text);
    font-weight: 600;
  }
  .ti {
    display: grid;
    opacity: 0.85;
  }
  .active .ti {
    opacity: 1;
  }
  .ell {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* Croix toujours visible ; 20×20 avec un glyphe de 16 px ⇒ décalage entier (2 px). */
  .x {
    width: 20px;
    height: 20px;
    border-radius: 6px;
    display: grid;
    place-content: center;
    flex: 0 0 auto;
    transition: background 0.15s;
  }
  .x:hover {
    background: var(--tabx-hover);
  }
  .plus {
    position: relative;
    z-index: 1;
    width: 36px;
    height: 36px;
    border-radius: 10px;
    display: grid;
    place-content: center;
    color: var(--muted);
    font-size: 18px;
    flex: 0 0 auto;
  }
  .plus:hover {
    background: rgba(255, 255, 255, 0.55);
  }
  :global(:root[data-theme="dark"]) .plus:hover {
    background: rgba(255, 255, 255, 0.06);
  }
</style>
