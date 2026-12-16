// @vitest-environment jsdom
// Mode fichier simple (décisions du 16/12/2026) : store de la fenêtre
// « Fichiers » (enregistrement automatique, conflits, suppression, fermeture,
// passerelle), éditeur texte brut et frontmatter affiché tel quel.
import { GFM, parser as base } from "@lezer/markdown";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileChangeKind, FileSaveStatus, FileTransferMode, FileView, Settings } from "../api";
import { ApiError } from "../api";
import { AUTOSAVE_MS, FilesStore, RETRY_MS, type FilesBackend } from "../files/store.svelte";
import { PlainEditor } from "../files/plainEditor";
import { FrontMatter } from "../markdown/frontmatter";
import { Highlight, WikiLink } from "../markdown/syntax";

function view(id: string, text: string, extra: Partial<FileView> = {}): FileView {
  return {
    id,
    path: `C:\\docs\\${id}.md`,
    name: `${id}.md`,
    dir: "C:\\docs",
    kind: "markdown",
    text,
    readOnly: null,
    lineEnding: "crlf",
    bom: false,
    missing: false,
    ...extra,
  };
}

const SETTINGS = { theme: "light", spellcheckEnabled: true, spellcheckLanguage: "fr" } as unknown as Settings;

/** Backend simulé : fichiers en mémoire, appels notés. */
function fakeBackend(files: FileView[]) {
  const disk = new Map(files.map((f) => [f.id, f.text]));
  const saves: { id: string; text: string; force: boolean }[] = [];
  const closed: string[] = [];
  const transfers: { id: string; ws: string; mode: FileTransferMode }[] = [];
  let next: FileSaveStatus | Error | null = null;
  const handlers: { changed?: (id: string, k: FileChangeKind) => void; opened?: (id: string) => void } = {};
  const api: FilesBackend = {
    session: async () => ({ files, notices: ["refus.pdf : type non pris en charge"], aiWorkspaceId: "ai-files" }),
    get: async (id) => view(id, disk.get(id) ?? ""),
    save: async (id, text, force) => {
      saves.push({ id, text, force });
      const r = next;
      next = null;
      if (r instanceof Error) throw r;
      if (r) return r;
      disk.set(id, text);
      return "saved";
    },
    reload: async (id) => {
      if (!disk.has(id)) throw new ApiError({ kind: "notFound", message: "introuvable" });
      return view(id, disk.get(id)!);
    },
    close: async (id) => {
      closed.push(id);
      return null;
    },
    openDialog: async () => [],
    reveal: async () => null,
    addToWorkspace: async (id, ws, mode) => {
      transfers.push({ id, ws, mode });
      return { workspaceId: ws, pageId: "p1", title: id, warnings: ["nom déjà pris : renommé"] };
    },
    listWorkspaces: async () => [],
    getSettings: async () => SETTINGS,
    setSettings: async (s) => s,
    listen: async (h) => {
      handlers.changed = h.changed;
      handlers.opened = h.opened;
      return () => {};
    },
  };
  return {
    api,
    disk,
    saves,
    closed,
    transfers,
    handlers,
    failNext(r: FileSaveStatus | Error) {
      next = r;
    },
  };
}

async function started(files: FileView[], confirm = vi.fn(() => true)) {
  const b = fakeBackend(files);
  const store = new FilesStore(b.api, confirm);
  await store.init();
  return { b, store, confirm };
}

