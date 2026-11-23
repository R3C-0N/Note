<script lang="ts">
  // Barre d'outils de mise en forme fixe de la maquette, sous l'en-tête de la page
  // principale : style de bloc | B I U S | lien, surlignage, couleur | listes |
  // citation, code, séparateur. État (boutons enfoncés, libellé du menu) : celui du
  // curseur (`CursorState`, publié par l'éditeur). Les boutons ne prennent pas le
  // focus à la souris (la sélection de l'éditeur reste) ; au clavier, Tab entre
  // dans la barre puis les flèches passent d'un contrôle à l'autre (roving tabindex).
  // Image et tableau de la maquette : omis (pas d'API d'insertion).
  import type { BlockKind, CursorState } from "../lib/markdown/editor";
  import type { InlineFormat, LineFormat } from "../lib/markdown/format";

  let {
    cursor,
    disabled = false,
    onFormat,
    onLine,
    onBlock,
    onColor,
    onLink,
    onRule,
  }: {
    cursor: CursorState | null;
    disabled?: boolean;
    onFormat: (f: InlineFormat) => void;
    onLine: (f: LineFormat) => void;
    onBlock: (k: BlockKind) => void;
    onColor: (c: string | null) => void;
    onLink: () => void;
    onRule: () => void;
  } = $props();

  const BLOCKS: { v: BlockKind; label: string }[] = [
    { v: "paragraph", label: "Paragraphe" },
    { v: "h1", label: "Titre 1" },
    { v: "h2", label: "Titre 2" },
    { v: "h3", label: "Titre 3" },
    { v: "quote", label: "Citation" },
    { v: "code", label: "Bloc de code" },
  ];
  // Valeurs écrites dans le fichier (`<span style="color:…">`) : hexadécimal, lisible
  // sur les thèmes clair et sombre.
  const COLORS: { v: string; label: string }[] = [
    { v: "#d1453b", label: "Rouge" },
    { v: "#e07a1f", label: "Orange" },
    { v: "#b8860b", label: "Jaune" },
    { v: "#2e8540", label: "Vert" },
    { v: "#0f7c80", label: "Turquoise" },
    { v: "#2f6fde", label: "Bleu" },
    { v: "#7e57c2", label: "Violet" },
    { v: "#8a8f98", label: "Gris" },
  ];

  const marks = $derived(cursor?.marks);
  const on = (k: keyof NonNullable<CursorState["marks"]>) => !!marks?.[k];
  const block = $derived(cursor?.block ?? "paragraph");
  const list = $derived(cursor?.list ?? null);
  const color = $derived(cursor?.color ?? null);
  const off = $derived(disabled || !cursor);

  let root = $state<HTMLElement | null>(null);
  let palette = $state(false);

  // Ne pas voler le focus de l'éditeur (la sélection doit rester).
  const keep = (e: MouseEvent) => e.preventDefault();

  /** Roving tabindex : un seul contrôle de la barre dans l'ordre de tabulation. */
  function items(): HTMLElement[] {
    return root ? [...root.querySelectorAll<HTMLElement>("[data-tb]")] : [];
  }
  function onKey(e: KeyboardEvent) {
    if (e.target instanceof HTMLSelectElement && (e.key === "ArrowUp" || e.key === "ArrowDown")) return;
    const all = items();
    const i = all.indexOf(e.target as HTMLElement);
    if (i < 0) return;
    let j = -1;
    if (e.key === "ArrowRight") j = (i + 1) % all.length;
    else if (e.key === "ArrowLeft") j = (i - 1 + all.length) % all.length;
    else if (e.key === "Home") j = 0;
    else if (e.key === "End") j = all.length - 1;
    if (j < 0) return;
    e.preventDefault();
    all.forEach((el, k) => (el.tabIndex = k === j ? 0 : -1));
    all[j].focus();
  }

  function pick(c: string | null) {
    palette = false;
    onColor(c);
  }
</script>

<svelte:window
  onkeydown={(e) => {
    if (palette && e.key === "Escape") palette = false;
  }}
  onmousedown={(e) => {
    if (palette && !(e.target as Element).closest?.(".colorwrap")) palette = false;
  }}
/>

