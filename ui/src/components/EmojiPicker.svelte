<script lang="ts">
  // Sélecteur d'icône : recherche, teinte de peau, « Retirer », fermer ; onglets de
  // catégories ; grille 8 colonnes du jeu Unicode complet (emoji.ts / emojiData.ts).
  // La grille est virtualisée : lignes de hauteur fixe, seules celles proches de la
  // zone visible sont dans le DOM (≈ 15 lignes au lieu de ~250).
  import {
    HEAD_H,
    loadEmojiCategories,
    layoutRows,
    loadTone,
    saveTone,
    scrollExtent,
    searchEmojis,
    SUGGESTIONS,
    TONE_SWATCHES,
    visibleRange,
    withTone,
    type Emoji,
    type EmojiCategory,
  } from "../lib/emoji";
  import { untrack } from "svelte";
  import { placeFloating } from "../lib/floating";
  import Svg from "./Svg.svelte";
  import AiOrb from "./ai/AiOrb.svelte";

  let {
    onPick,
    onRemove,
    onClose,
    style = "",
    anchor,
    suggest,
  }: {
    onPick: (e: string, from?: DOMRect) => void;
    onRemove: () => void;
    onClose: () => void;
    style?: string;
    /**
     * Facultatif : panneau flottant (`position: fixed`) ancré à cet élément, placé
     * par `placeFloating` et suivi à chaque image (panneau redimensionné ou replié,
     * fenêtre redimensionnée). Refermé si l'ancre quitte le DOM ou si un conteneur
     * extérieur défile (l'ancre partirait hors de vue). Sans ancre : placement par
     * `style` dans le parent, comme avant.
     */
    anchor?: () => Element | null;
    /**
     * Emojis suggérés par l'assistant (lot 10b) : bouton « Suggérer », sur
     * demande seulement ; absent : pas de bouton. Annulé à la fermeture.
     */
    suggest?: (signal: AbortSignal) => Promise<string[]>;
  } = $props();

  // Suggestions de l'assistant : jamais automatiques (clic sur « Suggérer »).
  let sugState = $state<"idle" | "busy" | "done" | "error">("idle");
  let sugList = $state<string[]>([]);
  let sugError = $state("");
  let sugCtl: AbortController | null = null;
  function runSuggest() {
    if (!suggest || sugState === "busy") return;
    sugCtl?.abort();
    const ctl = new AbortController();
    sugCtl = ctl;
    sugState = "busy";
    sugError = "";
    suggest(ctl.signal).then(
      (list) => {
        if (ctl.signal.aborted) return;
        sugList = list.slice(0, 8);
        sugState = "done";
      },
      (e: unknown) => {
        if (ctl.signal.aborted) return;
        sugError = e instanceof Error ? e.message : String(e);
        sugState = "error";
      },
    );
  }
  $effect(() => () => sugCtl?.abort());

  const COLS = 8;
  /** Hauteur de la zone qui défile (fixe : pas de mesure, rendu identique en test). */
  const VIEW_H = 288;

  let q = $state("");
  let tone = $state(loadTone());
  let toneOpen = $state(false);
  let cats = $state<EmojiCategory[]>([SUGGESTIONS]);
  let scrollTop = $state(0);
  let root: HTMLDivElement;
  let scroller = $state<HTMLDivElement>();

  loadEmojiCategories().then(
    (all) => (cats = [SUGGESTIONS, ...all]),
    () => {}, // morceau introuvable : on garde les suggestions
  );

  let results = $derived(q.trim() ? searchEmojis(cats, q) : null);
  let layout = $derived(
    layoutRows(results ? [{ id: "results", label: results.length ? "Résultats" : "Aucun résultat", icon: "", emojis: results }] : cats, COLS),
  );
  // Hors recherche : marge basse pour que l'onglet de la dernière catégorie amène son titre en haut.
  let extent = $derived(results ? layout.height : scrollExtent(layout.rows, layout.height, VIEW_H));
  let range = $derived(visibleRange(layout.rows, scrollTop, VIEW_H));
  let shown = $derived(layout.rows.slice(range[0], range[1]));
  /** Catégorie dont le titre est le dernier passé sous le haut de la zone. */
  let activeId = $derived.by(() => {
    let id = layout.rows[0]?.kind === "h" ? layout.rows[0].id : "";
    for (const r of layout.rows) {
      if (r.top > scrollTop + 1) break;
      if (r.kind === "h") id = r.id;
    }
    return id;
  });

  // Nouvelle recherche : retour en haut.
  $effect(() => {
    void results;
    if (scroller) scroller.scrollTop = 0;
    scrollTop = 0;
  });

  function jump(id: string) {
    const h = layout.rows.find((r) => r.kind === "h" && r.id === id);
    if (h && scroller) {
      scroller.scrollTop = h.top;
      scrollTop = h.top;
    }
  }

  function setTone(t: number) {
    tone = t;
    saveTone(t);
    toneOpen = false;
  }

  function pick(x: Emoji, el?: HTMLElement) {
    onPick(withTone(x, tone), el?.getBoundingClientRect());
  }

  function onSearchKey(e: KeyboardEvent) {
    if (e.key === "Enter" && results?.length) {
      e.preventDefault();
      pick(results[0], scroller?.querySelector<HTMLElement>(".grid .emo") ?? undefined);
    } else if (e.key === "Escape" && q) {
      // Échap vide d'abord la recherche ; il ne ferme le panneau que si elle est vide.
      e.preventDefault();
      q = "";
    }
  }

  $effect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      // Appui sur l'ancre (icône) : c'est son clic qui referme, pas de réouverture.
      if (anchor?.()?.contains(t)) return;
      if (root && !root.contains(t)) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !e.defaultPrevented && onClose();
    const t = setTimeout(() => document.addEventListener("mousedown", onDown), 0);
    document.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(t);
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  });

  // Reste dans la fenêtre : s'il dépasse en bas, le panneau remonte (sans passer
  // au-dessus du haut de la fenêtre). Recalculé quand sa hauteur change (teintes,
  // onglets masqués pendant la recherche) et au redimensionnement.
  const MARGIN = 8;
  let shiftY = $state(0);
  function place() {
    if (!root || anchor) return;
    const r = root.getBoundingClientRect();
    const top = r.top + shiftY;
    const over = r.bottom + shiftY - (window.innerHeight - MARGIN);
    shiftY = over > 0 ? Math.min(over, Math.max(0, top - MARGIN)) : 0;
  }
  $effect(() => {
    if (anchor) return; // ancré : placé et suivi par `placeFloating` (plus bas)
    void toneOpen;
    void !results;
    untrack(place);
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  });

  // Mode ancré : position recalculée à chaque image si l'ancre ou la taille bouge.
  let fixedAt = $state<{ x: number; y: number; side: string } | null>(null);
  $effect(() => {
    const get = anchor;
    if (!get) return;
    let raf = 0;
    let last = "";
    const follow = () => {
      const a = get();
      if (!a || !a.isConnected) return onClose();
      if (root) {
        const r = a.getBoundingClientRect();
        const w = root.offsetWidth;
        const h = root.offsetHeight;
        const key = [r.left, r.top, r.right, r.bottom, w, h, window.innerWidth, window.innerHeight].join();
        if (key !== last) {
          last = key;
          fixedAt = placeFloating(r, { width: w, height: h }, { width: window.innerWidth, height: window.innerHeight });
        }
      }
      raf = requestAnimationFrame(follow);
    };
    follow();
    // Défilement d'un conteneur de l'ancre (arbre) ou du document : l'ancre file, le
    // panneau se referme. Défilement ailleurs (éditeur, onglets) ou de sa grille : ignoré.
    const onScroll = (e: Event) => {
      const t = e.target;
      const a = get();
      if (t === document || t === window || (t instanceof Node && !!a && t !== a && t.contains(a))) onClose();
    };
    document.addEventListener("scroll", onScroll, true);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("scroll", onScroll, true);
      // Fermeture (Échap, choix, clic extérieur, défilement) : focus rendu à l'ancre s'il
      // était dans le panneau ou est retombé sur `body` (pas s'il est parti ailleurs).
      const active = document.activeElement;
      const a = get();
      if (a instanceof HTMLElement && a.isConnected && (!active || active === document.body || root?.contains(active))) a.focus();
    };
  });

  // Focus explicite dans la recherche (pas `autofocus`) : sans ancre au montage ;
  // ancré, après le premier placement (panneau masqué jusque-là, `focus()` échouerait).
  let searchEl = $state<HTMLInputElement | null>(null);
  let focused = false;
  $effect(() => {
    if (focused || !searchEl || (anchor && !fixedAt)) return;
    focused = true;
    searchEl.focus();
  });
