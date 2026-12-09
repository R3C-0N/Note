// @vitest-environment jsdom
// Lot 7 : service front de l'assistant. Commandes `ai_*` et événement
// `ai-stream` simulés (aucun IPC, aucun appel à l'IA).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiStart, AiStatus, AiStream, AiStreamEvent } from "$bindings";
import { AI_PREFS_DEFAULT, AiService, type AiSettingsPatch, type ConsentStore, LEGACY_CONSENT_KEY, prefsFromSettings, quotaText } from "../ai/service.svelte";
import { lastLanguage, resetLanguageMemory } from "../ai/actions";

const W = "11111111-1111-4111-8111-111111111111";
const W2 = "22222222-2222-4222-8222-222222222222";
const PAGE = "33333333-3333-4333-8333-333333333333";

type Res<T> = { status: "ok"; data: T } | { status: "error"; error: { kind: string; message: string } };

const ipc = vi.hoisted(() => ({
  /** Écouteurs ACTIFS (un doublement se voit à la longueur). */
  listeners: [] as ((e: { payload: unknown }) => void)[],
  listens: 0,
  /** Nombre de prochains `listen` qui échouent. */
  listenFail: 0,
  /** `listen` suspendu jusqu'à l'appel de `release`. */
  listenHold: null as null | { release: () => void },
  starts: [] as { W: string; request: Record<string, unknown> }[],
  cancels: [] as string[],
  startRes: null as null | Res<unknown>,
  /** Réponse de `ai_start` en attente (résolue à la main). */
  hold: null as null | { resolve: () => void },
  status: null as unknown,
  /** Réponse de `get_settings` (null : erreur). */
  settings: null as unknown,
}));

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      aiStatus: () => Promise.resolve({ status: "ok", data: ipc.status }),
      getSettings: () => Promise.resolve(ipc.settings ? { status: "ok", data: ipc.settings } : { status: "error", error: { kind: "io", message: "x" } }),
      aiStart: (w: string, request: Record<string, unknown>) => {
        ipc.starts.push({ W: w, request });
        const res = ipc.startRes ?? { status: "ok", data: { status: "started" } };
        if (ipc.hold) {
          const h = ipc.hold;
          return new Promise((resolve) => {
            h.resolve = () => resolve(res);
          });
        }
        return Promise.resolve(res);
      },
      aiCancel: (id: string) => {
        ipc.cancels.push(id);
        return Promise.resolve({ status: "ok", data: true });
      },
    },
    events: {
      ...real.events,
      aiStream: {
        listen: (cb: (e: { payload: unknown }) => void) => {
          ipc.listens++;
          if (ipc.listenFail > 0) {
            ipc.listenFail--;
            return Promise.reject(new Error("listen KO"));
          }
          const attach = () => {
            ipc.listeners.push(cb);
            return () => {
              ipc.listeners = ipc.listeners.filter((l) => l !== cb);
            };
          };
          if (ipc.listenHold) {
            const h = ipc.listenHold;
            return new Promise((resolve) => {
              h.release = () => resolve(attach());
            });
          }
          return Promise.resolve(attach());
        },
      },
    },
  };
});

const tick = () => new Promise((r) => setTimeout(r, 0));

function memoryConsent(v = true): ConsentStore & { v: boolean } {
  const s = { v, get: () => s.v, set: (x: boolean) => void (s.v = x) };
  return s;
}

function emit(requestId: string, event: AiStreamEvent, workspaceId = W) {
  const p: AiStream = { workspaceId, requestId, event };
  for (const l of ipc.listeners) l({ payload: p });
}

let frames: (() => void)[] = [];
let svc: AiService;

function editor(text = "Texte de la note", cursor = 5) {
  const inserted: string[] = [];
  const api = {
    getText: () => text,
    getCursor: () => cursor,
    insertAtCursor: (t: string) => (inserted.push(t), true),
    isReadOnly: () => false,
  };
  return { api, inserted };
}

beforeEach(async () => {
  ipc.listeners = [];
  ipc.listens = 0;
  ipc.listenFail = 0;
  ipc.listenHold = null;
  ipc.starts = [];
  ipc.cancels = [];
  ipc.startRes = null;
  ipc.hold = null;
  ipc.settings = null;
  frames = [];
  localStorage.clear();
  resetLanguageMemory();
  svc = new AiService({ schedule: (fn) => frames.push(fn), consent: memoryConsent() });
  await svc.init();
  svc.setWorkspace(W);
});

