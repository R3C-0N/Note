<script lang="ts" module>
  /** Dernière largeur dépliée mesurée : les pilules suivantes sont bornées juste dès le premier rendu. */
  let lastFull = 500;
</script>

<script lang="ts">
  // Pilule de mise en forme de la maquette, au-dessus de la sélection :
  // B I U S lien surlignage, puis « ⋯ » qui déplie titres, listes, citation, code, commentaire.
  // Position FIXE (coordonnées de la fenêtre) : posée dans le conteneur défilant
  // (overflow: auto), elle y serait découpée, et passerait « sous » la barre latérale.
  import { cubicIn } from "svelte/easing";
  import { motionReduced } from "../lib/app.svelte";
  import type { InlineFormat, LineFormat } from "../lib/markdown/format";
  import Svg from "./Svg.svelte";

  let {
    x,
    y,
    follow = false,
    below = false,
    active,
    onInline,
    onLine,
    onComment,
  }: {
    /** Centre horizontal souhaité (px, fenêtre). */
    x: number;
    /** Haut de la sélection (px, fenêtre) : la pilule se pose 10 px au-dessus ;
     *  avec `below`, bas de la sélection : la pilule se pose 10 px en dessous. */
    y: number;
    /** Pas la place au-dessus (haut du panneau) : pilule sous la sélection. */
    below?: boolean;
    /** Suivi du défilement : position appliquée sans la transition à rebond. */
    follow?: boolean;
    active: Record<InlineFormat, boolean>;
    onInline: (f: InlineFormat) => void;
    onLine: (f: LineFormat) => void;
    onComment: () => void;
  } = $props();

  // Ne pas voler le focus de l'éditeur (la sélection doit rester).
  const keep = (e: MouseEvent) => e.preventDefault();

  /** Marge minimale entre la pilule et les bords de la fenêtre. */
  const MARGIN = 8;
  let root = $state<HTMLElement | null>(null);
  let more = $state<HTMLElement | null>(null);
  let winW = $state(typeof window === "undefined" ? 1024 : window.innerWidth);
  // Largeur DÉPLIÉE (« ⋯ » survolé) : largeur repliée + contenu caché de `.more`.
  // Mesure de mise en page (offsetWidth), insensible au scale de l'animation d'entrée.
  let full = $state(lastFull);
  // Premier positionnement sans la transition à rebond de left/top : la mesure
  // (effet, avant l'affichage) peut corriger `left` près d'un bord.
  let placed = $state(false);
  $effect(() => {
    if (!root || !more) return;
    full = lastFull = root.offsetWidth - more.offsetWidth + more.scrollWidth;
    const id = requestAnimationFrame(() => requestAnimationFrame(() => (placed = true)));
    return () => cancelAnimationFrame(id);
  });
  const left = $derived.by(() => {
    const half = full / 2;
    const min = MARGIN + half;
    const max = winW - MARGIN - half;
    return max < min ? winW / 2 : Math.min(Math.max(x, min), max);
  });

  // Sens de la sortie : celui du dernier rendu. Svelte appelle `pillOut` au DÉBUT de
  // la sortie, quand la condition du parent est déjà fausse : les props peuvent alors
  // venir d'un état qui n'existe plus (PagePane : `pill` null). On ne les relit pas.
  // Le reste du composant ne les relit pas non plus : pendant la sortie, ses effets
  // sont suspendus (test : format-pill.test.ts).
  let lastBelow = false;
  $effect.pre(() => {
    lastBelow = below;
  });

  // Sortie de la maquette (pillOut, .14s ease-in) ; l'entrée (pillIn) est en CSS.
  function pillOut(_node: Element) {
    const b = lastBelow;
    return {
      duration: motionReduced() ? 0 : 140,
      easing: cubicIn,
      css: (t: number) =>
        b
          ? `opacity: ${t}; transform: translate(-50%, ${4 + 6 * t}px) scale(${0.92 + 0.08 * t});`
          : `opacity: ${t}; transform: translate(-50%, calc(-100% - ${4 + 6 * t}px)) scale(${0.92 + 0.08 * t});`,
    };
  }
</script>

<svelte:window bind:innerWidth={winW} />

<span
  role="toolbar"
  aria-label="Mettre en forme la sélection"
  class="pill"
  class:follow={follow || !placed}
  class:below
  style:left="{left}px"
  style:top="{y}px"
  onmousedown={keep}
  tabindex="-1"
  data-testid="format-pill"
  bind:this={root}
  out:pillOut
