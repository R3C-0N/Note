// @vitest-environment jsdom
// Onglet déplacé d'une zone à l'autre, composants réels montés (PagePane,
// CommentsPanel ; zones rendues comme EditorGroup, voir ZonesFixture.svelte),
// AppState réel, backend simulé :
// - le panneau de la page est démonté dans l'ancienne zone et remonté dans la
//   nouvelle : curseur et historique d'annulation le suivent, le texte non
//   enregistré part sur le disque ;
// - le panneau des commentaires remonté garde le texte en cours ;
// - commentaire envoyé ou annulé : il ne revient pas (sauf échec de l'envoi).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import { EditorView } from "@codemirror/view";
import { undoDepth } from "@codemirror/commands";
import type { TreeNode } from "$bindings";

// Même contournement que format-toolbar.test.ts : version « browser » de Svelte (mount).
const { browserEntry, api } = vi.hoisted(() => ({
  async browserEntry(spec: "svelte") {
    const { createRequire } = await import("node:module");
    const { readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const pkgPath = createRequire(import.meta.url).resolve("svelte/package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const entry: string = pkg.exports["." + spec.slice("svelte".length)].browser;
    return import(/* @vite-ignore */ join(dirname(pkgPath), entry).replaceAll("\\", "/"));
  },
  api: {
    saved: [] as { id: string; text: string }[],
    /** Contenu « sur le disque » (mis à jour par updateContent). */
    disk: {} as Record<string, string>,
    /** Ordre des appels getPage / updateContent. */
    calls: [] as string[],
    /** Envoi d'un nouveau fil : réglé par le test (réussite, échec, attente). */
    addThread: null as null | (() => Promise<unknown>),
  },
}));
vi.mock("svelte", () => browserEntry("svelte"));

const meta = (id: string) => ({
  id, title: id, icon: "", parentId: null, sortOrder: 0, createdAt: "", updatedAt: "2026-11-30T09:00:00Z",
  isFavorite: false, isFolder: false, relativePath: `${id}.md`,
});
const THREAD = { id: "t1", anchor: { quote: "q", prefix: "", suffix: "" }, resolved: false, messages: [{ id: "m1", author: null, body: "Premier", createdAt: "2026-11-30T09:00:00Z", editedAt: null }] };

vi.mock("../api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../api")>();
  const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
  return {
    ...real,
    commands: {
      ...real.commands,
      setSession: () => ok(null),
      markOpened: () => ok(null),
      recent: () => ok([]),
      getPage: (_w: string, id: string) => {
        api.calls.push(`get:${id}`);
        return ok({ ...meta(id), content: api.disk[id] ?? `Texte de ${id}.` });
      },
      breadcrumb: () => ok([]),
      backlinks: () => ok([]),
      listComments: () => ok([THREAD]),
      updateContent: (_w: string, id: string, text: string) => {
        api.calls.push(`save:${id}`);
        api.saved.push({ id, text });
        api.disk[id] = text;
        return ok(meta(id));
      },
      addCommentThread: () =>
        api.addThread!().then(
          () => ({ status: "ok" as const, data: THREAD }),
          () => ({ status: "error" as const, error: { kind: "internal", message: "refusé" } }),
        ),
    },
  };
});

import { app } from "../app.svelte";
import { newGroup, type Layout } from "../layout";
import { newTab } from "../tabs";
import ZonesFixture from "./ZonesFixture.svelte";
import { viewKey, viewStates } from "../viewStates";

const page = (id: string): TreeNode => ({ ...meta(id), childCount: 0, children: [], attachment: null });

function layout(groups: string[][], focused = 0): Layout {
  return { groups: groups.map((ps) => newGroup(ps.map((p) => newTab(p)), ps.length ? 0 : -1, 1 / groups.length)), focused };
}
const zoneEl = (i: number) => document.querySelector<HTMLElement>(`.zone[data-group="${app.layout.groups[i].id}"]`);
const viewIn = (zone: HTMLElement | null) => {
  const el = zone?.querySelector<HTMLElement>(".cm-editor");
  return el ? EditorView.findFromDOM(el) : null;
};
const type = (el: HTMLInputElement | HTMLTextAreaElement, text: string) => {
  el.value = text;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
};

let cmp: Record<string, unknown> | null = null;
function render() {
  const target = document.createElement("div");
  document.body.appendChild(target);
  cmp = mount(ZonesFixture, { target });
  flushSync();
}

// jsdom : ni ResizeObserver ni mise en page (PagePane, barre de format).
class NoResize {
  observe() {}
  unobserve() {}
  disconnect() {}
}
vi.stubGlobal("ResizeObserver", NoResize);

beforeEach(() => {
  document.body.innerHTML = "";
  api.saved = [];
  api.disk = {};
  api.calls = [];
  api.addThread = () => Promise.resolve();
  app.ws = { id: "W", name: "Test", icon: "", root: "C:\\tmp\\ws", missing: false, active: true };
  app.tree = ["a", "b", "x"].map(page);
  app.commentsPage = null;
  app.commentsGroup = null;
  app.commentDraft = null;
  app.focusThread = null;
  app.commentNotes.clear();
  app.dropPreview = null;
});
afterEach(() => {
  if (cmp) unmount(cmp);
  cmp = null;
  vi.restoreAllMocks();
});