afterEach(() => svc.dispose());

const runFrames = () => {
  const f = frames;
  frames = [];
  f.forEach((fn) => fn());
};

describe("machine d'états du panneau", () => {
  it("idle → listen → search → write → done, texte et sources", async () => {
    svc.registerEditor("g1", PAGE, editor().api);
    expect(svc.phase).toBe("idle");
    expect(svc.ask("Résume", { scope: "workspace" })).toBeNull();
    expect(svc.phase).toBe("listen");
    expect(svc.busy).toBe(true);
    await tick();
    const { request } = ipc.starts[0];
    expect(ipc.starts[0].W).toBe(W);
    expect(request).toMatchObject({ action: "chat", pageId: PAGE, scope: "workspace", noteText: "Texte de la note", cursor: 5, question: "Résume", history: [] });
    const id = request.requestId as string;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);

    emit(id, { type: "status", phase: "reading" });
    expect(svc.phase).toBe("search");
    emit(id, { type: "sources", sources: [{ n: 1, pageId: PAGE, title: "A" }] });
    emit(id, { type: "status", phase: "thinking" });
    expect(svc.phase).toBe("listen");
    emit(id, { type: "delta", text: "Bon" });
    expect(svc.phase).toBe("write");
    emit(id, { type: "delta", text: "jour [1]" });
    const msg = svc.messages[1];
    expect(msg.text).toBe(""); // pas encore d'image
    runFrames();
    expect(msg.text).toBe("Bonjour [1]");
    emit(id, { type: "done" });
    expect(svc.phase).toBe("done");
    expect(svc.busy).toBe(false);
    expect(svc.messages.map((m) => [m.role, m.state])).toEqual([
      ["user", "done"],
      ["assistant", "done"],
    ]);
    expect(msg.sources).toEqual([{ n: 1, pageId: PAGE, title: "A" }]);
    expect(svc.inflightCount).toBe(0);
  });

  it("erreur ⇒ phase error, message gardé, texte partiel conservé", async () => {
    svc.registerEditor("g1", PAGE, editor().api);
    svc.ask("Q");
    await tick();
    const id = ipc.starts[0].request.requestId as string;
    emit(id, { type: "delta", text: "début" });
    emit(id, { type: "error", error: { code: "timeout", message: "L'assistant n'a pas répondu à temps." } });
    expect(svc.phase).toBe("error");
    const a = svc.messages[1];
    expect(a.state).toBe("error");
    expect(a.text).toBe("début"); // tampon vidé avant la fin
    expect(a.error).toEqual({ code: "timeout", message: "L'assistant n'a pas répondu à temps." });
  });

  it("sans éditeur ou sans espace : refus local, rien n'est parti", async () => {
    expect(svc.ask("Q")?.code).toBe("noEditor");
    svc.setWorkspace(null);
    svc.registerEditor("g1", PAGE, editor().api);
    expect(svc.ask("Q")?.code).toBe("noWorkspace");
    await tick();
    expect(ipc.starts).toHaveLength(0);
  });

  it("historique : tours terminés seulement, bornés", async () => {
    svc.registerEditor("g1", PAGE, editor().api);
    svc.ask("Q1");
    await tick();
    const id1 = ipc.starts[0].request.requestId as string;
    emit(id1, { type: "delta", text: "R1" });
    emit(id1, { type: "done" });
    svc.ask("Q2");
    await tick();
    const id2 = ipc.starts[1].request.requestId as string;
    expect(ipc.starts[1].request.history).toEqual([
      { role: "user", text: "Q1" },
      { role: "assistant", text: "R1" },
    ]);
    svc.stop(); // annulée : exclue de l'historique
    svc.ask("Q3");
    await tick();
    expect(ipc.starts[2].request.history).toEqual([
      { role: "user", text: "Q1" },
      { role: "assistant", text: "R1" },
    ]);
    expect(ipc.cancels).toContain(id2);
  });

  it("explain : ouvre le panneau, sélection envoyée", async () => {
    expect(svc.explain({ pageId: PAGE, noteText: "abc def", selection: "def", before: "abc ", after: "" })).toBeNull();
    expect(svc.open).toBe(true);
    await tick();
    expect(ipc.starts[0].request).toMatchObject({ action: "explain", selection: "def", before: "abc ", scope: "note" });
    expect(svc.messages[0].text).toBe("Expliquer : « def »");
  });
});

