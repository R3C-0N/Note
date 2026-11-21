// Éditeur Markdown (CodeMirror 6). Le document est toujours le texte exact du
// fichier : les modes « Riche » et « Markdown » ne diffèrent que par l'affichage.
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { Annotation, Compartment, EditorState, type Extension, Transaction } from "@codemirror/state";
import { EditorView, keymap, placeholder } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { type InlineFormat, type LineFormat, isWrapped, toggleInline, toggleLine, toggleTaskAt } from "./format";
import { type CommentRange, commentField, richPreview, setCommentRanges } from "./livePreview";
import { Highlight, WikiLink } from "./syntax";

export type EditorMode = "rich" | "markdown";

export interface SelectionInfo {
  from: number;
  to: number;
  /** Rectangle (coordonnées fenêtre) couvrant le début de la sélection. */
  rect: { left: number; right: number; top: number; bottom: number };
  active: Record<InlineFormat, boolean>;
}

export interface EditorOptions {
  doc: string;
  mode: EditorMode;
  spellcheck: boolean;
  lang: string;
  /** Lecture seule (ex. : bascule de workspace en cours). */
  readOnly?: boolean;
  /** Fin de ligne si le texte n'en contient aucune (défaut : celle de la plateforme, cf. `platformEol`). */
  defaultEol?: Eol;
  onChange: (text: string) => void;
  onOpenLink: (raw: string, kind: "wiki" | "markdown", newTab: boolean) => void;
  onSelection: (info: SelectionInfo | null) => void;
  onCommentClick: (threadId: string) => void;
}

const External = Annotation.define<boolean>();

const mdHighlight = HighlightStyle.define([
  { tag: t.heading1, fontWeight: "700" },
  { tag: t.heading2, fontWeight: "700" },
  { tag: t.heading3, fontWeight: "700" },
  { tag: [t.heading4, t.heading5, t.heading6], fontWeight: "600" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: t.link, color: "var(--accent)" },
  { tag: t.url, color: "var(--muted)" },
  { tag: t.monospace, fontFamily: "var(--mono)" },
  { tag: [t.processingInstruction, t.meta, t.contentSeparator], color: "var(--muted)" },
  { tag: t.quote, color: "var(--text-2)" },
]);

const FORMATS: InlineFormat[] = ["bold", "italic", "strike", "highlight", "code", "wikilink"];

export class MarkdownEditor {
  readonly view: EditorView;
  private readonly modeC = new Compartment();
  private readonly attrC = new Compartment();
  private readonly roC = new Compartment();
  /** Fin de ligne du fichier : CodeMirror travaille en LF, on rétablit CRLF à l'envoi (C1). */
  private eol: Eol = LF;
  private opts: EditorOptions;

  constructor(parent: HTMLElement, opts: EditorOptions) {
    this.opts = opts;
    const fmtKeys = [
      { key: "Mod-b", run: () => this.format("bold") },
      { key: "Mod-i", run: () => this.format("italic") },
      { key: "Mod-Shift-x", run: () => this.format("strike") },
      { key: "Mod-e", run: () => this.format("code") },
      { key: "Mod-Shift-h", run: () => this.format("highlight") },
    ];
    const extensions: Extension[] = [
      history(),
      keymap.of([...fmtKeys, ...defaultKeymap, ...historyKeymap]),
      markdown({ base: markdownLanguage, extensions: [WikiLink, Highlight] }),
      syntaxHighlighting(mdHighlight),
      EditorView.lineWrapping,
      placeholder("Commencez à écrire…"),
      commentField,
      this.modeC.of(this.modeExt(opts.mode)),
      this.attrC.of(this.attrExt(opts.spellcheck, opts.lang)),
      this.roC.of(this.roExt(!!opts.readOnly)),
      EditorView.updateListener.of((u) => {
        if (u.docChanged && !u.transactions.some((tr) => tr.annotation(External))) {
          this.opts.onChange(this.text);
        }
        if (u.selectionSet || u.focusChanged || u.docChanged || u.geometryChanged) this.emitSelection();
      }),
      EditorView.domEventHandlers({
        mousedown: (e, view) => this.onMouseDown(e, view),
        click: (e) => {
          const el = e.target as HTMLElement;
          if (el.classList?.contains("cm-task-box")) e.preventDefault();
        },
      }),
    ];
    this.eol = detectEol(opts.doc, opts.defaultEol);
    this.view = new EditorView({ parent, state: EditorState.create({ doc: toLf(opts.doc), extensions }) });
  }

  private modeExt(mode: EditorMode): Extension {
    return mode === "rich"
      ? [richPreview, EditorView.editorAttributes.of({ class: "cm-mode-rich" })]
      : [EditorView.editorAttributes.of({ class: "cm-mode-markdown" })];
  }

  private roExt(ro: boolean): Extension {
    return [EditorState.readOnly.of(ro), EditorView.editable.of(!ro)];
  }

  private attrExt(spellcheck: boolean, lang: string): Extension {
    return EditorView.contentAttributes.of({ spellcheck: spellcheck ? "true" : "false", lang, "aria-label": "Contenu de la page" });
  }

