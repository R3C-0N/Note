// Lot 5b (décision 29) : clic sur une pièce jointe (arbre ou lien) ⇒ ouverture
// système si `canOpen`, sinon Explorateur ; repli sur l'Explorateur si
// l'ouverture est refusée (`invalidInput`) ; menu « Ouvrir » / « Afficher dans
// l'Explorateur ». Commandes du backend simulées (aucune app, aucun IPC).
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TreeNode } from "$bindings";
import { attachmentMenu } from "../attachmentMenu";
import { linkedFileName } from "../linkTarget";
import { emptyLayout } from "../layout";

type Err = { kind: string; message: string };

const calls = vi.hoisted(() => ({
  openAttachment: [] as unknown[][],
  revealAttachment: [] as unknown[][],
  createPage: [] as unknown[][],
  markOpened: [] as unknown[][],
  getTree: 0,
  openFail: null as null | Err,
  revealFail: null as null | Err,
  resolved: null as string | null,
  onGetTree: null as null | (() => void),
}));

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
  const ko = (error: Err) => Promise.resolve({ status: "error" as const, error });
  return {
    ...real,
    commands: {
      ...real.commands,
      getTree: () => (calls.getTree++, calls.onGetTree?.(), ok([])),
      listFavorites: () => ok([]),
      recent: () => ok([]),
      setSession: () => ok(null),
      markOpened: (...a: unknown[]) => (calls.markOpened.push(a), ok(null)),
      resolveLink: () => ok(calls.resolved),
      createPage: (...a: unknown[]) => (calls.createPage.push(a), ok({ id: "new" })),
      openAttachment: (...a: unknown[]) => (calls.openAttachment.push(a), calls.openFail ? ko(calls.openFail) : ok(null)),
      revealAttachment: (...a: unknown[]) => (calls.revealAttachment.push(a), calls.revealFail ? ko(calls.revealFail) : ok(null)),
    },
  };
});

const node = (id: string, title: string, attachment: TreeNode["attachment"] = null): TreeNode => ({
  id, title, icon: "", parentId: null, sortOrder: 0, createdAt: "", updatedAt: "",
  isFavorite: false, isFolder: false, relativePath: title, childCount: 0, children: [], attachment,
});

async function fresh() {
  const { app } = await import("../app.svelte");
  app.ws = { id: "W", name: "Test", icon: "", root: "C:\\tmp\\ws", missing: false, active: true };
  app.tree = [
    node("P", "P"),
    node("Q", "Q"),
    node("pdf", "rapport.pdf", { canOpen: true, isImage: false }),
    node("zip", "archive.zip", { canOpen: false, isImage: false }),
  ];
  app.layout = emptyLayout();
  app.toasts = [];
  app.confirmReq = null;
  for (const k of ["openAttachment", "revealAttachment", "createPage", "markOpened"] as const) calls[k] = [];
  calls.getTree = 0;
  calls.openFail = null;
  calls.revealFail = null;
  calls.resolved = null;
  calls.onGetTree = null;
  return app;
}

const errors = (app: { toasts: { kind: string; text: string }[] }) => app.toasts.filter((t) => t.kind === "error").map((t) => t.text);

async function until<T>(get: () => T | null | undefined): Promise<T> {
  for (let i = 0; i < 50; i++) {
    const v = get();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 0));
  }
  throw new Error("demande jamais affichée");
}

describe("activateAttachment (clic dans l'arbre)", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("ouvrable ⇒ openAttachment, pas d'Explorateur", async () => {
    const app = await fresh();
    await app.activateAttachment("pdf");
    expect(calls.openAttachment).toEqual([["W", "pdf"]]);
    expect(calls.revealAttachment).toEqual([]);
  });

  it("non ouvrable ⇒ revealAttachment directement", async () => {
    const app = await fresh();
    await app.activateAttachment("zip");
    expect(calls.openAttachment).toEqual([]);
    expect(calls.revealAttachment).toEqual([["W", "zip"]]);
  });

  it("ouverture refusée (invalidInput) ⇒ repli sur l'Explorateur, sans toast", async () => {
    const app = await fresh();
    calls.openFail = { kind: "invalidInput", message: "extension non autorisée" };
    await app.activateAttachment("pdf");
    expect(calls.openAttachment).toEqual([["W", "pdf"]]);
    expect(calls.revealAttachment).toEqual([["W", "pdf"]]);
    expect(errors(app)).toEqual([]);
  });

  it("échec système (io) ⇒ toast, pas de repli", async () => {
    const app = await fresh();
    calls.openFail = { kind: "io", message: "aucune application associée" };
    await app.activateAttachment("pdf");
    expect(calls.revealAttachment).toEqual([]);
    expect(errors(app)).toEqual(["Impossible d'ouvrir « rapport.pdf » : aucune application associée"]);
  });

  it("fichier disparu (notFound) ⇒ toast « Fichier introuvable » et arbre relu", async () => {
    const app = await fresh();
    calls.revealFail = { kind: "notFound", message: "x" };
    await app.activateAttachment("zip");
    expect(errors(app)).toEqual(["Fichier introuvable : archive.zip"]);
    expect(calls.getTree).toBe(1);
  });

  it("deux activations rapprochées (double-clic) ⇒ une seule ouverture", async () => {
    const app = await fresh();
    await Promise.all([app.activateAttachment("pdf"), app.activateAttachment("pdf")]);
    expect(calls.openAttachment).toEqual([["W", "pdf"]]);
    await app.activateAttachment("pdf"); // verrou levé après la réponse
    expect(calls.openAttachment.length).toBe(2);
  });

  it("bascule de workspace (workspaceChanged) ⇒ silencieux", async () => {
    const app = await fresh();
    calls.openFail = { kind: "workspaceChanged", message: "" };
    await app.activateAttachment("pdf");
    expect(app.toasts).toEqual([]);
  });
});