describe("fenêtre « Fichiers » : store", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("ouvre la session : onglets, dernier actif, messages de refus en toasts", async () => {
    const { store } = await started([view("a", "un"), view("b", "deux")]);
    expect(store.tabs.map((t) => t.id)).toEqual(["a", "b"]);
    expect(store.activeId).toBe("b");
    expect(store.aiWorkspaceId).toBe("ai-files");
    expect(store.toasts.map((t) => t.text)).toEqual(["refus.pdf : type non pris en charge"]);
    expect(store.settings).toEqual(SETTINGS);
  });

  it("n'écrit rien sans modification, puis une seule fois ~1 s après la dernière frappe", async () => {
    const { b, store } = await started([view("a", "un")]);
    await vi.advanceTimersByTimeAsync(AUTOSAVE_MS * 3);
    expect(b.saves).toEqual([]);
    store.edit("a", "un d");
    await vi.advanceTimersByTimeAsync(AUTOSAVE_MS / 2);
    store.edit("a", "un de");
    await vi.advanceTimersByTimeAsync(AUTOSAVE_MS - 10);
    expect(b.saves).toEqual([]);
    await vi.advanceTimersByTimeAsync(20);
    expect(b.saves).toEqual([{ id: "a", text: "un de", force: false }]);
    expect(store.dirty(store.tab("a")!)).toBe(false);
  });

  it("Ctrl+S écrit tout de suite, sans second envoi au délai", async () => {
    const { b, store } = await started([view("a", "un")]);
    store.edit("a", "un deux");
    expect(await store.saveNow()).toBe(true);
    await vi.advanceTimersByTimeAsync(AUTOSAVE_MS * 2);
    expect(b.saves).toHaveLength(1);
  });

  it("modification externe sans frappe en attente : rechargé en place", async () => {
    const { b, store } = await started([view("a", "un")]);
    b.disk.set("a", "changé dehors");
    await store.onExternal("a", "modified");
    const t = store.tab("a")!;
    expect(t.text).toBe("changé dehors");
    expect(t.saved).toBe("changé dehors");
    expect(t.reloadSeq).toBe(1);
    expect(t.banner).toBeNull();
  });

  it("modification externe avec une frappe en attente : bandeau de conflit, rien d'écrit", async () => {
    const { b, store } = await started([view("a", "un")]);
    store.edit("a", "ma version");
    await store.onExternal("a", "modified");
    expect(store.tab("a")!.banner).toEqual({ kind: "conflict" });
    await vi.advanceTimersByTimeAsync(AUTOSAVE_MS * 2);
    expect(b.saves).toEqual([]);
    // « Garder ma version » : écriture forcée.
    expect(await store.keepMine("a")).toBe(true);
    expect(b.saves).toEqual([{ id: "a", text: "ma version", force: true }]);
    expect(store.tab("a")!.banner).toBeNull();
  });

  it("conflit détecté par Rust à l'écriture : bandeau, puis « Recharger » reprend le disque", async () => {
    const { b, store } = await started([view("a", "un")]);
    store.edit("a", "local");
    b.failNext("conflict");
    expect(await store.saveNow()).toBe(false);
    expect(store.tab("a")!.banner).toEqual({ kind: "conflict" });
    b.disk.set("a", "distant");
    await store.reload("a");
    expect(store.tab("a")!.text).toBe("distant");
    expect(store.tab("a")!.banner).toBeNull();
  });

  it("fichier supprimé : texte gardé, plus d'enregistrement automatique, « Enregistrer ici » le recrée", async () => {
    const { b, store } = await started([view("a", "un")]);
    store.edit("a", "gardé");
    await store.onExternal("a", "removed");
    const t = store.tab("a")!;
    expect(t.banner).toEqual({ kind: "removed" });
    expect(t.text).toBe("gardé");
    await vi.advanceTimersByTimeAsync(AUTOSAVE_MS * 2);
    expect(b.saves).toEqual([]);
    expect(await store.keepMine("a")).toBe(true);
    expect(b.saves).toEqual([{ id: "a", text: "gardé", force: true }]);
    expect(store.tab("a")!.view.missing).toBe(false);
  });

  it("lecture seule : jamais d'écriture", async () => {
    const { b, store } = await started([view("a", "\uFFFD", { readOnly: "Encodage non reconnu : lecture seule." })]);
    store.edit("a", "x");
    await vi.advanceTimersByTimeAsync(AUTOSAVE_MS * 2);
    expect(await store.flushAll()).toBe(false);
    expect(b.saves).toEqual([]);
  });

  it("fermeture d'un onglet : tampon vidé d'abord ; échec d'écriture ⇒ confirmation", async () => {
    const { b, store, confirm } = await started([view("a", "un"), view("b", "deux")]);
    store.edit("a", "un+");
    expect(await store.close("a")).toBe(true);
    expect(b.saves.map((s) => s.text)).toEqual(["un+"]);
    expect(b.closed).toEqual(["a"]);
    expect(confirm).not.toHaveBeenCalled();

    store.edit("b", "deux+");
    b.failNext(new ApiError({ kind: "io", message: "disque plein" }));
    confirm.mockReturnValueOnce(false);
    expect(await store.close("b")).toBe(false);
    expect(store.tab("b")).toBeDefined();
    expect(store.tab("b")!.banner).toEqual({ kind: "error", message: expect.stringContaining("disque plein") });
    expect(b.closed).toEqual(["a"]);
  });

  it("un fichier déjà ouvert réactive son onglet au lieu d'en créer un second", async () => {
    const { store } = await started([view("a", "un"), view("b", "deux")]);
    await store.onOpened("a");
    expect(store.tabs).toHaveLength(2);
    expect(store.activeId).toBe("a");
    await store.onOpened("c");
    expect(store.tabs.map((t) => t.id)).toEqual(["a", "b", "c"]);
    expect(store.activeId).toBe("c");
  });

  it("passerelle : tampon vidé avant la copie, onglet retiré, avertissements affichés", async () => {
    const { b, store } = await started([view("a", "un")]);
    store.edit("a", "un modifié");
    const r = await store.addToWorkspace("a", "ws1", "move");
    expect(r?.pageId).toBe("p1");
    expect(b.saves.map((s) => s.text)).toEqual(["un modifié"]);
    expect(b.transfers).toEqual([{ id: "a", ws: "ws1", mode: "move" }]);
    expect(store.tabs).toEqual([]);
    expect(store.toasts.some((t) => t.text.includes("renommé"))).toBe(true);
  });

  it("erreur d'écriture : bandeau gardé, nouvel essai automatique, puis reprise", async () => {
    const { b, store } = await started([view("a", "un")]);
    store.edit("a", "deux");
    b.failNext(new ApiError({ kind: "io", message: "disque plein" }));
    await vi.advanceTimersByTimeAsync(AUTOSAVE_MS);
    expect(store.tab("a")!.banner?.kind).toBe("error");
    // Frappe pendant l'erreur : toujours enregistrée (pas bloquée par le bandeau).
    store.edit("a", "trois");
    b.failNext(new ApiError({ kind: "io", message: "disque plein" }));
    await vi.advanceTimersByTimeAsync(AUTOSAVE_MS);
    expect(b.saves.map((x) => x.text)).toEqual(["deux", "trois"]);
    expect(store.tab("a")!.banner?.kind).toBe("error");
    // Nouvel essai sans frappe, après le délai.
    await vi.advanceTimersByTimeAsync(RETRY_MS * 2);
    expect(b.saves.map((x) => x.text)).toEqual(["deux", "trois", "trois"]);
    expect(store.tab("a")!.banner).toBeNull();
    expect(store.dirty(store.tab("a")!)).toBe(false);
    await vi.advanceTimersByTimeAsync(RETRY_MS * 10);
    expect(b.saves).toHaveLength(3);
  });

  it("frappe pendant une relecture : rien d'écrasé, bandeau de conflit", async () => {
    const { b, store } = await started([view("a", "un")]);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const reload = b.api.reload;
    b.api.reload = async (id) => {
      await gate;
      return reload(id);
    };
    b.disk.set("a", "disque");
    const p = store.reload("a");
    store.edit("a", "tapé pendant");
    release();
    await p;
    const t = store.tab("a")!;
    expect(t.text).toBe("tapé pendant");
    expect(t.saved).toBe("disque");
    expect(t.reloadSeq).toBe(0);
    expect(t.banner).toEqual({ kind: "conflict" });
  });

  it("fichier recréé : bandeau « supprimé » levé et enregistrement repris", async () => {
    const { b, store } = await started([view("a", "un")]);
    store.edit("a", "gardé");
    await store.onExternal("a", "removed");
    await store.onExternal("a", "modified");
    const t = store.tab("a")!;
    expect(t.banner).toBeNull();
    expect(t.view.missing).toBe(false);
    expect(b.saves).toEqual([{ id: "a", text: "gardé", force: false }]);
    store.edit("a", "gardé+");
    await vi.advanceTimersByTimeAsync(AUTOSAVE_MS);
    expect(b.saves.map((x) => x.text)).toEqual(["gardé", "gardé+"]);
  });

  it("passerelle refusée tant qu'un conflit attend", async () => {
    const { b, store } = await started([view("a", "un")]);
    store.edit("a", "local");
    await store.onExternal("a", "modified");
    expect(await store.addToWorkspace("a", "ws1", "copy")).toBeNull();
    expect(b.transfers).toEqual([]);
    expect(store.tabs).toHaveLength(1);
  });
});