describe("filtrage des événements", () => {
  it("autre requête, autre espace, requête inconnue : ignorés", async () => {
    svc.registerEditor("g1", PAGE, editor().api);
    svc.ask("Q");
    await tick();
    const id = ipc.starts[0].request.requestId as string;
    emit("inconnue", { type: "delta", text: "X" });
    emit(id, { type: "delta", text: "Y" }, W2);
    emit(id, { type: "done" }, W2);
    runFrames();
    expect(svc.messages[1].text).toBe("");
    expect(svc.busy).toBe(true);
    emit(id, { type: "delta", text: "ok" });
    emit(id, { type: "done" });
    expect(svc.messages[1].text).toBe("ok");
  });

  it("bascule d'espace : tout est annulé, conversations séparées par espace", async () => {
    svc.registerEditor("g1", PAGE, editor().api);
    svc.ask("Q");
    await tick();
    const id = ipc.starts[0].request.requestId as string;
    svc.setWorkspace(W2);
    expect(ipc.cancels).toEqual([id]);
    expect(svc.inflightCount).toBe(0);
    expect(svc.messages).toEqual([]);
    // Événements tardifs de l'ancienne demande : ignorés.
    emit(id, { type: "delta", text: "tard" }, W);
    svc.setWorkspace(W);
    expect(svc.messages.map((m) => m.state)).toEqual(["done", "cancelled"]);
    expect(svc.messages[1].text).toBe("");
  });

  it("init n'écoute qu'une fois", async () => {
    await svc.init();
    await svc.init();
    expect(ipc.listens).toBe(1);
    expect(ipc.listeners).toHaveLength(1);
  });
});

describe("annulation", () => {
  it("Stop : effet local immédiat, ai_cancel, événements suivants ignorés", async () => {
    svc.registerEditor("g1", PAGE, editor().api);
    svc.ask("Q");
    await tick();
    const id = ipc.starts[0].request.requestId as string;
    emit(id, { type: "delta", text: "avant" });
    svc.stop();
    expect(ipc.cancels).toEqual([id]);
    expect(svc.phase).toBe("idle");
    expect(svc.busy).toBe(false);
    expect(svc.messages[1]).toMatchObject({ state: "cancelled", text: "avant", error: null });
    emit(id, { type: "delta", text: "après" });
    emit(id, { type: "error", error: { code: "cancelled", message: "Demande annulée." } });
    runFrames();
    expect(svc.messages[1].text).toBe("avant");
  });

  it("fermer le panneau annule la demande du panneau", async () => {
    svc.registerEditor("g1", PAGE, editor().api);
    svc.openPanel();
    svc.ask("Q");
    await tick();
    svc.closePanel();
    expect(svc.open).toBe(false);
    expect(ipc.cancels).toHaveLength(1);
  });

  it("annulée pendant ai_start : ai_cancel renvoyé une fois la demande enregistrée", async () => {
    ipc.hold = { resolve: () => {} };
    const onError = vi.fn();
    const run = svc.run({ action: "rewrite", pageId: PAGE, noteText: "a b", selection: "b" }, { onError });
    await tick();
    run.cancel();
    expect(onError).toHaveBeenCalledWith({ code: "cancelled", message: "Demande annulée." }, "");
    expect(ipc.cancels).toEqual([run.requestId]);
    ipc.hold.resolve();
    await tick();
    await tick();
    expect(ipc.cancels).toEqual([run.requestId, run.requestId]);
  });

  it("nouvelle question pendant une génération : la précédente est annulée", async () => {
    svc.registerEditor("g1", PAGE, editor().api);
    svc.ask("Q1");
    await tick();
    const id1 = ipc.starts[0].request.requestId as string;
    svc.ask("Q2");
    expect(ipc.cancels).toEqual([id1]);
    expect(svc.messages.map((m) => m.state)).toEqual(["done", "cancelled", "done", "streaming"]);
  });
});

