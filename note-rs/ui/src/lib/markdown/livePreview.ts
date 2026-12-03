// Mode « Richtext » : le document reste le texte Markdown exact ; des
// décorations masquent TOUJOURS la syntaxe (`**`, `#`, `[[`…), même sous le
// curseur, et affichent cases à cocher, puces, liens. Les marques cachées sont
// des plages atomiques (le curseur les saute) ; l'édition autour d'elles est
// gérée par richEdit. Seules exceptions : les clôtures ``` d'un bloc de code,
// visibles quand le curseur est dans le bloc, et une image dont l'URL est
// refusée (syntaxe visible). Rien n'est réécrit tant que l'utilisateur ne tape
// pas : fidélité à l'octet. Le mode « Markdown » montre la syntaxe brute.
import { syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import { type EditorState, Facet, Prec, type Range, StateEffect, StateField, RangeSetBuilder } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";
import { fencedCodeAt, inlineElements, linePrefix } from "./inline";
import { renderedBlocks } from "./atomicBlocks";
import { isMermaidInfo } from "./mermaid/blocks";
import { unescapeWiki } from "./syntax";

// ---------------------------------------------------------------- widgets
const SVG = "http://www.w3.org/2000/svg";

/**
 * Case à cocher d'une tâche (maquette) : `<span class="cm-task">` contenant
 * la vraie case `<input class="cb cm-task-box">` (dessinée par le thème) et
 * la coche SVG tracée par `stroke-dashoffset`. Une bascule met à jour le même
 * élément (`updateDOM`) : les transitions jouent.
 */
class CheckboxWidget extends WidgetType {
  constructor(readonly checked: boolean, readonly pos: number) {
    super();
  }
  eq(o: CheckboxWidget) {
    return o.checked === this.checked && o.pos === this.pos;
  }
  private sync(box: HTMLInputElement) {
    box.checked = this.checked;
    box.dataset.pos = String(this.pos);
    box.setAttribute("aria-label", this.checked ? "Tâche faite" : "Tâche à faire");
  }
  toDOM() {
    const wrap = document.createElement("span");
    wrap.className = "cm-task";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "cb cm-task-box";
    this.sync(box);
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("class", "cm-task-tick");
    svg.setAttribute("viewBox", "0 0 12 12");
    svg.setAttribute("width", "12");
    svg.setAttribute("height", "12");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", "M2.5 6.2l2.3 2.3 4.7-5");
    svg.appendChild(path);
    wrap.append(box, svg);
    return wrap;
  }
  updateDOM(dom: HTMLElement, _view: EditorView, from: WidgetType) {
    const box = dom.querySelector<HTMLInputElement>("input.cm-task-box");
    if (!(from instanceof CheckboxWidget) || !box) return false;
    this.sync(box);
    return true;
  }
  ignoreEvent() {
    return false;
  }
}

class BulletWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-bullet";
    s.textContent = "•";
    return s;
  }
}

class RuleWidget extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-hr-widget";
    return s;
  }
}

/**
 * URL d'aperçu d'une image d'après la destination brute du lien (`![…](dest)`,
 * avec ou sans `<…>`), ou `null` (pas affichée). Réglée par les options de
 * l'éditeur (`EditorOptions.imageUrl`) ; non réglée : aucune image affichée.
 */
export type ImageUrlResolver = (dest: string) => string | null;

export const imageUrlFacet = Facet.define<ImageUrlResolver | null, ImageUrlResolver | null>({
  combine: (values) => values.find((v) => v !== null) ?? null,
});

/**
 * Image affichée comme un bloc : toujours rendue (même sous le curseur) ; un
 * clic la sélectionne entière (`cm-md-img-selected`), Suppr la retire.
 */
