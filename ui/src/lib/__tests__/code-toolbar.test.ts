// @vitest-environment jsdom
// Barre du bloc de code (1.3.0, lot 4, code/toolbar.ts) dans un vrai
// EditorView : apparition (mode riche, focus, curseur dans un bloc ```),
// absence (mode Markdown, hors bloc, Mermaid, bloc indenté), sélecteur de
// langage (filtre par alias, clavier, rôles ARIA, forme longue écrite, un
// Ctrl+Z), lecture seule, copier (presse-papiers simulé, annonce, coche,
// échec vers onToast), place réservée au bouton Exécuter.
import { undo } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../markdown/mermaid/render", async (orig) => {
  const real = await orig<typeof import("../markdown/mermaid/render")>();
  return { ...real, renderMermaid: vi.fn(async () => ({ ok: true, svg: "<svg></svg>" }) as const) };
});

import { COPIED_MS, codeTarget, filterLanguages } from "../markdown/code/toolbar";
import { type EditorOptions, MarkdownEditor } from "../markdown/editor";

const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

const editors: MarkdownEditor[] = [];
let writeText: ReturnType<typeof vi.fn>;
beforeEach(() => {
  writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});
afterEach(() => {
  editors.splice(0).forEach((e) => e.destroy());
  document.body.innerHTML = "";
  vi.useRealTimers();
});

function make(doc: string, extra: Partial<EditorOptions> = {}) {
  const parent = document.body.appendChild(document.createElement("div"));
  const ed = new MarkdownEditor(parent, {
    doc,
    mode: "rich",
    spellcheck: false,
    lang: "fr-FR",
    defaultEol: "\n",
    onChange: () => {},
    onOpenLink: () => {},
    onSelection: () => {},
    onCommentClick: () => {},
    ...extra,
  });
  editors.push(ed);
  ensureSyntaxTree(ed.view.state, ed.view.state.doc.length, 5000);
  ed.view.dispatch({});
  return ed;
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));
/** Focus dans l'éditeur, curseur sur `needle`. */
async function into(ed: MarkdownEditor, needle: string) {
  ed.view.focus();
  ed.view.dispatch({ selection: { anchor: ed.lfText.indexOf(needle) }, userEvent: "select" });
  await flush();
}
const bar = (ed: MarkdownEditor) => ed.view.dom.querySelector<HTMLElement>(".cm-code-toolbar");
const btn = (ed: MarkdownEditor, act: string) => bar(ed)!.querySelector<HTMLButtonElement>(`[data-act="${act}"]`)!;
const input = (ed: MarkdownEditor) => bar(ed)!.querySelector<HTMLInputElement>(".cm-code-picker-input")!;
const options = (ed: MarkdownEditor) => [...bar(ed)!.querySelectorAll<HTMLElement>("[role=option]")];
const key = (el: HTMLElement, k: string) => el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
function press(el: HTMLElement) {
  const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
  el.dispatchEvent(down);
  expect(down.defaultPrevented).toBe(true);
  el.click();
}

const DOC = "Avant\n\n```py\nprint(1)\n```\n\nAprès\n";

describe("barre du bloc : apparition", () => {
  it("mode riche, focus, curseur dans le bloc : barre et rôles", async () => {
    const ed = make(DOC);
    expect(bar(ed)).toBeNull(); // pas de focus
    await into(ed, "print");
    const b = bar(ed)!;
    expect(b).not.toBeNull();
    expect(b.getAttribute("role")).toBe("toolbar");
    expect(b.getAttribute("aria-label")).toBe("Bloc de code");
    expect(btn(ed, "lang").textContent).toBe("Python");
    expect(btn(ed, "lang").getAttribute("aria-haspopup")).toBe("listbox");
    // Un seul bouton dans l'ordre de tabulation ; Exécuter réservé et caché (lot 7).
    expect([...b.querySelectorAll("button")].filter((x) => x.tabIndex === 0)).toHaveLength(1);
    expect(btn(ed, "run").hidden).toBe(true);
    await into(ed, "Après");
    expect(bar(ed)).toBeNull();
  });

  it("absente : mode Markdown, bloc Mermaid, bloc indenté", async () => {
    const md = make(DOC, { mode: "markdown" });
    await into(md, "print");
    expect(bar(md)).toBeNull();
    const ed = make("Texte\n\n    indenté\n\n```mermaid\ngraph TD; A-->B\n");
    await into(ed, "indenté");
    expect(bar(ed)).toBeNull();
    await into(ed, "graph"); // ```mermaid non fermé : édité comme du texte, pas de barre
    expect(bar(ed)).toBeNull();
  });

  it("bloc sans langage : « Texte brut » ; inconnu : le mot tel qu'écrit", async () => {
    const ed = make("```\na\n```\n\n```Foo\nb\n```\n");
    await into(ed, "a\n");
    expect(btn(ed, "lang").textContent).toBe("Texte brut");
    await into(ed, "b\n");
    expect(btn(ed, "lang").textContent).toBe("Foo");
  });
});

