<script lang="ts" module>
  /** Grille affichée au départ (lignes et colonnes), étendue en approchant du bord. */
  export const PICKER_SHOWN = 8;
  /** Taille maximale proposée (lignes et colonnes). */
  export const PICKER_MAX = 10;
  /** Taille choisie à l'ouverture (clavier : Entrée l'insère telle quelle). */
  export const PICKER_START = { rows: 3, cols: 3 };
</script>

<script lang="ts">
  // Grille de taille de l'entrée « Tableau… » (lot 8) : survoler choisit
  // lignes × colonnes (libellé « 3 × 4 »), clic ou Entrée insère, Échap ferme.
  // Les LIGNES comptent l'en-tête (3 × 4 = un en-tête et deux rangées, quatre
  // colonnes), comme `buildTable`. 8 × 8 au départ, étendue d'une ligne ou
  // d'une colonne en approchant du bord, jusqu'à 10 × 10.
  //
  // Accessibilité : fenêtre (`dialog`) avec une grille ARIA (`grid`, `row`,
  // `gridcell`) focalisée, cellule courante désignée par
  // `aria-activedescendant` ; flèches, Origine / Fin pour changer la taille,
  // Entrée ou Espace pour insérer, Échap pour fermer ; Tab reste dans la grille.
  // Fenêtre modale (`aria-modal`). Taille annoncée une seule fois : par le nom de
  // la cellule courante (« 3 lignes × 4 colonnes ») ; le libellé visible « 3 × 4 »
  // n'est ni une région `aria-live` ni une description (pas de double annonce). Les touches sont
  // lues sur la fenêtre (capture) : les cellules n'ont pas de gestionnaire propre.
  import { onMount } from "svelte";
  import { type Box, placeFloating } from "../lib/floating";

  interface Props {
    /** Rectangle (fenêtre) près duquel la grille s'ouvre : le curseur de l'éditeur. */
    anchor: Box;
    onPick: (rows: number, cols: number) => void;
    onClose: () => void;
  }
  let { anchor, onPick, onClose }: Props = $props();

  const uid = $props.id();
  let rows = $state(PICKER_START.rows);
  let cols = $state(PICKER_START.cols);
  const shownRows = $derived(Math.min(PICKER_MAX, Math.max(PICKER_SHOWN, rows + 1)));
  const shownCols = $derived(Math.min(PICKER_MAX, Math.max(PICKER_SHOWN, cols + 1)));
  const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
  const name = (r: number, c: number) => `${r} ${r > 1 ? "lignes" : "ligne"} × ${c} ${c > 1 ? "colonnes" : "colonne"}`;

  let root = $state<HTMLElement | null>(null);
  let grid = $state<HTMLElement | null>(null);
  let pos = $state<{ x: number; y: number } | null>(null);

  const clamp = (n: number) => Math.max(1, Math.min(PICKER_MAX, n));

  function key(e: KeyboardEvent) {
    // Capture + stopImmediatePropagation : ni l'éditeur ni les menus de l'app ne voient la touche.
    const k = e.key;
    let handled = true;
    if (k === "Escape") onClose();
    else if (k === "Enter" || k === " ") onPick(rows, cols);
    else if (k === "ArrowRight") cols = clamp(cols + 1);
    else if (k === "ArrowLeft") cols = clamp(cols - 1);
    else if (k === "ArrowDown") rows = clamp(rows + 1);
    else if (k === "ArrowUp") rows = clamp(rows - 1);
    else if (k === "Home") cols = 1;
    else if (k === "End") cols = shownCols;
    else if (k === "Tab") grid?.focus();
    else handled = false;
    if (handled) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }

  function outside(e: MouseEvent) {
    if (root && !root.contains(e.target as Node)) onClose();
  }

  function hover(r: number, c: number) {
    rows = r;
    cols = c;
  }

  // Placement (taille mesurée) : sous le curseur, sinon au-dessus, toujours dans la fenêtre.
  $effect(() => {
    if (!root) return;
    void shownRows;
    void shownCols;
    const r = root.getBoundingClientRect();
    pos = placeFloating(anchor, { width: r.width, height: r.height }, { width: window.innerWidth, height: window.innerHeight });
    // Focus repris une fois placée (WebView2 : un élément pas encore affiché peut refuser le focus).
    if (grid && !root.contains(document.activeElement)) grid.focus();
  });

  onMount(() => {
    grid?.focus();
  });
</script>

<svelte:window onkeydowncapture={key} onmousedowncapture={outside} />

<div
  class="tsp"
  role="dialog"
  aria-modal="true"
  aria-label="Insérer un tableau"
  bind:this={root}
  style:left="{pos?.x ?? anchor.left}px"
  style:top="{pos?.y ?? anchor.bottom}px"
  style:opacity={pos ? null : "0"}
  data-floating
  data-testid="table-size-picker"
>
  <div
    class="grid"
    role="grid"
    tabindex="0"
    aria-label="Taille du tableau : lignes × colonnes, en-tête compris"
    aria-activedescendant="{uid}-{rows}-{cols}"
    bind:this={grid}
    data-testid="table-size-grid"
  >
    {#each range(shownRows) as r (r)}
      <div class="row" role="row">
        {#each range(shownCols) as c (c)}
          <div
            id="{uid}-{r}-{c}"
            class="cell"
            class:on={r <= rows && c <= cols}
            class:head={r === 1}
            role="gridcell"
            aria-selected={r === rows && c === cols}
            aria-label={name(r, c)}
            data-r={r}
            data-c={c}
            onmouseenter={() => hover(r, c)}
            onmousedown={(e) => e.preventDefault()}
            tabindex="-1"
            onclick={() => onPick(r, c)}
            onkeydown={() => {}}
          ></div>
        {/each}
      </div>
    {/each}
  </div>
  <div class="size" aria-hidden="true" data-testid="table-size-label">{rows} × {cols}</div>
  <div class="hint">lignes × colonnes, en-tête compris</div>
</div>

<style>
  .tsp {
    position: fixed;
    z-index: 85;
    padding: 10px 10px 8px;
    border-radius: 12px;
    background: var(--surface);
    box-shadow: var(--shadow-pop);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    user-select: none;
  }
  .grid {
    display: flex;
    flex-direction: column;
    gap: 3px;
    outline: none;
    border-radius: 6px;
    padding: 2px;
  }
  .grid:focus-visible {
    box-shadow: 0 0 0 2px var(--accent-line);
  }
  .row {
    display: flex;
    gap: 3px;
  }
  .cell {
    width: 18px;
    height: 18px;
    box-sizing: border-box;
    border-radius: 3px;
    border: 1px solid var(--border);
    background: var(--surface);
    cursor: pointer;
  }
  /* Rangée d'en-tête : bordure inférieure plus marquée, comme le tableau rendu. */
  .cell.head {
    border-bottom-width: 2px;
  }
  .cell.on {
    border-color: var(--accent);
    background: var(--soft);
  }
  .size {
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
    font-variant-numeric: tabular-nums;
  }
  .hint {
    font-size: 11px;
    color: var(--muted);
  }
</style>
