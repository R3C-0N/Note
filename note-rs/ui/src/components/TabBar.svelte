<script lang="ts">
  // Barre de titre de la maquette (la barre native est retirée : `decorations: false`) :
  // onglets (inactifs transparents, « + »), zone vide de déplacement de la fenêtre,
  // puis boutons de fenêtre.
  // `data-tauri-drag-region="deep"` : tout clic dans l'en-tête déplace la fenêtre
  // (double-clic : agrandir / restaurer), sauf sur les boutons et onglets.
  //
  // Animations de la maquette :
  // - un fond unique (`.ind`) glisse vers l'onglet actif ;
  // - un onglet ouvert s'élargit (tabIn), un onglet fermé se replie (tabOut).
  // La fermeture est immédiate dans `app.tabs` (envoi des modifications, session,
  // indices : rien ne change) ; l'onglet replié est un « fantôme » inerte gardé
  // ~190 ms ici, à son ancienne place. Une seconde fermeture pendant l'animation
  // agit donc sur les vrais onglets. Rien n'est animé si html[data-motion="off"],
  // ni lors d'un changement de masse (chargement de session, changement d'espace).
  import { untrack } from "svelte";
  import type { TabState } from "$bindings";
  import { app } from "../lib/app.svelte";
  import PageIcon from "./PageIcon.svelte";
  import Svg from "./Svg.svelte";
  import WindowControls from "./WindowControls.svelte";

  const OUT_MS = 190; // durée de tabOut (180 ms) + marge
  const IN_MS = 300; // durée de tabIn (240 ms) + marge
  const IND_MS = 340; // l'indicateur suit les largeurs pendant les animations

  type Ghost = { id: number; key: string; pageId: string; after: string | null; width: number };
  type Item =
    | { ghost: false; key: string; pageId: string; index: number }
    | { ghost: true; key: string; pageId: string; width: number };

  const motionOff = () => document.documentElement.dataset.motion === "off";

  /** Clé stable d'un onglet : sa page (et son rang si la page est ouverte deux fois). */
  function keysOf(tabs: TabState[]): string[] {
    const seen = new Map<string, number>();
    return tabs.map((t) => {
      const n = seen.get(t.pageId) ?? 0;
      seen.set(t.pageId, n + 1);
      return n ? `${t.pageId}#${n}` : t.pageId;
    });
  }

  let bar = $state<HTMLElement | null>(null);
  let ind = $state<HTMLElement | null>(null);
  let ghosts = $state<Ghost[]>([]);
  let entering = $state<string[]>([]);
  let prevKeys: string[] | null = null;
  let ghostSeq = 0;

  const keys = $derived(keysOf(app.tabs.tabs));

  // Avant la mise à jour du DOM : l'onglet fermé est encore là, on mesure sa largeur.
  $effect.pre(() => {
    const now = keys;
    untrack(() => {
      const before = prevKeys;
      prevKeys = now;
      if (ghosts.some((g) => now.includes(g.key))) ghosts = ghosts.filter((g) => !now.includes(g.key)); // rouvert entre-temps
      if (!before || motionOff()) return;
      const removed = before.filter((k) => !now.includes(k));
      const added = now.filter((k) => !before.includes(k));
      if (removed.length + added.length !== 1) return; // changement de masse : pas d'animation
      if (added.length) {
        const k = added[0];
        entering = [...entering, k];
        setTimeout(() => (entering = entering.filter((x) => x !== k)), IN_MS);
        return;
      }
      const k = removed[0];
      const at = before.indexOf(k);
      const el = bar?.querySelector<HTMLElement>(`[data-key="${CSS.escape(k)}"]`);
      const id = ++ghostSeq;
      const pageId = k.replace(/#\d+$/, "");
      ghosts = [...ghosts, { id, key: k, pageId, after: at > 0 ? before[at - 1] : null, width: el?.offsetWidth ?? 240 }];
      setTimeout(() => (ghosts = ghosts.filter((g) => g.id !== id)), OUT_MS);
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
      out.push({ ghost: false, key, pageId: app.tabs.tabs[index].pageId, index });
      place(key);
    });
    for (const g of ghosts) if (!placed.has(g.id)) out.push({ ghost: true, key: `~${g.id}`, pageId: g.pageId, width: g.width });
    return out;
  });

  // --- Indicateur glissant -----------------------------------------------------
  let indInit = false;
  let raf = 0;

  function syncInd() {
    if (!ind || !bar) return;
    const a = bar.querySelector<HTMLElement>(".tab.active");
    if (!a) {
      ind.style.opacity = "0";
      return;
    }
    // Première apparition (ou animations coupées) : se placer sans glisser.
    const snap = !indInit || ind.style.opacity === "0" || motionOff();
    if (snap) ind.style.transition = "none";
    ind.style.width = `${a.offsetWidth}px`;
    ind.style.height = `${a.offsetHeight}px`;
    ind.style.transform = `translate(${a.offsetLeft}px, ${a.offsetTop}px)`;
    ind.style.opacity = "1";
    if (snap) {
      void ind.offsetWidth;
      ind.style.transition = "";
      indInit = true;
    }
  }

  /** Suit l'onglet actif image par image pendant `ms` (largeurs animées par tabIn/tabOut). */
  function runInd(ms: number) {
    cancelAnimationFrame(raf);
    const end = performance.now() + ms;
    const frame = () => {
      syncInd();
      if (performance.now() < end) raf = requestAnimationFrame(frame);
    };
    frame();
  }

  // Après la mise à jour du DOM : onglet actif, liste ou titres changés.
  $effect(() => {
    void items;
    void app.tabs.active;
    for (const it of items) void app.shownMeta(it.pageId)?.title;
    untrack(() => runInd(motionOff() ? 0 : IND_MS));
  });

  // Fenêtre redimensionnée (onglets rétrécis) : se recaler sans glisser.
  $effect(() => {
    if (!bar) return;
    const ro = new ResizeObserver(() => syncInd());
    ro.observe(bar);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
    };
  });
