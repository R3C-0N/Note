import { describe, expect, it } from "vitest";
import { afterRetry, pruneDrafts, shouldKeepDraft, withoutDrafts, type Drafts } from "../drafts";

const d = (text: string) => ({ text, conflict: false, error: "Écriture refusée", W: "w1" });

describe("R1 : brouillons des pages disparues", () => {
  it("pruneDrafts retire les pages absentes de l'arbre, garde les autres (même objet si rien ne change)", () => {
    const drafts: Drafts = { a: d("A"), gone: d("orphelin") };
    const pruned = pruneDrafts(drafts, (id) => id !== "gone");
    expect(Object.keys(pruned)).toEqual(["a"]);
    expect(pruneDrafts(pruned, () => true)).toBe(pruned);
  });
  it("withoutDrafts retire les pages supprimées dans l'app", () => {
    expect(Object.keys(withoutDrafts({ a: d("A"), b: d("B") }, ["b", "x"]))).toEqual(["a"]);
  });
  it("F1 : un brouillon est gardé même pour une page introuvable (absence peut-être passagère), à vérifier", async () => {
    const { needsCheck } = await import("../drafts");
    expect(needsCheck("notFound")).toBe(true);
    expect(needsCheck("io")).toBe(false);
    const base = { hasText: true, abandoned: false, sameWorkspace: true };
    expect(shouldKeepDraft({ ...base, errorKind: "unsafeWrite" })).toBe(true);
    expect(shouldKeepDraft({ ...base, errorKind: null })).toBe(true);
    expect(shouldKeepDraft({ ...base, errorKind: "notFound" })).toBe(true);
    expect(shouldKeepDraft({ ...base, abandoned: true, errorKind: null })).toBe(false);
    expect(shouldKeepDraft({ ...base, sameWorkspace: false, errorKind: null })).toBe(false);
    expect(shouldKeepDraft({ ...base, hasText: false, errorKind: null })).toBe(false);
  });
  it("nouvel essai : notFound ⇒ « drop » (vérification puis purge si confirmée)", () => {
    expect(afterRetry(null)).toBe("saved");
    expect(afterRetry("notFound")).toBe("drop");
    expect(afterRetry("io")).toBe("keep");
  });
});