describe("demandes en ligne (pilule, slash)", () => {
  it("rappels : phase, deltas regroupés par image, fin", async () => {
    const phases: string[] = [];
    const deltas: [string, string][] = [];
    const onDone = vi.fn();
    const run = svc.run(
      { action: "translate", pageId: PAGE, noteText: "Bonjour", selection: "Bonjour", targetLang: "de" },
      { onPhase: (p) => phases.push(p), onDelta: (c, f) => deltas.push([c, f]), onDone },
    );
    await tick();
    expect(ipc.starts[0].request).toMatchObject({ action: "translate", targetLang: "de", scope: "note", history: [], requestId: run.requestId });
    expect(lastLanguage()).toBe("de");
    emit(run.requestId, { type: "status", phase: "thinking" });
    emit(run.requestId, { type: "delta", text: "Gu" });
    emit(run.requestId, { type: "delta", text: "ten" });
    emit(run.requestId, { type: "delta", text: " Tag" });
    expect(frames).toHaveLength(1); // une seule image demandée
    runFrames();
    expect(deltas).toEqual([["Guten Tag", "Guten Tag"]]);
    emit(run.requestId, { type: "done" });
    expect(onDone).toHaveBeenCalledWith("Guten Tag");
    expect(phases).toEqual(["listen", "write", "done"]);
    // Une demande en ligne ne touche pas l'état du panneau.
    expect(svc.phase).toBe("idle");
    expect(svc.messages).toEqual([]);
  });

  it("refus de ai_start (CLI absent) ⇒ onError + état CLI « missing »", async () => {
    const error = { code: "cliMissing" as const, message: "Claude Code est introuvable." };
    ipc.startRes = { status: "ok", data: { status: "refused", error } satisfies AiStart };
    const onError = vi.fn();
    svc.run({ action: "rewrite", pageId: PAGE, noteText: "a", selection: "a" }, { onError });
    await tick();
    await tick();
    expect(onError).toHaveBeenCalledWith(error, "");
    expect(svc.cli).toBe("missing");
    expect(svc.cliMessage).toBe("Claude Code est introuvable.");
    expect(svc.inflightCount).toBe(0);
  });

  it("erreur de commande ai_start ⇒ onError « failed »", async () => {
    ipc.startRes = { status: "error", error: { kind: "notFound", message: "page" } };
    const onError = vi.fn();
    svc.run({ action: "rewrite", pageId: PAGE, noteText: "a", selection: "a" }, { onError });
    await tick();
    await tick();
    expect(onError.mock.calls[0][0].code).toBe("failed");
  });

  it("non connecté ⇒ état notLoggedIn, effacé par un succès", async () => {
    const r1 = svc.run({ action: "rewrite", pageId: PAGE, noteText: "a", selection: "a" });
    await tick();
    emit(r1.requestId, { type: "error", error: { code: "notLoggedIn", message: "Non connecté." } });
    expect(svc.cli).toBe("notLoggedIn");
    expect(svc.cliMessage).toBe("Non connecté.");
    const r2 = svc.run({ action: "rewrite", pageId: PAGE, noteText: "a", selection: "a" });
    await tick();
    emit(r2.requestId, { type: "done" });
    expect(svc.cli).toBe("ok");
  });
});

