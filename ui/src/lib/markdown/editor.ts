// Éditeur Markdown (CodeMirror 6). Le document est toujours le texte exact du
// fichier : les modes « Richtext » et « Markdown » ne diffèrent que par
// l'affichage et l'édition autour des marques (édition directe : richEdit).
import { defaultKeymap, history, historyKeymap, isolateHistory } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { type ChangeDesc, Compartment, EditorState, type Extension, StateEffect, StateField, Transaction, type TransactionSpec } from "@codemirror/state";
import { EditorView, highlightSpecialChars, keymap, placeholder } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { tags as t } from "@lezer/highlight";
import {
  type BlockKind,
  type CursorState,
  type InlineFormat,
  type LineFormat,
  cursorState,
  inCodeOrHtml,
  insertRule,
  isWrapped,
  setBlock,
  setColor,
  toggleInline,
  toggleLine,
  toggleTaskAt,
} from "./format";
import { type CommentRange, type ImageUrlResolver, commentField, imageUrlFacet, richPreview, richTheme, setCommentRanges } from "./livePreview";
import { insertLink, linkBubble, linkBubbleFocus, linkBubbleTheme, linkOpener, openLinkBubble } from "./linkBubble";
import { renderedBlocks, snapOutOfBlocks } from "./atomicBlocks";
import { insertBlockSpec } from "./mermaid/blocks";
import { mermaidRich, openGallery } from "./mermaid/extension";
import { lineDiff } from "./table/edit";
import { tableRich } from "./table/extension";
import { tableSpans } from "./table/blocks";
import { insertTableSpec } from "./table/insert";
import { inTable } from "./table/selection";
import { type PasteRec, dropPasteLinks, pasteCreated, pasteTokens, pasteUndo } from "./pasteUndo";
import { htmlToMarkdown } from "./htmlPaste";
import { type ClipboardSnapshot, type PastePlan, analyzePaste, hasPasteWork, snapshotClipboard } from "../editorPaste";
import { OVER_CAPS_NOTICE, type PasteTarget, clipboardGrid, pasteTarget, tablePasteSpec } from "./table/pasteGrid";
import { closeWindows as closeMermaidWindows } from "./mermaid/registry";
import { richEditing } from "./richEdit";
import { Highlight, WikiLink } from "./syntax";
import { FrontMatter } from "./frontmatter";
import { genericHighlightPlugin } from "./code/genericHighlight";
import { codeToolbar } from "./code/toolbar";
import { codeHighlight } from "./code/highlight";
import { codeEnter } from "./code/enter";
import { type RunLanguage, codeLanguages } from "./code/languages";
import { External, aiCodeNote, aiCodeProvenance, runGuardField } from "./code/runGuard";
import { type AiInlineAction, type AiInlineSession, AiInlineController, aiBlockedReason, aiInlineField, aiSession, explainContext } from "./aiInline";
import type { AiLangCode } from "../ai/actions";
import { type AiSlashHost, type AiSlashSession, AiSlashController, hasNumbers, slashSession } from "./aiSlash";

export type EditorMode = "rich" | "markdown";
export type { BlockKind, CursorState, InlineMark, ListKind } from "./format";
export type { PasteRec } from "./pasteUndo";
export type { PastePlan } from "../editorPaste";
export type { AiInlineAction, AiInlineHost, AiInlineSession } from "./aiInline";
export type { AiSlashHost, AiSlashSession, SlashBlockModel } from "./aiSlash";

export interface SelectionInfo {
  from: number;
  to: number;
  /** Rectangle (coordonnées fenêtre) couvrant le début de la sélection. */
  rect: { left: number; right: number; top: number; bottom: number };
  active: Record<InlineFormat, boolean>;
  /**
   * Action IA de la pilule en cours (`aiInline.ts`) : la plage est alors celle
   * de la session (même sans focus ni sélection), pour garder la pilule
   * (Stop, Garder, Abandonner) au-dessus du texte généré.
   */
  ai: AiInlineSession | null;
  /**
   * Raison pour laquelle aucune action IA n'est possible sur la sélection
   * (plusieurs plages, code, tableau, diagramme : `aiBlockedReason`), ou null.
   */
  aiBlocked: string | null;
  /**
   * La sélection contient des données chiffrées (au moins deux nombres) et
   * l'assistant peut la lire : suggestion « Faire un graphique » (lot 10b).
   */
  aiChart: boolean;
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
  /**
   * État de mise en forme au curseur, publié à chaque changement (sélection
   * vide comprise, formats en attente compris) : bloc courant, liste, formats
   * actifs, couleur. Pour la barre d'outils fixe. Appelé aussi à la création.
   */
  onCursor?: (state: CursorState) => void;
  /**
   * Aperçu des images en mode « Riche » : URL d'après la destination brute du
   * lien (ex. `(d) => attachmentUrl(W, page.relativePath, d)`), `null` : pas
   * affichée. Absent : aucune image affichée.
   */
  imageUrl?: ImageUrlResolver | null;
  /**
   * État d'un éditeur précédent de la même colonne du même onglet
   * (`snapshot()`) : sélection et historique d'annulation repris. Si `doc`
   * diffère du texte de l'instantané (modification enregistrée ailleurs,
   * brouillon), la différence est appliquée hors historique : Ctrl+Z annule
   * toujours les frappes de l'utilisateur, pas la modification externe.
   */
  restore?: EditorSnapshot | null;
  /**
   * Ctrl+Z vient de retirer les liens d'un collage ou d'un dépôt en copie
   * (`insertLinks` avec jetons) : mettre ses fichiers de côté (`undoPaste`,
   * après `flushAll`). Pas appelé si les liens ont été entamés entre-temps
   * hors historique (rechargement, autre colonne) : rien n'est retiré.
   */
  onPasteUndo?: (rec: PasteRec) => void;
  /**
   * Ctrl+Y vient de remettre ces liens (`rec` : plage du texte remis) :
   * remettre les fichiers (`redoPaste`). Un `kept` = lien cassé : `dropLinks`.
   */
  onPasteRedo?: (rec: PasteRec) => void;
  /**
   * Éditeur détruit sans que son état soit repris (`snapshot()`) : jetons de
   * collage qu'il est seul à connaître, à relâcher (`releasePastes`).
   * À FAIRE au câblage (L5) :
   * - appeler `releasePastes` avec l'espace de travail capturé à la création
   *   de l'éditeur, pas `app.W` courant (la destruction suit souvent un
   *   changement d'espace de travail) ;
   * - les jetons d'un instantané jeté par `viewStates` sans être repris
   *   (débordement de `save`, remplacement d'une entrée, `forgetTab`, `clear`)
   *   ne passent jamais par ici : l'app les relâche avec `pasteTokens(snap.state)`.
   */
  onReleasePastes?: (tokens: string[]) => void;
  /**
   * Ctrl+V avec des fichiers ou des images (décisions du 27/11/2026, section 8 ;
   * plan : `analyzePaste`, `ui/src/lib/editorPaste.ts`). Appelé de façon
   * SYNCHRONE pendant l'événement `paste`, jamais en lecture seule (voir
   * `onPasteRefused`). Absent : collage ordinaire de CodeMirror (texte seul).
   * Branché par `PagePane` sur `app.pasteIntoPage`.
   *
   * `at` : position suivie où insérer les liens. Collage sans texte : curseur
   * (`preventDefault` fait, CodeMirror ne colle rien). Collage avec texte
   * (`plan.letTextThrough`) : CodeMirror colle le texte lui-même juste après
   * ce rappel, avec ses filtres ; `at` vaut alors la fin du texte collé dès
   * que ce collage est appliqué (pendant le rappel : la fin de la sélection).
   *
   * Contrat pour le branchement (L5b) :
   * 1. Pendant l'appel, avant tout `await` : `splitByPath(plan.files, post)`
   *    (`post` = nouveau `dropId` puis
   *    `postMessageWithAdditionalObjects("note-drop:<id>", batch)`, qui rend
   *    l'id ; l'exception d'un `File` sans chemin remonte jusqu'à
   *    `splitByPath`), puis `settleUnpathed(plan, unpathed, skipped)`. Les
   *    `File` et les chaînes base64 de `dataImages` restent valides après
   *    l'événement, le presse-papiers non.
   * 2. Refus (page pièce jointe, aucun espace de travail) : toast, puis
   *    `at.release()` ; le texte éventuel est collé par CodeMirror quand même.
   * 3. Confirmations D'ABORD, octets ENSUITE :
   *    - `needsConfirmLarge` : confirmation (« plus de 50 Mo ») ; refus ⇒ ni
   *      `images` ni `dataImages` envoyées. Accord : pour chaque `File` de
   *      `images`, `await f.arrayBuffer()` ; pour chaque `dataImages[i]`,
   *      `decode()` (allocation des octets à ce moment seulement, une image à
   *      la fois), puis `pasteImage(W, pageId, bytes, true)` ;
   *    - `remoteImages` : confirmation « Télécharger N images depuis <hôte> ? »
   *      (`groupHosts`), puis `commands.downloadImages(W, pageId, urls)` ;
   *      `failure` ⇒ lien non inséré, toast récapitulatif ;
   *    - chaque lot de `pathed` : `commands.attachFiles(W, dropId, pageId,
   *      "copy")` (`links`, `undoTokens`). Un lot peut échouer seul (dépôt
   *      expiré, refusé par Rust parce que 16 dépôts attendaient déjà) : les
   *      autres lots continuent, toast pour celui-là ;
   *    - `ignored` dont la raison est dans `NOTIFIED_REASONS` : un toast
   *      récapitulatif. Les autres raisons (`officeRender`, `duplicateOfFile`,
   *      `decorative`, `placeholder`, `unreachableImage`) restent silencieuses.
   * 4. Liens : UN appel `insertLinks(at, links, tokens)` avec tous les liens et
   *    jetons (ordre du presse-papiers), puis `at.release()` dans tous les cas
   *    (`finally`). `false` (position périmée : document remplacé entre-temps,
   *    ou lecture seule) : liens non insérés ⇒ `releasePastes(W, tokens)` et
   *    toast. `W` : espace de travail capturé à l'appel du rappel, pas `app.W`.
   * 5. Ctrl+Z / Ctrl+Y de ces liens : `onPasteUndo` (`flushAll` d'abord, puis
   *    `undoPaste`) et `onPasteRedo` ; jetons d'un instantané jeté par
   *    `viewStates` sans être repris : voir `onReleasePastes`.
   */
  onPasteFiles?: (plan: PastePlan, at: TrackedPos) => void;
  /**
   * Ctrl+V en lecture seule avec des fichiers ou des images à importer :
   * l'app affiche le refus (CodeMirror ne colle rien). Appelé pendant
   * l'événement, sans position suivie.
   */
  onPasteRefused?: (plan: PastePlan) => void;
  /**
   * Message à montrer après un collage (toast) : tableau collé dans une
   * cellule mais trop grand pour le tableau (plafonds du rendu modifiable),
   * collé en texte sous le tableau (`table/pasteGrid.ts`). Appelé après la
   * transaction. Absent : rien n'est affiché.
   */
  onPasteNotice?: (message: string) => void;
  /**
   * Message court de la barre du bloc de code (copie impossible…). Absent :
   * `console.warn`. Lu au moment de l'action (options courantes).
   */
  onToast?: (message: string) => void;
  /**
   * Bouton « Exécuter » de la barre du bloc de code (mode riche, langages
   * exécutables). Absent : bouton caché. Appelé sur un geste réel de
   * l'utilisateur seulement (clic, ou Entrée / Espace sur le bouton), avec
   * le code lu au moment du clic. Lu au moment de l'action (options courantes).
   */
  onRunCode?: (req: { language: RunLanguage; code: string }) => void;
  /**
   * Actions IA de la pilule (lot 9, `aiInline.ts`) : service et page. Absent :
   * `aiStart` refuse. Lu au moment de l'action (options courantes).
   */
  ai?: AiSlashHost | null;
  /**
   * Clé de la note (espace + page) : les éditeurs d'une même note (vue
   * scindée) partagent la provenance des blocs de code écrits par
   * l'assistant (`code/runGuard.ts`). Absent : pas de partage. Lu à chaque
   * modification reçue de l'extérieur (options courantes).
   */
  noteKey?: string | null;
  /**
   * Fichier ouvert hors espace (mode fichier simple, décisions du 16/12/2026
   * § 12) : un entête `---` … `---` en tête du texte est un bloc brut, jamais
   * interprété. Lu à la création seulement.
   */
  frontmatter?: boolean;
}

