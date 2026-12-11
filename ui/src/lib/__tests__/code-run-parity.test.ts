// Parité front ↔ Rust du bouton Exécuter (1.3.0, lot 7) : sur les cas de
// `code/run-parity.json` (aussi lus par `src-tauri/tests/run_parity.rs`),
// le code envoyé (`fenceCode`) et la décision « exécutable »
// (`runnableFence`) doivent correspondre à ce que Rust accepte
// (`code_in_note`).
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { fenceAt, fenceCode } from "../markdown/code/fence";
import parity from "../markdown/code/run-parity.json";
import { runnableFence } from "../markdown/code/runnable";

describe("parité Exécuter (run-parity.json)", () => {
  it.each(parity.cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const state = EditorState.create({ doc: c.note, extensions: [markdown({ base: markdownLanguage })] });
    ensureSyntaxTree(state, state.doc.length, 5000);
    const f = fenceAt(state, c.note.indexOf(c.at));
    expect(f).not.toBeNull();
    expect(f!.lang?.run).toBe(c.language);
    expect(fenceCode(state, f!)).toBe(c.code);
    expect(runnableFence(state, f!)).toBe(c.runnable);
  });

  it("couvre liste, citation, tabulation, bloc non fermé, ~~~ ; cas exécutables et refusés", () => {
    const names = parity.cases.map((c) => c.name).join(" | ");
    for (const k of ["liste", "citation", "tabulation", "non fermé", "~~~"]) expect(names).toContain(k);
    expect(parity.cases.some((c) => c.runnable)).toBe(true);
    expect(parity.cases.some((c) => !c.runnable)).toBe(true);
  });
});