describe("statut, quota, consentement", () => {
  it("ai_status : CLI absent / disponible", async () => {
    const base: AiStatus = { enabled: true, available: false, cliFound: false, version: null, versionOk: false, loggedIn: null, problem: { code: "cliMissing", message: "Introuvable." }, models: { panel: "sonnet", inline: "haiku" } };
    ipc.status = base;
    await svc.refreshStatus();
    expect(svc.cli).toBe("missing");
    expect(svc.cliMessage).toBe("Introuvable.");
    ipc.status = { ...base, available: true, cliFound: true, version: "2.1.339", versionOk: true, problem: null };
    await svc.refreshStatus();
    expect(svc.cli).toBe("ok");
    expect(svc.cliMessage).toBeNull();
    expect(svc.status?.version).toBe("2.1.339");
  });

  it("alerte de quota ≥ 90 %, effaçable ; rateLimited ⇒ limite atteinte", async () => {
    const r = svc.run({ action: "rewrite", pageId: PAGE, noteText: "a", selection: "a" });
    await tick();
    emit(r.requestId, { type: "quota", quota: { window: "fiveHour", utilization: 0.92, resetsAt: null, blocked: false } });
    expect(svc.quotaMessage).toBe("Vous avez utilisé 92 % de votre limite d'utilisation sur 5 heures.");
    svc.dismissQuota();
    expect(svc.quotaMessage).toBeNull();
    emit(r.requestId, { type: "error", error: { code: "rateLimited", message: "Limite." } });
    expect(svc.quotaMessage).toBe("Limite d'utilisation de votre abonnement Claude atteinte.");
    expect(quotaText({ window: "sevenDay", utilization: 0.5, resetsAt: null, blocked: false })).toBeNull();
  });

  it("sans consentement : refus local, demande affichée ; accepter débloque", async () => {
    const consent = memoryConsent(false);
    const s = new AiService({ schedule: (fn) => frames.push(fn), consent });
    await s.init();
    s.setWorkspace(W);
    s.registerEditor("g1", PAGE, editor().api);
    expect(s.consented).toBe(false);
    expect(s.ask("Q")?.code).toBe("consentRequired");
    expect(s.consentPending).toBe(true);
    const onError = vi.fn();
    s.run({ action: "rewrite", pageId: PAGE, noteText: "a", selection: "a" }, { onError });
    await tick();
    expect(onError.mock.calls[0][0].code).toBe("consentRequired");
    expect(ipc.starts).toHaveLength(0);

    const p = s.ensureConsent();
    s.acceptConsent();
    await expect(p).resolves.toBe(true);
    expect(consent.v).toBe(true);
    expect(s.consentPending).toBe(false);
    expect(s.ask("Q")).toBeNull();
    await tick();
    expect(ipc.starts).toHaveLength(1);
    s.dispose();
  });

  it("refuser le consentement", async () => {
    const s = new AiService({ consent: memoryConsent(false) });
    const p = s.ensureConsent();
    s.declineConsent();
    await expect(p).resolves.toBe(false);
    expect(s.consented).toBe(false);
  });
});

describe("éditeurs et insertion au curseur", () => {
  it("dernier éditeur actif, remplacement par groupe, désinscription", () => {
    const a = editor();
    const b = editor();
    const offA = svc.registerEditor("g1", "pA", a.api);
    svc.registerEditor("g2", "pB", b.api);
    expect(svc.activeEditor()?.pageId).toBe("pB");
    svc.touchEditor("g1");
    expect(svc.insertAtCursor("X")).toBe(true);
    expect(a.inserted).toEqual(["X"]);
    // Même groupe, autre page : remplace ; l'ancienne désinscription est sans effet.
    const c = editor();
    svc.registerEditor("g1", "pC", c.api);
    offA();
    expect(svc.activeEditor()?.pageId).toBe("pC");
    expect(svc.insertAtCursor("Y")).toBe(true);
    expect(c.inserted).toEqual(["Y"]);
  });

  it("lecture seule ou aucun éditeur ⇒ false", () => {
    expect(svc.insertAtCursor("X")).toBe(false);
    const ro = { ...editor().api, isReadOnly: () => true };
    svc.registerEditor("g1", PAGE, ro);
    expect(svc.insertAtCursor("X")).toBe(false);
  });
});

