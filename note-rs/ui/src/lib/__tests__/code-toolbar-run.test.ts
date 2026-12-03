// @vitest-environment jsdom
// Bouton Exécuter de la barre du bloc de code (1.3.0, lot 7, plan §3.7, §3.8)
// dans un vrai EditorView : visible seulement avec `onRunCode`, hors lecture
// seule, pour un langage exécutable ; `onRunCode` reçoit le langage Rust et
// le code lu au clic ; rien sur un événement non fiable ; anti double-clic
// 1 s ; grisé 2 s après une modification externe (texte remplacé, collage)
// touchant le bloc, pas après une frappe ni hors du bloc.
// jsdom ne crée que des événements `isTrusted: false` : `isTrustedEvent`
// est remplacé par un drapeau (`trust.real` : vraie vérification).
import { ensureSyntaxTree } from "@codemirror/language";
import { afterEach, describe, expect, it, vi } from "vitest";

const trust = vi.hoisted(() => ({ real: false }));
vi.mock("../markdown/code/runGuard", async (orig) => {
  const real = await orig<typeof import("../markdown/code/runGuard")>();
  return { ...real, isTrustedEvent: (e: Event) => (trust.real ? real.isTrustedEvent(e) : true) };
});
vi.mock("../markdown/mermaid/render", async (orig) => {
  const real = await orig<typeof import("../markdown/mermaid/render")>();
  return { ...real, renderMermaid: vi.fn(async () => ({ ok: true, svg: "<svg></svg>" }) as const) };
});

import { RUN_GUARD_MS } from "../markdown/code/runGuard";
import { RUN_ARM_MS, RUN_COOLDOWN_MS, RUN_GUARD_TITLE } from "../markdown/code/toolbar";
import { type EditorOptions, MarkdownEditor } from "../markdown/editor";

const RangeProto = Range.prototype as Partial<Range>;
RangeProto.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
RangeProto.getBoundingClientRect ??= () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) }) as DOMRect;