describe("sélecteur de langage", () => {
  it("filtre : nom, id, alias, sans casse ni accents", () => {
    expect(filterLanguages("ps1").map((e) => e.id)).toEqual(["powershell"]);
    expect(filterLanguages("PYTH").map((e) => e.id)).toEqual(["python"]);
    expect(filterLanguages("c#").map((e) => e.id)).toEqual(["csharp"]);
    expect(filterLanguages("texté")[0].id).toBeNull();
    expect(filterLanguages("")[0].label).toBe("Texte brut");
  });

  it("clavier : ouverture, filtre, ↓, Entrée écrit la forme longue ; un Ctrl+Z", async () => {
    const ed = make("```\nx = 1\n```\n");
    await into(ed, "x = 1");
    const lang = btn(ed, "lang");
    press(lang);
    const field = input(ed);
    expect(document.activeElement).toBe(field);
    expect(field.getAttribute("role")).toBe("combobox");
    expect(field.getAttribute("aria-expanded")).toBe("true");
    expect(lang.getAttribute("aria-expanded")).toBe("true");
    expect(bar(ed)!.querySelector("[role=listbox]")!.id).toBe(field.getAttribute("aria-controls"));
    field.value = "p";
    field.dispatchEvent(new Event("input"));
    const opts = options(ed);
    expect(opts[0].getAttribute("aria-selected")).toBe("true");
    expect(field.getAttribute("aria-activedescendant")).toBe(opts[0].id);
    const target = opts.findIndex((o) => o.dataset.lang === "powershell");
    for (let i = 0; i < target; i++) key(field, "ArrowDown");
    expect(field.getAttribute("aria-activedescendant")).toBe(options(ed)[target].id);
    key(field, "Enter");
    expect(ed.lfText).toBe("```powershell\nx = 1\n```\n");
    expect(bar(ed)!.querySelector<HTMLElement>(".cm-code-picker")!.hidden).toBe(true);
    expect(document.activeElement).toBe(btn(ed, "lang"));
    expect(btn(ed, "lang").textContent).toBe("PowerShell");
    undo(ed.view);
    expect(ed.lfText).toBe("```\nx = 1\n```\n");
  });

  it("Échap ferme et rend le focus au bouton, sans rien écrire", async () => {
    const ed = make(DOC);
    await into(ed, "print");
    press(btn(ed, "lang"));
    key(input(ed), "Escape");
    expect(bar(ed)!.querySelector<HTMLElement>(".cm-code-picker")!.hidden).toBe(true);
    expect(document.activeElement).toBe(btn(ed, "lang"));
    expect(ed.lfText).toBe(DOC);
  });

  it("souris : choisir le même langage garde l'alias ; un autre écrit son nom long", async () => {
    const ed = make(DOC);
    await into(ed, "print");
    press(btn(ed, "lang"));
    press(options(ed).find((o) => o.dataset.lang === "python")!);
    expect(ed.lfText).toBe(DOC); // `py` conservé
    expect(ed.view.hasFocus).toBe(true);
    press(btn(ed, "lang"));
    press(options(ed).find((o) => o.dataset.lang === "")!); // Texte brut
    expect(ed.lfText).toBe("Avant\n\n```\nprint(1)\n```\n\nAprès\n");
  });

  it("lecture seule : sélecteur désactivé, copier actif", async () => {
    const ed = make(DOC);
    await into(ed, "print");
    ed.setOptions({ ...(ed as unknown as { opts: EditorOptions }).opts, readOnly: true });
    await flush();
    expect(btn(ed, "lang").disabled).toBe(true);
    expect(btn(ed, "copy").disabled).toBe(false);
    press(btn(ed, "copy"));
    await flush();
    expect(writeText).toHaveBeenCalledWith("print(1)");
  });
});

describe("copier", () => {
  it("code sans clôtures ni indentation ; annonce, coche puis retour après 1,5 s", async () => {
    const ed = make("- élément\n\n  ```sh\n  echo 1\n    echo 2\n  ```\n");
    await into(ed, "echo 1");
    vi.useFakeTimers();
    press(btn(ed, "copy"));
    await vi.advanceTimersByTimeAsync(0);
    expect(writeText).toHaveBeenCalledWith("echo 1\n  echo 2");
    const live = bar(ed)!.querySelector("[aria-live=polite]")!;
    expect(live.textContent).toBe("Copié");
    expect(btn(ed, "copy").classList.contains("cm-code-toolbar-done")).toBe(true);
    await vi.advanceTimersByTimeAsync(COPIED_MS);
    expect(live.textContent).toBe("");
    expect(btn(ed, "copy").classList.contains("cm-code-toolbar-done")).toBe(false);
  });

  it("échec : onToast lu au moment du clic", async () => {
    writeText.mockRejectedValueOnce(new Error("refusé"));
    const first = vi.fn();
    const later = vi.fn();
    const ed = make(DOC, { onToast: first });
    ed.setOptions({ ...(ed as unknown as { opts: EditorOptions }).opts, onToast: later });
    await into(ed, "print");
    press(btn(ed, "copy"));
    await flush();
    expect(first).not.toHaveBeenCalled();
    expect(later).toHaveBeenCalledWith("Copie impossible");
    expect(bar(ed)!.querySelector("[aria-live=polite]")!.textContent).toBe("");
  });
});

