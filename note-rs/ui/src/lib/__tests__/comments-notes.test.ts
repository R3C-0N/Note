// @vitest-environment jsdom
// Panneau des commentaires remonté (changement de zone ou de page) : le texte
// en cours (nouveau commentaire, réponse, modification) n'est pas perdu.
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";

// Même contournement que format-toolbar.test.ts : version « browser » de Svelte (mount).
const { browserEntry, fake } = vi.hoisted(() => {
  const notes = new Map<string, unknown>();
  return {
    async browserEntry(spec: "svelte") {
      const { createRequire } = await import("node:module");
      const { readFileSync } = await import("node:fs");
      const { dirname, join } = await import("node:path");
      const pkgPath = createRequire(import.meta.url).resolve("svelte/package.json");
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      const entry: string = pkg.exports["." + spec.slice("svelte".length)].browser;
      return import(/* @vite-ignore */ join(dirname(pkgPath), entry).replaceAll("\\", "/"));
    },
    fake: {
      W: "W",
      notes,
      commentDraft: { pageId: "a", anchor: { quote: "citation", prefix: "", suffix: "" } } as unknown,
      focusThread: null,
      meta: (id: string) => ({ id, title: id }),
      handle: () => {},
      bumpComments: () => {},
      // Copie simplifiée du registre de l'app (testé dans app-tab-drop.test.ts).
      keepCommentNotes: (W: string, pageId: string, n: unknown) => (W === "W" ? notes.set(pageId, JSON.parse(JSON.stringify(n))) : undefined),
      commentNotesOf: (pageId: string) => (notes.has(pageId) ? JSON.parse(JSON.stringify(notes.get(pageId))) : { draftBody: "", replies: {}, editing: null }),
    },
  };
});
vi.mock("svelte", () => browserEntry("svelte"));
vi.mock("../app.svelte", () => ({ app: fake }));
vi.mock("../api", () => ({
  call: (p: Promise<unknown>) => p,
  commands: {
    listComments: () =>
      Promise.resolve([
        {
          id: "t1",
          anchor: { quote: "q", prefix: "", suffix: "" },
          resolved: false,
          messages: [{ id: "m1", author: null, body: "Premier", createdAt: "2026-11-30T09:00:00Z", editedAt: null }],
        },
      ]),
  },
}));

import CommentsPanel from "../../components/CommentsPanel.svelte";

const live: Record<string, unknown>[] = [];
afterEach(() => {
  for (const c of live.splice(0)) unmount(c);
  document.body.innerHTML = "";
  fake.notes.clear();
});

function open(pageId: string) {
  const target = document.createElement("div");
  document.body.appendChild(target);
  const c = mount(CommentsPanel, { target, props: { pageId } });
  flushSync();
  return { c, target };
}
const type = (el: HTMLInputElement | HTMLTextAreaElement, text: string) => {
  el.value = text;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  flushSync();
};

describe("panneau des commentaires remonté", () => {
  it("nouveau commentaire, réponse et modification en cours repris au remontage", async () => {
    const { c, target } = open("a");
    await vi.waitFor(() => expect(target.querySelector(".reply")).not.toBeNull());
    type(target.querySelector<HTMLTextAreaElement>('[data-testid="comment-draft"]')!, "Mon commentaire");
    type(target.querySelector<HTMLInputElement>(".reply")!, "Ma réponse");
    [...target.querySelectorAll<HTMLButtonElement>("button.lk")].find((b) => b.textContent === "Modifier")!.click();
    flushSync();
    type(target.querySelector<HTMLTextAreaElement>(".msg textarea")!, "Premier, corrigé");
    unmount(c); // changement de zone : le panneau est détruit…

    const again = open("a"); // … puis remonté dans l'autre zone
    live.push(again.c);
    await vi.waitFor(() => expect(again.target.querySelector(".reply")).not.toBeNull());
    expect(again.target.querySelector<HTMLTextAreaElement>('[data-testid="comment-draft"]')!.value).toBe("Mon commentaire");
    expect(again.target.querySelector<HTMLInputElement>(".reply")!.value).toBe("Ma réponse");
    expect(again.target.querySelector<HTMLTextAreaElement>(".msg textarea")!.value).toBe("Premier, corrigé");
  });

  it("une autre page ne reprend pas le texte de la première", async () => {
    const { c, target } = open("a");
    await vi.waitFor(() => expect(target.querySelector(".reply")).not.toBeNull());
    type(target.querySelector<HTMLInputElement>(".reply")!, "Pour a");
    unmount(c);
    const b = open("b");
    await vi.waitFor(() => expect(b.target.querySelector(".reply")).not.toBeNull());
    expect(b.target.querySelector<HTMLInputElement>(".reply")!.value).toBe("");
    unmount(b.c);
    expect(fake.notes.has("a")).toBe(true);
    // Retour sur la page « a » : sa réponse est reprise.
    const a2 = open("a");
    live.push(a2.c);
    await vi.waitFor(() => expect(a2.target.querySelector<HTMLInputElement>(".reply")?.value).toBe("Pour a"));
  });
});