/**
 * État restituable d'un éditeur, en mémoire seulement (jamais écrit sur
 * disque). L'`EditorState` lui-même est gardé, pas une copie JSON :
 * l'historique garde ainsi ses entrées complètes, effets compris
 * (`invertedEffects`), que `toJSON` / `fromJSON` perdraient.
 */
export interface EditorSnapshot {
  /** État de l'éditeur quitté (texte LF, sélection, historique, champs). */
  readonly state: EditorState;
  /** L'éditeur avait le focus à la capture. */
  readonly focused: boolean;
}

/**
 * `defaultKeymap` de CodeMirror sans ses raccourcis Ctrl+Alt+caractère
 * (« Mod-Alt-\\ » : indentSelection). Sous Windows, AltGr arrive comme Ctrl+Alt :
 * sur un clavier AZERTY, AltGr+8 tape « \ » et serait avalé par ce raccourci
 * (keydown empêché, rien d'inséré).
 */
export const editorDefaultKeymap = defaultKeymap.filter((b) => !/^(?:Mod|Ctrl)-Alt-.$/u.test(b.key ?? ""));

/**
 * Plus petit remplacement qui change `a` en `b` (préfixe et suffixe communs
 * gardés) : une modification externe appliquée ainsi laisse intactes les
 * positions de l'historique situées hors de la zone changée.
 */
export function minimalChange(a: string, b: string): { from: number; to: number; insert: string } | null {
  if (a === b) return null;
  let start = 0;
  const max = Math.min(a.length, b.length);
  while (start < max && a.charCodeAt(start) === b.charCodeAt(start)) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a.charCodeAt(endA - 1) === b.charCodeAt(endB - 1)) endA--, endB--;
  return { from: start, to: endA, insert: b.slice(start, endB) };
}

/** Au-delà de ce nombre de lignes modifiées, `textChanges` se replie sur un seul remplacement. */
const MAX_DIFF_LINES = 2000;

/**
 * Changements qui changent `a` en `b`, en plusieurs plages quand c'est
 * possible : dans la zone qui diffère (`minimalChange`), si `a` et `b` y ont le
 * même nombre de lignes, ligne par ligne, et dans chaque ligne modifiée zone
 * par zone entre ses `|` (`lineDiff` : un tableau réaligné ne touche que les
 * espaces de ses cellules). Une position hors des plages touchées (curseur dans
 * une cellule, entrée d'historique, lien collé) est ainsi conservée. Sinon
 * (lignes ajoutées ou retirées, plus de `MAX_DIFF_LINES` lignes modifiées) :
 * le remplacement unique de `minimalChange`. `[]` : textes identiques.
 */
export function textChanges(a: string, b: string): { from: number; to: number; insert: string }[] {
  const whole = minimalChange(a, b);
  if (!whole) return [];
  // Lignes entières autour de la zone (préfixe et suffixe communs : mêmes bornes des deux côtés).
  const start = whole.from === 0 ? 0 : a.lastIndexOf("\n", whole.from - 1) + 1;
  const tail = (s: string, p: number) => {
    const i = s.indexOf("\n", p);
    return i < 0 ? s.length : i;
  };
  const endA = tail(a, whole.to);
  // Suffixe commun : la fin de ligne est à la même distance après la zone dans `b`.
  const endB = whole.from + whole.insert.length + (endA - whole.to);
  const la = a.slice(start, endA).split("\n");
  const lb = b.slice(start, endB).split("\n");
  if (la.length !== lb.length) return [whole];
  const out: { from: number; to: number; insert: string }[] = [];
  let pos = start;
  let changed = 0;
  for (let i = 0; i < la.length; i++) {
    if (la[i] !== lb[i]) {
      if (++changed > MAX_DIFF_LINES) return [whole];
      out.push(...lineDiff(pos, la[i], lb[i]));
    }
    pos += la[i].length + 1;
  }
  return out;
}

// Portée Markdown : ces styles (`meta`, `link`, `monospace`…) ne débordent
// pas dans le code des blocs avec langage (coloré par `codeHighlight`).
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
], { scope: markdownLanguage });

/**
 * Caractères invisibles refusés à l'exécution par Rust (`run.rs`,
 * `is_refused_invisible`) : contrôles bidirectionnels (U+202A–U+202E,
 * U+2066–U+2069), marques de direction (U+200E, U+200F, U+061C), espace
 * sans largeur (U+200B), gluon de mots (U+2060), U+FEFF. Rendus visibles
 * (D10), parité testée (code-highlight.test.ts).
 */
export const REFUSED_INVISIBLES = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\u200b\u2060\ufeff]/;
/** Contrôles bidirectionnels seuls (sous-ensemble). */
export const BIDI_CONTROLS = /[\u202a-\u202e\u2066-\u2069]/;
/**
 * Liste complète passée à `highlightSpecialChars` : celle de CodeMirror par
 * défaut SANS le tiret conditionnel U+00AD (admis, comme U+200C et U+200D,
 * qui ne sont pas dans la liste), plus les caractères refusés ci-dessus.
 */
const SPECIAL_CHARS = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff\ufff9-\ufffc]/gu; // drapeau g exigé par CodeMirror (MatchDecorator)

const FORMATS: InlineFormat[] = ["bold", "italic", "strike", "highlight", "code", "wikilink", "underline"];