class ImageWidget extends WidgetType {
  constructor(readonly src: string, readonly alt: string, readonly selected = false) {
    super();
  }
  eq(o: ImageWidget) {
    return o.src === this.src && o.alt === this.alt && o.selected === this.selected;
  }
  /** Sélection changée : même élément (pas de rechargement de l'image). */
  updateDOM(dom: HTMLElement, _view: EditorView, from: WidgetType) {
    if (!(from instanceof ImageWidget) || from.src !== this.src || dom.tagName !== "IMG") return false;
    (dom as HTMLImageElement).alt = this.alt;
    dom.classList.toggle("cm-md-img-selected", this.selected);
    return true;
  }
  /** Clic : géré par l'éditeur (sélection de l'image entière). */
  ignoreEvent(e: Event) {
    return e.type !== "mousedown";
  }
  /** Hauteur estimée avant chargement (mesure du défilement) : ~ moitié du `max-height` CSS. */
  get estimatedHeight() {
    return 240;
  }
  toDOM() {
    const img = document.createElement("img");
    img.className = this.selected ? "cm-md-img cm-md-img-selected" : "cm-md-img";
    img.src = this.src;
    img.alt = this.alt;
    img.draggable = false;
    img.addEventListener("error", () => img.classList.add("cm-md-img-broken"));
    return img;
  }
}

const hidden = Decoration.replace({});
const bullet = Decoration.replace({ widget: new BulletWidget() });
const rule = Decoration.replace({ widget: new RuleWidget() });
const atomicMark = Decoration.mark({});
/**
 * Texte d'une tâche : élément de la ligne en flex, donc bloc. Fourni par une
 * source de décorations à part, de précédence la plus basse (voir `richPreview`) :
 * CodeMirror place les marques de plus basse précédence À L'EXTÉRIEUR. Dans un
 * même ensemble, deux marques de même étendue s'imbriquent dans un ordre non
 * garanti : `.cm-task-strike` se retrouvait parfois dehors, devenait le bloc
 * flex, et son fond n'était plus qu'un trait au milieu de tout le paragraphe.
 */
const taskText = Decoration.mark({ class: "cm-task-text" });
/** Dans `.cm-task-text` : span en ligne qui porte le barré, un fragment par ligne visuelle. */
const taskStrike = Decoration.mark({ class: "cm-task-strike" });
const mk = (cls: string, attrs?: Record<string, string>) => Decoration.mark({ class: cls, attributes: attrs });
const lineDeco = (cls: string) => Decoration.line({ class: cls });

const INLINE_CLASS: Record<string, string> = {
  italic: "cm-md-em",
  bold: "cm-md-strong",
  strike: "cm-md-strike",
  highlight: "cm-md-hl",
  code: "cm-md-code",
};

// ---------------------------------------------------------------- numéros de ligne
// Blocs de code (1.3.0, lot 3) : chaque ligne de CONTENU d'un bloc ``` (pas
// les clôtures) ou d'un bloc indenté porte `data-ln` (1, 2…), affiché par un
// pseudo-élément `::before` (app.css) : jamais copié, jamais dans le texte.
// - Numéro calculé depuis le début du bloc, pas par un compteur CSS :
//   CodeMirror ne met dans le DOM que la partie visible d'un long bloc.
// - Identiques curseur dedans ou dehors (clôtures visibles ou cachées).
// - Bloc de 100 lignes ou plus : `cm-md-code-w3` (1000 et plus : `w4`) sur
//   toutes ses lignes, pour élargir la gouttière.
// - Rien sur les blocs Mermaid (widgets exclus par `inWidget` ; un ```mermaid
//   non rendu — non fermé, dans une liste — est exclu par son info) ni en
//   mode Markdown (décorations du mode riche seulement).
// Décorations mises en cache (une par numéro et par largeur, numéros
// jusqu'à `LN_CACHE_MAX`) : pas de nouvel objet à chaque reconstruction, et
// un cache borné (≈ 4 × 2000 entrées au plus).
// Seules les lignes VISIBLES (`view.visibleRanges`) sont décorées : un long
// bloc ne coûte que sa partie affichée ; le numéro reste compté depuis le
// début du bloc.
const LN_CACHE_MAX = 2000;
const codeLineCache = new Map<string, Decoration>();

function codeLineDeco(n: number, wide: string): Decoration {
  const key = `${wide}|${n}`;
  const hit = codeLineCache.get(key);
  if (hit) return hit;
  const d =
    n > 0
      ? Decoration.line({ class: `cm-md-codeblock cm-md-code-ln${wide}`, attributes: { "data-ln": String(n) } })
      : Decoration.line({ class: `cm-md-codeblock${wide}` });
  if (n <= LN_CACHE_MAX) codeLineCache.set(key, d);
  return d;
}