describe("éditeur texte brut (.txt)", () => {
  it("signale les frappes, mais pas un rechargement, et respecte la lecture seule", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const changes: string[] = [];
    const ed = new PlainEditor(host, { doc: "a\nb", readOnly: false, spellcheck: false, lang: "fr", onChange: (t) => changes.push(t) });
    // Aucune décoration Markdown : pas de classes de prévisualisation.
    ed.setText("# titre\r\nb");
    expect(ed.lfText).toBe("# titre\nb");
    expect(changes).toEqual([]);
    expect(host.querySelector(".cm-md-heading, .cm-heading")).toBeNull();
    expect(ed.insertAtCursor("x")).toBe(true);
    expect(changes).toHaveLength(1);
    ed.setReadOnly(true);
    expect(ed.insertAtCursor("y")).toBe(false);
    ed.destroy();
    host.remove();
  });
});

describe("frontmatter affiché tel quel (.md hors espace)", () => {
  const parser = base.configure([GFM, FrontMatter, WikiLink, Highlight]);
  const top = (text: string) => {
    const out: string[] = [];
    const tree = parser.parse(text);
    for (let c = tree.topNode.firstChild; c; c = c.nextSibling) out.push(`${c.name}:${text.slice(c.from, c.to)}`);
    return out;
  };

  it("un bloc --- en tête est un seul nœud, pas un titre Setext ni une règle", () => {
    const text = "---\ntitle: Essai\ntags: [a, b]\n---\n# Titre\n";
    const n = top(text);
    expect(n[0]).toBe("FrontMatter:---\ntitle: Essai\ntags: [a, b]\n---");
    expect(n.some((x) => x.startsWith("SetextHeading"))).toBe(false);
    expect(n).toContain("ATXHeading1:# Titre");
  });

  it("entête non fermé : pas de bloc, le texte garde sa mise en forme", () => {
    const n = top("---\ntitre: x\n# Titre\n\ntexte\n");
    expect(n.some((x) => x.startsWith("FrontMatter"))).toBe(false);
    expect(n[0]).toBe("HorizontalRule:---");
    expect(n).toContain("ATXHeading1:# Titre");
  });

  it("--- hors de la première ligne reste une règle horizontale", () => {
    const n = top("texte\n\n---\nsuite\n");
    expect(n.some((x) => x.startsWith("FrontMatter"))).toBe(false);
    expect(n.some((x) => x.startsWith("HorizontalRule"))).toBe(true);
  });
});