  private onMouseDown(e: MouseEvent, view: EditorView): boolean {
    const el = e.target as HTMLElement;
    if (el.classList?.contains("cm-task-box")) {
      const pos = Number(el.dataset.pos);
      const spec = toggleTaskAt(view.state, pos);
      if (spec) view.dispatch(spec);
      e.preventDefault();
      return true;
    }
    const rich = view.dom.classList.contains("cm-mode-rich");
    if (!rich && !(e.ctrlKey || e.metaKey)) return false;
    const wl = el.closest<HTMLElement>(".cm-wl");
    if (wl?.dataset.wiki && e.button === 0) {
      e.preventDefault();
      this.opts.onOpenLink(wl.dataset.wiki, "wiki", e.ctrlKey || e.metaKey);
      return true;
    }
    const ln = el.closest<HTMLElement>(".cm-link");
    if (ln?.dataset.href && e.button === 0 && !/^[a-z]+:/i.test(ln.dataset.href)) {
      e.preventDefault();
      this.opts.onOpenLink(ln.dataset.href, "markdown", e.ctrlKey || e.metaKey);
      return true;
    }
    const cm = el.closest<HTMLElement>(".cm-comment");
    if (cm?.dataset.thread) this.opts.onCommentClick(cm.dataset.thread);
    return false;
  }

  private emitSelection() {
    const v = this.view;
    const r = v.state.selection.main;
    if (r.empty || !v.hasFocus) return this.opts.onSelection(null);
    const a = v.coordsAtPos(r.from);
    const b = v.coordsAtPos(r.to);
    if (!a || !b) return this.opts.onSelection(null);
    const sameLine = Math.abs(a.top - b.top) < 4;
    const rect = sameLine
      ? { left: a.left, right: b.right, top: a.top, bottom: b.bottom }
      : { left: a.left, right: a.left + 1, top: a.top, bottom: a.bottom };
    const active = Object.fromEntries(FORMATS.map((f) => [f, isWrapped(v.state, f)])) as Record<InlineFormat, boolean>;
    this.opts.onSelection({ from: r.from, to: r.to, rect, active });
  }

  setOptions(opts: EditorOptions) {
    const prev = this.opts;
    this.opts = opts;
    const effects = [];
    if (prev.mode !== opts.mode) effects.push(this.modeC.reconfigure(this.modeExt(opts.mode)));
    if (prev.spellcheck !== opts.spellcheck || prev.lang !== opts.lang) effects.push(this.attrC.reconfigure(this.attrExt(opts.spellcheck, opts.lang)));
    if (!!prev.readOnly !== !!opts.readOnly) effects.push(this.roC.reconfigure(this.roExt(!!opts.readOnly)));
    if (effects.length) this.view.dispatch({ effects });
  }

  /** Texte du fichier, avec ses fins de ligne d'origine. */
  get text(): string {
    const t = this.view.state.doc.toString();
    return this.eol === CRLF ? t.split(LF).join(CRLF) : t;
  }

  /** Texte tel que l'éditeur le voit (LF) : positions CodeMirror, ancrages de commentaires. */
  get lfText(): string {
    return this.view.state.doc.toString();
  }

  /**
   * Remplace le texte (rechargement depuis le disque) sans déclencher d'autosave
   * ni entrer dans l'historique (Ctrl+Z n'annule pas une modification externe) ;
   * garde le curseur si possible.
   */
  setText(text: string) {
    this.eol = detectEol(text, this.opts.defaultEol);
    const lf = toLf(text);
    if (lf === this.lfText) return;
    const sel = this.view.state.selection.main;
    const head = Math.min(sel.head, lf.length);
    this.view.dispatch({
      changes: { from: 0, to: this.view.state.doc.length, insert: lf },
      selection: { anchor: head },
      annotations: [External.of(true), Transaction.addToHistory.of(false)],
    });
  }

  format(fmt: InlineFormat): boolean {
    this.view.dispatch(toggleInline(this.view.state, fmt));
    this.view.focus();
    return true;
  }

  line(fmt: LineFormat): boolean {
    this.view.dispatch(toggleLine(this.view.state, fmt));
    this.view.focus();
    return true;
  }

  selection(): { from: number; to: number } {
    const r = this.view.state.selection.main;
    return { from: r.from, to: r.to };
  }

  setComments(ranges: CommentRange[]) {
    this.view.dispatch({ effects: setCommentRanges.of(ranges) });
  }

  focus() {
    this.view.focus();
  }

  destroy() {
    this.view.destroy();
  }
}

export type Eol = "\n" | "\r\n";
const LF: Eol = "\n";
const CRLF: Eol = "\r\n";

/**
 * Fin de ligne par défaut quand le corps n'en contient aucune (note neuve, une
 * seule ligne) : celle du frontmatter écrit par le coeur (`LINE_ENDING` de
 * note-core : CRLF sous Windows, LF ailleurs), pour ne pas créer de fichier mixte.
 */
export function platformEol(): Eol {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  return /Windows/i.test(ua) ? CRLF : LF;
}

/** Fin de ligne majoritaire du texte ; `fallback` s'il n'a aucun saut de ligne. */
export function detectEol(text: string, fallback: Eol = platformEol()): Eol {
  const crlf = text.split(CRLF).length - 1;
  const lf = text.split(LF).length - 1 - crlf;
  if (!crlf && !lf) return fallback;
  return crlf >= lf ? CRLF : LF;
}

const toLf = (text: string) => text.split(CRLF).join(LF);