/** Taille du cache des numéros (tests). */
export const codeLineCacheSize = () => codeLineCache.size;

/**
 * Décorations de ligne d'un `FencedCode` ou d'un `CodeBlock`, limitées aux
 * lignes de `ranges` (triées, comme `visibleRanges`) : fond du bloc sur
 * toutes ses lignes, numéro sur les lignes de contenu.
 */
export function codeLineDecorations(state: EditorState, node: SyntaxNode, ranges: readonly { from: number; to: number }[]): Range<Decoration>[] {
  const doc = state.doc;
  const out: Range<Decoration>[] = [];
  const first = doc.lineAt(node.from).number;
  const last = doc.lineAt(node.to).number;
  let contentFrom = first;
  let contentTo = last;
  if (node.name === "FencedCode") {
    contentFrom = first + 1;
    const marks = node.getChildren("CodeMark");
    const close = marks.length >= 2 ? doc.lineAt(marks[marks.length - 1].from).number : null;
    if (close !== null && close !== first) contentTo = close - 1;
    const info = node.getChild("CodeInfo");
    if (info && isMermaidInfo(doc.sliceString(info.from, info.to))) contentTo = contentFrom - 1; // aucun numéro
  }
  const count = Math.max(0, contentTo - contentFrom + 1);
  const wide = count >= 1000 ? " cm-md-code-w4" : count >= 100 ? " cm-md-code-w3" : "";
  let done = first - 1; // dernière ligne décorée (plages consécutives : pas de doublon)
  for (const r of ranges) {
    if (r.to < node.from || r.from > node.to) continue;
    const a = Math.max(first, doc.lineAt(Math.max(r.from, node.from)).number, done + 1);
    const b = Math.min(last, doc.lineAt(Math.min(r.to, node.to)).number);
    for (let ln = a; ln <= b; ln++) {
      const n = ln >= contentFrom && ln <= contentTo ? ln - contentFrom + 1 : 0;
      out.push(codeLineDeco(n, wide).range(doc.line(ln).from));
    }
    done = Math.max(done, b);
  }
  return out;
}

function touches(state: EditorState, focused: boolean, from: number, to: number): boolean {
  if (!focused) return false;
  for (const r of state.selection.ranges) if (r.from <= to && r.to >= from) return true;
  return false;
}

export interface RichBuild {
  decorations: DecorationSet;
  /** `.cm-task-text` seul, fourni à part en précédence la plus basse (voir `taskText`). */
  taskText: DecorationSet;
  /** Plages atomiques : marques cachées, widgets, préfixes de bloc. */
  atomic: DecorationSet;
  /** Marques cachées (invisibles), sous-ensemble de `atomic` sans les widgets. */
  hidden: DecorationSet;
}

