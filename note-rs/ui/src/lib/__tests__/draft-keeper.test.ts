import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DraftKeeper, type Drafts } from "../drafts";

const draft = { text: "local", conflict: true, error: null, W: "w1" };

function setup(confirm: (id: string) => Promise<boolean>) {
  let drafts: Drafts = { p: { ...draft } };
  const tree = new Set<string>(["p"]);
  const confirmGone = vi.fn(confirm);
  const k = new DraftKeeper({
    get: () => drafts,
    set: (d) => (drafts = d),
    inTree: (id) => tree.has(id),
    confirmGone,
    delayMs: 1500,
  });
  return { k, tree, confirmGone, drafts: () => drafts };
}

describe("V1 : DraftKeeper (purge confirmée des brouillons)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("page absente d'un arbre puis présente au suivant (outil qui supprime puis recrée) ⇒ brouillon conservé, aucune requête", async () => {
    const s = setup(async () => true);
    s.tree.delete("p");
    s.k.reconcile();
    await vi.advanceTimersByTimeAsync(500);
    s.tree.add("p");
    s.k.reconcile();
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.drafts().p).toBeDefined();
    expect(s.confirmGone).not.toHaveBeenCalled();
  });

  it("page absente et disparition confirmée par le backend (notFound) ⇒ brouillon purgé après le délai", async () => {
    const s = setup(async () => true);
    s.tree.delete("p");
    s.k.reconcile();
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.drafts().p).toBeDefined(); // pas avant le délai
    await vi.advanceTimersByTimeAsync(600);
    expect(s.confirmGone).toHaveBeenCalledWith("p");
    expect(s.drafts().p).toBeUndefined();
  });

  it("page absente de l'arbre mais le backend la trouve ⇒ brouillon conservé", async () => {
    const s = setup(async () => false);
    s.tree.delete("p");
    s.k.reconcile();
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.drafts().p).toBeDefined();
  });

  it("page réapparue pendant la confirmation ⇒ brouillon conservé", async () => {
    let resolve!: (v: boolean) => void;
    const s = setup(() => new Promise<boolean>((r) => (resolve = r)));
    s.tree.delete("p");
    s.k.reconcile();
    await vi.advanceTimersByTimeAsync(1600);
    s.tree.add("p");
    resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.drafts().p).toBeDefined();
  });

  it("reset() annule les vérifications en attente (changement d'espace)", async () => {
    const s = setup(async () => true);
    s.tree.delete("p");
    s.k.reconcile();
    s.k.reset();
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.confirmGone).not.toHaveBeenCalled();
  });
});