</script>

<div
  class="pickIn pop"
  class:floating={!!anchor}
  role="dialog"
  aria-label="Choisir une icône"
  bind:this={root}
  style={anchor ? undefined : style}
  style:margin-top={shiftY ? `${-shiftY}px` : null}
  style:left={fixedAt ? `${fixedAt.x}px` : null}
  style:top={fixedAt ? `${fixedAt.y}px` : null}
  style:visibility={anchor && !fixedAt ? "hidden" : null}
  data-floating={anchor ? "" : undefined}
  data-side={fixedAt?.side}
  data-testid="emoji-picker"
>
  <div class="row">
    <label class="search">
      <Svg name="search" size={13} color="var(--muted)" />
      <input type="search" placeholder="Chercher un emoji" aria-label="Chercher un emoji" bind:this={searchEl} bind:value={q} onkeydown={onSearchKey} />
    </label>
    <button
      type="button"
      class="u x ico tone"
      aria-label="Teinte de peau"
      aria-expanded={toneOpen}
      title="Teinte de peau"
      onclick={() => (toneOpen = !toneOpen)}>{TONE_SWATCHES[tone]}</button
    >
    {#if suggest}
      <button
        type="button"
        class="u txt sug"
        onclick={runSuggest}
        disabled={sugState === "busy"}
        aria-label="Suggérer des emojis avec l'assistant"
        title="Suggérer des emojis d'après le titre de la note"
        data-testid="emoji-suggest"><AiOrb state={sugState === "busy" ? "write" : "idle"} size={16} label="Assistant" />Suggérer</button
      >
    {/if}
    <button type="button" class="u txt" onclick={onRemove}>Retirer</button>
    <button type="button" class="u x" onclick={onClose} aria-label="Fermer"><Svg name="close" size={10} color="var(--muted)" /></button>
  </div>
  {#if sugState !== "idle"}
    <div class="sugrow" role="status" aria-live="polite" data-testid="emoji-suggestions">
      {#if sugState === "busy"}
        <span class="sugmsg">Recherche d'emojis…</span>
      {:else if sugState === "error"}
        <span class="sugmsg">{sugError}</span>
      {:else}
        <span class="sr">Emojis suggérés</span>
        {#each sugList as e (e)}
          <button type="button" class="u emo ico" aria-label="Choisir {e}" data-emoji={e} onclick={(ev) => onPick(e, ev.currentTarget.getBoundingClientRect())}>{e}</button>
        {/each}
      {/if}
    </div>
  {/if}
  {#if toneOpen}
    <div class="tones" role="radiogroup" aria-label="Teinte de peau">
      {#each TONE_SWATCHES as sw, i (i)}
        <button type="button" class="u emo ico" role="radio" aria-checked={tone === i} aria-label="Teinte {i}" class:on={tone === i} onclick={() => setTone(i)}
          >{sw}</button
        >
      {/each}
    </div>
  {/if}
  {#if !results}
    <div class="tabs" role="tablist" aria-label="Catégories">
      {#each cats as c (c.id)}
        <button type="button" class="u tab ico" role="tab" aria-selected={activeId === c.id} aria-label={c.label} title={c.label} onclick={() => jump(c.id)}
          >{c.icon}</button
        >
      {/each}
    </div>
  {/if}
  <div class="scroll" bind:this={scroller} onscroll={(e) => (scrollTop = e.currentTarget.scrollTop)} style:height="{VIEW_H}px" data-testid="emoji-scroll">
    <div class="extent" style:height="{extent}px">
      {#each shown as r (r.kind === "h" ? "h:" + r.id : r.key)}
        {#if r.kind === "h"}
          <div class="label" style:top="{r.top}px" style:height="{HEAD_H}px">{r.label}</div>
        {:else}
          <div class="grid" style:top="{r.top}px">
            {#each r.emojis as x (x.e)}
              {@const e = withTone(x, tone)}
              <button type="button" class="u emo ico" title={x.n} aria-label={x.n} data-emoji={e} onclick={(ev) => pick(x, ev.currentTarget)}>{e}</button>
            {/each}
          </div>
        {/if}
      {/each}
    </div>
  </div>
</div>

<style>
  .pop {
    position: absolute;
    z-index: 30;
    width: 300px;
    padding: 10px;
    border-radius: 14px;
    background: var(--surface);
    box-shadow: var(--shadow-pop);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  /* Ancré (arbre) : par-dessus toute l'interface, infobulle comprise. */
  .pop.floating {
    position: fixed;
    z-index: 1200;
  }
  .row {
    display: flex;
    gap: 6px;
    align-items: center;
  }
  .search {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 34px;
    padding: 0 10px;
    border-radius: 8px;
    background: var(--surface-2);
  }
  .search input {
    all: unset;
    flex: 1;
    min-width: 0;
    width: 100%;
    font-size: 13px;
  }
  .txt {
    min-height: 34px;
    padding: 0 10px;
    border-radius: 8px;
    font-size: 13px;
    color: var(--muted);
  }
  .txt:hover,
  .x:hover {
    background: var(--hover);
  }
  .x {
    flex: none;
    width: 34px;
    height: 34px;
    border-radius: 8px;
    display: grid;
    place-content: center;
  }
  .tone {
    font-size: 17px;
  }
  .sug {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 0 8px 0 6px;
  }
  .sug:disabled {
    opacity: 0.6;
  }
  .sugrow {
    display: grid;
    grid-template-columns: repeat(8, minmax(0, 1fr));
    gap: 2px;
    padding: 2px;
    border-radius: 10px;
    background: linear-gradient(90deg, var(--ai-gen-bg-1, #eef8f8), var(--ai-gen-bg-2, #f3f0ff));
    min-height: 38px;
    align-items: center;
  }
  .sugmsg {
    grid-column: 1 / -1;
    padding: 0 8px;
    font-size: 12.5px;
    color: var(--muted);
  }
  .sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
  }
  .tones {
    display: grid;
    grid-template-columns: repeat(6, minmax(0, 1fr));
    gap: 2px;
    padding: 2px;
    border-radius: 10px;
    background: var(--surface-2);
  }
  .tones .on {
    background: var(--hover);
    box-shadow: inset 0 0 0 1.5px var(--muted);
  }
  .tabs {
    display: flex;
    justify-content: space-between;
    border-bottom: 1px solid var(--hover);
    padding-bottom: 4px;
  }
  .tab {
    width: 26px;
    height: 26px;
    border-radius: 7px;
    display: grid;
    place-content: center;
    font-size: 15px;
    opacity: 0.55;
    filter: grayscale(0.6);
    transition:
      opacity 0.12s,
      filter 0.12s,
      background 0.12s;
  }
  .tab:hover,
  .tab[aria-selected="true"] {
    opacity: 1;
    filter: none;
  }
  .tab[aria-selected="true"] {
    background: var(--hover);
  }
  .scroll {
    position: relative;
    overflow-y: auto;
    overflow-x: hidden;
    overscroll-behavior: contain;
    margin-right: -6px;
    padding-right: 6px;
  }
  .extent {
    position: relative;
  }
  .label,
  .grid {
    position: absolute;
    left: 0;
    right: 0;
  }
  .label {
    display: flex;
    align-items: flex-end;
    padding: 0 2px 6px;
    box-sizing: border-box;
    font-size: 11px;
    font-weight: 600;
    color: var(--muted);
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(8, minmax(0, 1fr));
    gap: 2px;
  }
  .emo {
    transition:
      background 0.12s,
      transform 0.12s;
    height: 34px;
    border-radius: 8px;
    display: grid;
    place-content: center;
    font-size: 19px;
  }
  .emo:hover,
  .emo:focus-visible {
    background: var(--hover);
  }
  .emo:active {
    transform: scale(0.88);
  }
</style>
