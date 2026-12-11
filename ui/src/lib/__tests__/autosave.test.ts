import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Autosaver } from "../autosave";

describe("Autosaver (debounce)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("regroupe les frappes et n'envoie que le dernier texte, après le délai", async () => {
    const saved: string[] = [];
    const a = new Autosaver(async (t) => void saved.push(t), { delay: 700 });
    a.schedule("a");
    await vi.advanceTimersByTimeAsync(400);
    a.schedule("ab");
    await vi.advanceTimersByTimeAsync(400);
    a.schedule("abc");
    expect(saved).toEqual([]);
    await vi.advanceTimersByTimeAsync(699);
    expect(saved).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(saved).toEqual(["abc"]);
    expect(a.dirty).toBe(false);
    expect(a.state).toBe("idle");
  });

  it("flush envoie immédiatement le texte en attente", async () => {
    const saved: string[] = [];
    const a = new Autosaver(async (t) => void saved.push(t), { delay: 700 });
    a.schedule("x");
    expect(a.dirty).toBe(true);
    await a.flush();
    expect(saved).toEqual(["x"]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(saved).toEqual(["x"]); // pas de second envoi
  });

  it("n'envoie jamais deux fois en parallèle ; le texte tapé pendant un envoi part après", async () => {
    let resolve!: () => void;
    let running = 0;
    let maxRunning = 0;
    const saved: string[] = [];
    const a = new Autosaver(
      (t) => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        saved.push(t);
        return new Promise<void>((r) => (resolve = () => (running--, r())));
      },
      { delay: 500 },
    );
    a.schedule("v1");
    await vi.advanceTimersByTimeAsync(500);
    expect(saved).toEqual(["v1"]);
    a.schedule("v2");
    await vi.advanceTimersByTimeAsync(500); // le timer expire pendant l'envoi de v1
    expect(saved).toEqual(["v1"]);
    resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(saved).toEqual(["v1", "v2"]);
    const f = a.flush();
    resolve();
    await f;
    expect(maxRunning).toBe(1);
    expect(a.dirty).toBe(false);
  });

  it("B3 : un envoi en échec remet le texte en file ; flush réessaie, renvoie false s'il échoue encore", async () => {
    const errors: unknown[] = [];
    let fail = true;
    const saved: string[] = [];
    const a = new Autosaver(
      async (t) => {
        if (fail) throw new Error("disque plein");
        saved.push(t);
      },
      { delay: 10, onError: (e) => errors.push(e) },
    );
    a.schedule("t");
    await vi.advanceTimersByTimeAsync(10);
    expect(errors).toHaveLength(1);
    expect(a.state).toBe("error");
    expect(a.dirty).toBe(true); // rien de perdu
    expect(await a.flush()).toBe(false); // nouvel essai, encore en échec
    expect(a.dirty).toBe(true);
    fail = false;
    expect(await a.flush()).toBe(true);
    expect(saved).toEqual(["t"]);
    expect(a.dirty).toBe(false);
    expect(a.state).toBe("idle");
  });

  it("B3 : un texte plus récent tapé pendant l'envoi raté n'est pas écrasé par l'ancien", async () => {
    let reject!: (e: unknown) => void;
    const saved: string[] = [];
    let first = true;
    const a = new Autosaver(
      (t) => {
        if (first) {
          first = false;
          return new Promise<void>((_, r) => (reject = r));
        }
        saved.push(t);
        return Promise.resolve();
      },
      { delay: 10 },
    );
    a.schedule("v1");
    await vi.advanceTimersByTimeAsync(10);
    a.schedule("v2");
    reject(new Error("échec"));
    await vi.advanceTimersByTimeAsync(0);
    expect(await a.flush()).toBe(true);
    expect(saved).toEqual(["v2"]);
  });

  it("B1 : suspendu (conflit), rien n'est envoyé ; resume envoie la version locale, discard l'abandonne", async () => {
    const saved: string[] = [];
    const a = new Autosaver(async (t) => void saved.push(t), { delay: 100 });
    a.schedule("local 1");
    a.suspend();
    a.schedule("local 2"); // frappe pendant le conflit : gardée
    await vi.advanceTimersByTimeAsync(1000);
    expect(saved).toEqual([]);
    expect(await a.flush()).toBe(false); // flush ne force pas un texte en conflit
    expect(saved).toEqual([]);
    expect(a.dirty).toBe(true);
    expect(a.state).toBe("suspended");
    expect(await a.resume()).toBe(true);
    expect(saved).toEqual(["local 2"]);

    a.schedule("local 3");
    a.suspend();
    a.discard();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await a.flush()).toBe(true);
    expect(saved).toEqual(["local 2"]);
    expect(a.dirty).toBe(false);
  });

  it("C-b : discard() pendant un envoi qui échoue ⇒ le texte abandonné n'est PAS remis en file", async () => {
    let reject!: (e: unknown) => void;
    const errors: unknown[] = [];
    const saved: string[] = [];
    let first = true;
    const a = new Autosaver(
      (t) => {
        if (first) {
          first = false;
          return new Promise<void>((_, r) => (reject = r));
        }
        saved.push(t);
        return Promise.resolve();
      },
      { delay: 10, onError: (e) => errors.push(e) },
    );
    a.schedule("texte local abandonné");
    await vi.advanceTimersByTimeAsync(10); // envoi en vol
    a.discard(); // « Recharger » : la version du disque fait foi
    reject(new Error("échec réseau/disque"));
    await a.settled();
    expect(a.dirty).toBe(false);
    expect(await a.flush()).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(saved).toEqual([]); // jamais réécrit par-dessus la version rechargée
    expect(errors).toEqual([]);
    expect(a.state).toBe("idle");
  });

  it("B1 : resume(texte) envoie le texte donné même si rien n'était en file", async () => {
    const saved: string[] = [];
    const a = new Autosaver(async (t) => void saved.push(t), { delay: 100 });
    a.suspend();
    expect(await a.resume("ma version")).toBe(true);
    expect(saved).toEqual(["ma version"]);
  });

  it("cancel abandonne le texte en attente", async () => {
    const saved: string[] = [];
    const a = new Autosaver(async (t) => void saved.push(t), { delay: 100 });
    a.schedule("perdu");
    a.cancel();
    await vi.advanceTimersByTimeAsync(500);
    await a.flush();
    expect(saved).toEqual([]);
  });
});
