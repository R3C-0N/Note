// Scénario E2E exécuté DANS la WebView2 de l'app (injecté par run-e2e.mjs via
// CDP Runtime.evaluate). N'utilise que `window.__TAURI_INTERNALS__` (sans
// passer par le front) : vrai IPC Tauri, vraie CSP, vrais fichiers.
//
// Définit `window.__e2e` : chaque phase renvoie `{ ok, steps[], ctx }`. Le runner
// enchaîne les phases et fait entre elles ce que la page ne peut pas faire
// (écrire un fichier hors de l'app, vérifier le disque, relancer l'app).
(() => {
  if (window.__e2e) return;
  const ipc = window.__TAURI_INTERNALS__;
  const EVENTS = ["workspace-changed", "tree-changed", "page-changed", "pages-rewritten", "store-warning"];
  const received = []; // { name, payload, at }

  // Équivalent de `listen()` de @tauri-apps/api/event, sans le paquet npm.
  async function listenAll() {
    for (const name of EVENTS) {
      const handler = ipc.transformCallback((e) => received.push({ name, payload: e.payload, at: Date.now() }));
      await ipc.invoke("plugin:event|listen", { event: name, target: { kind: "Any" }, handler });
    }
  }

  // Même enveloppe que les bindings tauri-specta (`ErrorHandlingMode::Result`).
  async function call(cmd, args) {
    try {
      return { status: "ok", data: await ipc.invoke(cmd, args) };
    } catch (e) {
      if (e instanceof Error) throw e;
      return { status: "error", error: e };
    }
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function waitFor(pred, timeoutMs, everyMs = 100) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const v = await pred();
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(everyMs);
    }
  }
  const eventsSince = (t, name) => received.filter((e) => e.at >= t && (!name || e.name === name));
  // Pour le runner (attente bornée) : l'arbre du workspace contient-il un nœud de ce titre ?
  async function treeHas(W, title) {
    const r = await call("get_tree", { expectedWorkspaceId: W });
    const walk = (ns) => ns.some((n) => n.title === title || walk(n.children || []));
    return r.status === "ok" && walk(r.data);
  }

  function newRun() {
    const steps = [];
    const ui = document.getElementById("e2e-log") || (() => {
      const el = document.createElement("ol");
      el.id = "e2e-log";
      el.style.cssText = "font:12px monospace;max-height:60vh;overflow:auto;text-align:left";
      document.body.appendChild(el);
      return el;
    })();
    async function step(name, fn) {
      const t0 = Date.now();
      let ok = false, detail;
      try {
        const r = await fn();
        ok = r.ok;
        detail = r.detail;
      } catch (e) {
        detail = "exception : " + (e && e.stack ? e.stack : String(e));
      }
      const s = { name, ok, ms: Date.now() - t0, detail };
      steps.push(s);
      const li = document.createElement("li");
      li.dataset.ok = String(ok);
      li.textContent = (ok ? "OK " : "KO ") + name;
      ui.appendChild(li);
      return ok;
    }
    return { steps, step };
  }
  const ok = (cond, detail) => ({ ok: !!cond, detail });
  const unwrap = (r, what) => {
    if (r.status !== "ok") throw new Error(what + " : " + JSON.stringify(r.error));
    return r.data;
  };

  // Champs de l'assistant IA (1.4.0) et de la mise à jour donnés explicitement : get_settings renvoie tous les champs (défauts compris).
  const SETTINGS = { theme: "dark", spellcheckEnabled: false, spellcheckLanguage: "fr-FR", sidebarCollapsed: true,
    aiEnabled: true, aiPanelModel: "sonnet", aiInlineModel: "haiku", aiConsent: false, aiDefaultScope: "note", updateCheckEnabled: true };

  // ---- Phase 1 : premier lancement, tout le scénario utilisateur ------------
  async function phase1(wsPath) {
    const { steps, step } = newRun();
    const ctx = {};
    await listenAll();
    let W;

    await step("createWorkspace dans %TEMP%", async () => {
      const r = await call("create_workspace", { path: wsPath, name: "E2E" });
      ctx.workspace = unwrap(r, "create_workspace");
      return ok(ctx.workspace.id && !ctx.workspace.missing, r);
    });
    await step("activation du workspace (setActiveWorkspace) + événement workspace-changed", async () => {
      const t = Date.now();
      const r = unwrap(await call("set_active_workspace", { id: ctx.workspace.id }), "set_active_workspace");
      const ev = await waitFor(() => eventsSince(t, "workspace-changed").find((e) => e.payload.workspace && e.payload.workspace.id === ctx.workspace.id), 5000);
      return ok(r.active && ev, { result: r, event: ev && ev.payload });
    });
    await step("getActiveWorkspace", async () => {
      const r = unwrap(await call("get_active_workspace"), "get_active_workspace");
      W = r && r.id;
      return ok(r && r.id === ctx.workspace.id && r.active, r);
    });
    ctx.W = W;

    await step("createFolder « Projects » + tree-changed", async () => {
      const t = Date.now();
      ctx.projects = unwrap(await call("create_folder", { expectedWorkspaceId: W, parentId: null, title: "Projects" }), "create_folder");
      const ev = await waitFor(() => eventsSince(t, "tree-changed").find((e) => e.payload.workspaceId === W), 5000);
      return ok(ctx.projects.isFolder && ctx.projects.relativePath === "Projects/_index.md" && ev,
        { page: ctx.projects, event: ev && ev.payload });
    });
    await step("createPage « Q3 Planning » dans Projects", async () => {
      ctx.q3 = unwrap(await call("create_page", { expectedWorkspaceId: W, parentId: ctx.projects.id, title: "Q3 Planning" }), "create_page");
      return ok(ctx.q3.parentId === ctx.projects.id && ctx.q3.relativePath === "Projects/Q3 Planning.md", ctx.q3);
    });
    await step("createPage « Note App » (racine)", async () => {
      ctx.noteApp = unwrap(await call("create_page", { expectedWorkspaceId: W, parentId: null, title: "Note App" }), "create_page");
      return ok(ctx.noteApp.parentId === null && ctx.noteApp.relativePath === "Note App.md", ctx.noteApp);
    });
    await step("updateContent de Q3 Planning", async () => {
      const content = "voir [[Note App]] et ==important==";
      const meta = unwrap(await call("update_content", { expectedWorkspaceId: W, id: ctx.q3.id, content }), "update_content");
      const page = unwrap(await call("get_page", { expectedWorkspaceId: W, id: ctx.q3.id }), "get_page");
      return ok(meta.id === ctx.q3.id && page.content === content, { meta, content: page.content });
    });
    await step("backlinks(Note App) contient Q3 Planning", async () => {
      const bl = unwrap(await call("backlinks", { expectedWorkspaceId: W, id: ctx.noteApp.id }), "backlinks");
      return ok(bl.some((b) => b.source.id === ctx.q3.id && b.link.target === ctx.noteApp.id), bl);
    });
    await step("getTree reflète Projects > Q3 Planning et Note App", async () => {
      const tree = unwrap(await call("get_tree", { expectedWorkspaceId: W }), "get_tree");
      const p = tree.find((n) => n.id === ctx.projects.id);
      const n = tree.find((x) => x.id === ctx.noteApp.id);
      return ok(p && p.childCount === 1 && p.children[0].id === ctx.q3.id && n,
        tree.map((x) => ({ title: x.title, childCount: x.childCount, children: x.children.map((c) => c.title) })));
    });
    await step("renamePage(Note App → Note App v2) ⇒ pages-rewritten + lien réécrit", async () => {
      const t = Date.now();
      const meta = unwrap(await call("rename_page", { expectedWorkspaceId: W, id: ctx.noteApp.id, title: "Note App v2" }), "rename_page");
      const ev = await waitFor(() => eventsSince(t, "pages-rewritten").find((e) => e.payload.workspaceId === W && e.payload.ids.includes(ctx.q3.id)), 5000);
      const q3 = unwrap(await call("get_page", { expectedWorkspaceId: W, id: ctx.q3.id }), "get_page");
      return ok(meta.title === "Note App v2" && meta.relativePath === "Note App v2.md" && ev && q3.content.includes("[[Note App v2]]"),
        { meta, event: ev && ev.payload, q3Content: q3.content });
    });
    await step("search(« planing ») (faute de frappe) trouve Q3 Planning", async () => {
      let last;
      const hit = await waitFor(async () => {
        last = unwrap(await call("search", { expectedWorkspaceId: W, query: "planing", limit: null }), "search");
        return last.find((h) => h.id === ctx.q3.id);
      }, 10000, 250);
      return ok(hit, last);
    });
    await step("toggleFavorite + listFavorites", async () => {
      const on = unwrap(await call("toggle_favorite", { expectedWorkspaceId: W, id: ctx.q3.id }), "toggle_favorite");
      const favs = unwrap(await call("list_favorites", { expectedWorkspaceId: W }), "list_favorites");
      return ok(on === true && favs.length === 1 && favs[0].id === ctx.q3.id && favs[0].isFavorite, { on, favs: favs.map((f) => f.title) });
    });
    await step("markOpened + recent", async () => {
      unwrap(await call("mark_opened", { expectedWorkspaceId: W, id: ctx.q3.id }), "mark_opened");
      const rec = unwrap(await call("recent", { expectedWorkspaceId: W, limit: null }), "recent");
      return ok(rec[0] && rec[0].id === ctx.q3.id && rec[0].openedAt, rec.map((r) => ({ title: r.title, openedAt: r.openedAt })));
    });
    await step("breadcrumb(Q3 Planning) = [Projects]", async () => {
      const bc = unwrap(await call("breadcrumb", { expectedWorkspaceId: W, id: ctx.q3.id }), "breadcrumb");
      return ok(bc.length === 1 && bc[0].id === ctx.projects.id, bc.map((b) => b.title));
    });
    await step("createQuickNote (racine)", async () => {
      ctx.quick = unwrap(await call("create_quick_note", { expectedWorkspaceId: W, parentId: null }), "create_quick_note");
      return ok(ctx.quick.title === "Untitled" && ctx.quick.relativePath === "Untitled.md", ctx.quick);
    });
    await step("addCommentThread + listComments", async () => {
      const anchor = { quote: "important", prefix: "et ==", suffix: "==" };
      const th = unwrap(await call("add_comment_thread", { expectedWorkspaceId: W, pageId: ctx.q3.id, anchor, body: "À revoir (E2E)", author: "e2e" }), "add_comment_thread");
      const list = unwrap(await call("list_comments", { expectedWorkspaceId: W, pageId: ctx.q3.id }), "list_comments");
      ctx.threadId = th.id;
      return ok(list.length === 1 && list[0].id === th.id && list[0].messages[0].body === "À revoir (E2E)" && list[0].anchor.quote === "important", list);
    });
    await step("setSettings / getSettings", async () => {
      const set = unwrap(await call("set_settings", { settings: SETTINGS }), "set_settings");
      const get = unwrap(await call("get_settings"), "get_settings");
      return ok(JSON.stringify(get) === JSON.stringify(SETTINGS) && JSON.stringify(set) === JSON.stringify(SETTINGS), { set, get });
    });
    await step("setSession / getSession", async () => {
      ctx.session = {
        openTabs: [{ pageId: ctx.q3.id, panes: [ctx.noteApp.id] }],
        activeTab: 0,
        sidebarCollapsed: null,
        sidebarWidth: 280,
        expandedNodes: [ctx.projects.id],
        lastPageId: ctx.q3.id,
      };
      unwrap(await call("set_session", { workspaceId: W, session: ctx.session }), "set_session");
      const get = unwrap(await call("get_session", { workspaceId: W }), "get_session");
      return ok(JSON.stringify(get) === JSON.stringify(ctx.session), get);
    });
    await step("erreur typée : getPage(id inconnu) ⇒ notFound", async () => {
      const r = await call("get_page", { expectedWorkspaceId: W, id: "11111111-2222-4333-8444-555555555555" });
      return ok(r.status === "error" && r.error.kind === "notFound" && typeof r.error.message === "string", r);
    });
    await step("erreur typée : mauvais expectedWorkspaceId ⇒ workspaceChanged (rien n'est fait)", async () => {
      const r = await call("create_page", { expectedWorkspaceId: "00000000-0000-4000-8000-000000000000", parentId: null, title: "Ne doit pas exister" });
      const tree = unwrap(await call("get_tree", { expectedWorkspaceId: W }), "get_tree");
      return ok(r.status === "error" && r.error.kind === "workspaceChanged" && !tree.some((n) => n.title === "Ne doit pas exister"), r);
    });
    await step("erreur typée : importFiles / attachFiles avec un dropId inconnu ⇒ invalidInput (rien n'est importé)", async () => {
      const before = JSON.stringify(unwrap(await call("get_tree", { expectedWorkspaceId: W }), "get_tree"));
      const dropId = "e2e-inconnu-0001";
      const imp = await call("import_files", { expectedWorkspaceId: W, dropId, parentId: null, index: 0, mode: "copy" });
      const att = await call("attach_files", { expectedWorkspaceId: W, dropId, pageId: ctx.q3.id, mode: "move" });
      const after = JSON.stringify(unwrap(await call("get_tree", { expectedWorkspaceId: W }), "get_tree"));
      return ok(imp.status === "error" && imp.error.kind === "invalidInput" && att.status === "error" && att.error.kind === "invalidInput" && before === after,
        { importFiles: imp, attachFiles: att, treeUnchanged: before === after });
    });
    await step("préparation suppression : dossier « Archive » + page « Old note »", async () => {
      ctx.archive = unwrap(await call("create_folder", { expectedWorkspaceId: W, parentId: null, title: "Archive" }), "create_folder");
      ctx.oldNote = unwrap(await call("create_page", { expectedWorkspaceId: W, parentId: ctx.archive.id, title: "Old note" }), "create_page");
      return ok(ctx.oldNote.relativePath === "Archive/Old note.md", ctx.oldNote);
    });
    return { ok: steps.every((s) => s.ok), steps, ctx };
  }

  // ---- Phase 2 : après une modification EXTERNE d'un .md par le runner ------
  async function phase2(ctx, since, expectedContent) {
    const { steps, step } = newRun();
    const W = ctx.W;
    await step("modification externe de « Q3 Planning.md » ⇒ page-changed", async () => {
      const ev = await waitFor(() => eventsSince(since, "page-changed").find((e) => e.payload.workspaceId === W && e.payload.id === ctx.q3.id), 15000);
      return ok(ev, { event: ev && ev.payload, received: eventsSince(since).map((e) => ({ name: e.name, payload: e.payload })) });
    });
    await step("getPage renvoie le contenu écrit hors de l'app", async () => {
      const page = unwrap(await call("get_page", { expectedWorkspaceId: W, id: ctx.q3.id }), "get_page");
      return ok(page.content.trim() === expectedContent.trim(), { content: page.content });
    });
    await step("la recherche voit le contenu externe (« externe »)", async () => {
      let last;
      const hit = await waitFor(async () => {
        last = unwrap(await call("search", { expectedWorkspaceId: W, query: "externe", limit: null }), "search");
        return last.find((h) => h.id === ctx.q3.id);
      }, 10000, 250);
      return ok(hit, last);
    });
    return { ok: steps.every((s) => s.ok), steps, ctx };
  }

  // ---- Phase 3 : suppression d'un dossier (avec un fichier non-page) --------
  async function phase3(ctx) {
    const { steps, step } = newRun();
    const W = ctx.W;
    await step("deletePreview(Archive) : 3 nœuds (2 pages + 1 pièce jointe), 0 autre fichier", async () => {
      const p = unwrap(await call("delete_preview", { expectedWorkspaceId: W, id: ctx.archive.id }), "delete_preview");
      return ok(p.pages.length === 3 && p.pages.includes(ctx.archive.id) && p.pages.includes(ctx.oldNote.id) && p.otherFiles === 0, p);
    });
    await step("deletePage(Archive) + arbre mis à jour", async () => {
      const t = Date.now();
      const ids = unwrap(await call("delete_page", { expectedWorkspaceId: W, id: ctx.archive.id }), "delete_page");
      const ev = await waitFor(() => eventsSince(t, "tree-changed").find((e) => e.payload.workspaceId === W), 5000);
      const tree = unwrap(await call("get_tree", { expectedWorkspaceId: W }), "get_tree");
      const gone = await call("get_page", { expectedWorkspaceId: W, id: ctx.oldNote.id });
      return ok(ids.includes(ctx.archive.id) && ids.includes(ctx.oldNote.id) && ev && !tree.some((n) => n.id === ctx.archive.id) && gone.status === "error" && gone.error.kind === "notFound",
        { ids, tree: tree.map((n) => n.title) });
    });
    await step("aucun store-warning reçu pendant le scénario", async () => {
      const w = received.filter((e) => e.name === "store-warning");
      return ok(w.length === 0, w.map((e) => e.payload));
    });
    ctx.eventCounts = EVENTS.reduce((acc, n) => ((acc[n] = received.filter((e) => e.name === n).length), acc), {});
    return { ok: steps.every((s) => s.ok), steps, ctx };
  }

  // ---- Phase 4 : second lancement (persistance), puis suppression de Projects
  async function phase4(ctx) {
    const { steps, step } = newRun();
    await listenAll();
    let W;
    await step("relance : workspace actif restauré (getActiveWorkspace)", async () => {
      const r = unwrap(await call("get_active_workspace"), "get_active_workspace");
      W = r && r.id;
      return ok(r && r.id === ctx.W && r.active && r.name === "E2E", r);
    });
    await step("relance : session restaurée (getSession)", async () => {
      const get = unwrap(await call("get_session", { workspaceId: W }), "get_session");
      return ok(JSON.stringify(get) === JSON.stringify(ctx.session), get);
    });
    await step("relance : réglages restaurés (getSettings)", async () => {
      const get = unwrap(await call("get_settings"), "get_settings");
      return ok(JSON.stringify(get) === JSON.stringify(SETTINGS), get);
    });
    await step("relance : search(« planing ») trouve encore Q3 Planning", async () => {
      let last;
      const hit = await waitFor(async () => {
        last = unwrap(await call("search", { expectedWorkspaceId: W, query: "planing", limit: null }), "search");
        return last.find((h) => h.id === ctx.q3.id);
      }, 10000, 250);
      return ok(hit, last);
    });
    await step("relance : favoris, récents, commentaires, arbre persistés", async () => {
      const favs = unwrap(await call("list_favorites", { expectedWorkspaceId: W }), "list_favorites");
      const rec = unwrap(await call("recent", { expectedWorkspaceId: W, limit: null }), "recent");
      const com = unwrap(await call("list_comments", { expectedWorkspaceId: W, pageId: ctx.q3.id }), "list_comments");
      const tree = unwrap(await call("get_tree", { expectedWorkspaceId: W }), "get_tree");
      const titles = tree.map((n) => n.title).sort();
      return ok(favs.length === 1 && favs[0].id === ctx.q3.id && rec[0].id === ctx.q3.id && rec[0].openedAt &&
        com.length === 1 && com[0].id === ctx.threadId && JSON.stringify(titles) === JSON.stringify(["Note App v2", "Projects", "Untitled"]),
        { favs: favs.map((f) => f.title), recent0: rec[0] && rec[0].title, comments: com.length, titles });
    });
    await step("deletePreview + deletePage(Projects)", async () => {
      const p = unwrap(await call("delete_preview", { expectedWorkspaceId: W, id: ctx.projects.id }), "delete_preview");
      const ids = unwrap(await call("delete_page", { expectedWorkspaceId: W, id: ctx.projects.id }), "delete_page");
      const favs = unwrap(await call("list_favorites", { expectedWorkspaceId: W }), "list_favorites");
      let last;
      const gone = await waitFor(async () => {
        last = unwrap(await call("search", { expectedWorkspaceId: W, query: "planing", limit: null }), "search");
        return !last.some((h) => h.id === ctx.q3.id);
      }, 10000, 250);
      return ok(p.pages.length === 2 && p.otherFiles === 0 && ids.includes(ctx.projects.id) && ids.includes(ctx.q3.id) && favs.length === 0 && gone,
        { preview: p, ids, favs: favs.length, searchAfter: last });
    });
    await step("relance : session filtrée après suppression (pages disparues retirées)", async () => {
      const get = unwrap(await call("get_session", { workspaceId: W }), "get_session");
      return ok(!get.openTabs.some((t) => t.pageId === ctx.q3.id) && get.lastPageId !== ctx.q3.id, get);
    });
    return { ok: steps.every((s) => s.ok), steps, ctx };
  }

  window.__e2e = { phase1, phase2, phase3, phase4, received, treeHas };
})();
