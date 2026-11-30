// AppState et pièces jointes : renommage (nouvel id), déplacement, suppression,
// garde « pas une page ». Commandes du backend simulées (aucune app, aucun IPC).
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TreeNode } from "$bindings";

const calls = vi.hoisted(() => ({
  renameAttachment: [] as unknown[][],
  deleteAttachment: [] as unknown[][],
  deletePage: [] as unknown[][],
  movePage: [] as unknown[][],
  toggleFavorite: [] as unknown[][],
  markOpened: [] as unknown[][],
  preview: { pages: [] as string[], attachments: [] as string[], otherFiles: 0 },
  fail: null as null | { kind: string; message: string },
}));

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
  const res = <T>(data: T) => (calls.fail ? Promise.resolve({ status: "error" as const, error: calls.fail }) : ok(data));
  return {
    ...real,
    commands: {
      ...real.commands,
      getTree: () => ok([]),
      listFavorites: () => ok([]),
      recent: () => ok([]),
      setSession: () => ok(null),
      markOpened: (...a: unknown[]) => (calls.markOpened.push(a), ok(null)),
      toggleFavorite: (...a: unknown[]) => (calls.toggleFavorite.push(a), ok(true)),
      renameAttachment: (...a: unknown[]) => (calls.renameAttachment.push(a), res({ id: `new-${a[1]}`, name: a[2] })),
      deleteAttachment: (...a: unknown[]) => (calls.deleteAttachment.push(a), res(null)),
      deletePreview: () => ok(calls.preview),
      deletePage: (...a: unknown[]) => (calls.deletePage.push(a), ok(calls.preview.pages)),
      movePage: (...a: unknown[]) => (calls.movePage.push(a), res({ id: `moved-${a[1]}` })),
    },
  };
});

const node = (id: string, parentId: string | null, children: TreeNode[] = [], attachment = false): TreeNode => ({
  id, title: attachment ? `${id}.pdf` : id, icon: "", parentId, sortOrder: 0, createdAt: "", updatedAt: "",
  isFavorite: false, isFolder: children.length > 0, relativePath: id, childCount: children.length, children,
  attachment: attachment ? { canOpen: true, isImage: false } : null,
});

async function fresh() {
  const { app } = await import("../app.svelte");
  app.ws = { id: "W", name: "Test", icon: "", root: "C:\\tmp\\ws", missing: false, active: true };
  app.tree = [node("P", null), node("F", null, [node("F1", "F"), node("doc", "F", [], true)]), node("att", null, [], true)];
  app.expanded = [];
  app.toasts = [];
  app.confirmReq = null;
  app.promptReq = null;
  app.dropping = false;
  for (const k of ["renameAttachment", "deleteAttachment", "deletePage", "movePage", "toggleFavorite", "markOpened"] as const) calls[k] = [];
  calls.preview = { pages: [], attachments: [], otherFiles: 0 };
  calls.fail = null;
  return app;
}

/** Attend qu'une demande (prompt / confirmation) soit affichée. */
async function until<T>(get: () => T | null | undefined): Promise<T> {
  for (let i = 0; i < 50; i++) {
    const v = get();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 0));
  }
  throw new Error("demande jamais affichée");
}

