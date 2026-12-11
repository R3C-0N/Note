<script lang="ts" module>
  /** Dernière largeur dépliée mesurée : les pilules suivantes sont bornées juste dès le premier rendu. */
  let lastFull = 500;
</script>

<script lang="ts">
  // Pilule de mise en forme de la maquette, au-dessus de la sélection :
  // B I U S lien surlignage, puis « ⋯ » qui déplie le sélecteur de type de bloc,
  // les listes, le code et le commentaire.
  // Position FIXE (coordonnées de la fenêtre) : posée dans le conteneur défilant
  // (overflow: auto), elle y serait découpée, et passerait « sous » la barre latérale.
  import { untrack } from "svelte";
  import { cubicIn, cubicOut } from "svelte/easing";
  import { motionReduced } from "../lib/app.svelte";
  import type { BlockKind, InlineFormat, LineFormat } from "../lib/markdown/format";
  import { blockEntry, blockMenu } from "../lib/markdown/blocks";
  import Svg from "./Svg.svelte";
  import AiOrb from "./ai/AiOrb.svelte";
  import { ACTIONS, type AiLangCode, orderedLanguages } from "../lib/ai/actions";
  import type { AiInlineAction, AiInlineSession } from "../lib/markdown/aiInline";

  /** Action choisie dans le mode IA : remplacement sur place, ou « Expliquer » (panneau). */
  type PillAiAction = AiInlineAction | "explain";

  let {
    x,
    y,
    follow = false,
    below = false,
    area,
    active,
    block = "paragraph",
    onInline,
    onLine,
    onBlock,
    onDiagram,
    onTable,
    readOnly = false,
    insertBlocked = false,
    onComment,
    onAi,
    ai = null,
    onAiStop,
    onAiKeep,
    onAiDiscard,
    aiSuggestion = null,
    aiBlocked = null,
  }: {
    /** Centre horizontal souhaité (px, fenêtre). */
    x: number;
    /** Haut de la sélection (px, fenêtre) : la pilule se pose 10 px au-dessus ;
     *  avec `below`, bas de la sélection : la pilule se pose 10 px en dessous. */
    y: number;
    /** Pas la place au-dessus (haut du panneau) : pilule sous la sélection. */
    below?: boolean;
    /** Zone visible du panneau (px, fenêtre) : la liste du sélecteur de bloc n'en
     *  sort pas (barre d'onglets, en-tête au-dessus ; bas de la fenêtre). */
    area?: { top: number; bottom: number };
    /** Suivi du défilement : position appliquée sans la transition à rebond. */
    follow?: boolean;
    active: Record<InlineFormat, boolean>;
    /** Type du bloc au curseur (`CursorState.block`) : libellé du sélecteur. */
    block?: BlockKind;
    onInline: (f: InlineFormat) => void;
    onLine: (f: LineFormat) => void;
    onBlock: (k: BlockKind) => void;
    /** Entrée « Diagramme » (galerie de modèles) ; absente : pas d'entrée. */
    onDiagram?: () => void;
    /** Entrée « Tableau » (grille de taille) ; absente : pas d'entrée. */
    onTable?: () => void;
    /** Lecture seule : entrées d'insertion (diagramme, tableau) désactivées. */
    readOnly?: boolean;
    /** Curseur dans un bloc de code ou HTML (`CursorState.insertBlocked`) : entrées d'insertion désactivées. */
    insertBlocked?: boolean;
    onComment: () => void;
    /** Actions IA (bouton orbe, lot 9) ; absent : pas de bouton. `lang` : Traduire. */
    onAi?: (action: PillAiAction, lang?: AiLangCode) => void;
    /** Action IA en cours sur la sélection : orbe, état, Stop / Annuler, puis Garder / Abandonner. */
    ai?: Pick<AiInlineSession, "status" | "phase" | "confirm"> | null;
    onAiStop?: () => void;
    onAiKeep?: () => void;
    onAiDiscard?: () => void;
    /** Suggestion contextuelle du mode IA (lot 10b, ex. « Faire un graphique ») ; null : aucune. */
    aiSuggestion?: { label: string; run: () => void } | null;
    /** Sélection refusée par l'assistant (plusieurs plages, code, tableau, diagramme) : info-bulle du bouton désactivé. */
    aiBlocked?: string | null;
  } = $props();

  // Mode IA (lot 9, maquette « pilule IA ») : le bouton orbe remplace le contenu
  // de la pilule par Retour + les actions (Réécrire… Expliquer) ; « Traduire ▸ »
  // par Retour + les langues (dernière utilisée en tête). Pendant une action :
  // orbe + état + Stop / Annuler, puis Garder / Abandonner.
  let menu = $state<"format" | "ai" | "lang">("format");
  const AI_ITEMS = [ACTIONS.rewrite, ACTIONS.shorten, ACTIONS.expand, ACTIONS.translate, ACTIONS.explain];
  /** Lecture seule, ou sélection dans un tableau (le texte généré casserait la grille). */
  const aiOff = $derived(readOnly || block === "table" || !!aiBlocked);
  const aiTitle = $derived(readOnly ? "Indisponible en lecture seule" : aiBlocked ? aiBlocked : block === "table" ? "Indisponible dans un tableau" : "Actions IA sur la sélection");
  const genLabel = $derived(
    !ai ? "" : ai.status === "done" ? (ai.confirm ? "La suggestion contient du code" : "Suggestion") : ai.status === "streaming" || ai.phase === "write" ? "Rédaction…" : ai.phase === "search" ? "Lecture…" : "Réflexion…",
  );
  function pickAi(a: PillAiAction) {
    if (a === "translate") {
      menu = "lang";
      return;
    }
    menu = "format";
    onAi?.(a);
  }
  function pickLang(code: AiLangCode) {
    menu = "format";
    onAi?.("translate", code);
  }
  function back() {
    menu = menu === "lang" ? "ai" : "format";
  }
  // Échap sur un bouton de la pilule : remonte d'un niveau, ou annule la génération.
  function onKey(e: KeyboardEvent) {
    if (e.key !== "Escape" || e.isComposing) return;
    if (ai) onAiDiscard?.();
    else if (menu !== "format") back();
    else return;
    e.preventDefault();
    e.stopPropagation();
  }

  // Ne pas voler le focus de l'éditeur (la sélection doit rester).
  const keep = (e: MouseEvent) => e.preventDefault();

  /** Marge minimale entre la pilule et les bords de la fenêtre. */
  const MARGIN = 8;
  let root = $state<HTMLElement | null>(null);
  // Transitions entre les modes (retour utilisateur : « il manque les animations
  // de la bulle quand on appuie sur les outils IA ») : le contenu sortant s'efface
  // (retiré du flux, il ne pousse plus la pilule), le nouveau entre en fondu avec
  // un léger glissement (depuis la droite en avançant, depuis la gauche au retour),
  // et la pilule passe en douceur d'une largeur à l'autre (`morph`, plus bas),
  // autour de son centre : elle ne saute pas.
  /** Étape affichée : mise en forme, actions IA, langues, génération. */
  const stage = $derived(ai ? "gen" : menu);
  const STAGE_ORDER = { format: 0, ai: 1, lang: 2, gen: 3 } as const;
  /** Suggestion terminée : Garder / Abandonner remplacent Stop / Annuler. */
  const aiDone = $derived(ai?.status === "done");
  /** Sens du dernier changement d'étape (1 : on avance, -1 : retour). */
  let dir = 1;
  let prevStage: keyof typeof STAGE_ORDER = untrack(() => stage);
  /** Largeur de la pilule juste avant le changement de contenu (départ du morph). */
  let fromW: number | null = null;
  /** Premier rendu passé : l'entrée de la pilule (pillIn) suffit, pas de transition de contenu. */
  let ready = false;
  $effect.pre(() => {
    const st = stage;
    void aiDone;
    void genLabel;
    untrack(() => {
      if (st !== prevStage) dir = STAGE_ORDER[st] >= STAGE_ORDER[prevStage] ? 1 : -1;
      prevStage = st;
      // Avant la mise à jour du DOM : largeur affichée (en cours de morph le cas échéant).
      if (root && ready) fromW = root.offsetWidth;
    });
  });
  function stageIn(_node: Element) {
    if (!ready || motionReduced()) return { duration: 0 };
    const d = dir;
    return {
      delay: 50,
      duration: 200,
      easing: cubicOut,
      css: (t: number) => `opacity: ${t}; transform: translateX(${(1 - t) * 8 * d}px);`,
    };
  }
  function stageOut(node: Element) {
    if (motionReduced()) return { duration: 0 };
    // Retiré du flux à sa place : la pilule prend la largeur du nouveau contenu
    // (morph) pendant que l'ancien s'efface.
    const el = node as HTMLElement;
    const { offsetLeft, offsetTop } = el;
    el.style.position = "absolute";
    el.style.left = `${offsetLeft}px`;
    el.style.top = `${offsetTop}px`;
    el.style.pointerEvents = "none";
    const d = dir;
    return {
      duration: 120,
      easing: cubicIn,
      css: (t: number) => `opacity: ${t}; transform: translateX(${(t - 1) * 6 * d}px);`,
    };
  }
  // Sélecteur de type de bloc (dans « ⋯ ») : liste verticale dépliée au survol (ou
  // au focus clavier), vers l'EXTÉRIEUR de la sélection (vers le haut si la pilule
  // est au-dessus, vers le bas si elle est dessous). La liste ne peut pas être
  // positionnée par rapport au sélecteur : `.more` la découperait (overflow: hidden,
  // nécessaire à son dépliage). Elle est donc placée par rapport à la pilule (son
  // bloc conteneur), centrée sur le bouton : `offsetLeft` du bouton, relatif à la
  // pilule et indépendant du dépliage de `.more` (le bouton précède ce qui s'y ajoute) ;
  // mesuré avec la largeur dépliée (effet ci-dessous).
  //
  // Exception au sens « vers l'extérieur » : la place réelle est mesurée à chaque
  // ouverture (survol, focus). Si la liste ne tient pas dans son sens (pilule au-dessus
  // d'une sélection proche du haut du panneau : elle passerait sous la barre d'onglets,
  // voire hors de la fenêtre), elle s'ouvre de l'autre côté ; si aucun côté ne suffit,
  // du côté le plus grand, hauteur bornée (la liste défile).
  //
  // Accessibilité : un groupe de boutons (`aria-pressed` sur le type courant), pas un
  // `menu` ARIA : la liste s'ouvre au survol / au focus, sans flèches ni Échap ; le
  // bouton déclencheur sert seulement de point d'entrée (son nom commence par le texte
  // visible, WCAG 2.5.3).
  const current = $derived(blockEntry(block));
  /** Sélection dans un tableau : type de bloc et listes sans effet, sélecteur désactivé (sans liste). */
  const locked = $derived(block === "table");
  /** Types de bloc, puis « Diagramme » et « Tableau » s'ils sont branchés (pas des types : jamais `on`). */
  const entries = $derived(blockMenu({ diagram: !!onDiagram, table: !!onTable }));
  let blkBtn = $state<HTMLButtonElement | null>(null);
  let card = $state<HTMLElement | null>(null);
  let menuX = $state(0);
  /** Liste ouverte vers le bas (sinon vers le haut). */
  let menuDown = $state(false);
  /** Hauteur maximale de la liste (px) ; `null` : sa hauteur naturelle tient. */
  let menuMax = $state<number | null>(null);
  /** Écart entre le bord de la pilule et la liste : 10 px de vide moins les 4 px
   *  de padding de la pilule que le conteneur transparent recouvre. */
  const MENU_GAP = 6;
  // Dernière zone connue (comme `lastBelow` : pas de relecture d'une prop pendant la sortie).
  let lastArea: { top: number; bottom: number } | undefined;
  $effect.pre(() => {
    lastArea = area ? { top: area.top, bottom: area.bottom } : undefined;
  });
  function placeMenu() {
    if (!root || !card) return;
    const r = root.getBoundingClientRect();
    const top = Math.max(0, lastArea?.top ?? 0);
    const bottom = Math.min(window.innerHeight, lastArea?.bottom ?? window.innerHeight);
    const need = card.scrollHeight + MENU_GAP;
    const up = r.top - top;
    const down = bottom - r.bottom;
    const pref = lastBelow ? down : up;
    const other = lastBelow ? up : down;
    let toDown: boolean;
    if (need <= pref) toDown = lastBelow;
    else if (need <= other) toDown = !lastBelow;
    else toDown = down > up;
    const room = toDown ? down : up;
    menuDown = toDown;
    menuMax = need <= room ? null : Math.max(0, room - MENU_GAP);
  }
  let more = $state<HTMLElement | null>(null);
  let winW = $state(typeof window === "undefined" ? 1024 : window.innerWidth);
  // Largeur DÉPLIÉE (« ⋯ » survolé) : largeur repliée + contenu caché de `.more`.
  // Mesure de mise en page (offsetWidth), insensible au scale de l'animation d'entrée.
  let full = $state(lastFull);
  // Premier positionnement sans la transition à rebond de left/top : la mesure
  // (effet, avant l'affichage) peut corriger `left` près d'un bord.
  let placed = $state(false);
  /** Morph de largeur en cours (Web Animations) : annulé avant toute mesure. */
  let morph: Animation | null = null;
  function stopMorph() {
    const a = morph;
    morph = null;
    a?.cancel();
    if (root) root.style.overflow = "";
  }
  $effect(() => {
    if (!root) return;
    void current; // le libellé du sélecteur de bloc change la largeur
    void menu; // mode IA, langues, génération : autre contenu, autre largeur
    void genLabel;
    void ai?.status;
    const st = stage;
    // Largeur naturelle du nouveau contenu (sans le morph précédent).
    stopMorph();
    const from = fromW;
    fromW = null;
    ready = true;
    const to = root.offsetWidth;
    if (from !== null && Math.abs(from - to) > 1 && untrack(() => placed) && !motionReduced() && typeof root.animate === "function") {
      // Contenus sortant et entrant rognés aux bords arrondis pendant le morph.
      root.style.overflow = "hidden";
      const a = root.animate([{ width: `${from}px` }, { width: `${to}px` }], { duration: 240, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
      morph = a;
      a.onfinish = () => {
        if (morph === a) stopMorph();
      };
    }
    // `.more` d'un contenu sortant (encore monté le temps de son effacement) ne compte pas.
    if (!more || st !== "format" || !more.isConnected) {
      full = root.offsetWidth;
      return;
    }
    full = lastFull = root.offsetWidth - more.offsetWidth + more.scrollWidth;
    if (blkBtn) menuX = blkBtn.offsetLeft + blkBtn.offsetWidth / 2;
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
  aria-label={ai ? "Action IA en cours" : menu === "format" ? "Mettre en forme la sélection" : "Actions IA sur la sélection"}
  class="pill"
  class:follow={follow || !placed}
  class:below
  style:left="{left}px"
  style:top="{y}px"
  onmousedown={keep}
  onkeydown={onKey}
  tabindex="-1"
  data-testid="format-pill"
  bind:this={root}
  out:pillOut
>
  {#key stage}
  <span class="stage" in:stageIn out:stageOut>
  {#if ai}
  <span class="aig" role="status" data-testid="pill-ai-gen" data-status={ai.status}>
    <span class="orbw"><AiOrb state={ai.phase} size={20} /></span>
    <span class="plab">{genLabel}</span>
    <span class="sep" aria-hidden="true"></span>
    <!-- Suggestion terminée : les boutons changent en fondu (orbe et état restent). -->
    {#key aiDone}
    <span class="aig" in:stageIn out:stageOut>
    {#if ai.status === "done"}
      <button type="button" class="pb txt on" onclick={() => onAiKeep?.()} disabled={readOnly} data-testid="pill-ai-keep">{ai.confirm ? "Garder quand même" : "Garder"}</button>
      <button type="button" class="pb txt" onclick={() => onAiDiscard?.()} data-testid="pill-ai-discard">Abandonner</button>
    {:else}
      <button type="button" class="pb" aria-label="Arrêter la génération" title="Arrêter (la réponse reçue reste proposée)" onclick={() => onAiStop?.()} data-testid="pill-ai-stop"><span class="stop" aria-hidden="true"></span></button>
      <button type="button" class="pb txt" onclick={() => onAiDiscard?.()} title="Annuler (Échap)" data-testid="pill-ai-cancel">Annuler</button>
    {/if}
    </span>
    {/key}
  </span>
  {:else if menu !== "format"}
  <span class="aig" data-testid={menu === "ai" ? "pill-ai-menu" : "pill-ai-langs"}>
    <button type="button" class="pb" aria-label={menu === "lang" ? "Retour aux actions IA" : "Retour à la mise en forme"} onclick={back} data-testid="pill-ai-back"><svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M8.5 3L4.5 7l4 4" fill="none" stroke="var(--pill-text)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"></path></svg></button>
    <span class="sep" aria-hidden="true"></span>
    {#if menu === "ai"}
      {#if aiSuggestion}
        {@const sugg = aiSuggestion}
        <button type="button" class="pb txt sugg" title="Suggéré pour cette sélection" onclick={() => { menu = "format"; sugg.run(); }} data-testid="pill-ai-suggestion">{sugg.label}</button>
        <span class="sep" aria-hidden="true"></span>
      {/if}
      {#each AI_ITEMS as a (a.id)}
        <button type="button" class="pb txt" title={a.hint} aria-haspopup={a.needsLanguage ? "true" : undefined} onclick={() => pickAi(a.id as PillAiAction)} data-testid="pill-ai-{a.id}">{a.label}{#if a.needsLanguage}<svg class="chev" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M3.5 2L6.5 5l-3 3" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"></path></svg>{/if}</button>
      {/each}
    {:else}
      {#each orderedLanguages() as l (l.code)}
        <button type="button" class="pb txt" onclick={() => pickLang(l.code)} data-testid="pill-ai-lang-{l.code}">{l.label}</button>
      {/each}
    {/if}
  </span>
  {:else}
  {#if onAi}
    <button type="button" class="pb aiq" aria-label="Actions IA sur la sélection" title={aiTitle} disabled={aiOff} onclick={() => (menu = "ai")} data-testid="pill-ai"><AiOrb state="idle" size={20} /></button>
    <span class="sep" aria-hidden="true"></span>
  {/if}
  <button type="button" class="pb" class:on={active.bold} aria-label="Gras" aria-pressed={active.bold} style="font-weight: 700" onclick={() => onInline("bold")}>B</button>
  <button type="button" class="pb" class:on={active.italic} aria-label="Italique" aria-pressed={active.italic} style="font-style: italic" onclick={() => onInline("italic")}>I</button>
  <button type="button" class="pb" class:on={active.underline} aria-label="Souligné" aria-pressed={active.underline} style="text-decoration: underline; text-underline-offset: 2px" onclick={() => onInline("underline")}>U</button>
  <button type="button" class="pb" class:on={active.strike} aria-label="Barré" aria-pressed={active.strike} style="text-decoration: line-through" onclick={() => onInline("strike")}>S</button>
  <button type="button" class="pb" class:on={active.wikilink} aria-label="Lien vers une page" onclick={() => onInline("wikilink")}><Svg name="link" size={15} color="var(--pill-text)" /></button>
  <button type="button" class="pb" class:on={active.highlight} aria-label="Surligner" onclick={() => onInline("highlight")}><span class="sw" aria-hidden="true"></span></button>
  <span class="morewrap">
    <span class="more" bind:this={more}>
      <span class="sep" aria-hidden="true"></span>
      <span class="blk" class:locked role="group" aria-label="Type de bloc" onpointerenter={placeMenu} onfocusin={placeMenu} data-testid="pill-block">
        <button
          type="button"
          class="pb bt"
          aria-label="{current.short} — Type de bloc : {current.label}"
          disabled={locked}
          title={locked ? "Le type de bloc ne change pas dans un tableau" : undefined}
          bind:this={blkBtn}
          data-testid="pill-block-button"
        >{current.short}<span class="caret" aria-hidden="true">▾</span></button>
        {#if !locked}
        <span class="menu" class:down={menuDown} style:left="{menuX}px" data-testid="pill-block-menu">
          <span class="card" class:capped={menuMax !== null} bind:this={card} style:--menu-max={menuMax === null ? null : `${menuMax}px`}>
            {#each entries as b, i (b.v)}
              {#if b.v === "diagram" || b.v === "insert-table"}
                {@const diagram = b.v === "diagram"}
                <button
                  type="button"
                  class="opt"
                  style:--i={i}
                  style:--j={entries.length - 1 - i}
                  disabled={readOnly || insertBlocked}
                  title={insertBlocked && !readOnly ? "Pas d'insertion dans un bloc de code" : undefined}
                  aria-haspopup="dialog"
                  onclick={() => (diagram ? onDiagram?.() : onTable?.())}
                  data-testid={diagram ? "pill-block-diagram" : "pill-block-table"}
                ><span class="ic" aria-hidden="true">{b.short}</span>{b.label}…</button>
              {:else}
                {@const k = b.v}
                <button
                  type="button"
                  class="opt"
                  class:on={k === block}
                  aria-pressed={k === block}
                  style:--i={i}
                  style:--j={entries.length - 1 - i}
                  onclick={() => onBlock(k)}
                ><span class="ic" aria-hidden="true">{b.short}</span>{b.label}</button>
              {/if}
            {/each}
          </span>
        </span>
        {/if}
      </span>
      <button type="button" class="pb" aria-label="Liste à puces" disabled={locked} onclick={() => onLine("bullet")}><Svg name="bullets" size={16} color="var(--pill-text)" /></button>
      <button type="button" class="pb" aria-label="Liste de tâches" disabled={locked} onclick={() => onLine("task")}><Svg name="checklist" size={16} color="var(--pill-text)" /></button>
      <button type="button" class="pb" class:on={active.code} aria-label="Code" style="font-family: var(--mono); font-size: 12px" onclick={() => onInline("code")}>&lt;/&gt;</button>
      <button type="button" class="pb" aria-label="Commenter" onclick={onComment} data-testid="pill-comment"><Svg name="comment" size={15} color="var(--pill-text)" /></button>
      <span class="sep" aria-hidden="true"></span>
    </span>
    <button type="button" class="pb dots" aria-label="Plus d'options de mise en forme" aria-haspopup="true"><Svg name="dots" size={16} color="var(--pill-text)" /></button>
  </span>
  {/if}
  </span>
  {/key}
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
    padding: var(--pill-pad);
    border-radius: 999px;
    background: var(--pill);
    box-shadow: var(--pill-shadow);
    white-space: nowrap;
    /* Morph de largeur (changement de mode) : largeur posée = boîte entière, contenu centré. */
    box-sizing: border-box;
    justify-content: center;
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
    min-width: var(--pill-btn);
    height: var(--pill-btn);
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
  /* Dans un tableau : type de bloc et listes désactivés. */
  .pb:disabled {
    cursor: default;
    opacity: 0.4;
  }
  .pb:disabled:hover,
  .blk.locked:hover .bt,
  .blk.locked:focus-within .bt {
    background: none;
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
  /* Sélecteur de type de bloc. Pas de translation sur son conteneur : une
     transformation en ferait le bloc conteneur de la liste, que `.more` découperait.
     La cascade porte sur le bouton. */
  .more > .blk {
    transform: none;
  }
  .blk {
    display: flex;
  }
  .bt {
    grid-auto-flow: column;
    align-items: center;
    gap: 3px;
    font-weight: 700;
    font-size: 13px;
    transform: translateX(-6px);
    transition:
      transform 0.18s cubic-bezier(0.2, 0.8, 0.2, 1),
      background 0.12s;
  }
  .morewrap:hover .bt,
  .morewrap:focus-within .bt {
    transform: none;
  }
  .caret {
    font-size: 9px;
    opacity: 0.7;
  }
  /* Chevron de « Traduire » (ouvre les langues). */
  .chev {
    margin-left: 4px;
    opacity: 0.7;
  }
  .blk:hover .bt,
  .blk:focus-within .bt {
    background: var(--pill-hover);
  }
  /* Liste : vers le haut par défaut (pilule au-dessus de la sélection). Le conteneur
     transparent recouvre le padding de la pilule (4 px) jusqu'au bouton, plus
     l'écart visible : le survol ne se perd pas entre le bouton et la liste. */
  .menu {
    position: absolute;
    bottom: calc(100% - 4px);
    transform: translateX(-50%);
    padding: 0 0 10px;
    pointer-events: none;
  }
  .card {
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding: 4px;
    border-radius: 14px;
    background: var(--pill);
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.18);
    max-height: 0;
    opacity: 0;
    overflow: hidden;
    box-sizing: border-box;
    transition:
      max-height 0.35s cubic-bezier(0.2, 0.8, 0.2, 1),
      opacity 0.2s;
  }
  .opt {
    all: unset;
    cursor: pointer;
    box-sizing: border-box;
    display: flex;
    align-items: center;
    gap: 10px;
    height: 32px;
    padding: 0 12px 0 6px;
    border-radius: 10px;
    color: var(--pill-text);
    font-size: 13px;
    font-family: var(--font);
    opacity: 0;
    /* Cascade : de la plus proche du bouton à la plus lointaine, 15 ms d'écart. */
    transform: translateY(6px);
    transition:
      opacity 0.18s,
      transform 0.18s cubic-bezier(0.2, 0.8, 0.2, 1),
      background 0.12s;
    transition-delay: calc(var(--j) * 15ms), calc(var(--j) * 15ms), 0s;
  }
  .opt:hover,
  .opt:focus-visible {
    background: var(--pill-hover);
  }
  .opt.on {
    background: var(--pill-text);
    color: var(--pill);
  }
  /* Lecture seule : entrées d'insertion grisées (l'opacité sert déjà à la cascade). */
  .opt:disabled {
    cursor: default;
    color: color-mix(in srgb, var(--pill-text) 40%, transparent);
  }
  .opt:disabled:hover {
    background: none;
  }
  .ic {
    min-width: 22px;
    text-align: center;
    font-weight: 700;
    font-size: 12px;
  }
  .blk:hover .menu,
  .blk:focus-within .menu {
    pointer-events: auto;
  }
  .blk:hover .card,
  .blk:focus-within .card {
    max-height: var(--menu-max, 240px);
    opacity: 1;
  }
  /* Hauteur bornée (place insuffisante des deux côtés) : la liste défile. */
  .blk:hover .card.capped,
  .blk:focus-within .card.capped {
    overflow-y: auto;
  }
  .blk:hover .opt,
  .blk:focus-within .opt {
    opacity: 1;
    transform: none;
  }
  /* Vers le bas (pilule sous la sélection, ou pas la place au-dessus) : cascade
     dans l'autre sens. */
  .menu.down {
    bottom: auto;
    top: calc(100% - 4px);
    padding: 10px 0 0;
  }
  .menu.down .opt {
    transform: translateY(-6px);
    transition-delay: calc(var(--i) * 15ms), calc(var(--i) * 15ms), 0s;
  }
  .blk:hover .menu.down .opt,
  .blk:focus-within .menu.down .opt {
    transform: none;
  }
  /* Contenu d'une étape (mise en forme, IA, langues, génération) : animé en bloc. */
  .stage {
    display: flex;
    align-items: center;
    gap: 2px;
    flex: 0 0 auto;
  }
  /* Mode IA (lot 9) : libellés texte, orbe, état de la génération. */
  .aig {
    display: flex;
    align-items: center;
    gap: 2px;
  }
  .pb.txt {
    grid-auto-flow: column;
    font-size: 13px;
    padding: 0 10px;
  }
  .pb.txt.on {
    font-weight: 600;
  }
  .pb.aiq {
    padding: 0 6px;
  }
  .pb.aiq:disabled {
    opacity: 0.45;
  }
  .orbw {
    display: flex;
    padding-left: 6px;
  }
  .plab {
    padding: 0 8px 0 6px;
    color: var(--pill-text);
    font-size: 13px;
    font-family: var(--font);
  }
  .stop {
    width: 10px;
    height: 10px;
    border-radius: 2px;
    background: var(--pill-text);
  }
  /* Suggestion contextuelle (lot 10b) : dégradé teal → violet de l'assistant. */
  .pb.sugg {
    background: linear-gradient(90deg, var(--ai-teal-deep), var(--ai-violet));
    color: #fff;
    font-weight: 600;
  }
  .morewrap:hover .dots,
  .morewrap:focus-within .dots {
    background: var(--pill-hover);
  }
</style>