describe("corrections de relecture", () => {
  it("1. un rappel qui lève ne bloque ni sa demande ni les autres", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const boom = () => {
      throw new Error("rappel");
    };
    const a = svc.run({ action: "rewrite", pageId: PAGE, noteText: "a", selection: "a" }, { onDelta: boom, onDone: boom, onPhase: boom });
    const gotB: string[] = [];
    const b = svc.run({ action: "rewrite", pageId: PAGE, noteText: "b", selection: "b" }, { onDelta: (_c, f) => gotB.push(f) });
    await tick();
    emit(a.requestId, { type: "delta", text: "A" });
    emit(b.requestId, { type: "delta", text: "B" });
    runFrames();
    expect(gotB).toEqual(["B"]);
    emit(a.requestId, { type: "done" });
    expect(svc.inflightCount).toBe(1);
    emit(b.requestId, { type: "done" });
    expect(svc.inflightCount).toBe(0);
    spy.mockRestore();
  });

  it("2. init rejoué après échec ; dispose pendant init : écouteur tardif retiré, jamais doublé", async () => {
    ipc.listeners = [];
    ipc.listenFail = 1;
    const s = new AiService({ consent: memoryConsent() });
    await expect(s.init()).rejects.toThrow("listen KO");
    await s.init();
    expect(ipc.listeners).toHaveLength(1);
    s.dispose();
    expect(ipc.listeners).toHaveLength(0);

    ipc.listenHold = { release: () => {} };
    const s2 = new AiService({ consent: memoryConsent() });
    const p = s2.init();
    s2.dispose();
    const hold = ipc.listenHold;
    ipc.listenHold = null;
    const p2 = s2.init(); // nouvel init après dispose
    hold.release();
    await p;
    await p2;
    expect(ipc.listeners).toHaveLength(1);
    s2.dispose();
    expect(ipc.listeners).toHaveLength(0);
  });

  it("3. rateLimited ⇒ « limite atteinte » malgré une alerte non bloquante ; quota gardé à la bascule", async () => {
    const r = svc.run({ action: "rewrite", pageId: PAGE, noteText: "a", selection: "a" });
    await tick();
    emit(r.requestId, { type: "quota", quota: { window: "fiveHour", utilization: 0.95, resetsAt: null, blocked: false } });
    emit(r.requestId, { type: "error", error: { code: "rateLimited", message: "Limite." } });
    expect(svc.quota?.blocked).toBe(true);
    expect(svc.quotaMessage).toBe("Limite d'utilisation de votre abonnement Claude atteinte.");
    svc.setWorkspace(W2);
    expect(svc.quotaMessage).toBe("Limite d'utilisation de votre abonnement Claude atteinte.");
  });

  it("4. historique : 6 tours comme Rust ; un tour trop long est tronqué (fin gardée)", async () => {
    svc.registerEditor("g1", PAGE, editor().api);
    const answer = async (q: string, a: string) => {
      svc.ask(q);
      await tick();
      const id = ipc.starts[ipc.starts.length - 1].request.requestId as string;
      emit(id, { type: "delta", text: a });
      emit(id, { type: "done" });
    };
    for (let k = 1; k <= 4; k++) await answer(`Q${k}`, `R${k}`);
    expect(svc.history().map((t) => t.text)).toEqual(["Q2", "R2", "Q3", "R3", "Q4", "R4"]);
    await answer("Q5", "x".repeat(15_995) + "FIN");
    const h = svc.history();
    expect(h.length).toBeGreaterThan(1);
    expect(h[h.length - 1].text.endsWith("FIN")).toBe(true);
    expect(h.reduce((n, t) => n + t.text.length, 0)).toBeLessThanOrEqual(16_000);
    expect(h[h.length - 2]).toEqual({ role: "user", text: "Q5" });
  });

  it("5. annulée pendant init : ai_start jamais appelé", async () => {
    ipc.listenHold = { release: () => {} };
    const s = new AiService({ consent: memoryConsent() });
    s.setWorkspace(W);
    const r = s.run({ action: "rewrite", pageId: PAGE, noteText: "a", selection: "a" });
    r.cancel();
    ipc.listenHold.release();
    await tick();
    await tick();
    expect(ipc.starts).toHaveLength(0);
    s.dispose();
  });

  it("6. l'éditeur actif est celui de l'espace courant", () => {
    const a = editor();
    const b = editor();
    svc.registerEditor("g1", "pA", a.api);
    svc.registerEditor("g2", "pB", b.api, W2);
    expect(svc.activeEditor()?.pageId).toBe("pA");
    expect(svc.insertAtCursor("X")).toBe(true);
    expect(a.inserted).toEqual(["X"]);
    expect(b.inserted).toEqual([]);
    svc.setWorkspace(W2);
    expect(svc.activeEditor()?.pageId).toBe("pB");
  });

  it("10. dispose résout les attentes de consentement (refus)", async () => {
    const s = new AiService({ consent: memoryConsent(false) });
    const p = s.ensureConsent();
    expect(s.consentPending).toBe(true);
    s.dispose();
    await expect(p).resolves.toBe(false);
    expect(s.consentPending).toBe(false);
  });
});