export function buildRich(view: EditorView): RichBuild {
  const { state } = view;
  const focused = view.hasFocus;
  const out: Range<Decoration>[] = [];
  const taskTextR: Range<Decoration>[] = [];
  const atomic: Range<Decoration>[] = [];
  const hiddenR: Range<Decoration>[] = [];
  const doc = state.doc;
  const atom = (from: number, to: number) => {
    if (to > from) atomic.push(atomicMark.range(from, to));
  };
  // Un plugin ne peut pas remplacer un saut de ligne : masquer ligne par ligne
  // (ex. lien dont le titre est sur la ligne suivante).
  const hide = (from: number, to: number) => {
    for (let pos = from; pos < to; ) {
      const line = doc.lineAt(pos);
      const end = Math.min(to, line.to);
      if (end > pos) {
        out.push(hidden.range(pos, end));
        hiddenR.push(atomicMark.range(pos, end));
        atom(pos, end);
      }
      pos = line.to + 1;
    }
  };
  const blocks: [number, number][] = []; // images remplacées : rien à décorer dedans
  const inBlock = (from: number, to: number) => blocks.some(([a, b]) => from >= a && to <= b);
  const seenLines = new Set<number>();
  const seenFences = new Set<number>();
  const seenEls = new Set<string>();
  // Blocs affichés comme widgets (diagrammes Mermaid, tableaux : voir atomicBlocks) :
  // ni style de bloc de code, ni marques cachées, ni préfixes dans leurs lignes.
  const widgets = state.facet(renderedBlocks);
  const inWidget = (pos: number) => widgets.some((b) => pos >= b.from && pos <= b.to);
  for (const b of widgets) blocks.push([b.from, b.to]);

  for (const { from, to } of view.visibleRanges) {
    // Structure : titres, citations, blocs de code, tâches, séparateurs, images.
    syntaxTree(state).iterate({
      from,
      to,
      enter: (node) => {
        const name = node.name;
        const heading = /^ATXHeading(\d)$/.exec(name);
        if (heading) {
          out.push(lineDeco(`cm-md-h cm-md-h${heading[1]}`).range(doc.lineAt(node.from).from));
          return;
        }
        if (name === "Image") {
          // Remplacée par l'image (protocole `noteatt`), même sous le curseur (bloc
          // atomique) ; syntaxe visible seulement si l'URL est refusée.
          const resolve = state.facet(imageUrlFacet);
          if (!resolve) return false;
          if (node.node.parent?.name === "Link") return false;
          if (doc.lineAt(node.from).number !== doc.lineAt(node.to).number) return false; // un plugin ne remplace pas un saut de ligne
          const url = node.node.getChild("URL");
          const marks = node.node.getChildren("LinkMark");
          if (!url || marks.length < 2) return false;
          const src = resolve(doc.sliceString(url.from, url.to));
          if (!src) return false;
          const alt = doc.sliceString(marks[0].to, marks[1].from);
          const selected = state.selection.ranges.some((r) => !r.empty && r.from <= node.from && r.to >= node.to);
          out.push(Decoration.replace({ widget: new ImageWidget(src, alt, selected) }).range(node.from, node.to));
          atom(node.from, node.to);
          blocks.push([node.from, node.to]);
          return false;
        }
        if (name === "Task") {
          const tm = node.node.getChild("TaskMarker");
          if (!tm) return;
          const checked = /x/i.test(doc.sliceString(tm.from, tm.to));
          out.push(lineDeco(checked ? "cm-md-task cm-md-task-done" : "cm-md-task").range(doc.lineAt(node.from).from));
          return;
        }
        if (name === "Blockquote") {
          for (let p = node.from; p <= node.to; ) {
            const line = doc.lineAt(p);
            out.push(lineDeco("cm-md-quote").range(line.from));
            p = line.to + 1;
          }
          return;
        }
        if (name === "FencedCode" || name === "CodeBlock") {
          if (inWidget(node.from)) return false;
          // Un bloc à cheval sur deux plages visibles n'est décoré qu'une fois.
          if (seenFences.has(node.from)) return false;
          seenFences.add(node.from);
          out.push(...codeLineDecorations(state, node.node, view.visibleRanges));
          if (name === "FencedCode") {
            // Clôtures ``` cachées tant que le curseur n'est pas dans le bloc.
            const f = fencedCodeAt(state, node.from);
            if (f && !touches(state, focused, f.from, f.to)) {
              hide(f.openLine.from, f.openLine.to);
              if (f.closeLine) hide(f.closeLine.from, f.closeLine.to);
            }
          }
          return false;
        }
        if (name === "HorizontalRule") {
          out.push(rule.range(node.from, node.to));
          atom(node.from, node.to);
          return;
        }
        if (name === "Escape") {
          // `\*` : barre oblique cachée ; le couple est atomique (effacé d'un coup).
          // Pas dans les marques cachées : Retour arrière / Suppr ne le sautent pas.
          out.push(hidden.range(node.from, node.from + 1));
          atom(node.from, node.to);
          return false;
        }
      },
    });

    // Préfixes de bloc : `# `, `> `, puces, numéros, cases à cocher.
    for (let p = from; p <= to; ) {
      const line = doc.lineAt(p);
      p = line.to + 1;
      if (seenLines.has(line.number)) continue;
      seenLines.add(line.number);
      if (inWidget(line.from)) continue;
      for (const seg of linePrefix(state, line).segs) {
        if (seg.kind === "heading" || seg.kind === "quote") hide(seg.from, seg.to);
        else if (seg.kind === "bullet") {
          out.push(bullet.range(seg.from, seg.markTo));
          atom(seg.from, seg.to);
        } else if (seg.kind === "ordered") {
          out.push(mk("cm-md-listmark").range(seg.from, seg.markTo));
          atom(seg.from, seg.to);
        } else if (seg.kind === "task") {
          const checked = /x/i.test(doc.sliceString(seg.markTo - 2, seg.markTo - 1));
          out.push(Decoration.replace({ widget: new CheckboxWidget(checked, seg.markTo - 3) }).range(seg.from, seg.to));
          atom(seg.from, seg.to);
          // Texte de la tâche : porte le barré animé (fond qui s'étend, voir le thème).
          if (line.to > seg.to) {
            taskTextR.push(taskText.range(seg.to, line.to));
            out.push(taskStrike.range(seg.to, line.to));
          }
        }
      }
    }

    // Éléments en ligne : marques cachées, style appliqué au contenu.
    for (const el of inlineElements(state, from, to)) {
      if (el.to < from || el.from > to || inBlock(el.from, el.to)) continue;
      const key = `${el.kind}:${el.from}:${el.to}`;
      if (seenEls.has(key)) continue;
      seenEls.add(key);
      if (el.kind === "link") {
        if (el.close[0] > el.from) out.push(mk("cm-link", { "data-href": el.href ?? "" }).range(el.from, el.close[0]));
      } else if (el.kind === "wikilink") {
        // `[[Cible\|alias]]` (cellule de tableau) : ouvert et affiché sans l'échappement.
        const raw = unescapeWiki(doc.sliceString(el.from, el.to));
        out.push(mk("cm-wl", { "data-wiki": raw, title: raw.slice(2, -2) }).range(el.from, el.to));
      } else if (INLINE_CLASS[el.kind]) {
        out.push(mk(INLINE_CLASS[el.kind]).range(el.from, el.to));
      } else if (el.kind === "underline") {
        out.push(mk("cm-md-u").range(el.from, el.to));
      } else if (el.kind === "color" && el.color) {
        // Couleur déjà validée (COLOR_RE) : rien ne peut sortir de l'attribut.
        out.push(mk("cm-md-color", { style: `color: ${el.color}` }).range(el.from, el.to));
      } else continue;
      hide(el.open[0], el.open[1]);
      hide(el.close[0], el.close[1]);
    }
  }
  return { decorations: Decoration.set(out, true), taskText: Decoration.set(taskTextR, true), atomic: Decoration.set(atomic, true), hidden: Decoration.set(hiddenR, true) };
}

