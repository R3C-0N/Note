// Garde « modification externe » du bouton Exécuter (1.3.0, lot 7,
// code/runGuard.ts, D9) sur un `EditorState` seul : quelles transactions
// comptent comme externes, plages recalées par les modifications suivantes,
// échéance à 2 s, plafond du nombre de plages.
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState, Transaction } from "@codemirror/state";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fenceAt } from "../markdown/code/fence";
import { External, RUN_GUARD_MS, isExternalChange, isTrustedEvent, runBlockedUntil, runGuardField } from "../markdown/code/runGuard";

afterEach(() => {
  vi.useRealTimers();
});

const DOC = "Avant\n\n```py\nprint(1)\n```\n\nAprès\n";

function state(doc = DOC) {
  const s = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage }), runGuardField] });
  ensureSyntaxTree(s, s.doc.length, 5000);
  return s;
}
const fence = (s: EditorState) => {
  ensureSyntaxTree(s, s.doc.length, 5000);
  return fenceAt(s, s.doc.toString().indexOf("print"))!;
};
const at = (s: EditorState, needle: string) => s.doc.toString().indexOf(needle);

describe("isExternalChange", () => {
  const s = state();
  const ch = { from: 0, insert: "x" };
  it("externe : marque External, remote, collage, dépôt, sans événement utilisateur", () => {
    expect(isExternalChange(s.update({ changes: ch, annotations: External.of(true) }))).toBe(true);
    expect(isExternalChange(s.update({ changes: ch, annotations: Transaction.remote.of(true) }))).toBe(true);
    expect(isExternalChange(s.update({ changes: ch, userEvent: "input.paste" }))).toBe(true);
    expect(isExternalChange(s.update({ changes: ch, userEvent: "input.drop" }))).toBe(true);
    expect(isExternalChange(s.update({ changes: ch, userEvent: "input.table" }))).toBe(true);
    expect(isExternalChange(s.update({ changes: ch }))).toBe(true);
  });
  it("utilisateur : frappe, suppression, déplacement, annuler/rétablir ; rien sans modification", () => {
    for (const userEvent of ["input.type", "input", "input.codelang", "delete.backward", "move.drop", "undo", "redo"]) {
      expect(isExternalChange(s.update({ changes: ch, userEvent })), userEvent).toBe(false);
    }
    expect(isExternalChange(s.update({ selection: { anchor: 1 }, annotations: External.of(true) }))).toBe(false);
  });
});

describe("runBlockedUntil", () => {
  it("modification externe dans le bloc : jusqu'à maintenant + 2 s ; frappe : 0", () => {
    vi.useFakeTimers();
    const now = Date.now();
    let s = state();
    const p = at(s, "1)");
    s = s.update({ changes: { from: p, to: p + 1, insert: "2" }, userEvent: "input.type" }).state;
    expect(runBlockedUntil(s, fence(s))).toBe(0);
    s = s.update({ changes: { from: p, to: p + 1, insert: "3" }, annotations: External.of(true) }).state;
    expect(runBlockedUntil(s, fence(s))).toBe(now + RUN_GUARD_MS);
  });

  it("hors du bloc : 0 ; plage recalée quand du texte est ajouté avant", () => {
    let s = state();
    s = s.update({ changes: { from: at(s, "Après"), insert: "x" }, annotations: External.of(true) }).state;
    expect(runBlockedUntil(s, fence(s))).toBe(0);
    s = s.update({ changes: { from: at(s, "print"), insert: "#" }, annotations: External.of(true) }).state;
    s = s.update({ changes: { from: 0, insert: "Titre\n\n" }, userEvent: "input.type" }).state;
    expect(runBlockedUntil(s, fence(s))).toBeGreaterThan(0);
  });

  it("clôture touchée (langage changé ailleurs) : grisé", () => {
    let s = state();
    const p = at(s, "py");
    s = s.update({ changes: { from: p, to: p + 2, insert: "bash" }, annotations: External.of(true) }).state;
    expect(runBlockedUntil(s, fence(s))).toBeGreaterThan(0);
  });

  it("échue après 2 s : oubliée à la modification suivante", () => {
    vi.useFakeTimers();
    let s = state();
    s = s.update({ changes: { from: at(s, "print"), insert: "#" }, annotations: External.of(true) }).state;
    expect(s.field(runGuardField)).toHaveLength(1);
    vi.advanceTimersByTime(RUN_GUARD_MS);
    s = s.update({ changes: { from: 0, insert: "x" }, userEvent: "input.type" }).state;
    expect(s.field(runGuardField)).toHaveLength(0);
    expect(runBlockedUntil(s, fence(s))).toBe(0);
  });

  it("au-delà de 32 plages : fondues (jamais plus de 32), sans déborder sur le bloc", () => {
    let s = state("a".repeat(100) + "\n\n```py\nprint(1)\n```\n");
    for (let i = 0; i < 40; i++) s = s.update({ changes: { from: i * 2, to: i * 2 + 1, insert: "b" }, annotations: External.of(true) }).state;
    expect(s.field(runGuardField).length).toBeLessThanOrEqual(32);
    expect(runBlockedUntil(s, fence(s))).toBe(0); // plages fondues : 0..79, avant le bloc
    s = s.update({ changes: { from: at(s, "print"), insert: "#" }, annotations: External.of(true) }).state;
    expect(runBlockedUntil(s, fence(s))).toBeGreaterThan(0);
  });

  it("sans le champ : 0", () => {
    const s = EditorState.create({ doc: DOC, extensions: [markdown({ base: markdownLanguage })] });
    ensureSyntaxTree(s, s.doc.length, 5000);
    expect(runBlockedUntil(s, { from: 0, to: s.doc.length })).toBe(0);
  });
});

describe("isTrustedEvent", () => {
  it("événement fabriqué : non fiable", () => {
    expect(isTrustedEvent(new Event("click"))).toBe(false);
    expect(isTrustedEvent({ isTrusted: "true" } as unknown as Event)).toBe(false);
  });
});