describe("réglages de l'assistant (lot 11)", () => {
  function prodService() {
    const writes: AiSettingsPatch[] = [];
    const s = new AiService({ schedule: (fn) => frames.push(fn), writeSettings: (p) => void writes.push(p) });
    return { s, writes };
  }

  it("valeurs absentes ou inconnues ⇒ défauts (activé, Sonnet / Haiku, sans accord, cette note)", () => {
    expect(prefsFromSettings(null)).toEqual(AI_PREFS_DEFAULT);
    expect(AI_PREFS_DEFAULT).toEqual({ enabled: true, panelModel: "sonnet", inlineModel: "haiku", consent: false, defaultScope: "note" });
    const odd = { aiEnabled: "oui", aiPanelModel: "gpt", aiInlineModel: "opus", aiConsent: 1, aiDefaultScope: "monde" } as never;
    expect(prefsFromSettings(odd)).toEqual({ ...AI_PREFS_DEFAULT, inlineModel: "opus" });
  });

  it("consentement lu dans les réglages (get_settings), accordé puis retiré par l'écrivain des réglages", async () => {
    ipc.settings = { theme: "system", spellcheckEnabled: true, spellcheckLanguage: "fr-FR", sidebarCollapsed: false, aiConsent: true, aiDefaultScope: "workspace" };
    const { s, writes } = prodService();
    expect(s.consented).toBe(false);
    await s.init();
    expect(s.prefsLoaded).toBe(true);
    expect(s.consented).toBe(true);
    expect(s.scope).toBe("workspace");
    s.revokeConsent();
    expect(s.consented).toBe(false);
    expect(writes).toEqual([{ aiConsent: false }]);
    const p = s.ensureConsent();
    expect(s.consentPending).toBe(true); // réglages déjà lus : demande immédiate
    s.acceptConsent();
    await expect(p).resolves.toBe(true);
    expect(s.consented).toBe(true);
    expect(writes).toEqual([{ aiConsent: false }, { aiConsent: true }]);
    // Plus rien dans le localStorage.
    expect(localStorage.getItem(LEGACY_CONSENT_KEY)).toBeNull();
    s.dispose();
  });

  it("migration : accord laissé dans le localStorage repris une fois dans les réglages", async () => {
    localStorage.setItem(LEGACY_CONSENT_KEY, "1");
    ipc.settings = { theme: "system", spellcheckEnabled: true, spellcheckLanguage: "fr-FR", sidebarCollapsed: false, aiConsent: false };
    const { s, writes } = prodService();
    await s.init();
    expect(s.consented).toBe(true);
    expect(writes).toEqual([{ aiConsent: true }]);
    expect(localStorage.getItem(LEGACY_CONSENT_KEY)).toBeNull();
    s.dispose();
  });

  it("désactivé : panneau fermé, demandes annulées et refusées `disabled`, aucune demande de consentement", async () => {
    svc.registerEditor("g", PAGE, editor().api);
    svc.openPanel();
    const onError = vi.fn();
    const r = svc.run({ action: "rewrite", pageId: PAGE, noteText: "a", selection: "a" }, { onError });
    await tick();
    expect(ipc.starts).toHaveLength(1);
    svc.applySettings({ aiEnabled: false });
    expect(svc.enabled).toBe(false);
    expect(svc.open).toBe(false);
    expect(svc.cli).toBe("disabled");
    expect(ipc.cancels).toContain(r.requestId);
    expect(onError.mock.calls[0][0].code).toBe("cancelled");

    svc.openPanel();
    expect(svc.open).toBe(false);
    expect(svc.ask("Q")?.code).toBe("disabled");
    const onError2 = vi.fn();
    svc.run({ action: "rewrite", pageId: PAGE, noteText: "a", selection: "a" }, { onError: onError2 });
    await tick();
    expect(onError2.mock.calls[0][0]).toEqual({ code: "disabled", message: "L'assistant est désactivé dans les réglages." });
    expect(ipc.starts).toHaveLength(1);
    await expect(svc.ensureConsent()).resolves.toBe(false);
    svc.requestConsent();
    expect(svc.consentPending).toBe(false);

    svc.applySettings({ aiEnabled: true });
    expect(svc.enabled).toBe(true);
    expect(svc.cli).toBe("unknown");
  });

  it("updatePrefs : appliqué aussitôt, seuls les champs `ai*` modifiés sont écrits, statut relu", async () => {
    const { s, writes } = prodService();
    ipc.status = { enabled: true, available: true, cliFound: true, version: "2.1.339", versionOk: true, loggedIn: null, problem: null, models: { panel: "opus", inline: "haiku" } };
    await s.updatePrefs({ panelModel: "opus" });
    await tick();
    expect(writes).toEqual([{ aiPanelModel: "opus" }]);
    expect(s.prefs.panelModel).toBe("opus");
    expect(s.status?.models.panel).toBe("opus");
    await s.updatePrefs({ defaultScope: "workspace" });
    expect(s.scope).toBe("workspace");
    await s.updatePrefs({ enabled: false });
    expect(s.enabled).toBe(false);
    expect(writes.at(-1)).toEqual({ aiEnabled: false });
    s.dispose();
  });
});