<div class="bar" role="toolbar" aria-label="Mise en forme" tabindex="-1" bind:this={root} onkeydown={onKey} data-testid="format-toolbar">
  <label class="sel">
    <span class="sr">Style du texte</span>
    <select
      class="tbsel"
      data-tb
      tabindex="0"
      disabled={off}
      value={block}
      onchange={(e) => onBlock(e.currentTarget.value as BlockKind)}
      data-testid="block-select"
    >
      {#each BLOCKS as b}<option value={b.v}>{b.label}</option>{/each}
    </select>
  </label>
  <span class="tbsep" aria-hidden="true"></span>
  <button type="button" class="tb" data-tb tabindex="-1" disabled={off} class:on={on("bold")} aria-pressed={on("bold")} aria-label="Gras (Ctrl+B)" title="Gras (Ctrl+B)" style="font-weight: 700" onmousedown={keep} onclick={() => onFormat("bold")}>B</button>
  <button type="button" class="tb" data-tb tabindex="-1" disabled={off} class:on={on("italic")} aria-pressed={on("italic")} aria-label="Italique (Ctrl+I)" title="Italique (Ctrl+I)" style="font-style: italic; font-family: Georgia, serif" onmousedown={keep} onclick={() => onFormat("italic")}>I</button>
  <button type="button" class="tb" data-tb tabindex="-1" disabled={off} class:on={on("underline")} aria-pressed={on("underline")} aria-label="Souligné" title="Souligné" style="text-decoration: underline; text-underline-offset: 2px" onmousedown={keep} onclick={() => onFormat("underline")}>U</button>
  <button type="button" class="tb" data-tb tabindex="-1" disabled={off} class:on={on("strike")} aria-pressed={on("strike")} aria-label="Barré" title="Barré" style="text-decoration: line-through" onmousedown={keep} onclick={() => onFormat("strike")}>S</button>
  <span class="tbsep" aria-hidden="true"></span>
  <button type="button" class="tb" data-tb tabindex="-1" disabled={off} class:on={on("link") || on("wikilink")} aria-pressed={on("link") || on("wikilink")} aria-label="Lien" title="Lien" onmousedown={keep} onclick={onLink}>
    <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d="M6.5 9.5l3-3M7 4.5l1.2-1.2a2.6 2.6 0 013.6 3.6L10.6 8.1M9 11.5l-1.2 1.2a2.6 2.6 0 01-3.6-3.6l1.2-1.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" /></svg>
  </button>
  <button type="button" class="tb" data-tb tabindex="-1" disabled={off} class:on={on("highlight")} aria-pressed={on("highlight")} aria-label="Surligner" title="Surligner" onmousedown={keep} onclick={() => onFormat("highlight")}>
    <span class="sw" aria-hidden="true"></span>
  </button>
  <span class="colorwrap">
    <button
      type="button"
      class="tb"
      data-tb
      tabindex="-1"
      disabled={off}
      class:on={palette}
      aria-label="Couleur du texte"
      title="Couleur du texte"
      aria-haspopup="true"
      aria-expanded={palette}
      onmousedown={keep}
      onclick={() => (palette = !palette)}
      data-testid="color-button"
    >
      <span class="a" aria-hidden="true" style:border-bottom-color={color ?? "var(--comment-line)"}>A</span>
    </button>
    {#if palette}
      <div class="palette picker" role="group" aria-label="Couleur du texte">
        {#each COLORS as c}
          <button type="button" class="swatch" class:cur={color === c.v} aria-label={c.label} title={c.label} aria-pressed={color === c.v} style:background={c.v} onmousedown={keep} onclick={() => pick(c.v)}></button>
        {/each}
        <button type="button" class="none" aria-pressed={color === null} onmousedown={keep} onclick={() => pick(null)}>Aucune</button>
      </div>
    {/if}
  </span>
  <span class="tbsep" aria-hidden="true"></span>
  <button type="button" class="tb" data-tb tabindex="-1" disabled={off} class:on={list === "bullet"} aria-pressed={list === "bullet"} aria-label="Liste à puces" title="Liste à puces" onmousedown={keep} onclick={() => onLine("bullet")}>
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="3" cy="4" r="1.2" fill="currentColor" /><circle cx="3" cy="8" r="1.2" fill="currentColor" /><circle cx="3" cy="12" r="1.2" fill="currentColor" /><path d="M6.5 4h7M6.5 8h7M6.5 12h7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg>
  </button>
  <button type="button" class="tb" data-tb tabindex="-1" disabled={off} class:on={list === "ordered"} aria-pressed={list === "ordered"} aria-label="Liste numérotée" title="Liste numérotée" onmousedown={keep} onclick={() => onLine("ordered")}>
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.2 2.8h1.2v3M2 6h2.6M2.1 9.4c.3-.5 1.9-.6 1.9.4 0 .8-2 1.4-2 2.4h2.1" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" /><path d="M7 4.5h6.5M7 11h6.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg>
  </button>
  <button type="button" class="tb" data-tb tabindex="-1" disabled={off} class:on={list === "task"} aria-pressed={list === "task"} aria-label="Liste de tâches" title="Liste de tâches" onmousedown={keep} onclick={() => onLine("task")}>
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.75" y="2.75" width="4" height="4" rx="1" fill="none" stroke="currentColor" stroke-width="1.3" /><path d="M2.6 11.2l1 1 1.8-2" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" /><path d="M8 4.75h6M8 11.25h6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg>
  </button>
  <span class="tbsep" aria-hidden="true"></span>
  <button type="button" class="tb" data-tb tabindex="-1" disabled={off} class:on={block === "quote"} aria-pressed={block === "quote"} aria-label="Citation" title="Citation" style="font-size: 18px; font-weight: 700" onmousedown={keep} onclick={() => onBlock(block === "quote" ? "paragraph" : "quote")}>”</button>
  <button type="button" class="tb" data-tb tabindex="-1" disabled={off} class:on={on("code")} aria-pressed={on("code")} aria-label="Code" title="Code" style="font-family: var(--mono); font-size: 12px" onmousedown={keep} onclick={() => onFormat("code")}>&lt;/&gt;</button>
  <button type="button" class="tb" data-tb tabindex="-1" disabled={off} aria-label="Séparateur" title="Séparateur" onmousedown={keep} onclick={onRule}>
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 8h12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg>
  </button>
</div>

<style>
  .bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 2px;
    padding: 6px 12px;
    border-bottom: 1px solid var(--border);
    outline: none;
  }
  .sel {
    display: flex;
  }
  .sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
  }
  .tbsel {
    font: inherit;
    font-size: 13px;
    font-weight: 600;
    color: var(--text);
    min-height: 32px;
    padding: 0 28px 0 10px;
    border: 0;
    border-radius: 8px;
    background-color: var(--surface-2);
    cursor: pointer;
    appearance: none;
    background-image:
      linear-gradient(45deg, transparent 50%, var(--muted) 50%),
      linear-gradient(135deg, var(--muted) 50%, transparent 50%);
    background-position:
      calc(100% - 14px) 14px,
      calc(100% - 10px) 14px;
    background-size:
      4px 4px,
      4px 4px;
    background-repeat: no-repeat;
    transition: background-color 0.12s;
  }
  .tbsel:hover:not(:disabled) {
    background-color: var(--tile-hover);
  }
  .tb {
    all: unset;
    cursor: pointer;
    box-sizing: border-box;
    min-width: 32px;
    height: 32px;
    padding: 0 7px;
    display: grid;
    place-content: center;
    border-radius: 8px;
    color: var(--text-2);
    font-size: 14px;
    font-family: var(--font);
    transition:
      background 0.12s,
      color 0.12s,
      transform 0.1s;
  }
  .tb:hover,
  .tb:focus-visible {
    background: var(--hover);
  }
  .tb:focus-visible,
  .tbsel:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
  .tb:active {
    transform: scale(0.92);
  }
  .tb.on {
    background: color-mix(in srgb, var(--accent) 12%, var(--surface));
    color: var(--accent-hover);
  }
  .tb:disabled,
  .tbsel:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .tbsep {
    width: 1px;
    height: 18px;
    background: var(--tabx-hover);
    margin: 0 4px;
    flex: 0 0 auto;
  }
  .sw {
    width: 14px;
    height: 14px;
    border-radius: 4px;
    background: var(--accent-line);
  }
  .a {
    font-weight: 700;
    line-height: 1;
    border-bottom: 3px solid;
  }
  .colorwrap {
    position: relative;
    display: flex;
  }
  .palette {
    position: absolute;
    top: calc(100% + 6px);
    left: 0;
    z-index: 30;
    display: grid;
    grid-template-columns: repeat(4, 28px);
    gap: 6px;
    padding: 10px;
    border-radius: 12px;
    background: var(--surface);
    box-shadow: var(--shadow-pop);
    outline: none;
  }
  .swatch {
    all: unset;
    cursor: pointer;
    width: 28px;
    height: 28px;
    border-radius: 8px;
    box-sizing: border-box;
    transition: transform 0.1s;
  }
  .swatch:hover {
    transform: scale(1.08);
  }
  .swatch.cur,
  .swatch:focus-visible {
    box-shadow:
      0 0 0 2px var(--surface),
      0 0 0 4px var(--accent);
  }
  .none {
    all: unset;
    cursor: pointer;
    grid-column: 1 / -1;
    min-height: 30px;
    padding: 0 10px;
    border-radius: 8px;
    font-size: 13px;
    color: var(--text-2);
    text-align: center;
  }
  .none:hover,
  .none:focus-visible {
    background: var(--hover);
  }
  .none[aria-pressed="true"] {
    font-weight: 600;
  }
</style>
