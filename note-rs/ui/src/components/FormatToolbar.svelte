<script module lang="ts">
  // Valeurs écrites dans le fichier (`<span style="color:…">`), identiques dans les
  // deux thèmes : contraste WCAG d'au moins 3:1 (texte coloré) sur --bg et --surface,
  // clairs (#e9ecef, #ffffff) comme sombres (#0e1012, #191c20).
  export const COLORS: { v: string; label: string }[] = [
    { v: "#d1453b", label: "Rouge" },
    { v: "#c8681a", label: "Orange" },
    { v: "#a47c0a", label: "Jaune" },
    { v: "#2e8540", label: "Vert" },
    { v: "#0f7c80", label: "Turquoise" },
    { v: "#2f6fde", label: "Bleu" },
    { v: "#7e57c2", label: "Violet" },
    { v: "#7a7f88", label: "Gris" },
  ];
</script>

<script lang="ts">
  // Barre d'outils de mise en forme fixe de la maquette, sous l'en-tête de la page
  // principale : style de bloc | B I U S | lien, surlignage, couleur | listes |
  // citation, code en ligne, séparateur | bloc de code, diagramme, tableau. État (boutons enfoncés, libellé du menu) : celui du
  // curseur (`CursorState`, publié par l'éditeur). Les boutons ne prennent pas le
  // focus à la souris (la sélection de l'éditeur reste) ; au clavier, Tab entre
  // dans la barre puis les flèches passent d'un contrôle à l'autre (roving tabindex),
  // Échap rend le focus à l'éditeur.
  // Image de la maquette : omise (pas d'API d'insertion). Bloc de code, Diagramme
  // et Tableau : boutons dédiés (dernier groupe) qui reprennent les actions du menu
  // de style (`onBlock("code")`, galerie de modèles, grille de taille) ; les deux
  // derniers n'existent que si leur rappel est branché, comme les entrées du menu.
  //
  // Menu de style : bouton + liste (`listbox`) plutôt qu'un `<select>` natif. Dans
  // WebView2, ↑/↓ sur un `<select>` fermé changent sa valeur et déclenchent `change`
  // à chaque appui : le premier ↓ aurait appliqué « Titre 1 ». Ici, les flèches
  // ouvrent la liste et déplacent la surbrillance ; seuls Entrée, Espace ou un clic
  // appliquent un style. Le libellé affiché est toujours `cursor.block` (pas d'état
  // local qui resterait faux quand le style demandé ne change rien).
  //
  // Barre étroite (panneaux empilés ouverts) : elle reste sur UNE ligne. Les outils
  // qui ne tiennent pas passent, de la fin vers le début, dans un menu « … » en fin
  // de barre ; le menu de style reste toujours visible. Largeurs mesurées
  // (ResizeObserver sur la barre et le menu de style, dont le libellé varie) et
  // gardées en cache : un outil replié n'a plus de largeur, on reprend la dernière.
  //
  // Panneaux empilés : la barre pilote l'éditeur de SA colonne (la page principale).
  // Tant que le focus est dans l'éditeur d'un autre panneau, elle est grisée (sinon
  // elle agirait sur une note qu'on n'est pas en train d'écrire) ; focus ailleurs
  // (titre, barre latérale, dialogue) ou panneau fermé : elle redevient active.
  import { tick } from "svelte";
  import { EditorView } from "@codemirror/view";
  import type { BlockKind, CursorState } from "../lib/markdown/editor";
  import type { InlineFormat, LineFormat } from "../lib/markdown/format";
  import { BLOCKS, type MenuEntry, blockEntry, blockMenu, isInsertEntry } from "../lib/markdown/blocks";

  let {
    cursor,
    disabled = false,
    onFormat,
    onLine,
    onBlock,
    onDiagram,
    onTable,
    readOnly = false,
    onColor,
    onLink,
    onRule,
  }: {
    cursor: CursorState | null;
    disabled?: boolean;
    onFormat: (f: InlineFormat) => void;
    onLine: (f: LineFormat) => void;
    onBlock: (k: BlockKind) => void;
    /** Entrée « Diagramme » du menu de style (galerie de modèles) ; absente : pas d'entrée. */
    onDiagram?: () => void;
    /** Entrée « Tableau… » du menu de style (grille de taille) ; absente : pas d'entrée. */
    onTable?: () => void;
    /** Lecture seule : entrées d'insertion (« Diagramme… », « Tableau… ») désactivées. */
    readOnly?: boolean;
    onColor: (c: string | null) => void;
    onLink: () => void;
    onRule: () => void;
  } = $props();

  const uid = $props.id();

  const marks = $derived(cursor?.marks);
  const on = (k: keyof NonNullable<CursorState["marks"]>) => !!marks?.[k];
  const block = $derived(cursor?.block ?? "paragraph");
  /** Types de bloc, puis « Diagramme » et « Tableau » s'ils sont branchés (pas des types : jamais sélectionnés). */
  const entries = $derived(blockMenu({ diagram: !!onDiagram, table: !!onTable }));
  const blockLabel = $derived(blockEntry(block).label);
  /** Sélection dans un tableau : menu de style et outils de bloc (citation, listes, séparateur) désactivés. */
  const inTable = $derived(block === "table");
  /** Entrées d'insertion désactivées : lecture seule, ou curseur dans un bloc de code ou HTML. */
  const insertOff = $derived(readOnly || !!cursor?.insertBlocked);
  const entryOff = (e: MenuEntry) => isInsertEntry(e) && insertOff;
  const list = $derived(cursor?.list ?? null);
  const color = $derived(cursor?.color ?? null);
  const sameColor = (a: string | null, b: string) => a !== null && a.toLowerCase() === b.toLowerCase();

  /** Outils après le menu de style, dans l'ordre de la barre ; `group` : entre deux
   *  groupes, un séparateur. `pressed` absent : bouton d'action (pas d'état enfoncé). */
  type Tool = {
    id: string;
    group: number;
    label: string;
    style?: string;
    pressed?: () => boolean;
    run: () => void;
    /** Outil de type de bloc : désactivé dans un tableau. */
    block?: boolean;
    /** Outil d'insertion (diagramme, tableau) : désactivé en lecture seule et dans un bloc de code ou HTML. */
    insert?: boolean;
  };
  const ALL_TOOLS: Tool[] = [
    { id: "bold", group: 0, label: "Gras (Ctrl+B)", style: "font-weight: 700", pressed: () => on("bold"), run: () => onFormat("bold") },
    { id: "italic", group: 0, label: "Italique (Ctrl+I)", style: "font-style: italic; font-family: Georgia, serif", pressed: () => on("italic"), run: () => onFormat("italic") },
    { id: "underline", group: 0, label: "Souligné", style: "text-decoration: underline; text-underline-offset: 2px", pressed: () => on("underline"), run: () => onFormat("underline") },
    { id: "strike", group: 0, label: "Barré", style: "text-decoration: line-through", pressed: () => on("strike"), run: () => onFormat("strike") },
    { id: "link", group: 1, label: "Lien", pressed: () => on("link") || on("wikilink"), run: () => onLink() },
    { id: "highlight", group: 1, label: "Surligner", pressed: () => on("highlight"), run: () => onFormat("highlight") },
    { id: "color", group: 1, label: "Couleur du texte", run: () => {} }, // ouvre la palette (cas à part)
    { id: "bullet", block: true, group: 2, label: "Liste à puces", pressed: () => list === "bullet", run: () => onLine("bullet") },
    { id: "ordered", block: true, group: 2, label: "Liste numérotée", pressed: () => list === "ordered", run: () => onLine("ordered") },
    { id: "task", block: true, group: 2, label: "Liste de tâches", pressed: () => list === "task", run: () => onLine("task") },
    { id: "quote", block: true, group: 3, label: "Citation", style: "font-size: 18px; font-weight: 700", pressed: () => block === "quote", run: () => onBlock(block === "quote" ? "paragraph" : "quote") },
    { id: "code", group: 3, label: "Code en ligne (Ctrl+E)", style: "font-family: var(--mono); font-size: 12px", pressed: () => on("code"), run: () => onFormat("code") },
    { id: "rule", block: true, group: 3, label: "Séparateur", run: () => onRule() },
    // Comme Citation : un second appui rend un paragraphe.
    { id: "codeblock", block: true, group: 4, label: "Bloc de code", pressed: () => block === "code", run: () => onBlock(block === "code" ? "paragraph" : "code") },
    { id: "diagram", insert: true, group: 4, label: "Diagramme", run: () => onDiagram?.() },
    { id: "table", insert: true, group: 4, label: "Tableau", run: () => onTable?.() },
  ];
  /** Outils de la barre : « Diagramme » et « Tableau » seulement si leur rappel est branché. */
  const TOOLS = $derived(ALL_TOOLS.filter((t) => (t.id !== "diagram" || !!onDiagram) && (t.id !== "table" || !!onTable)));
  /** Outil désactivé par la position du curseur (tableau) ou par l'insertion impossible. */
  const toolOff = (t: Tool) => (inTable && !!t.block) || (!!t.insert && insertOff);
  /** Info-bulle : le libellé, et pourquoi un outil d'insertion est désactivé. */
  const toolTitle = (t: Tool) => (t.insert && insertOff ? `${plain(t.label)} : ${readOnly ? "lecture seule" : "pas d'insertion dans un bloc de code"}` : t.label);
  /** Un séparateur précède l'outil `i` (premier outil, ou changement de groupe). */
  const sepBefore = (i: number) => i === 0 || TOOLS[i - 1].group !== TOOLS[i].group;
  /** Libellé dans le menu « … » : sans le raccourci entre parenthèses. */
  const plain = (label: string) => label.replace(/\s*\(.*\)$/, "");

  let root = $state<HTMLElement | null>(null);
  let colorBtn = $state<HTMLButtonElement | null>(null);
  let paletteEl = $state<HTMLElement | null>(null);
  let menuBtn = $state<HTMLButtonElement | null>(null);
  let menuWrap = $state<HTMLElement | null>(null);
  let listEl = $state<HTMLElement | null>(null);
  let moreBtn = $state<HTMLButtonElement | null>(null);
  let moreEl = $state<HTMLElement | null>(null);
  let palette = $state(false);
  /** Où la palette est ancrée : bouton Couleur de la barre, ou « … » (couleur repliée). */
  let paletteIn = $state<"bar" | "more">("bar");
  let menu = $state(false);
  let more = $state(false);
  let active = $state(0);
  /** Nombre d'outils visibles dans la barre (les suivants sont dans « … »). */
  let shown = $state(ALL_TOOLS.length); // recalculé par `fit`
  /** Éditeur d'une autre colonne qui a le focus (null : aucun). */
  let foreignCm = $state<Element | null>(null);
  const foreign = $derived(foreignCm !== null);

  const off = $derived(disabled || !cursor || foreign);

  // Barre grisée (changement d'espace de travail, autre panneau) : rien d'ouvert ;
  // focus qui était dans la barre (bouton désactivé, palette ou menu retirés) :
  // rendu à l'éditeur plutôt que perdu sur <body>. Avant la mise à jour du DOM, pour
  // voir encore où était le focus.
  $effect.pre(() => {
    if (!off) return;
    const inBar = !!root?.contains(document.activeElement);
    palette = false;
    menu = false;
    more = false;
    if (inBar) void tick().then(focusEditor);
  });

  // --- Repli dans « … » ---
  // Largeurs lues sur une rangée de mesure invisible (`.measure`, fin de barre) qui
  // contient TOUS les outils, repliés compris : pas de cache à invalider, pas de
  // passage transitoire « tout affiché » qui fermerait le menu « … » ou la palette.
  let measureEl = $state<HTMLElement | null>(null);
  const outer = (el: HTMLElement) => {
    const cs = getComputedStyle(el);
    return el.offsetWidth + (parseFloat(cs.marginLeft) || 0) + (parseFloat(cs.marginRight) || 0);
  };
  /** Recalcule `shown` : le plus d'outils possible, « … » compris s'il en manque. */
  function fit() {
    if (!root || !menuWrap) return;
    // Barre pas encore mise en page (ou masquée) : rien à décider.
    if (root.clientWidth <= 0) return;
    const width = (key: string, fallback: number) => {
      const el = measureEl?.querySelector<HTMLElement>(`[data-m="${key}"]`);
      return (el && outer(el)) || fallback;
    };
    const sepW = width("sep", 9);
    const moreW = width("more", 32);
    const cs = getComputedStyle(root);
    const gap = parseFloat(cs.columnGap) || 0;
    const avail = root.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
    const need = (n: number) => {
      let w = outer(menuWrap!);
      for (let i = 0; i < n; i++) {
        if (sepBefore(i)) w += gap + sepW;
        w += gap + width(TOOLS[i].id, 32);
      }
      return n < TOOLS.length ? w + gap + moreW : w;
    };
    let n = TOOLS.length;
    while (n > 0 && need(n) > avail) n--;
    if (n !== shown) setShown(n);
  }
  // Couleur avant les outils facultatifs : même indice dans TOOLS.
  const COLOR_AT = ALL_TOOLS.findIndex((t) => t.id === "color");
  /** Change le nombre d'outils visibles. Ne ferme une fenêtre ouverte que si son
   *  ancre change de place : « … » qui apparaît/disparaît (menu, palette ancrée
   *  dessus), bouton Couleur replié ou déplié (palette ancrée dessus). Un simple
   *  changement de largeur (libellé du style) laisse tout ouvert. */
  function setShown(n: number) {
    if (!root) return;
    const moreMoves = shown < TOOLS.length !== n < TOOLS.length;
    const colorMoves = COLOR_AT < shown !== COLOR_AT < n;
    const inBar = !!root.contains(document.activeElement);
    if (moreMoves) more = false;
    if (palette && (paletteIn === "bar" ? colorMoves : moreMoves || colorMoves)) palette = false;
    shown = n;
    void tick().then(() => {
      // Roving tabindex : si le contrôle qui le portait vient d'être replié, la barre
      // doit rester atteignable au Tab (premier contrôle).
      const all = items();
      if (all.length && !all.some((el) => el.tabIndex === 0)) all[0].tabIndex = 0;
      if (inBar && !root?.contains(document.activeElement)) focusEditor();
    });
  }
  // Entrée dans un tableau (menu de style et outils de bloc désactivés) ou sortie :
  // un seul contrôle ACTIF porte le tabindex 0 (roving), la barre reste atteignable.
  // En sortie, le tabindex revient au menu de style (point d'entrée habituel), sauf
  // si le focus est déjà dans la barre (il reste sur le contrôle courant).
  $effect(() => {
    const locked = inTable;
    void tick().then(() => {
      if (!root) return;
      const all = [...root.querySelectorAll<HTMLElement>("[data-tb]")];
      const enabled = items();
      const back = !locked && menuBtn && enabled.includes(menuBtn) && !root.contains(document.activeElement) ? menuBtn : null;
      const cur = back ?? enabled.find((el) => el.tabIndex === 0) ?? enabled[0];
      if (cur) for (const el of all) el.tabIndex = el === cur ? 0 : -1;
    });
  });
  $effect(() => {
    if (!root || !menuWrap || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => fit());
    ro.observe(root);
    ro.observe(menuWrap); // libellé du style courant : largeur variable
    return () => ro.disconnect();
  });
  /** Largeurs des outils changées sans que la barre change de taille (police
   *  chargée, thème, zoom) : nouveau calcul, sur la rangée de mesure. */
  const remeasure = () => fit();
  $effect(() => {
    if (!root) return;
    let live = true;
    void document.fonts?.ready.then(() => live && remeasure());
    // Thème (data-theme de <html> ; pas `class`, changé à chaque glisser-déposer de
    // l'arbre) et zoom (devicePixelRatio).
    const mo = new MutationObserver(remeasure);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    let mq: MediaQueryList | null = null;
    const onZoom = () => {
      remeasure();
      watchZoom();
    };
    const watchZoom = () => {
      mq?.removeEventListener("change", onZoom);
      mq = typeof matchMedia === "function" ? matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`) : null;
      mq?.addEventListener("change", onZoom);
    };
    watchZoom();
    return () => {
      live = false;
      mo.disconnect();
      mq?.removeEventListener("change", onZoom);
    };
  });

  // L'éditeur étranger disparaît (panneau empilé fermé) : barre réactivée.
  $effect(() => {
    const cm = foreignCm;
    if (!cm) return;
    const mo = new MutationObserver(() => {
      if (!cm.isConnected) foreignCm = null;
    });
    mo.observe(document.body, { childList: true, subtree: true });
    return () => mo.disconnect();
  });

  // Ne pas voler le focus de l'éditeur (la sélection doit rester).
  const keep = (e: MouseEvent) => e.preventDefault();

  /** Colonne de la barre (la `<section>` de PagePane, son parent direct). */
  const pane = () => root?.parentElement ?? null;

  /** Rend le focus à l'éditeur de la colonne (sa sélection est restaurée). */
  function focusEditor() {
    const cm = pane()?.querySelector<HTMLElement>(".cm-editor");
    const view = cm ? EditorView.findFromDOM(cm) : null;
    if (view) view.focus();
    else (document.activeElement as HTMLElement | null)?.blur?.();
  }

  /** Grisée seulement quand le focus est dans l'éditeur d'une AUTRE colonne. */
  function track(el: Element | null) {
    const cm = el?.closest?.(".cm-editor") ?? null;
    foreignCm = cm && pane()?.contains(cm) === false ? cm : null;
  }
  function onFocusIn(e: FocusEvent) {
    track(e.target as Element | null);
  }
  function onFocusOut(e: FocusEvent) {
    // Focus parti vers <body> (élément retiré, clic sur une zone neutre) : relire
    // où il est une fois l'événement passé (fenêtre quittée : il reste dans l'éditeur).
    if (!e.relatedTarget) setTimeout(() => track(document.activeElement));
  }

  /** Roving tabindex : un seul contrôle de la barre dans l'ordre de tabulation. */
  function items(): HTMLElement[] {
    return root ? [...root.querySelectorAll<HTMLElement>("[data-tb]:not(:disabled)")] : [];
  }
  function onKey(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (palette) palette = false;
      else if (menu) menu = false;
      else if (more) more = false;
      else focusEditor();
      return;
    }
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

  // --- Menu de style ---
  async function openMenu() {
    if (off || inTable) return;
    palette = false;
    more = false;
    active = Math.max(0, BLOCKS.findIndex((b) => b.v === block));
    menu = true;
    await tick();
    listEl?.focus();
  }
  function closeMenu() {
    menu = false;
    menuBtn?.focus();
  }
  function choose(k: BlockKind) {
    menu = false;
    onBlock(k); // l'éditeur reprend le focus
  }
  /** Entrée du menu : type de bloc, « Diagramme » (galerie de modèles) ou « Tableau » (grille de taille). */
  function pickEntry(e: MenuEntry) {
    if (entryOff(e)) return; // entrée désactivée : le menu reste ouvert
    if (e.v === "diagram") {
      menu = false;
      onDiagram?.();
    } else if (e.v === "insert-table") {
      menu = false;
      onTable?.();
    } else choose(e.v);
  }
  function menuBtnKey(e: KeyboardEvent) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      void openMenu();
    }
  }
  function listKey(e: KeyboardEvent) {
    const n = entries.length;
    if (e.key === "ArrowDown") active = Math.min(active + 1, n - 1);
    else if (e.key === "ArrowUp") active = Math.max(active - 1, 0);
    else if (e.key === "Home") active = 0;
    else if (e.key === "End") active = n - 1;
    else if (e.key === "Enter" || e.key === " ") pickEntry(entries[active]);
    else if (e.key === "Escape") closeMenu();
    else if (e.key === "Tab") {
      menu = false;
      return;
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }
  function listBlur(e: FocusEvent) {
    const to = e.relatedTarget as Node | null;
    if (!to || (!listEl?.contains(to) && to !== menuBtn)) menu = false;
  }

  // --- Palette de couleur ---
  async function togglePalette(e: MouseEvent) {
    const open = !(palette && paletteIn === "bar");
    palette = false;
    if (!open) return;
    await showPalette("bar", e);
  }
  async function showPalette(where: "bar" | "more", e: MouseEvent) {
    menu = false;
    more = false;
    paletteIn = where;
    palette = true;
    // Ouverte au clavier (Entrée/Espace : `detail` 0) : focus sur la pastille courante.
    if (e.detail === 0) {
      await tick();
      const btns = paletteButtons();
      (btns.find((b) => b.classList.contains("cur")) ?? btns[0])?.focus();
    }
  }
  function paletteButtons(): HTMLElement[] {
    return paletteEl ? [...paletteEl.querySelectorAll<HTMLElement>("button")] : [];
  }
  function paletteKey(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      palette = false;
      (paletteIn === "more" ? moreBtn : colorBtn)?.focus();
      return;
    }
    const all = paletteButtons();
    const i = all.indexOf(e.target as HTMLElement);
    if (i < 0) return;
    let j = -1;
    if (e.key === "ArrowRight") j = (i + 1) % all.length;
    else if (e.key === "ArrowLeft") j = (i - 1 + all.length) % all.length;
    else if (e.key === "ArrowDown") j = Math.min(i + 4, all.length - 1); // 4 pastilles par rangée
    else if (e.key === "ArrowUp") j = Math.max(i - 4, 0);
    else if (e.key === "Home") j = 0;
    else if (e.key === "End") j = all.length - 1;
    if (j < 0) return;
    e.preventDefault();
    e.stopPropagation();
    all[j].focus();
  }
  function paletteBlur(e: FocusEvent) {
    const to = e.relatedTarget as Node | null;
    const wrap = paletteEl?.parentElement; // .colorwrap ou .morewrap
    if (palette && to && !wrap?.contains(to)) palette = false;
  }
  function pick(c: string | null) {
    palette = false;
    onColor(c);
  }

  // --- Menu « … » (outils repliés) ---
  function moreItems(): HTMLElement[] {
    return moreEl ? [...moreEl.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)')] : [];
  }
  async function toggleMore(e: MouseEvent) {
    if (more) {
      more = false;
      return;
    }
    await openMore(e.detail === 0 ? "first" : null);
  }
  /** `focus` : ouverture au clavier (focus sur un élément) ; null : à la souris
   *  (le focus reste dans l'éditeur, comme pour les autres boutons de la barre). */
  async function openMore(focus: "first" | "last" | null) {
    if (off) return;
    palette = false;
    menu = false;
    more = true;
    if (!focus) return;
    await tick();
    const all = moreItems();
    (focus === "first" ? all[0] : all[all.length - 1])?.focus();
  }
  function moreBtnKey(e: KeyboardEvent) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      void openMore(e.key === "ArrowDown" ? "first" : "last");
    }
  }
  function moreKey(e: KeyboardEvent) {
    const all = moreItems();
    const i = all.indexOf(document.activeElement as HTMLElement);
    let j = -1;
    if (e.key === "Escape") {
      more = false;
      moreBtn?.focus();
    } else if (e.key === "Tab") {
      more = false;
      return;
    } else if (e.key === "ArrowDown") j = (i + 1) % all.length;
    else if (e.key === "ArrowUp") j = (i - 1 + all.length) % all.length;
    else if (e.key === "Home") j = 0;
    else if (e.key === "End") j = all.length - 1;
    else return;
    e.preventDefault();
    e.stopPropagation();
    if (j >= 0) all[j]?.focus();
  }
  function moreBlur(e: FocusEvent) {
    const to = e.relatedTarget as Node | null;
    if (to && !moreEl?.contains(to) && to !== moreBtn) more = false;
  }
  function runFromMore(t: Tool, e: MouseEvent) {
    if (t.id === "color") {
      void showPalette("more", e);
      return;
    }
    const hadFocus = !!moreEl?.contains(document.activeElement);
    more = false;
    t.run();
    // Ouvert au clavier : le focus était sur l'élément retiré, il revient à l'éditeur
    // (sauf si l'action l'a déjà placé ailleurs, ex. la bulle de lien).
    if (hadFocus)
      void tick().then(() => {
        const a = document.activeElement;
        if (!a || a === document.body || root?.contains(a)) focusEditor();
      });
  }
</script>

<svelte:window
  onkeydown={(e) => {
    // Focus hors de la barre (dans l'éditeur, ouverture à la souris) : Échap ferme.
    if (e.key === "Escape") {
      palette = false;
      menu = false;
      more = false;
    }
  }}
  onmousedown={(e) => {
    const t = e.target as Element;
    const a = document.activeElement;
    // Focus dans la liste, la palette ou le menu « … » qu'on va retirer, clic sur un
    // autre bouton de la barre (qui ne prend pas le focus) : focus rendu à l'éditeur,
    // pas à <body>.
    const popupFocus = !!(listEl?.contains(a) || paletteEl?.contains(a) || moreEl?.contains(a));
    let closed = false;
    if (palette && !paletteEl?.parentElement?.contains(t)) (palette = false), (closed = true);
    // Menus de CETTE barre (une barre par zone de la vue scindée) : un clic dans
    // le menu d'une autre zone ferme celui-ci.
    const inside = (sel: string) => !!(root?.contains(t) && t.closest?.(sel));
    if (menu && !inside(".menuwrap")) (menu = false), (closed = true);
    if (more && !inside(".morewrap")) (more = false), (closed = true);
    if (closed && popupFocus && root?.contains(t)) focusEditor();
  }}
/>
<svelte:document onfocusin={onFocusIn} onfocusout={onFocusOut} />

{#snippet glyph(id: string)}
  {#if id === "bold"}B
  {:else if id === "italic"}I
  {:else if id === "underline"}U
  {:else if id === "strike"}S
  {:else if id === "link"}
    <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d="M6.5 9.5l3-3M7 4.5l1.2-1.2a2.6 2.6 0 013.6 3.6L10.6 8.1M9 11.5l-1.2 1.2a2.6 2.6 0 01-3.6-3.6l1.2-1.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" /></svg>
  {:else if id === "highlight"}
    <span class="sw" aria-hidden="true"></span>
  {:else if id === "color"}
    <span class="a" aria-hidden="true" style:border-bottom-color={color ?? "var(--comment-line)"}>A</span>
  {:else if id === "bullet"}
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="3" cy="4" r="1.2" fill="currentColor" /><circle cx="3" cy="8" r="1.2" fill="currentColor" /><circle cx="3" cy="12" r="1.2" fill="currentColor" /><path d="M6.5 4h7M6.5 8h7M6.5 12h7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg>
  {:else if id === "ordered"}
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.2 2.8h1.2v3M2 6h2.6M2.1 9.4c.3-.5 1.9-.6 1.9.4 0 .8-2 1.4-2 2.4h2.1" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" /><path d="M7 4.5h6.5M7 11h6.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg>
  {:else if id === "task"}
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.75" y="2.75" width="4" height="4" rx="1" fill="none" stroke="currentColor" stroke-width="1.3" /><path d="M2.6 11.2l1 1 1.8-2" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" /><path d="M8 4.75h6M8 11.25h6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg>
  {:else if id === "quote"}”
  {:else if id === "code"}&lt;/&gt;
  {:else if id === "rule"}
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 8h12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" /></svg>
  {:else if id === "codeblock"}
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.75" y="2.25" width="12.5" height="11.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.3" /><path d="M6.2 6.2L4.4 8l1.8 1.8M9.8 6.2L11.6 8 9.8 9.8" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" /></svg>
  {:else if id === "diagram"}
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.75" y="1.75" width="5" height="4" rx="1" fill="none" stroke="currentColor" stroke-width="1.3" /><rect x="9.25" y="10.25" width="5" height="4" rx="1" fill="none" stroke="currentColor" stroke-width="1.3" /><path d="M4.25 5.75v3.5a1 1 0 001 1h4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" /></svg>
  {:else if id === "table"}
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="1.75" y="2.25" width="12.5" height="11.5" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3" /><path d="M1.75 6h12.5M1.75 9.75h12.5M6 6v7.75M10 6v7.75" fill="none" stroke="currentColor" stroke-width="1.1" /></svg>
  {/if}
{/snippet}

{#snippet colorPalette(end: boolean)}
  <!-- Clavier délégué aux pastilles (Échap, ←/→) : le groupe ne fait qu'écouter. -->
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <div class="palette picker" class:end id="{uid}-palette" role="group" aria-label="Couleur du texte" bind:this={paletteEl} onkeydown={paletteKey} data-testid="color-palette">
    {#each COLORS as c}
      <button type="button" class="swatch" class:cur={sameColor(color, c.v)} aria-label={c.label} title={c.label} aria-pressed={sameColor(color, c.v)} style:background={c.v} onmousedown={keep} onclick={() => pick(c.v)}></button>
    {/each}
    <button type="button" class="none" aria-pressed={color === null} onmousedown={keep} onclick={() => pick(null)}>Aucune</button>
  </div>
{/snippet}

<div
  class="bar"
  role="toolbar"
  aria-label="Mise en forme"
  tabindex="-1"
  bind:this={root}
  onkeydown={onKey}
  title={foreign ? "Mise en forme : cliquez dans la page principale" : undefined}
  data-testid="format-toolbar"
>
  <span class="menuwrap" bind:this={menuWrap}>
    <button
      type="button"
      class="tbsel"
      data-tb
      tabindex="0"
      disabled={off || inTable}
      title={inTable && !off ? "Le style ne change pas dans un tableau" : undefined}
      bind:this={menuBtn}
      aria-haspopup="listbox"
      aria-expanded={menu}
      aria-controls={menu ? `${uid}-blocks` : undefined}
      aria-label="Style du texte : {blockLabel}"
      onmousedown={keep}
      onclick={() => (menu ? closeMenu() : void openMenu())}
      onkeydown={menuBtnKey}
      data-testid="block-select"
    >{blockLabel}</button>
    {#if menu}
      <div
        class="blocks picker"
        id="{uid}-blocks"
        role="listbox"
        tabindex="-1"
        aria-label="Style du texte"
        aria-activedescendant="{uid}-b{active}"
        bind:this={listEl}
        onkeydown={listKey}
        onfocusout={listBlur}
        data-testid="block-menu"
      >
        {#each entries as b, i}
          <div
            id="{uid}-b{i}"
            class="opt"
            class:act={i === active}
            role="option"
            tabindex="-1"
            aria-selected={b.v === block}
            aria-disabled={entryOff(b) ? "true" : undefined}
            class:off={entryOff(b)}
            title={entryOff(b) ? (readOnly ? "Lecture seule" : "Pas d'insertion dans un bloc de code") : undefined}
            onmousedown={keep}
            onmousemove={() => (active = i)}
            onclick={() => pickEntry(b)}
            onkeydown={() => {}}
            data-entry={b.v}
          >{isInsertEntry(b) ? `${b.label}…` : b.label}</div>
        {/each}
      </div>
    {/if}
  </span>
  {#each TOOLS as t, i (t.id)}
    {#if i < shown}
      {#if sepBefore(i)}<span class="tbsep" aria-hidden="true"></span>{/if}
      {#if t.id === "color"}
        <span class="colorwrap" data-tool="color" onfocusout={paletteBlur}>
          <button
            type="button"
            class="tb"
            data-tb
            tabindex="-1"
            disabled={off}
            class:on={palette && paletteIn === "bar"}
            bind:this={colorBtn}
            aria-label="Couleur du texte"
            title="Couleur du texte"
            aria-expanded={palette && paletteIn === "bar"}
            aria-controls={palette && paletteIn === "bar" ? `${uid}-palette` : undefined}
            onmousedown={keep}
            onclick={togglePalette}
            data-testid="color-button"
          >{@render glyph(t.id)}</button>
          {#if palette && paletteIn === "bar"}{@render colorPalette(false)}{/if}
        </span>
      {:else}
        {@const p = t.pressed?.()}
        <button type="button" class="tb" data-tb data-tool={t.id} tabindex="-1" disabled={off || toolOff(t)} class:on={p} aria-pressed={p} aria-label={t.label} title={toolTitle(t)} style={t.style} onmousedown={keep} onclick={t.run}>{@render glyph(t.id)}</button>
      {/if}
    {/if}
  {/each}
  {#if shown < TOOLS.length}
    <span class="morewrap" onfocusout={paletteBlur}>
      <button
        type="button"
        class="tb"
        data-tb
        tabindex="-1"
        disabled={off}
        class:on={more || (palette && paletteIn === "more")}
        bind:this={moreBtn}
        aria-label="Plus d'outils de mise en forme"
        title="Plus d'outils"
        aria-haspopup="menu"
        aria-expanded={more}
        aria-controls={more ? `${uid}-more` : undefined}
        onmousedown={keep}
        onclick={toggleMore}
        onkeydown={moreBtnKey}
        data-testid="toolbar-more"
      >
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1.3" fill="currentColor" /><circle cx="8" cy="8" r="1.3" fill="currentColor" /><circle cx="12.5" cy="8" r="1.3" fill="currentColor" /></svg>
      </button>
      {#if more}
        <div class="overflow picker" id="{uid}-more" role="menu" tabindex="-1" aria-label="Plus d'outils de mise en forme" bind:this={moreEl} onkeydown={moreKey} onfocusout={moreBlur} data-testid="toolbar-more-menu">
          {#each TOOLS as t, i (t.id)}
            {#if i >= shown}
              {#if i > shown && sepBefore(i)}<div class="msep" role="separator"></div>{/if}
              {#if t.id === "color"}
                <button type="button" class="mi" role="menuitem" tabindex="-1" aria-haspopup="true" onmousedown={keep} onclick={(e) => runFromMore(t, e)}>
                  <span class="mico" aria-hidden="true">{@render glyph(t.id)}</span>{t.label}
                </button>
              {:else if t.pressed}
                <button type="button" class="mi" role="menuitemcheckbox" tabindex="-1" aria-checked={t.pressed()} disabled={toolOff(t)} onmousedown={keep} onclick={(e) => runFromMore(t, e)}>
                  <span class="mico" aria-hidden="true" style={t.style}>{@render glyph(t.id)}</span>{plain(t.label)}
                </button>
              {:else}
                <button type="button" class="mi" role="menuitem" tabindex="-1" disabled={toolOff(t)} title={t.insert && insertOff ? toolTitle(t) : undefined} onmousedown={keep} onclick={(e) => runFromMore(t, e)}>
                  <span class="mico" aria-hidden="true" style={t.style}>{@render glyph(t.id)}</span>{plain(t.label)}
                </button>
              {/if}
            {/if}
          {/each}
        </div>
      {/if}
      {#if palette && paletteIn === "more"}{@render colorPalette(true)}{/if}
    </span>
  {/if}
  <!-- Rangée de mesure : tous les outils, invisibles, hors du flux et de l'accessibilité. -->
  <div class="measure" aria-hidden="true" inert bind:this={measureEl}>
    <div class="mrow">
      <span class="tbsep" data-m="sep"></span>
      {#each TOOLS as t (t.id)}<span class="tb" data-m={t.id} style={t.style}>{@render glyph(t.id)}</span>{/each}
      <span class="tb" data-m="more"><svg width="16" height="16" viewBox="0 0 16 16"></svg></span>
    </div>
  </div>
</div>

<style>
  .bar {
    /* Une seule ligne : ce qui ne tient pas passe dans « … » (pas d'overflow: hidden,
       qui couperait les menus déroulants). */
    display: flex;
    flex-wrap: nowrap;
    align-items: center;
    gap: 2px;
    min-width: 0;
    position: relative;
    padding: 6px 12px;
    border-bottom: 1px solid var(--border);
    outline: none;
  }
  .menuwrap,
  .morewrap {
    position: relative;
    display: flex;
    flex: 0 0 auto;
  }
  /* Rangée de mesure : mise en page réelle (largeurs justes), rognée à 0 × 0. */
  .measure {
    position: absolute;
    left: 0;
    top: 0;
    width: 0;
    height: 0;
    overflow: hidden;
    visibility: hidden;
    pointer-events: none;
  }
  .mrow {
    display: flex;
    width: max-content;
  }
  /* Menu « … » : aligné sur le bord droit (fin de barre). */
  .overflow {
    position: absolute;
    top: calc(100% + 6px);
    right: 0;
    z-index: 30;
    min-width: 190px;
    padding: 6px;
    display: flex;
    flex-direction: column;
    border-radius: 12px;
    background: var(--surface);
    box-shadow: var(--shadow-pop);
    outline: none;
  }
  .mi {
    all: unset;
    cursor: pointer;
    box-sizing: border-box;
    min-height: 30px;
    padding: 0 10px 0 6px;
    display: flex;
    align-items: center;
    gap: 8px;
    border-radius: 8px;
    font-size: 13px;
    font-family: var(--font);
    white-space: nowrap;
    color: var(--text-2);
  }
  .mi:hover,
  .mi:focus-visible {
    background: var(--hover);
  }
  .mi:disabled {
    cursor: default;
    opacity: 0.4;
    background: none;
  }
  .mi:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .mi[aria-checked="true"] {
    font-weight: 600;
    color: var(--accent-hover);
  }
  .mico {
    width: 22px;
    height: 22px;
    display: grid;
    place-content: center;
    flex: 0 0 auto;
    font-size: 14px;
  }
  .msep {
    height: 1px;
    margin: 4px 6px;
    background: var(--tabx-hover);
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
  .blocks {
    position: absolute;
    top: calc(100% + 6px);
    left: 0;
    z-index: 30;
    min-width: 100%;
    padding: 6px;
    border-radius: 12px;
    background: var(--surface);
    box-shadow: var(--shadow-pop);
    outline: none;
  }
  .opt {
    min-height: 30px;
    padding: 0 10px;
    display: flex;
    align-items: center;
    border-radius: 8px;
    font-size: 13px;
    white-space: nowrap;
    color: var(--text-2);
    cursor: pointer;
  }
  .opt.act {
    background: var(--hover);
  }
  /* Entrée d'insertion désactivée (lecture seule, bloc de code). */
  .opt.off {
    cursor: default;
    color: var(--muted);
  }
  .blocks:focus-visible .opt.act {
    outline: 2px solid var(--accent);
    outline-offset: -2px;
  }
  .opt[aria-selected="true"] {
    font-weight: 600;
    color: var(--accent-hover);
  }
  .tb {
    all: unset;
    cursor: pointer;
    box-sizing: border-box;
    flex: 0 0 auto;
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
  .tb:hover:not(:disabled),
  .tb:focus-visible {
    background: var(--hover);
  }
  .tb:focus-visible,
  .tbsel:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 1px;
  }
  .tb:active:not(:disabled) {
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
    flex: 0 0 auto;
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
  /* Palette ouverte depuis « … » : alignée sur le bord droit. */
  .palette.end {
    left: auto;
    right: 0;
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