const editors: MarkdownEditor[] = [];
afterEach(() => {
  editors.splice(0).forEach((e) => e.destroy());
  document.body.innerHTML = "";
  vi.useRealTimers();
  trust.real = false;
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
async function into(ed: MarkdownEditor, needle: string) {
  ed.view.focus();
  ed.view.dispatch({ selection: { anchor: ed.lfText.indexOf(needle) }, userEvent: "select" });
  await flush();
}
const bar = (ed: MarkdownEditor) => ed.view.dom.querySelector<HTMLElement>(".cm-code-toolbar");
const run = (ed: MarkdownEditor) => bar(ed)!.querySelector<HTMLButtonElement>('[data-act="run"]')!;
const off = (ed: MarkdownEditor) => run(ed).getAttribute("aria-disabled") === "true";
function press(el: HTMLElement) {
  const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
  el.dispatchEvent(down);
  expect(down.defaultPrevented).toBe(true);
  el.click();
}
/** Faux minuteurs, puis délai d'armement passé (clic accepté). */
async function armed() {
  vi.useFakeTimers();
  await vi.advanceTimersByTimeAsync(RUN_ARM_MS);
}
const opts = (ed: MarkdownEditor) => (ed as unknown as { opts: EditorOptions }).opts;

const DOC = "Avant\n\n```py\nprint(1)\n```\n\nAprès\n";

describe("Exécuter : visibilité", () => {
  it("visible pour un langage exécutable avec onRunCode ; libellé avec le langage", async () => {
    const ed = make(DOC, { onRunCode: () => {} });
    await into(ed, "print");
    expect(run(ed).hidden).toBe(false);
    expect(run(ed).getAttribute("aria-label")).toBe("Exécuter dans un terminal (Python)");
    expect(off(ed)).toBe(false);
  });

  it("caché sans onRunCode, en lecture seule, pour SQL, JSON, sans langage, langage inconnu", async () => {
    const none = make(DOC);
    await into(none, "print");
    expect(run(none).hidden).toBe(true);

    const ro = make(DOC, { onRunCode: () => {} });
    await into(ro, "print");
    ro.setOptions({ ...opts(ro), readOnly: true });
    await flush();
    expect(run(ro).hidden).toBe(true);

    const ed = make("```sql\nselect 1\n```\n\n```json\n{}\n```\n\n```\nbrut\n```\n\n```zzz\ninconnu\n```\n", { onRunCode: () => {} });
    for (const needle of ["select", "{}", "brut", "inconnu"]) {
      await into(ed, needle);
      expect(run(ed).hidden, needle).toBe(true);
    }
  });

  it("caché : hors du parcours au clavier ; visible : atteint par ←/→", async () => {
    const ed = make(DOC, { onRunCode: () => {} });
    await into(ed, "print");
    const lang = bar(ed)!.querySelector<HTMLButtonElement>('[data-act="lang"]')!;
    lang.focus();
    lang.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(run(ed));
  });
});

describe("Exécuter : lancement", () => {
  it("onRunCode reçoit le langage Rust et le code lu au clic (options courantes)", async () => {
    const first = vi.fn();
    const later = vi.fn();
    const ed = make(DOC, { onRunCode: first });
    ed.setOptions({ ...opts(ed), onRunCode: later });
    await into(ed, "print");
    await armed();
    // Frappe juste avant le clic : le code lu est celui de l'instant du clic.
    const at = ed.lfText.indexOf("1)");
    ed.view.dispatch({ changes: { from: at, to: at + 1, insert: "42" }, userEvent: "input.type" });
    press(run(ed));
    expect(first).not.toHaveBeenCalled();
    expect(later).toHaveBeenCalledTimes(1);
    expect(later).toHaveBeenCalledWith({ language: "python", code: "print(42)" });
  });

  it("alias et indentation : langage canonique, code sans indentation de clôture", async () => {
    const onRunCode = vi.fn();
    const ed = make("- élément\n\n  ```ps1\n  Get-Date\n    Write-Host 1\n  ```\n", { onRunCode });
    await into(ed, "Get-Date");
    await armed();
    press(run(ed));
    expect(onRunCode).toHaveBeenCalledWith({ language: "powershell", code: "Get-Date\n  Write-Host 1" });
  });

  it("événement non fiable (script) : rien n'est lancé", async () => {
    trust.real = true;
    const onRunCode = vi.fn();
    const ed = make(DOC, { onRunCode });
    await into(ed, "print");
    await armed();
    press(run(ed)); // jsdom : isTrusted faux
    run(ed).dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(onRunCode).not.toHaveBeenCalled();
  });

  it("deux clics à 200 ms : un seul lancement ; à nouveau possible après 1 s", async () => {
    const onRunCode = vi.fn();
    const ed = make(DOC, { onRunCode });
    await into(ed, "print");
    await armed();
    press(run(ed));
    await vi.advanceTimersByTimeAsync(200);
    expect(off(ed)).toBe(true);
    press(run(ed));
    expect(onRunCode).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(RUN_COOLDOWN_MS);
    expect(off(ed)).toBe(false);
    press(run(ed));
    expect(onRunCode).toHaveBeenCalledTimes(2);
  });
});

describe("Exécuter : garde après modification externe (D9)", () => {
  it("texte remplacé de l'extérieur dans le bloc : grisé 2 s, clic ignoré, puis réactivé", async () => {
    const onRunCode = vi.fn();
    const ed = make(DOC, { onRunCode });
    await into(ed, "print");
    await armed();
    ed.setText(DOC.replace("print(1)", "print(2)"));
    expect(off(ed)).toBe(true);
    expect(run(ed).title).toBe(RUN_GUARD_TITLE);
    press(run(ed));
    expect(onRunCode).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(RUN_GUARD_MS - 10);
    expect(off(ed)).toBe(true);
    await vi.advanceTimersByTimeAsync(20);
    expect(off(ed)).toBe(false);
    expect(run(ed).title).toBe("Exécuter dans un terminal (Python)");
    press(run(ed));
    expect(onRunCode).toHaveBeenCalledWith({ language: "python", code: "print(2)" });
  });

  it("collage dans le bloc : grisé ; frappe : non grisé", async () => {
    const ed = make(DOC, { onRunCode: () => {} });
    await into(ed, "print");
    vi.useFakeTimers();
    const at = ed.lfText.indexOf("print");
    ed.view.dispatch({ changes: { from: at, insert: "x" }, userEvent: "input.type" });
    ed.view.dispatch({ changes: { from: at, to: at + 1 }, userEvent: "delete.backward" });
    expect(off(ed)).toBe(false);
    ed.view.dispatch({ changes: { from: at, insert: "rm -rf\n" }, userEvent: "input.paste" });
    expect(off(ed)).toBe(true);
    await vi.advanceTimersByTimeAsync(RUN_GUARD_MS);
    expect(off(ed)).toBe(false);
  });

  it("modification externe hors du bloc : non grisé", async () => {
    const ed = make(DOC, { onRunCode: () => {} });
    await into(ed, "print");
    ed.setText(DOC.replace("Après", "Après, modifié ailleurs"));
    expect(off(ed)).toBe(false);
  });
});

describe("Exécuter : corrections de relecture", () => {
  it("clic dans les 400 ms après l'apparition ou le déplacement de la barre : ignoré", async () => {
    const onRunCode = vi.fn();
    const ed = make(DOC, { onRunCode });
    await into(ed, "print");
    vi.useFakeTimers();
    press(run(ed));
    expect(onRunCode).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(RUN_ARM_MS);
    // Barre déplacée (texte ajouté au-dessus du bloc) : réarmée.
    ed.view.dispatch({ changes: { from: 0, insert: "Titre\n\n" }, userEvent: "input.type" });
    press(run(ed));
    expect(onRunCode).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(RUN_ARM_MS);
    press(run(ed));
    expect(onRunCode).toHaveBeenCalledTimes(1);
  });

  it("Entrée maintenue sur Exécuter : la répétition est bloquée", async () => {
    const ed = make(DOC, { onRunCode: () => {} });
    await into(ed, "print");
    const repeat = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    run(ed).dispatchEvent(repeat);
    expect(repeat.defaultPrevented).toBe(true);
    const first = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    run(ed).dispatchEvent(first);
    expect(first.defaultPrevented).toBe(false);
  });

  it("lancement au clavier : focus rendu au texte, répétitions avalées jusqu'au relâché", async () => {
    const onRunCode = vi.fn();
    const ed = make(DOC, { onRunCode });
    await into(ed, "print");
    await armed();
    run(ed).focus();
    run(ed).click(); // activation clavier (focus dans la barre)
    expect(onRunCode).toHaveBeenCalledTimes(1);
    expect(ed.view.hasFocus).toBe(true);
    const held = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    ed.view.contentDOM.dispatchEvent(held);
    expect(held.defaultPrevented).toBe(true);
    ed.view.contentDOM.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
    const later = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    ed.view.contentDOM.dispatchEvent(later);
    expect(ed.lfText).not.toBe(DOC); // Entrée de nouveau traitée par l'éditeur
  });

  it("lancement à la souris : le focus reste où il est (éditeur)", async () => {
    const ed = make(DOC, { onRunCode: () => {} });
    await into(ed, "print");
    await armed();
    press(run(ed));
    expect(ed.view.hasFocus).toBe(true);
  });

  it("bloc que Rust ne reconnaît pas (citation, tabulation) : Exécuter caché, copier présent", async () => {
    const ed = make("> ```py\n> print(1)\n> ```\n\n- a\n\n  ```py\n\tprint(2)\n  ```\n", { onRunCode: () => {} });
    for (const needle of ["print(1)", "print(2)"]) {
      await into(ed, needle);
      expect(run(ed).hidden, needle).toBe(true);
      expect(bar(ed)!.querySelector<HTMLButtonElement>('[data-act="copy"]')!.hidden).toBe(false);
    }
  });

  it("collage de tableau (input.table) touchant le bloc : grisé", async () => {
    const ed = make(DOC, { onRunCode: () => {} });
    await into(ed, "print");
    const at = ed.lfText.indexOf("print");
    ed.view.dispatch({ changes: { from: at, insert: "| a |\n" }, userEvent: "input.table" });
    expect(off(ed)).toBe(true);
  });
});