describe("relecture de la barre : clavier, focus, cycle de vie", () => {
  const picker = (ed: MarkdownEditor) => bar(ed)!.querySelector<HTMLElement>(".cm-code-picker")!;

  it("↓ ou ↑ sur le bouton de langage ouvrent le panneau", async () => {
    const ed = make(DOC);
    await into(ed, "print");
    for (const k of ["ArrowDown", "ArrowUp"]) {
      btn(ed, "lang").focus();
      key(btn(ed, "lang"), k);
      expect(picker(ed).hidden, k).toBe(false);
      expect(document.activeElement).toBe(input(ed));
      key(input(ed), "Escape");
      expect(picker(ed).hidden).toBe(true);
    }
  });

  it("fenêtre quittée (Alt+Tab, focusout sans destination) : le panneau reste ouvert", async () => {
    const ed = make(DOC);
    await into(ed, "print");
    press(btn(ed, "lang"));
    input(ed).dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
    await flush();
    expect(picker(ed).hidden).toBe(false);
    expect(document.activeElement).toBe(input(ed));
  });

  it("clic hors de la barre, panneau ouvert : panneau fermé, rien d'écrit", async () => {
    const ed = make(DOC);
    await into(ed, "print");
    press(btn(ed, "lang"));
    expect(picker(ed).hidden).toBe(false);
    ed.view.focus(); // clic dans le texte
    await flush();
    expect(picker(ed).hidden).toBe(true);
    expect(ed.lfText).toBe(DOC);
  });

  it("Entrée pendant une composition IME : ignorée", async () => {
    const ed = make(DOC);
    await into(ed, "print");
    press(btn(ed, "lang"));
    input(ed).value = "ba";
    input(ed).dispatchEvent(new Event("input"));
    input(ed).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));
    expect(ed.lfText).toBe(DOC);
    expect(picker(ed).hidden).toBe(false);
    key(input(ed), "Enter");
    expect(ed.lfText).toBe(DOC.replace("```py", "```bash"));
  });

  it("Échap depuis un bouton rend le focus à l'éditeur", async () => {
    const ed = make(DOC);
    await into(ed, "print");
    btn(ed, "copy").focus();
    key(btn(ed, "copy"), "Escape");
    expect(ed.view.hasFocus).toBe(true);
    expect(bar(ed)!.contains(document.activeElement)).toBe(false);
  });

  it("éditeur détruit pendant la copie : ni erreur ni coche", async () => {
    let done!: () => void;
    writeText.mockImplementationOnce(() => new Promise<void>((r) => (done = r)));
    const ed = make(DOC);
    await into(ed, "print");
    const live = bar(ed)!.querySelector("[aria-live=polite]")!;
    const copy = btn(ed, "copy");
    press(copy);
    editors.splice(editors.indexOf(ed), 1);
    ed.destroy();
    done();
    await flush();
    expect(live.textContent).toBe("");
    expect(copy.classList.contains("cm-code-toolbar-done")).toBe(false);
  });

  it("autre bloc choisi, panneau ouvert : panneau fermé, rien d'écrit", async () => {
    const doc = "```py\nun\n```\n\n```sh\ndeux\n```\n";
    const ed = make(doc);
    await into(ed, "un");
    press(btn(ed, "lang"));
    expect(picker(ed).hidden).toBe(false);
    ed.view.dispatch({ selection: { anchor: ed.lfText.indexOf("deux") }, userEvent: "select" });
    await flush();
    expect(picker(ed).hidden).toBe(true);
    expect(btn(ed, "lang").textContent).toBe("Bash");
    expect(ed.lfText).toBe(doc);
  });

  it("curseur dans l'indentation de la ligne d'ouverture (bloc de liste) : barre gardée", async () => {
    const doc = "- élément\n\n  ```sh\n  echo 1\n  ```\n";
    const ed = make(doc);
    ed.view.focus();
    const open = ed.lfText.indexOf("  ```sh");
    ed.view.dispatch({ selection: { anchor: open + 1 }, userEvent: "select" });
    await flush();
    expect(codeTarget(ed.view.state)?.lang?.id).toBe("bash");
    expect(bar(ed)).not.toBeNull();
    // Ligne hors bloc : rien.
    ed.view.dispatch({ selection: { anchor: 1 }, userEvent: "select" });
    await flush();
    expect(codeTarget(ed.view.state)).toBeNull();
  });
});