export class MarkdownEditor {
  readonly view: EditorView;
  private readonly modeC = new Compartment();
  private readonly attrC = new Compartment();
  private readonly roC = new Compartment();
  private readonly imgC = new Compartment();
  /** Fin de ligne du fichier : CodeMirror travaille en LF, on rétablit CRLF à l'envoi (C1). */
  private eol: Eol = LF;
  private opts: EditorOptions;
  /** Dernier état de focus connu tant que la vue est dans le DOM (lu par `snapshot`). */
  private focused = false;
  /**
   * État remis à la mémoire d'onglet par `snapshot()` : ses jetons de collage
   * ne sont pas relâchés par `destroy()`. S'il est ensuite jeté par
   * `viewStates` sans être repris, c'est à l'app de les relâcher
   * (`pasteTokens(state)`, voir `onReleasePastes`).
   */
  private handedOff: EditorState | null = null;
  /**
   * Écart appliqué au texte d'un instantané repris (`restore`) pour rejoindre
   * le texte courant, `null` sinon : de quoi recaler des positions notées
   * avant (ancre de défilement).
   */
  readonly restoredChanges: ChangeDesc | null = null;
  /** Actions IA de la pilule : session suivie, flux, Garder / Abandonner. */
  private readonly aiCtl = new AiInlineController(() => this.opts.ai);
  /** Menu « / », « Écrire avec l'IA » et graphique (lots 10, 10b) : bloc d'aperçu, Garder / Réessayer / Abandonner. */
  private readonly slashCtl = new AiSlashController(() => this.opts.ai);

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
      keymap.of([...fmtKeys, ...editorDefaultKeymap, ...historyKeymap]),
      // Entrée dans un bloc ``` : indentation recopiée, préfixe de citation gardé (avant le clavier de markdown()).
      codeEnter,
      // Blocs avec langage : arbre du langage monté dans le bloc, chargé à la demande (code/languages.ts).
      markdown({ base: markdownLanguage, extensions: opts.frontmatter ? [FrontMatter, WikiLink, Highlight] : [WikiLink, Highlight], codeLanguages }),
      syntaxHighlighting(mdHighlight),
      codeHighlight,
      highlightSpecialChars({ specialChars: SPECIAL_CHARS }),
      EditorView.lineWrapping,
      placeholder("Commencez à écrire…"),
      commentField,
      trackedPositions,
      // Exécuter grisé 2 s après une modification externe d'un bloc ``` (code/runGuard.ts).
      runGuardField,
      // Blocs de code écrits par l'assistant : 1er Exécuter confirmé (code/toolbar.ts),
      // marque suivie par Annuler / Rétablir et partagée entre colonnes d'une même note.
      aiCodeProvenance,
      aiCodeNote.of(() => this.opts.noteKey ?? null),
      // Remplacement IA en flux sur la sélection (pilule), dans les deux modes.
      this.aiCtl.extension(),
      // Menu « / » et bloc d'aperçu (le menu ne s'ouvre qu'en mode riche :
      // `richExtension` ; le bloc est déclaré ici pour être fermé au changement de mode).
      this.slashCtl.extension(),
      // Rappels lus sur les options courantes : un état repris (mémoire
      // d'onglet) prévient cet éditeur-ci, pas celui qui l'a quitté.
      pasteUndo(() => this.opts),
      this.imgC.of(imageUrlFacet.of(opts.imageUrl ?? null)),
      this.modeC.of(this.modeExt(opts.mode)),
      this.attrC.of(this.attrExt(opts.spellcheck, opts.lang)),
      this.roC.of(this.roExt(!!opts.readOnly)),
      EditorView.updateListener.of((u) => {
        if (u.docChanged && !u.transactions.some((tr) => tr.annotation(External))) {
          this.opts.onChange(this.text);
        }
        // Focus suivi tant que la vue est affichée : à la destruction, le DOM est
        // déjà retiré (Svelte) et `hasFocus` ne dit plus rien.
        if (u.focusChanged && u.view.dom.isConnected) this.focused = u.view.hasFocus;
        // Session IA seule (morceaux du flux, et la mise en page qu'ils
        // changent) : au plus une publication par image.
        const aiOnly =
          !u.selectionSet &&
          !u.focusChanged &&
          !u.docChanged &&
          (u.startState.field(aiInlineField, false) !== u.state.field(aiInlineField, false) || slashSession(u.startState) !== slashSession(u.state));
        if (aiOnly || (this.selRaf && u.geometryChanged && !u.selectionSet && !u.focusChanged && !u.docChanged)) this.emitSelectionSoon();
        else if (u.selectionSet || u.focusChanged || u.docChanged || u.geometryChanged) this.emitSelection();
        if (u.transactions.length) this.emitCursor();
      }),
      EditorView.domEventHandlers({
        mousedown: (e, view) => this.onMouseDown(e, view),
        paste: (e, view) => this.onPaste(e, view),
        keydown: (e) => this.onKeyDown(e),
        click: (e) => {
          if (taskBoxOf(e.target)) e.preventDefault();
        },
      }),
    ];
    this.eol = detectEol(opts.doc, opts.defaultEol);
    const doc = toLf(opts.doc);
    this.view = new EditorView({ parent, state: restoredState(opts.restore, extensions) ?? EditorState.create({ doc, extensions }) });
    // Texte de l'instantané différent du texte courant : écart appliqué hors historique.
    const change = minimalChange(this.lfText, doc);
    if (change) {
      const tr = this.view.state.update({ changes: change, annotations: [External.of(true), Transaction.addToHistory.of(false)] });
      this.view.dispatch(tr);
      if (opts.restore) this.restoredChanges = tr.changes.desc;
    }
    this.aiCtl.attach(this.view);
    this.slashCtl.attach(this.view);
    this.snapOutOfBlocks();
    this.emitCursor();
  }

  /**
   * Curseur ramené hors des blocs affichés (tableau, diagramme) : état repris
   * ou mode changé alors qu'il était dans le texte d'un bloc. Après une
   * reconfiguration, le filtre de transaction du mode riche n'a pas encore
   * vu la transaction (il est lu sur l'état de départ) : fait ici.
   */
  private snapOutOfBlocks() {
    const selection = snapOutOfBlocks(this.view.state);
    if (selection) this.view.dispatch({ selection });
  }

  private modeExt(mode: EditorMode): Extension {
    return mode === "rich"
      ? [
          // Coloration légère des blocs sans langage et du code en ligne
          // (code/genericHighlight.ts). AVANT richPreview : une source de
          // décorations de plus haute priorité est dessinée À L'INTÉRIEUR des
          // marques des sources suivantes ; la marque `cm-md-code` (fond,
          // padding, arrondi) englobe ainsi les jetons au lieu d'être coupée
          // en morceaux espacés.
          genericHighlightPlugin,
          richPreview,
          // Avant richEditing : son Entrée (fermer un ```mermaid) passe d'abord.
          mermaidRich(),
          // Tableaux GFM : modifiables (texte habillé en grille, cellules gardées) ; hors plafonds : rendu de repli non modifiable.
          tableRich(),
          richEditing(),
          richTheme,
          // Barre du bloc ``` actif : langage, copier, exécuter (code/toolbar.ts).
          codeToolbar(() => this.opts),
          linkBubble,
          linkBubbleFocus,
          linkBubbleTheme,
          linkOpener.of((raw, kind) => this.opts.onOpenLink(raw, kind, false)),
          EditorView.editorAttributes.of({ class: "cm-mode-rich" }),
          this.slashCtl.richExtension(),
        ]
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
    const box = taskBoxOf(el);
    if (box) {
      // Pression visible (scale .88) jusqu'au relâchement, même si :active ne s'applique pas.
      const wrap = box.closest<HTMLElement>(".cm-task");
      wrap?.classList.add("cm-task-press");
      const release = () => {
        wrap?.classList.remove("cm-task-press");
        window.removeEventListener("mouseup", release, true);
      };
      window.addEventListener("mouseup", release, true);
      const pos = Number(box.dataset.pos);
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
    // Image `![…](…)` : un bloc. Le clic la sélectionne entière (Suppr la retire),
    // n'ouvre rien ; l'ouverture d'une pièce jointe passe par l'arbre ou un lien texte.
    const img = el.closest<HTMLElement>("img.cm-md-img");
    if (rich && img && e.button === 0) {
      const range = imageRangeAt(view, img);
      if (range) {
        e.preventDefault();
        view.dispatch({ selection: { anchor: range.from, head: range.to }, userEvent: "select.pointer" });
        view.focus();
        return true;
      }
    }
    const ln = el.closest<HTMLElement>(".cm-link");
    if (ln?.dataset.href && e.button === 0 && !/^[a-z]+:/i.test(ln.dataset.href)) {
      e.preventDefault();
      if (e.detail > 1) return true; // double-clic : une seule ouverture
      this.opts.onOpenLink(ln.dataset.href, "markdown", e.ctrlKey || e.metaKey);
      return true;
    }
    const cm = el.closest<HTMLElement>(".cm-comment");
    if (cm?.dataset.thread) this.opts.onCommentClick(cm.dataset.thread);
    return false;
  }

  /**
   * Ctrl+V (voir `onPasteFiles`). Instantané pris tout de suite (le
   * presse-papiers n'est lisible que pendant l'événement). Rien à importer,
   * pas de rappel, ou lecture seule : `false`, CodeMirror colle normalement.
   * Ordre : lecture seule (inchangé) ; puis, curseur dans une cellule d'un
   * tableau modifiable (mode riche), tableau collé (`pasteGrid`) ; puis HTML
   * collé formaté (`pasteFormatted`, sauf juste après Ctrl+Maj+V : brut) ;
   * puis fichiers et images (`onPasteFiles`) ; puis collage de CodeMirror,
   * que la garde des cellules corrige (`table/guard.ts`).
   */
  private onPaste(e: ClipboardEvent, view: EditorView): boolean {
    const cb = this.opts.onPasteFiles;
    const refused = this.opts.onPasteRefused;
    // Ctrl+Maj+V juste avant : collage en texte brut (chemin d'avant le collage formaté).
    // Lu et oublié avant tout retour anticipé.
    const plain = Date.now() - this.plainPasteAt < PLAIN_PASTE_MS;
    this.plainPasteAt = 0;
    if (view.state.readOnly) {
      // CodeMirror ignore le collage ; refus signalé s'il y avait à importer.
      if (!refused) return false;
      const snap = snapshotClipboard(e.clipboardData);
      const plan = snap ? analyzePaste(snap) : null;
      if (plan && (plan.files.length || plan.dataImages.length || plan.remoteImages.length)) refused(plan);
      return false;
    }
    // Curseur dans une cellule d'un tableau modifiable (mode riche) : un tableau
    // collé remplit les cellules (`table/pasteGrid.ts`).
    const target = pasteTarget(view.state);
    const snap = snapshotClipboard(e.clipboardData);
    if (!snap) return false;
    if (target) {
      const done = this.pasteGrid(e, view, snap, target);
      if (done) return true;
    }
    // HTML collé (Word, page web…) : converti en Markdown (`htmlPaste.ts`).
    if (!plain && this.pasteFormatted(e, view, snap, !!target)) return true;
    if (!cb) return false;
    const plan = analyzePaste(snap);
    if (!hasPasteWork(plan)) return false;
    const sel = view.state.selection.main;
    // Avec texte : fin de la sélection, poussée après le texte par le collage
    // de CodeMirror qui suit (`untilPaste`). Sans texte : le curseur.
    const at = plan.letTextThrough ? trackPos(view, sel.to, { untilPaste: true }) : trackPos(view, sel.head);
    if (!plan.letTextThrough) e.preventDefault();
    try {
      cb(plan, at);
    } catch (err) {
      at.release();
      throw err;
    }
    return !plan.letTextThrough;
  }

  /**
   * Tableau collé dans une cellule (lot 10, voir `table/pasteGrid.ts`) :
   * cellules remplies en UNE transaction (`input.table`, laissée passer par la
   * garde), AVANT l'analyse des fichiers. Le texte du presse-papiers est alors
   * consommé (`preventDefault`, CodeMirror ne colle rien) ; les fichiers et
   * images qui l'accompagnent suivent leur chemin habituel (`onPasteFiles`,
   * `letTextThrough` forcé à `false`), à la fin de la dernière cellule
   * remplie : leurs liens y sont joints par une espace (garde) ; hors
   * plafond, à la fin du texte collé sous le tableau (liens sur leur ligne)
   * et `onPasteNotice` prévient l'utilisateur. L'image de
   * rendu d'Excel reste écartée par `analyzePaste` (`officeRender`). `false` :
   * pas une grille (une seule valeur, texte ordinaire) ou remplissage
   * impossible : le collage continue comme avant.
   */
  private pasteGrid(e: ClipboardEvent, view: EditorView, snap: ClipboardSnapshot, target: PasteTarget): boolean {
    const grid = clipboardGrid(snap);
    const paste = grid ? tablePasteSpec(view.state, target, grid, snap.text) : null;
    if (!paste) return false;
    e.preventDefault();
    view.dispatch(paste.spec);
    if (paste.over) this.opts.onPasteNotice?.(OVER_CAPS_NOTICE);
    const cb = this.opts.onPasteFiles;
    if (!cb) return true;
    const plan = analyzePaste(snap);
    if (!hasPasteWork(plan)) return true;
    const at = trackPos(view, view.state.selection.main.head);
    try {
      cb({ ...plan, letTextThrough: false }, at);
    } catch (err) {
      at.release();
      throw err;
    }
    return true;
  }

  /** Heure du dernier Ctrl+Maj+V (le `paste` qui suit est collé en texte brut). */
  private plainPasteAt = 0;

  /** Ctrl+Maj+V : le collage qui suit est en texte brut ; la touche continue vers le navigateur. */
  private onKeyDown(e: KeyboardEvent): boolean {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && (e.code === "KeyV" || e.key.toLowerCase() === "v")) this.plainPasteAt = Date.now();
    return false;
  }

  /**
   * Collage formaté (décisions 1.5.0) : le `text/html` du presse-papiers est
   * converti en Markdown (`htmlToMarkdown`) et collé en UNE transaction
   * `input.paste` (les gardes de blocs la corrigent comme un collage
   * ordinaire). `false` : collage ordinaire (`text/plain`), quand :
   * - pas de HTML, HTML brut (VS Code, plus de 2 Mo), rien de converti ;
   * - sélection dans un bloc de code (Mermaid compris) ou un code en ligne ;
   * - dans un tableau (`cell`) : conversion en ligne seulement, une seule
   *   ligne, sinon brut (la grille, `pasteGrid`, a déjà été essayée) ;
   * - « Copier l'image » (le plan ne laisse pas passer de texte) ;
   * - aucune mise en forme réelle et images (s'il y en a) toutes après le
   *   texte : le collage d'avant donne le même résultat.
   * Images du HTML : importées par `onPasteFiles` comme avant ; chaque lien
   * est placé à l'endroit de son `<img>` (`placedPastes`, `insertLinks`).
   */
  private pasteFormatted(e: ClipboardEvent, view: EditorView, snap: ClipboardSnapshot, cell: boolean): boolean {
    const state = view.state;
    if (!snap.html || !snap.text.trim() || inCodeSelection(state)) return false;
    const inCell = cell || inTable(state) || state.selection.ranges.some((r) => inTableNode(state, r.from));
    let conv: ReturnType<typeof htmlToMarkdown>;
    try {
      conv = htmlToMarkdown(snap.html, { inline: inCell });
    } catch (err) {
      // HTML inattendu : collage brut plutôt que rien.
      console.error(err);
      return false;
    }
    if (!conv || !conv.markdown.trim()) return false;
    const cb = this.opts.onPasteFiles;
    const plan = cb ? analyzePaste(snap) : null;
    if (plan && !plan.letTextThrough) return false;
    // Rang k de l'image retenue (`htmlOrder[k]`) ⇒ position dans le Markdown.
    const slotOf: (number | null)[] = [];
    if (plan?.htmlIndex && plan.htmlImgCount === conv.imgCount && state.selection.ranges.length === 1 && !inCell) {
      const byOrd = new Map(conv.images.map((i) => [i.ord, i.offset] as const));
      for (const ord of plan.htmlIndex) slotOf.push(byOrd.get(ord) ?? null);
    }
    const md = conv.markdown;
    const scattered = slotOf.some((o) => o !== null && o < md.length);
    if (!conv.rich && !scattered) return false;
    e.preventDefault();
    const sel = state.selection.main;
    const glue = blockGlue(state, sel.from, sel.to, conv.startsBlock, conv.endsBlock);
    // Dans une citation ou un élément de liste : préfixe repris sur chaque ligne collée.
    const lineFrom = state.doc.lineAt(sel.from).from;
    const pre = withPrefix(glue.before + md + glue.after, state.selection.ranges.length === 1 ? continuationPrefix(state, lineFrom, sel.from) : "");
    const text = pre.text;
    view.dispatch(state.replaceSelection(text), { userEvent: "input.paste", scrollIntoView: true });
    if (!plan || !cb || !hasPasteWork(plan)) return true;
    // Texte tel quel (aucun filtre ne l'a retouché) : positions des images connues.
    const exact = slotOf.length > 0 && view.state.doc.sliceString(sel.from, sel.from + text.length) === text;
    const at0 = (o: number) => sel.from + pre.map(glue.before.length + o);
    const end = trackPos(view, exact ? at0(md.length) : view.state.selection.main.head);
    const slots = exact ? slotOf.map((o) => (o === null ? null : trackPos(view, at0(o)))) : [];
    const at: TrackedPos = {
      get pos() {
        return end.pos;
      },
      get stale() {
        return end.stale;
      },
      release() {
        end.release();
        for (const s of slots) s?.release();
      },
    };
    if (exact) placedPastes.set(at, { files: plan.files.length, slots });
    try {
      cb({ ...plan, letTextThrough: false }, at);
    } catch (err) {
      at.release();
      throw err;
    }
    return true;
  }

  private lastCursor = "";

  private emitCursor() {
    if (!this.opts.onCursor) return;
    const s = cursorState(this.view.state);
    const key = JSON.stringify(s);
    if (key === this.lastCursor) return;
    this.lastCursor = key;
    this.opts.onCursor(s);
  }

  private selRaf = 0;

  private emitSelectionSoon() {
    if (this.selRaf) return;
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (f: FrameRequestCallback) => setTimeout(() => f(0), 16) as unknown as number;
    this.selRaf = raf(() => {
      this.selRaf = 0;
      if (this.view.dom.isConnected) this.emitSelection();
    });
  }

  private emitSelection() {
    if (this.selRaf) {
      (typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : clearTimeout)(this.selRaf);
      this.selRaf = 0;
    }
    const v = this.view;
    const ai = aiSession(v.state);
    const r = ai ?? v.state.selection.main;
    if (!ai && (r.from === r.to || !v.hasFocus)) return this.opts.onSelection(null);
    const a = v.coordsAtPos(r.from, 1);
    const b = v.coordsAtPos(r.to, -1);
    if (!a || !b) return this.opts.onSelection(null);
    const sameLine = Math.abs(a.top - b.top) < 4;
    const rect = sameLine
      ? { left: a.left, right: b.right, top: a.top, bottom: b.bottom }
      : { left: a.left, right: a.left + 1, top: a.top, bottom: a.bottom };
    const active = Object.fromEntries(FORMATS.map((f) => [f, isWrapped(v.state, f)])) as Record<InlineFormat, boolean>;
    const aiBlocked = ai ? null : aiBlockedReason(v.state);
    const aiChart = !ai && !aiBlocked && hasNumbers(v.state.sliceDoc(r.from, r.to));
    this.opts.onSelection({ from: r.from, to: r.to, rect, active, ai, aiBlocked, aiChart });
  }

  setOptions(opts: EditorOptions) {
    const prev = this.opts;
    this.opts = opts;
    const effects = [];
    if (prev.mode !== opts.mode) effects.push(this.modeC.reconfigure(this.modeExt(opts.mode)));
    if (prev.spellcheck !== opts.spellcheck || prev.lang !== opts.lang) effects.push(this.attrC.reconfigure(this.attrExt(opts.spellcheck, opts.lang)));
    if (!!prev.readOnly !== !!opts.readOnly) effects.push(this.roC.reconfigure(this.roExt(!!opts.readOnly)));
    if ((prev.imageUrl ?? null) !== (opts.imageUrl ?? null)) effects.push(this.imgC.reconfigure(imageUrlFacet.of(opts.imageUrl ?? null)));
    if (effects.length) this.view.dispatch({ effects });
    if (prev.mode !== opts.mode) this.snapOutOfBlocks();
    // Bloc « / » : mode riche seulement.
    if (prev.mode !== opts.mode && opts.mode !== "rich") this.slashCtl.abandon();
    if (prev.onCursor !== opts.onCursor) {
      this.lastCursor = "";
      this.emitCursor();
    }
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
   * Remplace le texte (rechargement depuis le disque, texte enregistré par une
   * autre colonne) sans déclencher d'autosave ni entrer dans l'historique
   * (Ctrl+Z n'annule pas une modification externe). Seul l'écart est appliqué
   * (`textChanges` : plusieurs plages, repli sur `minimalChange`) : curseur, commentaires et historique d'annulation sont
   * recalés sur la partie changée au lieu d'être écrasés. Les positions suivies
   * d'un dépôt de fichiers deviennent périmées comme avant (marque `External`).
   */
  setText(text: string) {
    this.eol = detectEol(text, this.opts.defaultEol);
    // Plusieurs plages (`textChanges`) : un tableau réaligné dans l'autre zone ne
    // déplace ni le curseur ni l'historique d'ici hors des espaces ajoutés.
    const changes = textChanges(this.lfText, toLf(text));
    if (!changes.length) return;
    this.view.dispatch({ changes, annotations: [External.of(true), Transaction.addToHistory.of(false)] });
  }

  /**
   * Ferme les fenêtres Mermaid de cet éditeur : leurs frappes en attente sont
   * poussées dans le document (à faire avant `snapshot()` et la lecture du
   * texte quand l'éditeur va être détruit).
   */
  closeWindows() {
    closeMermaidWindows(this.view);
  }

  format(fmt: InlineFormat): boolean {
    this.view.dispatch(toggleInline(this.view.state, fmt));
    this.view.focus();
    return true;
  }

  /** Crée un lien sur la sélection (voir `insertLink`) : la bulle de lien s'ouvre. */
  link(): boolean {
    if (this.view.state.readOnly) return false;
    // Focus d'abord : la bulle qui s'ouvre prend ensuite le focus (champ d'adresse).
    this.view.focus();
    const spec = insertLink(this.view.state);
    if (!spec.changes) return true; // sélection sur plusieurs cellules d'un tableau : rien
    this.view.dispatch(spec);
    this.view.dispatch({ effects: openLinkBubble.of(null) });
    return true;
  }

  /** Type du bloc des lignes sélectionnées (voir `setBlock`). */
  block(kind: BlockKind): boolean {
    return this.run(codeBlockCaret(this.view.state, kind, setBlock(this.view.state, kind)));
  }

  /** Couleur du texte de la sélection, ou en attente (voir `setColor`) ; `null` : retirée. */
  color(color: string | null): boolean {
    return this.run(setColor(this.view.state, color));
  }

  /** Séparateur `---` sous la ligne du curseur (voir `insertRule`). */
  rule(): boolean {
    return this.run(insertRule(this.view.state));
  }

  /**
   * Insère un diagramme Mermaid (bloc ```mermaid) au curseur : sur la ligne
   * courante si elle est vide, sinon dessous ; curseur sous le bloc. `code` vide :
   * bloc vide (le mode riche affiche « Diagramme vide », ✎ pour l'écrire).
   */
  insertDiagram(code = ""): boolean {
    if (this.inTable() || inCodeOrHtml(this.view.state)) return false;
    return this.run(insertBlockSpec(this.view.state, code).spec);
  }

  /** Curseur dans un tableau modifiable : pas d'insertion de bloc (diagramme), voir `table/selection.ts`. */
  private inTable(): boolean {
    const head = this.view.state.selection.main.head;
    return inTable(this.view.state, head, head);
  }

  /** Galerie de modèles de diagrammes : le modèle choisi est inséré au curseur. */
  diagramGallery(): boolean {
    if (this.view.state.readOnly || this.inTable() || inCodeOrHtml(this.view.state)) return false;
    openGallery(this.view);
    return true;
  }

  /**
   * Insère un tableau vide de `rows` lignes, EN-TÊTE COMPRIS (3 = un en-tête et
   * deux rangées), et `cols` colonnes, bornés comme `buildTable` : sur la ligne
   * courante si elle est vide, sinon dessous, séparé du texte voisin par des
   * lignes vides (voir `insertTableSpec`). Curseur dans la première cellule de
   * l'en-tête ; un seul Ctrl+Z. `false` : lecture seule, sélection déjà dans
   * un tableau (comme le type de bloc, désactivé là), ou curseur dans un bloc
   * de code ou HTML (le tableau finirait dans ce code).
   */
  insertTable(rows: number, cols: number): boolean {
    if (this.view.state.readOnly || this.selectionInTable() || inCodeOrHtml(this.view.state)) return false;
    return this.run(insertTableSpec(this.view.state, rows, cols));
  }

  /**
   * Sélection dans un tableau modifiable (type de bloc « Tableau »), ou curseur
   * (`head`) dans un tableau, quel qu'il soit et dans les deux modes :
   * l'insertion, sous la ligne du curseur, le couperait.
   */
  private selectionInTable(): boolean {
    const { state } = this.view;
    const head = state.selection.main.head;
    return this.inTable() || inTable(state) || tableSpans(state, head, head).some((t) => head >= t.from && head <= t.to);
  }

  /**
   * Entrée « Tableau… » : grille de taille près du curseur (`TableSizePicker`),
   * la taille choisie est insérée (`insertTable`). `false` : comme `insertTable`.
   */
  tablePicker(): boolean {
    if (this.view.state.readOnly || this.selectionInTable() || inCodeOrHtml(this.view.state)) return false;
    const view = this.view;
    void import("./table/picker").then((m) => {
      if (view.dom.isConnected) m.openTablePicker(view, (r, c) => void this.insertTable(r, c));
    });
    return true;
  }

  /** État de mise en forme au curseur (comme `onCursor`). */
  cursorState(): CursorState {
    return cursorState(this.view.state);
  }

  private run(spec: TransactionSpec): boolean {
    if (this.view.state.readOnly) return false;
    if (spec.changes || spec.selection || spec.effects) this.view.dispatch(spec);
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

  /** Position du dépôt (voir `dropPos`). */
  dropPos(e: { clientX: number; clientY: number }): number {
    return dropPos(this.view, e);
  }

  /** Suit une position jusqu'à l'insertion (voir `trackPos`). */
  trackPos(pos: number): TrackedPos {
    return trackPos(this.view, pos);
  }

  /**
   * Insère les liens d'un dépôt ou d'un collage (voir `insertLinks` ; position
   * suivie périmée ⇒ `false`). `tokens` : jetons d'annulation du coeur
   * (`undoToken(s)`) rattachés à l'insertion (Ctrl+Z ⇒ `onPasteUndo`).
   */
  insertLinks(at: number | TrackedPos, links: readonly string[], tokens?: readonly string[]): boolean {
    return insertLinks(this.view, at, links, tokens);
  }

  /**
   * Retire, hors historique, les liens remis par Ctrl+Y du collage `tokens`
   * (fichier non remis : `kept` de `redoPaste`). `false` : liens modifiés ou
   * déjà retirés depuis (avertir plutôt).
   */
  dropLinks(tokens: readonly string[]): boolean {
    return dropPasteLinks(this.view, tokens);
  }

  /** Jetons de collage connus de l'état courant (historique compris). */
  pasteTokens(): string[] {
    return pasteTokens(this.view.state);
  }

  setComments(ranges: CommentRange[]) {
    this.view.dispatch({ effects: setCommentRanges.of(ranges) });
  }

  focus() {
    this.view.focus();
  }

  /** `target` est un élément de l'éditeur sans texte (voir `isEditorChrome`). */
  isChrome(target: EventTarget | null): boolean {
    return isEditorChrome(this.view, target);
  }

  /**
   * Clic dans le blanc de la page (sous le texte, dans les marges) : curseur
   * posé (voir `blankClickPos`), éditeur focalisé ; la frappe suivante va dans
   * le document. Lecture seule : rien (`false`).
   *
   * Pas de `scrollIntoView` : le clic a eu lieu dans le blanc visible, la page
   * ne doit pas sauter. Si le curseur tombe hors champ (fin du document
   * au-dessus du bord haut, page longue défilée jusqu'aux encadrés), la frappe
   * suivante le ramène à l'écran (CodeMirror fait défiler à chaque saisie), et
   * `view.focus()` focalise sans défiler.
   */
  focusAt(e: { clientX: number; clientY: number }): boolean {
    if (this.view.state.readOnly) return false;
    const pos = blankClickPos(this.view, e);
    this.view.dispatch({ selection: { anchor: pos }, userEvent: "select.pointer" });
    this.view.focus();
    return true;
  }

  // ------------------------------------------------ actions IA (lot 9)

  /**
   * Lance une action IA de la pilule sur la sélection (`aiInline.ts`) : le
   * résultat remplace la sélection en flux, puis Garder / Abandonner. `false` :
   * lecture seule, sélection vide, ou pas de service (`opts.ai`).
   */
  aiStart(action: AiInlineAction, lang?: AiLangCode | null): boolean {
    if (this.slashCtl.session) this.slashCtl.abandon();
    return this.aiCtl.start(action, lang);
  }

  /** Garder : une seule étape d'annulation. */
  aiKeep(): boolean {
    const ok = this.aiCtl.keep();
    if (ok) this.view.focus();
    return ok;
  }

  /** Abandonner : texte d'origine intact (à l'octet), sélection rendue. */
  aiDiscard(): void {
    this.aiCtl.discard();
    this.view.focus();
  }

  /** Stop : génération arrêtée, réponse partielle proposée (sinon fermée). */
  aiStop(): void {
    this.aiCtl.stop();
  }

  /**
   * Ferme la session IA sans rien garder (changement d'onglet, de page, de
   * panneau) : message « Suggestion abandonnée » s'il y en avait une.
   */
  aiAbort(): void {
    this.aiCtl.abandon();
    this.slashCtl.abandon();
  }

  // ------------------------------------- menu « / » et extras (lots 10, 10b)

  /**
   * « Écrire avec l'IA » (petite orbe en fin de note) : bloc d'aperçu avec une
   * consigne, ancré à la fin de la note. `false` : mode Markdown, lecture
   * seule, assistant absent ou désactivé.
   */
  aiWriteAtEnd(): boolean {
    if (this.opts.mode !== "rich") return false;
    if (this.aiCtl.session) this.aiCtl.abandon();
    const end = this.view.state.doc.length;
    return this.slashCtl.open({ from: end, to: end, kind: "write", origin: "end" });
  }

  /**
   * « Faire un graphique » (suggestion de la pilule) : bloc d'aperçu sous la
   * sélection ; Garder insère le bloc Mermaid après elle (la sélection reste).
   */
  aiChart(): boolean {
    const st = this.view.state;
    const { from, to } = st.selection.main;
    if (from >= to || aiBlockedReason(st)) return false;
    if (this.aiCtl.session) this.aiCtl.abandon();
    // Sélection finissant en début de ligne : sous la ligne d'avant.
    const end = to > from && st.doc.lineAt(to).from === to ? to - 1 : to;
    const at = st.doc.lineAt(end).to;
    return this.slashCtl.open({ from: at, to: at, kind: "chart", origin: "pill", selection: st.sliceDoc(from, to) });
  }

  /** Bloc « / » ouvert, ou null. */
  get aiSlash(): AiSlashSession | null {
    return slashSession(this.view.state);
  }

  /** Session IA de la pilule en cours, ou null. */
  get aiSession(): AiInlineSession | null {
    return aiSession(this.view.state);
  }

  /** Sélection et texte autour, pour « Expliquer » (panneau) ; null : sélection vide. */
  aiExplainContext() {
    return explainContext(this.view.state);
  }

  /**
   * « Insérer dans la note » (panneau IA) : au curseur, en UNE étape
   * d'annulation, sans effacer la sélection (insertion après elle). Texte de
   * plusieurs lignes : posé en bloc (lignes vides autour si la ligne a déjà du
   * texte). Dans un bloc affiché (tableau, diagramme) : sous le bloc. `false` :
   * lecture seule ou texte vide.
   */
  insertAtCursor(text: string): boolean {
    const view = this.view;
    const body = text.replace(/\r\n?/g, "\n");
    if (!body || view.state.readOnly) return false;
    const doc = view.state.doc;
    let where = view.state.selection.main.to;
    const inside = view.state.facet(renderedBlocks).find((b) => where > b.from && where < b.to);
    if (inside) where = inside.to;
    const line = doc.lineAt(where);
    const multi = body.includes("\n");
    const before = multi && where > line.from ? "\n\n" : "";
    const after = multi && where < line.to ? "\n\n" : "";
    const insert = before + body + after;
    view.dispatch({
      changes: { from: where, insert },
      selection: { anchor: where + before.length + body.length },
      scrollIntoView: true,
      userEvent: "ai.insert",
      annotations: isolateHistory.of("full"),
    });
    return true;
  }

  /** État à restituer au prochain éditeur de cette colonne (option `restore`). */
  snapshot(): EditorSnapshot {
    // Jamais de session IA dans la mémoire d'onglet (sa demande ne survit pas).
    this.aiCtl.close();
    this.slashCtl.close();
    this.handedOff = this.view.state;
    return { state: this.view.state, focused: this.view.dom.isConnected ? this.view.hasFocus : this.focused };
  }

  destroy() {
    this.aiCtl.destroy();
    this.slashCtl.destroy();
    if (this.selRaf) (typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : clearTimeout)(this.selRaf);
    // Fenêtres Mermaid ouvertes par cet éditeur : fermées d'abord (frappes en
    // attente poussées dans le document tant que la vue vit encore).
    closeMermaidWindows(this.view);
    // Jetons que plus aucun état ne porte : relâchés (ceux d'un instantané
    // remis à la mémoire d'onglet restent, l'historique repris en a besoin).
    const kept = new Set(this.handedOff ? pasteTokens(this.handedOff) : []);
    const released = pasteTokens(this.view.state).filter((t) => !kept.has(t));
    this.view.destroy();
    if (released.length) this.opts.onReleasePastes?.(released);
  }
}

/**
 * ATTENTION : les extensions doivent être déclarées dans le constructeur.
 * Une extension ajoutée après coup à un éditeur (`StateEffect.appendConfig`)
 * est PERDUE ici : `reconfigure` ne garde que la configuration du nouvel
 * éditeur (les effets qu'elle a rangés dans l'historique restent, eux).
 *
 * État repris d'un instantané, reconfiguré avec les extensions du nouvel
 * éditeur : compartiments, raccourcis et écouteurs neufs (ceux de l'ancien
 * éditeur visent une vue détruite), mode et lecture seule courants. Texte,
 * sélection et champs d'état définis une fois pour toutes (historique,
 * commentaires) sont conservés par `reconfigure` ; les positions suivies d'un
 * dépôt de fichiers sont vidées (elles visaient l'ancienne vue).
 */
function restoredState(snap: EditorSnapshot | null | undefined, extensions: Extension[]): EditorState | null {
  if (!snap) return null;
  return snap.state.update({ effects: [StateEffect.reconfigure.of(extensions), resetTracked.of(null)] }).state;
}

/** Case `input.cm-task-box` visée par un clic (sur elle, sa coche ou son conteneur `.cm-task`). */
function taskBoxOf(target: EventTarget | null): HTMLInputElement | null {
  const el = target as Element | null;
  if (!el || typeof el.closest !== "function") return null;
  const wrap = el.closest(".cm-task");
  if (wrap) return wrap.querySelector<HTMLInputElement>("input.cm-task-box");
  return el.classList.contains("cm-task-box") ? (el as HTMLInputElement) : null;
}

/** Plage `![…](…)` de l'image affichée par `img` (widget du mode riche). */
function imageRangeAt(view: EditorView, img: HTMLElement): { from: number; to: number } | null {
  let pos: number;
  try {
    pos = view.posAtDOM(img);
  } catch {
    return null;
  }
  for (let n: SyntaxNode | null = syntaxTree(view.state).resolve(pos, 1); n; n = n.parent) {
    if (n.name === "Image") return { from: n.from, to: n.to };
  }
  return null;
}

/**
 * Bloc de code créé sur une ligne vide (curseur seul) : `setBlock` entoure la
 * ligne de clôtures ``` mais le curseur, à l'endroit de l'insertion, finirait
 * après la clôture fermante ; il est placé sur la ligne vide DANS le bloc (la
 * barre de langage du bloc apparaît, la frappe va dans le code). Autres cas
 * (ligne avec du texte, sélection, autre type) : `spec` inchangé.
 */
export function codeBlockCaret(state: EditorState, kind: BlockKind, spec: TransactionSpec): TransactionSpec {
  const sel = state.selection.main;
  if (kind !== "code" || !spec.changes || !sel.empty || state.selection.ranges.length > 1) return spec;
  const line = state.doc.lineAt(sel.head);
  if (line.text.trim() !== "") return spec;
  const next = state.update(spec).state.doc;
  // Ouverture insérée au début de la ligne : la ligne vide devient la suivante.
  if (line.number + 1 > next.lines || !next.line(line.number).text.startsWith("```")) return spec;
  return { ...spec, selection: { anchor: next.line(line.number + 1).to } };
}

// ------------------------------------------------------- dépôt de fichiers

/**
 * Position CodeMirror du point de dépôt (`posAtCoords` de l'événement `drop`) ;
 * repli : curseur courant (hors du texte, ou sans mise en page, ex. jsdom).
 */
export function dropPos(view: EditorView, e: { clientX: number; clientY: number }): number {
  let pos: number | null = null;
  try {
    pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
  } catch {
    pos = null;
  }
  return pos ?? view.state.selection.main.head;
}

// ------------------------------------------- clic dans le blanc de la page

/**
 * Éléments de l'éditeur lui-même qui ne portent pas de texte (`.cm-editor`,
 * `.cm-scroller`) : un `mousedown` qui les vise n'atteint pas `contentDOM`, où
 * CodeMirror écoute la souris, et le clic serait perdu.
 */
export function isEditorChrome(view: EditorView, target: EventTarget | null): boolean {
  return target === view.dom || target === view.scrollDOM;
}

/**
 * Position du curseur pour un clic dans le blanc de la page, hors du texte
 * (sous la dernière ligne, dans les marges) : fin du document sous la dernière
 * ligne (ou sans mise en page, ex. jsdom) ; sinon la position la plus proche à
 * cette hauteur, abscisse ramenée dans la colonne du texte (clic dans la marge
 * de droite d'une ligne ⇒ fin de cette ligne, comme CodeMirror à droite du texte).
 */
export function blankClickPos(view: EditorView, e: { clientX: number; clientY: number }): number {
  const end = view.state.doc.length;
  const r = view.contentDOM.getBoundingClientRect();
  const last = view.coordsAtPos(end, -1);
  if (!r.height || !last || e.clientY >= last.bottom) return end;
  const x = Math.min(Math.max(e.clientX, r.left + 1), r.right - 1);
  const y = Math.max(e.clientY, r.top + 1);
  try {
    return view.posAtCoords({ x, y }, false);
  } catch {
    return end;
  }
}

/** Position suivie dans le document, remappée à chaque modification. */
export interface TrackedPos {
  /** Position courante (bornée au document). */
  readonly pos: number;
  /**
   * `true` : la position ne désigne plus le point de dépôt — document remplacé
   * entre-temps (`setText` : rechargement disque ou autre page dans le même
   * éditeur ; transaction qui remplace tout le texte), ou suivi relâché.
   * `insertLinks` refuse alors d'insérer.
   */
  readonly stale: boolean;
  /** Arrête le suivi (à appeler après l'insertion, ou si le dépôt échoue). */
  release(): void;
}

const addTracked = StateEffect.define<{ id: number; pos: number; untilPaste?: boolean }>();
/** Oublie toutes les positions suivies (état repris par un autre éditeur). */
const resetTracked = StateEffect.define<null>();
const removeTracked = StateEffect.define<number>();

interface Tracked {
  readonly pos: number;
  readonly stale: boolean;
  /**
   * En attente du collage de texte de CodeMirror (`trackPos(…, { untilPaste })`) :
   * la prochaine modification, si c'est ce collage (`input.paste`), place la
   * position au curseur qu'il laisse (après le texte collé, filtres de
   * transaction compris), sans la rendre périmée même s'il remplace
   * tout le document (Ctrl+A puis Ctrl+V). Ensuite : suivi ordinaire.
   */
  readonly untilPaste?: boolean;
}

/** Transaction qui remplace le document entier (`setText`, marquée `External`, ou tout le texte remplacé). */
function replacesDocument(tr: Transaction): boolean {
  if (tr.annotation(External)) return true;
  const len = tr.startState.doc.length;
  if (!tr.docChanged || len === 0) return false;
  let all = false;
  tr.changes.iterChangedRanges((fromA, toA) => {
    if (fromA === 0 && toA === len) all = true;
  });
  return all;
}

/**
 * Positions suivies pendant l'import (copie asynchrone) : remappées par les
 * modifications du document (`mapPos`, côté gauche : du texte tapé exactement
 * au point de dépôt reste après les liens ; une suppression qui englobe le
 * point le ramène à son début) ; périmées (`stale`) si le document est
 * remplacé (voir `replacesDocument`). Installé par `MarkdownEditor` ; ajouté
 * à la volée par `trackPos` sur une autre vue.
 */
export const trackedPositions = StateField.define<ReadonlyMap<number, Tracked>>({
  create: () => new Map(),
  update(map, tr) {
    if (tr.effects.some((e) => e.is(resetTracked))) return new Map();
    let next = map;
    if (map.size) {
      const wipe = replacesDocument(tr);
      if (tr.docChanged || wipe) {
        const m = new Map<number, Tracked>();
        const paste = tr.docChanged && tr.isUserEvent("input.paste") && !tr.annotation(External);
        for (const [id, t] of map) {
          // Fin du collage : curseur posé par CodeMirror (filtres compris :
          // editFilter peut déplacer un espace hors des marques).
          if (t.untilPaste && paste) m.set(id, { pos: tr.selection ? tr.selection.main.head : tr.changes.mapPos(t.pos, 1), stale: t.stale });
          else m.set(id, { pos: tr.changes.mapPos(t.pos, -1), stale: t.stale || wipe });
        }
        next = m;
      }
    }
    for (const e of tr.effects) {
      if (e.is(addTracked)) {
        if (next === map) next = new Map(map);
        const pos = Math.max(0, Math.min(e.value.pos, tr.state.doc.length));
        (next as Map<number, Tracked>).set(e.value.id, e.value.untilPaste ? { pos, stale: false, untilPaste: true } : { pos, stale: false });
      } else if (e.is(removeTracked) && next.has(e.value)) {
        if (next === map) next = new Map(map);
        (next as Map<number, Tracked>).delete(e.value);
      }
    }
    return next;
  },
});

let trackSeq = 0;

/**
 * Suit `pos` jusqu'à l'insertion des liens (la copie prend du temps, l'utilisateur
 * peut taper entre-temps). Aucune modification du document : pas d'autosave.
 * `untilPaste` : collage texte + images, voir `Tracked.untilPaste`.
 */
export function trackPos(view: EditorView, pos: number, opts: { untilPaste?: boolean } = {}): TrackedPos {
  const id = ++trackSeq;
  // Champ absent (vue hors `MarkdownEditor`) : l'installer d'abord. Un champ
  // ajouté par `appendConfig` est créé par `create()` sans voir les effets de
  // la même transaction : `addTracked` doit partir dans une transaction suivante.
  if (!view.state.field(trackedPositions, false)) view.dispatch({ effects: StateEffect.appendConfig.of(trackedPositions) });
  view.dispatch({ effects: addTracked.of(opts.untilPaste ? { id, pos, untilPaste: true } : { id, pos }) });
  let last = Math.max(0, Math.min(pos, view.state.doc.length));
  let released = false;
  const entry = () => (released ? undefined : view.state.field(trackedPositions, false)?.get(id));
  return {
    get pos() {
      const t = entry();
      if (t) last = t.pos;
      return Math.min(last, view.state.doc.length);
    },
    get stale() {
      const t = entry();
      return !t || t.stale;
    },
    release() {
      if (released) return;
      last = this.pos;
      released = true;
      view.dispatch({ effects: removeTracked.of(id) });
    },
  };
}

/**
 * Insère les liens d'un dépôt à `at` (position, ou position suivie par
 * `trackPos`), un par ligne, dans l'ordre : UNE transaction (un Ctrl+Z les
 * retire tous, historique isolé des frappes voisines), non marquée `External`
 * (l'autosave part). Saut de ligne ajouté avant s'il y a du texte avant la
 * position sur sa ligne, après s'il y en a après. Curseur placé à la fin du
 * dernier lien. `false` : rien à insérer, lecture seule, ou position suivie
 * périmée (`TrackedPos.stale` : document remplacé, suivi relâché).
 * `tokens` (collage, dépôt en copie) : effet `pasteCreated` joint à la même
 * transaction, plage = tout le texte inséré ; Ctrl+Z retire les liens et
 * prévient l'éditeur (`onPasteUndo`) avec tous les jetons à la fois.
 */
export function insertLinks(view: EditorView, at: number | TrackedPos, links: readonly string[], tokens?: readonly string[]): boolean {
  if (typeof at !== "number" && at.stale) return false;
  const placed = typeof at !== "number" ? placedPastes.get(at) : undefined;
  const parts = placed && !view.state.readOnly ? partsOf(placed, links, tokens ?? []) : null;
  if (placed && parts) return insertPlaced(view, at as TrackedPos, placed, parts);
  const pos = typeof at === "number" ? at : at.pos;
  const list = links.filter((l) => l.length > 0);
  if (!list.length || view.state.readOnly) return false;
  const doc = view.state.doc;
  let where = Math.max(0, Math.min(pos, doc.length));
  // Position suivie tombée DANS un bloc affiché (tableau, diagramme ; ex. dépôt
  // fini après que le tableau tapé a été rendu) : la garde refuserait
  // l'insertion et `pasteCreated` décrirait des liens absents. Sous le bloc.
  const inside = view.state.facet(renderedBlocks).find((b) => where > b.from && where < b.to);
  if (inside) where = inside.to;
  const line = doc.lineAt(where);
  const before = where > line.from ? "\n" : "";
  const after = where < line.to ? "\n" : "";
  const body = list.join("\n");
  const text = before + body + after;
  view.dispatch({
    changes: { from: where, insert: text },
    effects: tokens?.length ? pasteCreated.of({ tokens: [...tokens], from: where, to: where + text.length }) : [],
    selection: { anchor: where + before.length + body.length },
    scrollIntoView: true,
    userEvent: "input.drop",
    annotations: isolateHistory.of("full"),
  });
  return true;
}

// ------------------------------------------------------------ collage formaté

/** Délai entre Ctrl+Maj+V et l'événement `paste` qu'il déclenche. */
const PLAIN_PASTE_MS = 1000;

/** Liens d'un même élément du presse-papiers : rang (fichiers d'abord, puis images du HTML : `files + k`), liens, jetons. */
export interface PastePart {
  rank: number;
  links: readonly string[];
  tokens: readonly string[];
}

interface Placed {
  /** Nombre de fichiers du plan (leurs liens vont en fin de texte). */
  files: number;
  /** Position suivie de chaque image retenue du HTML (`htmlOrder[k]` ⇒ `slots[k]`), `null` : pas de repère. */
  slots: (TrackedPos | null)[];
  /** Liens rangés par l'app (`setPasteParts`) : placés même si une image a échoué. */
  parts?: PastePart[];
}

/**
 * Collage formaté avec images (`pasteFormatted`). Clé : la position passée
 * à `onPasteFiles`, rendue telle quelle à `insertLinks`.
 */
const placedPastes = new WeakMap<TrackedPos, Placed>();

/**
 * Rangs des liens d'un collage (`app.pasteIntoPage`, juste avant
 * `insertLinks`) : chaque lien d'image réussie va à la place de son image,
 * même si une autre a échoué ou n'a pas été téléchargée. Sans effet pour une
 * position qui ne vient pas d'un collage formaté.
 */
export function setPasteParts(at: TrackedPos, parts: readonly PastePart[]): void {
  const placed = placedPastes.get(at);
  if (placed) placed.parts = parts.map((p) => ({ rank: p.rank, links: [...p.links], tokens: [...p.tokens] }));
}

/** Parts d'un collage formaté : celles de l'app si elles décrivent ces liens, sinon un lien par rang (tous présents), sinon `null`. */
function partsOf(placed: Placed, links: readonly string[], tokens: readonly string[]): PastePart[] | null {
  const given = placed.parts;
  if (given && given.flatMap((p) => p.links).join("\n") === links.join("\n")) return given;
  if (links.length !== placed.files + placed.slots.length) return null;
  const paired = tokens.length === links.length;
  return links.map((l, i) => ({ rank: i, links: [l], tokens: paired ? [tokens[i]] : i === 0 ? [...tokens] : [] }));
}

/**
 * Liens d'un collage formaté placés chacun à l'endroit de son image (liens
 * des fichiers, et repère manquant : en fin de texte), en UNE transaction
 * (un Ctrl+Z les retire tous). Un effet `pasteCreated` par point
 * d'insertion, avec ses jetons et sa propre plage (`pasteUndo` :
 * `createdRange`) : chaque fichier est mis de côté ou remis avec son lien,
 * même après une modification du texte entre deux images. Chaque lien forme
 * son paragraphe (ligne vide avant et après s'il y a du texte), préfixe de
 * citation ou de liste de la ligne repris. La sélection n'est pas déplacée.
 */
function insertPlaced(view: EditorView, end: TrackedPos, placed: Placed, parts: PastePart[]): boolean {
  const state = view.state;
  const doc = state.doc;
  const blocks = state.facet(renderedBlocks);
  const at = new Map<number, { links: string[]; tokens: string[] }>();
  for (const part of parts) {
    const links = part.links.filter((l) => l.length > 0);
    if (!links.length) continue;
    const k = part.rank - placed.files;
    const slot = k >= 0 ? (placed.slots[k] ?? null) : null;
    let pos = Math.max(0, Math.min(slot && !slot.stale ? slot.pos : end.pos, doc.length));
    const inside = blocks.find((b) => pos > b.from && pos < b.to);
    if (inside) pos = inside.to;
    const g = at.get(pos) ?? { links: [], tokens: [] };
    g.links.push(...links);
    g.tokens.push(...part.tokens);
    at.set(pos, g);
  }
  if (!at.size) return false;
  const changes: { from: number; insert: string }[] = [];
  const effects: StateEffect<PasteRec>[] = [];
  for (const [pos, g] of [...at].sort((a, b) => a[0] - b[0])) {
    const line = doc.lineAt(pos);
    const cont = continuationPrefix(state, line.from, line.to);
    const before = pos > line.from ? "\n\n" : line.number > 1 && doc.line(line.number - 1).text.trim() !== "" ? "\n" : "";
    const after = pos < line.to ? "\n\n" : line.number < doc.lines && doc.line(line.number + 1).text.trim() !== "" ? "\n" : "";
    const insert = withPrefix(before + g.links.join("\n\n") + after, cont).text;
    changes.push({ from: pos, insert });
    if (g.tokens.length) effects.push(pasteCreated.of({ tokens: g.tokens, from: pos, to: pos }));
  }
  view.dispatch({
    changes,
    effects,
    scrollIntoView: true,
    userEvent: "input.drop",
    annotations: isolateHistory.of("full"),
  });
  return true;
}

/**
 * Préfixe à répéter sur les lignes suivantes d'un texte collé sur la ligne
 * `[from, pos]` : citation (`> `) et retrait d'un élément de liste (`- `,
 * `1. `, case), pour rester dans la citation ou l'élément. `""` hors de ces blocs.
 */
function continuationPrefix(state: EditorState, from: number, pos: number): string {
  const head = state.doc.sliceString(from, pos);
  const m = /^([ \t]*(?:>[ \t]?)*)([ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?/.exec(head);
  if (!m) return "";
  const quote = m[1].includes(">");
  const list = m[2] ? " ".repeat(m[2].length) : "";
  if (!quote && !list) {
    // Ligne de suite d'un élément de liste (indentée) : même retrait.
    for (let n: SyntaxNode | null = syntaxTree(state).resolve(from, 1); n; n = n.parent) {
      if (n.name === "ListItem") return /^[ \t]*/.exec(head)![0];
    }
    return "";
  }
  return m[1] + list;
}

/**
 * `text` avec `cont` en tête de chaque ligne après la première (ligne vide :
 * `cont` sans espace final) ; `map` convertit une position de `text`.
 */
function withPrefix(text: string, cont: string): { text: string; map: (off: number) => number } {
  if (!cont || !text.includes("\n")) return { text, map: (o) => o };
  const lines = text.split("\n");
  const starts: number[] = [];
  const added: number[] = [];
  let pos = 0;
  let add = 0;
  const out = lines.map((l, i) => {
    starts.push(pos);
    pos += l.length + 1;
    if (i === 0) {
      added.push(0);
      return l;
    }
    const p = l ? cont : cont.trimEnd();
    add += p.length;
    added.push(add);
    return p + l;
  });
  const map = (off: number) => {
    let i = 0;
    while (i + 1 < starts.length && starts[i + 1] <= off) i++;
    return off + added[i];
  };
  return { text: out.join("\n"), map };
}

/** Une sélection touche un bloc de code (délimité, indenté, Mermaid) ou un code en ligne : collage brut. */
function inCodeSelection(state: EditorState): boolean {
  const tree = syntaxTree(state);
  const code = (pos: number, side: -1 | 1) => {
    for (let n: SyntaxNode | null = tree.resolve(pos, side); n; n = n.parent) {
      if (n.name === "FencedCode" || n.name === "CodeBlock" || n.name === "InlineCode") return true;
    }
    return false;
  };
  return state.selection.ranges.some((r) => code(r.from, 1) || code(r.from, -1) || code(r.to, -1));
}

/** `pos` est dans un tableau GFM (mode Markdown compris). */
function inTableNode(state: EditorState, pos: number): boolean {
  for (let n: SyntaxNode | null = syntaxTree(state).resolve(pos, 1); n; n = n.parent) if (n.name === "Table") return true;
  return false;
}

/**
 * Sauts de ligne autour d'un Markdown collé en `[from, to]` : un bloc (titre,
 * liste, tableau…) en tête commence sa ligne (ligne vide après du texte),
 * et rien ne suit un bloc final sur sa ligne ; un paragraphe se colle au
 * texte autour, comme du texte.
 */
function blockGlue(state: EditorState, from: number, to: number, startsBlock: boolean, endsBlock: boolean): { before: string; after: string } {
  const doc = state.doc;
  const a = doc.lineAt(from);
  const b = doc.lineAt(to);
  let before = "";
  let after = "";
  if (startsBlock) {
    if (doc.sliceString(a.from, from).trim() !== "") before = "\n\n";
    else if (from === a.from && a.number > 1 && doc.line(a.number - 1).text.trim() !== "") before = "\n";
  }
  if (endsBlock) {
    if (doc.sliceString(to, b.to).trim() !== "") after = "\n\n";
    else if (b.number < doc.lines && doc.line(b.number + 1).text.trim() !== "") after = "\n";
  }
  return { before, after };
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