>
  <button type="button" class="pb" class:on={active.bold} aria-label="Gras" aria-pressed={active.bold} style="font-weight: 700" onclick={() => onInline("bold")}>B</button>
  <button type="button" class="pb" class:on={active.italic} aria-label="Italique" aria-pressed={active.italic} style="font-style: italic" onclick={() => onInline("italic")}>I</button>
  <button type="button" class="pb" class:on={active.underline} aria-label="Souligné" aria-pressed={active.underline} style="text-decoration: underline; text-underline-offset: 2px" onclick={() => onInline("underline")}>U</button>
  <button type="button" class="pb" class:on={active.strike} aria-label="Barré" aria-pressed={active.strike} style="text-decoration: line-through" onclick={() => onInline("strike")}>S</button>
  <button type="button" class="pb" class:on={active.wikilink} aria-label="Lien vers une page" onclick={() => onInline("wikilink")}><Svg name="link" size={15} color="var(--pill-text)" /></button>
  <button type="button" class="pb" class:on={active.highlight} aria-label="Surligner" onclick={() => onInline("highlight")}><span class="sw" aria-hidden="true"></span></button>
  <span class="morewrap">
    <span class="more" bind:this={more}>
      <span class="sep" aria-hidden="true"></span>
      <button type="button" class="pb" aria-label="Titre 1" style="font-weight: 700; font-size: 13px" onclick={() => onLine("h1")}>H1</button>
      <button type="button" class="pb" aria-label="Titre 2" style="font-weight: 700; font-size: 13px" onclick={() => onLine("h2")}>H2</button>
      <button type="button" class="pb" aria-label="Liste à puces" onclick={() => onLine("bullet")}><Svg name="bullets" size={16} color="var(--pill-text)" /></button>
      <button type="button" class="pb" aria-label="Liste de tâches" onclick={() => onLine("task")}><Svg name="checklist" size={16} color="var(--pill-text)" /></button>
      <button type="button" class="pb" aria-label="Citation" style="font-size: 18px; font-weight: 700" onclick={() => onLine("quote")}>”</button>
      <button type="button" class="pb" class:on={active.code} aria-label="Code" style="font-family: var(--mono); font-size: 12px" onclick={() => onInline("code")}>&lt;/&gt;</button>
      <button type="button" class="pb" aria-label="Commenter" onclick={onComment} data-testid="pill-comment"><Svg name="comment" size={15} color="var(--pill-text)" /></button>
      <span class="sep" aria-hidden="true"></span>
    </span>
    <button type="button" class="pb dots" aria-label="Plus d'options de mise en forme" aria-haspopup="true"><Svg name="dots" size={16} color="var(--pill-text)" /></button>
  </span>
</span>

<style>
  /* Animations de la maquette (pill2, pillIn, cascade de « .more »). */
  @keyframes pillIn {
    from {
      opacity: 0;
      transform: translate(-50%, calc(-100% - 4px)) scale(0.9);
    }
    to {
      opacity: 1;
      transform: translate(-50%, calc(-100% - 10px)) scale(1);
    }
  }
  .pill {
    position: fixed;
    transform: translate(-50%, calc(-100% - 10px));
    transform-origin: 50% 100%;
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 4px;
    border-radius: 999px;
    background: var(--pill);
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.18);
    white-space: nowrap;
    animation: pillIn 0.22s cubic-bezier(0.2, 0.8, 0.2, 1);
    transition:
      left 0.45s cubic-bezier(0.34, 1.45, 0.64, 1),
      top 0.45s cubic-bezier(0.34, 1.45, 0.64, 1);
    /* Au-dessus des panneaux et de la barre latérale, sous les menus (40+) et dialogues. */
    z-index: 35;
    outline: none;
  }
  .pill.follow {
    transition: none;
  }
  /* Sous la sélection (haut du panneau) : même entrée, vers le bas. */
  @keyframes pillInBelow {
    from {
      opacity: 0;
      transform: translate(-50%, 4px) scale(0.9);
    }
    to {
      opacity: 1;
      transform: translate(-50%, 10px) scale(1);
    }
  }
  .pill.below {
    transform: translate(-50%, 10px);
    transform-origin: 50% 0;
    animation-name: pillInBelow;
  }
  .pb {
    all: unset;
    cursor: pointer;
    box-sizing: border-box;
    min-width: 34px;
    height: 34px;
    padding: 0 8px;
    display: grid;
    place-content: center;
    border-radius: 999px;
    color: var(--pill-text);
    font-size: 14px;
    font-family: var(--font);
    transition: background 0.12s;
  }
  .pb:hover,
  .pb:focus-visible {
    background: var(--pill-hover);
  }
  .pb.on {
    background: var(--pill-text);
    color: var(--pill);
  }
  .sw {
    width: 14px;
    height: 14px;
    border-radius: 4px;
    background: #7fd3d6;
  }
  .sep {
    width: 1px;
    height: 18px;
    background: var(--pill-sep);
    margin: 0 4px;
    flex: 0 0 auto;
  }
  .more {
    display: flex;
    align-items: center;
    gap: 2px;
    max-width: 0;
    opacity: 0;
    overflow: hidden;
    transition:
      max-width 0.35s cubic-bezier(0.2, 0.8, 0.2, 1),
      opacity 0.2s;
  }
  /* Cascade : chaque élément entre de la gauche, 15 ms après le précédent. */
  .more > * {
    opacity: 0;
    transform: translateX(-6px);
    transition:
      opacity 0.18s,
      transform 0.18s cubic-bezier(0.2, 0.8, 0.2, 1),
      background 0.12s;
  }
  .more > :nth-child(2) { transition-delay: 15ms; }
  .more > :nth-child(3) { transition-delay: 30ms; }
  .more > :nth-child(4) { transition-delay: 45ms; }
  .more > :nth-child(5) { transition-delay: 60ms; }
  .more > :nth-child(6) { transition-delay: 75ms; }
  .more > :nth-child(7) { transition-delay: 90ms; }
  .more > :nth-child(8) { transition-delay: 105ms; }
  .more > :nth-child(9) { transition-delay: 120ms; }
  .more > :nth-child(10) { transition-delay: 135ms; }
  .morewrap {
    display: flex;
    align-items: center;
  }
  .morewrap:hover .more,
  .morewrap:focus-within .more {
    max-width: 420px;
    opacity: 1;
  }
  .morewrap:hover .more > *,
  .morewrap:focus-within .more > * {
    opacity: 1;
    transform: none;
  }
  .morewrap:hover .dots,
  .morewrap:focus-within .dots {
    background: var(--pill-hover);
  }
</style>