describe("pièces jointes dans AppState", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("pas une page : ni onglet, ni panneau, ni épingle", async () => {
    const app = await fresh();
    expect(app.isAttachment("att")).toBe(true);
    expect(app.isAttachment("P")).toBe(false);
    app.openPage("att");
    app.openPane(0, "att");
    await app.toggleFavorite("att");
    expect(app.focusedGroup.tabs.length).toBe(0);
    expect(calls.markOpened).toEqual([]);
    expect(calls.toggleFavorite).toEqual([]);
  });

  it("renameAttachment ⇒ commande avec le nom complet, renvoie la pièce jointe sous son nouvel id", async () => {
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockResolvedValue(true);
    const meta = await app.renameAttachment("att", " rapport.txt ");
    expect(calls.renameAttachment).toEqual([["W", "att", "rapport.txt"]]);
    expect(meta?.id).toBe("new-att");
  });

  it("renameAttachment : texte non enregistré ⇒ annulé avec avertissement", async () => {
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockResolvedValue(false);
    expect(await app.renameAttachment("att", "b.pdf")).toBeNull();
    expect(calls.renameAttachment).toEqual([]);
    expect(app.toasts.some((t) => t.kind === "warn" && t.text.startsWith("Renommage annulé"))).toBe(true);
  });

  it("renameAttachment : invalidInput ⇒ toast « Valeur invalide »", async () => {
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockResolvedValue(true);
    calls.fail = { kind: "invalidInput", message: "nom réservé" };
    expect(await app.renameAttachment("att", "x.md")).toBeNull();
    expect(app.toasts.filter((t) => t.kind === "error").map((t) => t.text)).toEqual(["Valeur invalide : nom réservé"]);
  });

  it("renameAttachmentPrompt : présélection sans l'extension, même extension ⇒ pas d'avertissement", async () => {
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockResolvedValue(true);
    const done = app.renameAttachmentPrompt("att");
    const p = await until(() => app.promptReq);
    expect(p.value).toBe("att.pdf");
    expect(p.selectEnd).toBe(3);
    p.resolve("rapport.PDF");
    await done;
    expect(app.confirmReq).toBeNull();
    expect(calls.renameAttachment).toEqual([["W", "att", "rapport.PDF"]]);
  });

  it("renameAttachmentPrompt : extension changée ⇒ avertissement ; refus ⇒ retour au champ, accord ⇒ renommé", async () => {
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockResolvedValue(true);
    const done = app.renameAttachmentPrompt("att");
    (await until(() => app.promptReq)).resolve("att.txt");
    const c1 = await until(() => app.confirmReq);
    expect(c1.title).toBe("Changer l'extension ?");
    expect(c1.message).toContain("« .pdf » par « .txt »");
    c1.resolve(false);
    const p2 = await until(() => app.promptReq);
    expect(p2.value).toBe("att.txt");
    expect(calls.renameAttachment).toEqual([]);
    p2.resolve("att");
    const c2 = await until(() => app.confirmReq);
    expect(c2.message).toContain("retirer l'extension « .pdf »");
    c2.resolve(true);
    await done;
    expect(calls.renameAttachment).toEqual([["W", "att", "att"]]);
  });

  it.each([
    ["att.md", /extension « \.md »/],
    ["_INDEX.MD", /extension « \.md »/],
    ["att.Md. ", /extension « \.md »/],
    [". .", /ne peut pas être vide/],
  ])("renameAttachmentPrompt : « %s » refusé avant l'avertissement d'extension ⇒ message, retour au champ", async (bad, msg) => {
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockResolvedValue(true);
    const done = app.renameAttachmentPrompt("att");
    (await until(() => app.promptReq)).resolve(bad);
    const p2 = await until(() => app.promptReq);
    expect(app.confirmReq).toBeNull();
    expect(calls.renameAttachment).toEqual([]);
    expect(app.toasts.filter((t) => t.kind === "error").map((t) => t.text)).toEqual([expect.stringMatching(msg)]);
    expect(p2.value).toBe(bad.trim());
    p2.resolve(null);
    await done;
    expect(calls.renameAttachment).toEqual([]);
  });

  it("renameAttachmentPrompt : « att2.pdf. » ⇒ même extension, pas d'avertissement", async () => {
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockResolvedValue(true);
    const done = app.renameAttachmentPrompt("att");
    (await until(() => app.promptReq)).resolve("att2.pdf.");
    await done;
    expect(app.confirmReq).toBeNull();
    expect(calls.renameAttachment).toEqual([["W", "att", "att2.pdf."]]);
  });

  it("removeAttachment : confirmation simple puis deleteAttachment ; remove() d'une pièce jointe y mène", async () => {
    const app = await fresh();
    const done = app.remove("att");
    const c = await until(() => app.confirmReq);
    expect(c.title).toBe("Supprimer « att.pdf » ?");
    expect(c.danger).toBe(true);
    expect(c.details).toBeUndefined();
    c.resolve(true);
    await done;
    expect(calls.deleteAttachment).toEqual([["W", "att"]]);
    expect(calls.deletePage).toEqual([]);
  });

  it("removeAttachment : refus ⇒ rien n'est supprimé", async () => {
    const app = await fresh();
    const done = app.removeAttachment("att");
    (await until(() => app.confirmReq)).resolve(false);
    await done;
    expect(calls.deleteAttachment).toEqual([]);
  });

  it("supprimer un dossier : pièces jointes comptées d'après deletePreview.attachments (pas l'arbre local)", async () => {
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockResolvedValue(true);
    // « x » : pièce jointe inconnue de l'arbre local (pas encore relu) ; le backend fait foi.
    calls.preview = { pages: ["F", "F1", "doc", "x"], attachments: ["doc", "x"], otherFiles: 0 };
    const done = app.remove("F");
    const c = await until(() => app.confirmReq);
    expect(c.details).toEqual(["2 pages et 2 pièces jointes (le dossier et son contenu)"]);
    expect(c.message).toBe("La suppression est définitive.");
    c.resolve(false);
    await done;
  });

  it("« Déplacer vers » une pièce jointe : movePage, dossier cible déplié", async () => {
    const app = await fresh();
    vi.spyOn(app, "flushAll").mockResolvedValue(true);
    expect(await app.move("att", "F")).toBe(true);
    expect(calls.movePage).toEqual([["W", "att", "F", 2]]);
    expect(app.expanded).toEqual(["F"]);
  });
});