export function buildRichDecorations(view: EditorView): DecorationSet {
  return buildRich(view).decorations;
}

export const richPreview = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    taskText: DecorationSet;
    atomic: DecorationSet;
    hidden: DecorationSet;
    constructor(view: EditorView) {
      ({ decorations: this.decorations, taskText: this.taskText, atomic: this.atomic, hidden: this.hidden } = buildRich(view));
    }
    update(u: ViewUpdate) {
      if (
        u.docChanged ||
        u.viewportChanged ||
        u.selectionSet ||
        u.focusChanged ||
        syntaxTree(u.startState) !== syntaxTree(u.state) ||
        u.startState.facet(imageUrlFacet) !== u.state.facet(imageUrlFacet)
      ) {
        ({ decorations: this.decorations, taskText: this.taskText, atomic: this.atomic, hidden: this.hidden } = buildRich(u.view));
      }
    }
  },
  {
    decorations: (v) => v.decorations,
    provide: (plugin) => [
      EditorView.atomicRanges.of((view) => view.plugin(plugin)?.atomic ?? Decoration.none),
      // Précédence la plus basse ⇒ `.cm-task-text` toujours à l'extérieur de `.cm-task-strike`.
      Prec.lowest(EditorView.decorations.of((view) => view.plugin(plugin)?.taskText ?? Decoration.none)),
    ],
  },
);

/**
 * Styles propres au mode riche (le reste est dans app.css). Thème de base
 * CodeMirror : pas de dépendance à la feuille de l'application.
 */