</script>

<header class="titlebar" data-tauri-drag-region="deep">
  <div role="tablist" aria-label="Pages ouvertes" class="bar" data-testid="tabbar" bind:this={bar}>
    <div class="ind" aria-hidden="true" bind:this={ind}></div>
    {#each items as it (it.key)}
      {@const m = app.shownMeta(it.pageId)}
      {#if it.ghost}
        <!-- Onglet en cours de fermeture : inerte, sans rôle (absent de l'arbre d'accessibilité). -->
        <div class="tab out" aria-hidden="true" inert style:--w="{it.width}px">
          <span class="u lbl">
            <span class="ti"><PageIcon icon={m?.icon ?? ""} folder={m?.isFolder} size={15} /></span>
            <span class="ell">{m?.title ?? "…"}</span>
          </span>
          <span class="u x"><Svg name="tab-close" size={16} color="var(--muted)" /></span>
        </div>
      {:else}
        {@const i = it.index}
        {@const active = i === app.tabs.active}
        <div
          class="tab"
          class:active
          class:in={entering.includes(it.key)}
          role="presentation"
          data-key={it.key}
          data-tauri-drag-region="false"
          onauxclick={(e) => e.button === 1 && app.closeTab(i)}
        >
          <button type="button" role="tab" aria-selected={active} class="u lbl" title={m?.title} onclick={() => app.activateTab(i)}>
            <span class="ti"><PageIcon icon={m?.icon ?? ""} folder={m?.isFolder} size={15} /></span>
            <span class="ell">{m?.title ?? "…"}</span>
          </button>
          <button type="button" class="u x" aria-label="Fermer {m?.title ?? 'l’onglet'}" title="Fermer (Ctrl+W)" onclick={() => app.closeTab(i)}>
            <Svg name="tab-close" size={16} color="var(--muted)" />
          </button>
        </div>
      {/if}
    {/each}
    <button type="button" aria-label="Nouvel onglet (nouvelle note)" title="Nouvelle note (Ctrl+N)" class="u plus" onclick={() => app.newNote(null)}>+</button>
  </div>
  <div class="drag" aria-hidden="true"></div>
  <div class="caps"><WindowControls /></div>
</header>

<style>
  .titlebar {
    display: flex;
    align-items: center;
    min-width: 0;
    margin-top: -4px;
    flex: 0 0 auto;
  }
  /* Sans retour à la ligne ; 2 px de marge verticale pour l'ombre de l'indicateur. */
  .bar {
    position: relative;
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    padding: 2px 4px;
    margin: -2px 0;
    overflow: hidden;
  }
  /* Zone de déplacement : au moins 24 px entre les onglets et les boutons. */
  .drag {
    flex: 1;
    align-self: stretch;
    min-width: 24px;
  }
  /* Boutons de fenêtre collés au coin haut-droit (marge de la fenêtre : 8 px). */
  .caps {
    align-self: flex-start;
    margin: -4px -8px 0 0;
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
  :global(html[data-motion="off"]) .ind {
    transition: none;
  }
  :global(html[data-motion="off"]) .tab {
    animation: none;
    transition: none;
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