describe("followLink vers une pièce jointe", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("lien résolu vers une pièce jointe ⇒ activation, ni onglet ni panneau", async () => {
    const app = await fresh();
    calls.resolved = "pdf";
    await app.followLink("P", 0, "rapport.pdf", false);
    await app.followLink("P", 0, "rapport.pdf", true);
    expect(calls.openAttachment).toEqual([["W", "pdf"], ["W", "pdf"]]);
    expect(app.focusedGroup.tabs.length).toBe(0);
    expect(calls.markOpened).toEqual([]);
  });

  it("workspace changé pendant la relecture de l'arbre ⇒ rien n'est ouvert", async () => {
    const app = await fresh();
    calls.resolved = "inconnu";
    calls.onGetTree = () => {
      app.ws = { id: "W2", name: "Autre", icon: "", root: "C:\tmp\ws2", missing: false, active: true };
    };
    await app.followLink("P", 0, "nouveau.pdf", false);
    expect(calls.getTree).toBe(1);
    expect(calls.openAttachment).toEqual([]);
    expect(calls.revealAttachment).toEqual([]);
    expect(app.focusedGroup.tabs.length).toBe(0);
  });

  it("pièce jointe non ouvrable ⇒ Explorateur", async () => {
    const app = await fresh();
    calls.resolved = "zip";
    await app.followLink("P", 0, "archive.zip", false);
    expect(calls.revealAttachment).toEqual([["W", "zip"]]);
  });

  it("lien vers une page ⇒ toujours un panneau", async () => {
    const app = await fresh();
    calls.resolved = "Q";
    await app.followLink("P", 0, "Q.md", true);
    expect(app.focusedGroup.tabs.length).toBe(1);
    expect(calls.openAttachment).toEqual([]);
  });

  it("fichier absent (non .md) ⇒ toast « Fichier introuvable », pas de proposition de création", async () => {
    const app = await fresh();
    await app.followLink("P", 0, "docs/Rapport%20final.pdf", false);
    expect(errors(app)).toEqual(["Fichier introuvable : Rapport final.pdf"]);
    expect(app.confirmReq).toBeNull();
    expect(calls.createPage).toEqual([]);
    expect(calls.openAttachment).toEqual([]);
  });

  it.each(["<Dr. Martin>", "Budget v1.2"])("titre à point « %s » ⇒ proposition de création, pas « Fichier introuvable »", async (raw) => {
    const app = await fresh();
    const done = app.followLink("P", 0, raw, false);
    const c = await until(() => app.confirmReq);
    expect(c.title).toBe("Lien vers une page inexistante");
    c.resolve(false);
    await done;
    expect(errors(app)).toEqual([]);
  });

  it.each(["Absente.md", "[[Absente]]"])("page absente « %s » ⇒ proposition de création conservée", async (raw) => {
    const app = await fresh();
    const done = app.followLink("P", 0, raw, false);
    const c = await until(() => app.confirmReq);
    expect(c.title).toBe("Lien vers une page inexistante");
    expect(c.message).toContain("« Absente »");
    c.resolve(false);
    await done;
    expect(errors(app)).toEqual([]);
  });
});

describe("menu d'une pièce jointe", () => {
  const actions = { open: () => {}, reveal: () => {}, rename: () => {}, remove: () => {}, moveTargets: [] };
  const labels = (canOpen: boolean) => attachmentMenu({ canOpen, isImage: false }, actions).filter((i) => !i.separator).map((i) => i.label);

  it("ouvrable ⇒ « Ouvrir » puis « Afficher dans l'Explorateur » en tête", () => {
    expect(labels(true)).toEqual(["Ouvrir", "Afficher dans l'Explorateur", "Renommer…", "Déplacer vers", "Supprimer…"]);
  });

  it("non ouvrable ⇒ pas d'« Ouvrir »", () => {
    expect(labels(false)).toEqual(["Afficher dans l'Explorateur", "Renommer…", "Déplacer vers", "Supprimer…"]);
  });
});

describe("linkedFileName", () => {
  it.each([
    ["a.pdf", "a.pdf"],
    ["docs/Rapport%20final.PDF#page=2", "Rapport final.PDF"],
    ["<img dir/photo 1.png>", "photo 1.png"],
    ["..\\x.zip?v=1", "x.zip"],
    ["Page.md", null],
    ["Page.MD#titre", null],
    ["Page", null],
    ["[[a.pdf]]", null],
    ["bad%E0.txt", "bad%E0.txt"],
    ["<Dr. Martin>", null],
    ["Budget v1.2", null],
    ["Dr. Martin", null],
    ["archive.tar.gz", "archive.tar.gz"],
    ["a.docx", "a.docx"],
  ])("%s ⇒ %s", (raw, out) => {
    expect(linkedFileName(raw)).toBe(out);
  });
});