export const richTheme = EditorView.baseTheme({
  ".cm-md-u": { textDecoration: "underline", textUnderlineOffset: "2px" },
  ".cm-md-img": { cursor: "default" },
  ".cm-md-img-selected": { outline: "2px solid var(--accent, #0f7c80)", outlineOffset: "2px" },

  // Cases à cocher (maquette) : boîte 18 px rayon 5, coche tracée, barré qui
  // traverse le texte. Aucune animation si html[data-motion="off"] (réglage
  // « Animations ») ; prefers-reduced-motion : règle globale d'app.css.
  ".cm-task": { position: "relative", display: "inline-flex", flex: "0 0 auto", width: "18px", height: "18px", verticalAlign: "middle" },
  ".cm-task-box": {
    appearance: "none",
    WebkitAppearance: "none",
    boxSizing: "border-box",
    width: "18px",
    height: "18px",
    margin: "0",
    borderRadius: "5px",
    border: "1.5px solid #AEB6BE",
    background: "transparent",
    cursor: "pointer",
    transition: "background .18s, border-color .18s, transform .15s",
  },
  ".cm-task-box:checked": { background: "var(--accent, #0F7C80)", borderColor: "var(--accent, #0F7C80)" },
  ".cm-task-box:active, .cm-task-press .cm-task-box": { transform: "scale(.88)" },
  ".cm-task-box:focus-visible": { outline: "2px solid var(--accent, #0F7C80)", outlineOffset: "2px" },
  ".cm-task-tick": { position: "absolute", left: "3px", top: "3px", pointerEvents: "none" },
  ".cm-task-tick path": {
    fill: "none",
    stroke: "#FFFFFF",
    strokeWidth: "1.8",
    strokeLinecap: "round",
    strokeLinejoin: "round",
    strokeDasharray: "12",
    strokeDashoffset: "12",
    transition: "stroke-dashoffset .22s cubic-bezier(.2,.8,.2,1) .06s",
  },
  ".cm-task-box:checked + .cm-task-tick path": { strokeDashoffset: "0" },
  // Le barré d'app.css (text-decoration sur la ligne) est remplacé par le fond animé.
  ".cm-line.cm-md-task.cm-md-task-done": { textDecoration: "none" },
  // `.cm-task-text` est un élément de la ligne en flex (app.css), donc un bloc :
  // un fond posé dessus ne serait qu'un trait au milieu du bloc. Le trait est
  // porté par `.cm-task-strike`, en ligne à l'intérieur : avec
  // `box-decoration-break: clone`, chaque ligne visuelle a son propre fragment
  // de fond, au milieu de sa ligne, qui s'étend de gauche à droite.
  ".cm-task-text": {
    color: "var(--body, #2B3036)",
    transition: "color .25s .1s",
  },
  ".cm-task-strike": {
    background: "linear-gradient(var(--muted, #5E6670), var(--muted, #5E6670)) no-repeat 0 58% / 0% 1.5px",
    WebkitBoxDecorationBreak: "clone",
    boxDecorationBreak: "clone",
    transition: "background-size .3s cubic-bezier(.2,.8,.2,1) .12s",
  },
  ".cm-md-task-done .cm-task-text": { color: "var(--muted, #5E6670)" },
  ".cm-md-task-done .cm-task-strike": { backgroundSize: "100% 1.5px" },
  "html[data-motion=\"off\"] & .cm-task-box, html[data-motion=\"off\"] & .cm-task-tick path, html[data-motion=\"off\"] & .cm-task-text, html[data-motion=\"off\"] & .cm-task-strike": {
    transition: "none",
  },
  "html[data-motion=\"off\"] & .cm-task-box:active, html[data-motion=\"off\"] & .cm-task-press .cm-task-box": { transform: "none" },
});

// ---------------------------------------------------------------- commentaires
export interface CommentRange {
  from: number;
  to: number;
  threadId: string;
}

export const setCommentRanges = StateEffect.define<CommentRange[]>();

export const commentField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setCommentRanges)) {
        const b = new RangeSetBuilder<Decoration>();
        const len = tr.state.doc.length;
        for (const r of [...e.value].sort((a, z) => a.from - z.from)) {
          if (r.to > r.from && r.to <= len) b.add(r.from, r.to, mk("cm-comment", { "data-thread": r.threadId }));
        }
        deco = b.finish();
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});