describe("onglet déplacé d'une zone à l'autre (composants réels)", () => {
  it("PagePane démonté puis remonté dans l'autre zone : curseur, historique d'annulation et texte suivent ; la frappe non enregistrée part sur le disque", async () => {
    app.layout = layout([["a", "b"], ["x"]], 0);
    const tabA = app.layout.groups[0].tabs[0].id;
    render();
    await vi.waitFor(() => expect(viewIn(zoneEl(0))).not.toBeNull());
    const v1 = viewIn(zoneEl(0))!;
    expect(v1.state.doc.toString()).toBe("Texte de a.");
    v1.dispatch({ changes: { from: 6, insert: "ZZ " }, userEvent: "input.type" });
    v1.dispatch({ selection: { anchor: 9 } });
    expect(api.saved).toEqual([]); // autosave débouncé : rien d'envoyé encore

    // Glissé dans la barre de la zone de droite.
    expect(app.dropTab(tabA, { kind: "bar", groupId: app.layout.groups[1].id, index: 1 })).toBe(true);
    flushSync();
    expect(v1.dom.isConnected).toBe(false); // ancien panneau détruit
    expect(viewStates.has(viewKey(tabA, 0, "a"))).toBe(true); // état de l'onglet gardé (même id, même page)
    await vi.waitFor(() => expect(viewIn(zoneEl(1))).not.toBeNull());
    const v2 = viewIn(zoneEl(1))!;
    expect(v2).not.toBe(v1);
    expect(app.layout.groups[1].tabs[1].id).toBe(tabA);
    expect(v2.state.doc.toString()).toBe("Texte ZZ de a.");
    expect(v2.state.selection.main.head).toBe(9);
    expect(undoDepth(v2.state)).toBeGreaterThan(0);
    // Le démontage de l'ancien panneau a envoyé la frappe en attente, AVANT que
    // le nouveau panneau ne relise la page (sinon l'ancien texte serait appliqué
    // par-dessus l'état repris : curseur déplacé).
    expect(api.saved).toEqual([{ id: "a", text: "Texte ZZ de a." }]);
    expect(api.calls.lastIndexOf("get:a")).toBeGreaterThan(api.calls.indexOf("save:a"));
  });

  it("PagePane : vers la zone de GAUCHE, zone de départ gardée (nouveau panneau monté avant la destruction de l'ancien) : même résultat", async () => {
    app.layout = layout([["x"], ["a", "b"]], 1);
    const tabA = app.layout.groups[1].tabs[0].id;
    render();
    await vi.waitFor(() => expect(viewIn(zoneEl(1))).not.toBeNull());
    const v1 = viewIn(zoneEl(1))!;
    v1.dispatch({ changes: { from: 6, insert: "ZZ " }, userEvent: "input.type" });
    v1.dispatch({ selection: { anchor: 9 } });
    app.dropTab(tabA, { kind: "bar", groupId: app.layout.groups[0].id, index: 0 });
    flushSync();
    expect(app.layout.groups).toHaveLength(2);
    await vi.waitFor(() => expect(viewIn(zoneEl(0))?.state.doc.toString()).toBe("Texte ZZ de a."));
    const v2 = viewIn(zoneEl(0))!;
    expect(v2.state.selection.main.head).toBe(9);
    expect(undoDepth(v2.state)).toBeGreaterThan(0);
    expect(api.saved).toEqual([{ id: "a", text: "Texte ZZ de a." }]);
    expect(api.calls.lastIndexOf("get:a")).toBeGreaterThan(api.calls.indexOf("save:a"));
  });

  it("panneau des commentaires : texte saisi, onglet glissé vers la zone de gauche, texte retrouvé dans le panneau remonté", async () => {
    app.layout = layout([["x"], ["a"]], 1);
    app.commentsPage = "a";
    app.commentsGroup = app.layout.groups[1].id;
    app.commentDraft = { pageId: "a", anchor: THREAD.anchor } as typeof app.commentDraft;
    render();
    await vi.waitFor(() => expect(zoneEl(1)?.querySelector(".reply")).not.toBeNull());
    const panel1 = zoneEl(1)!.querySelector('[data-testid="comments-panel"]')!;
    type(zoneEl(1)!.querySelector<HTMLTextAreaElement>('[data-testid="comment-draft"]')!, "Mon commentaire");
    type(zoneEl(1)!.querySelector<HTMLInputElement>(".reply")!, "Ma réponse");

    // Seul onglet de la zone de droite, glissé au centre de la zone de gauche : la zone de droite se ferme.
    const tabA = app.layout.groups[1].tabs[0].id;
    app.dropTab(tabA, { kind: "center", groupId: app.layout.groups[0].id });
    flushSync();
    expect(app.layout.groups).toHaveLength(1);
    expect(panel1.isConnected).toBe(false);
    const z = zoneEl(0)!;
    await vi.waitFor(() => expect(z.querySelector(".reply")).not.toBeNull());
    expect(z.querySelector('[data-testid="comments-panel"]')).not.toBe(panel1);
    expect(z.querySelector<HTMLTextAreaElement>('[data-testid="comment-draft"]')!.value).toBe("Mon commentaire");
    expect(z.querySelector<HTMLInputElement>(".reply")!.value).toBe("Ma réponse");
  });

  it("panneau des commentaires : zone de droite gardée (autre onglet) ⇒ le panneau de gauche se monte avant que celui de droite ne soit détruit ; texte retrouvé", async () => {
    app.layout = layout([["x"], ["a", "b"]], 1);
    app.commentsPage = "a";
    app.commentsGroup = app.layout.groups[1].id;
    render();
    await vi.waitFor(() => expect(zoneEl(1)?.querySelector(".reply")).not.toBeNull());
    type(zoneEl(1)!.querySelector<HTMLInputElement>(".reply")!, "Réponse en cours");
    const tabA = app.layout.groups[1].tabs[0].id;
    app.dropTab(tabA, { kind: "bar", groupId: app.layout.groups[0].id, index: 0 });
    flushSync();
    expect(app.layout.groups).toHaveLength(2);
    expect(zoneEl(1)!.querySelector('[data-testid="comments-panel"]')).toBeNull();
    await vi.waitFor(() => expect(zoneEl(0)!.querySelector(".reply")).not.toBeNull());
    expect(zoneEl(0)!.querySelector<HTMLInputElement>(".reply")!.value).toBe("Réponse en cours");
  });

  it("commentaire envoyé : retiré du registre dès l'envoi, rendu si l'envoi échoue ; réussi : ne revient pas", async () => {
    app.layout = layout([["a"]], 0);
    app.commentsPage = "a";
    app.commentDraft = { pageId: "a", anchor: THREAD.anchor } as typeof app.commentDraft;
    render();
    const z = () => zoneEl(0)!;
    await vi.waitFor(() => expect(z().querySelector('[data-testid="comment-draft"]')).not.toBeNull());
    type(z().querySelector<HTMLTextAreaElement>('[data-testid="comment-draft"]')!, "Envoi raté");
    expect(app.commentNotes.get("a")?.draftBody).toBe("Envoi raté");

    let fail!: () => void;
    api.addThread = () => new Promise((_, rej) => (fail = () => rej(new Error("refusé"))));
    const send = () => [...z().querySelectorAll<HTMLButtonElement>(".thread.new button")].find((b) => b.textContent === "Commenter")!.click();
    send();
    flushSync();
    expect(app.commentNotes.has("a")).toBe(false); // avant la réponse du backend
    expect(z().querySelector<HTMLTextAreaElement>('[data-testid="comment-draft"]')!.value).toBe("");
    fail();
    await vi.waitFor(() => expect(z().querySelector<HTMLTextAreaElement>('[data-testid="comment-draft"]')!.value).toBe("Envoi raté"));
    expect(app.commentNotes.get("a")?.draftBody).toBe("Envoi raté");

    api.addThread = () => Promise.resolve();
    send();
    await vi.waitFor(() => expect(app.commentDraft).toBeNull());
    flushSync();
    expect(app.commentNotes.has("a")).toBe(false);
    // Nouveau fil commencé ensuite : vide.
    app.commentDraft = { pageId: "a", anchor: THREAD.anchor } as typeof app.commentDraft;
    flushSync();
    expect(z().querySelector<HTMLTextAreaElement>('[data-testid="comment-draft"]')!.value).toBe("");
  });

  it("commentaire annulé (« Annuler », croix du panneau) : son texte est oublié", async () => {
    app.layout = layout([["a"]], 0);
    app.commentsPage = "a";
    app.commentDraft = { pageId: "a", anchor: THREAD.anchor } as typeof app.commentDraft;
    render();
    const z = () => zoneEl(0)!;
    await vi.waitFor(() => expect(z().querySelector('[data-testid="comment-draft"]')).not.toBeNull());
    type(z().querySelector<HTMLTextAreaElement>('[data-testid="comment-draft"]')!, "Abandonné");
    [...z().querySelectorAll<HTMLButtonElement>(".thread.new button")].find((b) => b.textContent === "Annuler")!.click();
    flushSync();
    expect(app.commentDraft).toBeNull();
    expect(app.commentNotes.has("a")).toBe(false);
    app.commentDraft = { pageId: "a", anchor: THREAD.anchor } as typeof app.commentDraft;
    flushSync();
    expect(z().querySelector<HTMLTextAreaElement>('[data-testid="comment-draft"]')!.value).toBe("");

    // Croix : le panneau se ferme, le texte en cours du nouveau fil est oublié.
    type(z().querySelector<HTMLTextAreaElement>('[data-testid="comment-draft"]')!, "Encore abandonné");
    z().querySelector<HTMLButtonElement>('[aria-label="Fermer les commentaires"]')!.click();
    flushSync();
    expect(z().querySelector('[data-testid="comments-panel"]')).toBeNull();
    expect(app.commentNotes.has("a")).toBe(false);
  });
});
