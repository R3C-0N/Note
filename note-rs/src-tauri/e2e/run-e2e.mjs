#!/usr/bin/env node
// E2E de l'app Tauri réelle : vrai binaire, vraie WebView2, vrai IPC, vrais fichiers.
//
//   node note-rs/src-tauri/e2e/run-e2e.mjs [--skip-build] [--keep] [--port 9333]
//
// 1. construit le front (`ui/dist`) puis `note-app` avec `tauri/custom-protocol`
//    (sert `ui/dist`, pas Vite) et copie l'exécutable dans un dossier temporaire (le target partagé peut être
//    reconstruit par d'autres sans feature pendant l'exécution) ;
// 2. met de côté `%APPDATA%\com.noteapp.desktop` et `%LOCALAPPDATA%\com.noteapp.desktop`
//    s'ils existent (restaurés à la fin ; sinon supprimés à la fin) ;
// 3. lance l'app avec le port de débogage WebView2 (CDP), attend le front Svelte,
//    injecte `scenario.js` dans la vraie page et exécute les phases (Runtime.evaluate) ; entre les phases
//    le runner modifie un .md hors de l'app et vérifie le disque ;
// 4. ferme la fenêtre (WM_CLOSE → RunEvent::Exit → shutdown), vérifie le disque,
//    relance l'app sur la même configuration (persistance), referme, vérifie ;
// 5. nettoie : workspace temporaire, configuration, aucun process `note-app` restant.
//
// Code de sortie 0 si toutes les étapes passent.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CONFIG_DIRS, Cdp, HERE, NOTE_RS, build, closeApp as closeAppWith, configGuard, findPageTarget, launch as launchIn,
  log, noteAppPids, rmRetry, sleep, waitUiReady, watchClaude,
} from "./lib.mjs";

const args = process.argv.slice(2);
const SKIP_BUILD = args.includes("--skip-build");
const KEEP = args.includes("--keep");
const BASE_PORT = Number(args[args.indexOf("--port") + 1]) || 9333;
const STAMP = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const RUN_DIR = path.join(os.tmpdir(), `note-e2e-${STAMP}`);
const WS_DIR = path.join(RUN_DIR, "ws");

const results = []; // { phase, name, ok, ms?, detail? }
function record(phase, name, ok, detail) {
  results.push({ phase, name, ok: !!ok, detail });
  // Les vérifications disque affichent toujours ce qu'elles ont lu (preuve).
  const show = !ok || phase.startsWith("disque");
  const d = show ? JSON.stringify(detail) : "";
  log(`${ok ? "OK" : "KO"}  [${phase}] ${name}${show ? "\n      " + (ok && d.length > 700 ? d.slice(0, 700) + "…" : d) : ""}`);
}

const launch = (exe, port, logFile) => launchIn(exe, port, logFile, RUN_DIR);
const closeApp = (child, phase) => closeAppWith(child, record, phase);

async function attach(port, child, phase) {
  const target = await findPageTarget(port, child);
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send("Runtime.enable");
  const status = await waitUiReady(cdp);
  record(phase, "front Svelte chargé (custom-protocol, ui/dist), script exécuté sous CSP, IPC OK (getActiveWorkspace)",
    status && status.ipc && status.ui && /^https?:\/\/tauri\.localhost\//.test(status.url), status);
  await cdp.eval(fs.readFileSync(path.join(HERE, "scenario.js"), "utf8"));
  return { cdp, status };
}

async function waitFor(cdp, expr, timeoutMs) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await cdp.eval(expr);
    if (v || Date.now() > end) return v;
    await sleep(200);
  }
}

/**
 * Assistant IA côté backend (1.4.0, lot 12), par le vrai IPC. Doublure sans
 * processus (`NOTEAPP_FAKE_AI`, posée par lib.mjs) : jamais la vraie CLI.
 * Réglages relus puis remis tels quels (tous les champs renvoyés).
 */
async function aiChecks(cdp, ctx) {
  const P = "assistant";
  const r = await cdp.eval(`(async () => {
    const inv = (c, a) => window.__TAURI_INTERNALS__.invoke(c, a);
    const req = (action) => ({ requestId: crypto.randomUUID(), action, pageId: crypto.randomUUID(), scope: "note", noteText: "Le chat dort.", question: "Que fait le chat ?" });
    const status = await inv("ai_status");
    const s0 = await inv("get_settings");
    const noConsent = await inv("ai_start", { expectedWorkspaceId: ${JSON.stringify(ctx.W)}, request: req("chat") });
    await inv("set_settings", { settings: { ...s0, aiEnabled: false, aiConsent: true } });
    const disabled = await inv("ai_start", { expectedWorkspaceId: ${JSON.stringify(ctx.W)}, request: req("rewrite") });
    const statusOff = await inv("ai_status");
    await inv("set_settings", { settings: s0 });
    const s1 = await inv("get_settings");
    return { status, noConsent, disabled, statusOff, restored: JSON.stringify(s1) === JSON.stringify(s0), s0 };
  })()`);
  record(P, "ai_status (CLI factice, aucun processus) : activé, disponible, version attendue, sans problème",
    r.status.enabled && r.status.available && r.status.versionOk && r.status.problem === null, r.status);
  record(P, "ai_start sans consentement ⇒ refusé « consentRequired » (rien lancé, page non lue)",
    r.noConsent.status === "refused" && r.noConsent.error?.code === "consentRequired", { consentAvant: r.s0.aiConsent ?? null, ...r.noConsent });
  record(P, "assistant désactivé (réglages) ⇒ ai_start refusé « disabled », ai_status « disabled » ; réglages remis à l'identique",
    r.disabled.status === "refused" && r.disabled.error?.code === "disabled" && r.statusOff.problem?.code === "disabled" && r.restored, { disabled: r.disabled, statusOff: r.statusOff, restored: r.restored });
}

async function runPhase(cdp, phase, expr) {
  const r = await cdp.eval(expr, 180000);
  for (const s of r.steps) {
    results.push({ phase, name: s.name, ok: s.ok, ms: s.ms, detail: s.detail });
    log(`${s.ok ? "OK" : "KO"}  [${phase}] ${s.name} (${s.ms} ms)${s.ok ? "" : "\n      " + JSON.stringify(s.detail)}`);
  }
  return r;
}

async function uiLog(cdp, phase, expected) {
  const ui = await cdp.eval(`[...document.querySelectorAll("#e2e-log li")].map((li) => li.dataset.ok)`);
  const okCount = ui.filter((x) => x === "true").length;
  record(phase, `UI : journal de la page = ${okCount}/${ui.length} OK`, ui.length === expected && okCount === expected, ui);
}

// ---------------------------------------------------------------- disque
function frontmatter(file) {
  const text = fs.readFileSync(file, "utf8").replace(/^﻿/, "");
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { fm: null, body: text, text };
  const fm = {};
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) fm[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { fm, body: m[2], text, head: text.slice(0, text.length - m[2].length) };
}
const FM_KEYS = ["id", "icon", "sortOrder", "createdAt", "updatedAt"];
function checkPageFile(phase, rel, expectId, extra = {}) {
  const f = path.join(WS_DIR, rel);
  if (!fs.existsSync(f)) return record(phase, `disque : ${rel} existe`, false, "absent");
  const { fm, body } = frontmatter(f);
  const missing = fm ? FM_KEYS.filter((k) => !(k in fm)) : FM_KEYS;
  const okFolder = extra.isFolder ? fm && fm.isFolder === "true" : true;
  const okBody = extra.bodyIncludes ? body.includes(extra.bodyIncludes) : true;
  record(phase, `disque : ${rel} (frontmatter ${FM_KEYS.join(", ")}${extra.isFolder ? ", isFolder" : ""})`,
    missing.length === 0 && fm.id === expectId && okFolder && okBody, { fm, missing, body: body.slice(0, 200) });
}
const readJson = (f) => JSON.parse(fs.readFileSync(f, "utf8").replace(/^﻿/, ""));
const exists = (rel) => fs.existsSync(path.join(WS_DIR, rel));
function dirSize(d) {
  if (!fs.existsSync(d)) return { files: 0, bytes: 0 };
  let files = 0, bytes = 0;
  for (const e of fs.readdirSync(d, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) { files++; bytes += fs.statSync(path.join(e.parentPath ?? e.path, e.name)).size; }
  }
  return { files, bytes };
}

function diskChecksRun1(ctx) {
  const P = "disque-1";
  checkPageFile(P, "Projects/_index.md", ctx.projects.id, { isFolder: true });
  checkPageFile(P, "Projects/Q3 Planning.md", ctx.q3.id, { bodyIncludes: "[[Note App v2]]" });
  checkPageFile(P, "Note App v2.md", ctx.noteApp.id);
  checkPageFile(P, "Untitled.md", ctx.quick.id);
  record(P, "disque : « Note App.md » n'existe plus (renommé), « Archive/ » supprimé, page refusée absente",
    !exists("Note App.md") && !exists("Archive") && !exists("Ne doit pas exister.md"), fs.readdirSync(WS_DIR));
  const favs = readJson(path.join(WS_DIR, ".note/favorites.json"));
  record(P, "disque : .note/favorites.json = [Q3 Planning]", JSON.stringify(favs) === JSON.stringify([ctx.q3.id]), favs);
  const index = readJson(path.join(WS_DIR, ".note/index.json"));
  const q3e = index.find((e) => JSON.stringify(e).includes(ctx.q3.id));
  record(P, "disque : .note/index.json contient les 4 pages (Q3 avec contenu externe)",
    index.length === 4 && q3e && JSON.stringify(q3e).includes("externe"), index);
  const recent = readJson(path.join(WS_DIR, ".note/recent.json"));
  record(P, "disque : .note/recent.json commence par Q3 Planning", recent[0] && recent[0].id === ctx.q3.id && recent[0].openedAt, recent);
  const cdir = path.join(WS_DIR, ".note/comments");
  const cfiles = fs.existsSync(cdir) ? fs.readdirSync(cdir) : [];
  const ctext = cfiles.map((f) => fs.readFileSync(path.join(cdir, f), "utf8")).join("\n");
  record(P, "disque : .note/comments/ contient le fil (« À revoir (E2E) »)",
    cfiles.length === 1 && ctext.includes("À revoir (E2E)") && ctext.includes(ctx.threadId), { cfiles, ctext: ctext.slice(0, 400) });
  const si = dirSize(path.join(WS_DIR, ".note/search-index"));
  record(P, "disque : .note/search-index/ non vide (tantivy)", si.files > 0, si);
  checkConfig(P, ctx);
}

function checkConfig(P, ctx) {
  const cfg = CONFIG_DIRS[0];
  const reg = readJson(path.join(cfg, "workspaces.json"));
  record(P, "app_config_dir : workspaces.json (1 workspace, actif = E2E, root normalisé)",
    reg.activeId === ctx.W && reg.workspaces.length === 1 && reg.workspaces[0].id === ctx.W &&
    path.resolve(reg.workspaces[0].root).toLowerCase() === fs.realpathSync.native(WS_DIR).toLowerCase(), reg);
  const settings = readJson(path.join(cfg, "settings.json"));
  record(P, "app_config_dir : settings.json (theme dark, fr-FR, correcteur off, sidebar repliée)",
    settings.theme === "dark" && settings.spellcheckLanguage === "fr-FR" && settings.spellcheckEnabled === false && settings.sidebarCollapsed === true, settings);
  const sess = readJson(path.join(cfg, "sessions", `${ctx.W}.json`));
  record(P, `app_config_dir : sessions/${ctx.W}.json`, JSON.stringify(sess).includes(ctx.q3.id) && sess.sidebarWidth === 280, sess);
}

function diskChecksRun2(ctx) {
  const P = "disque-2";
  record(P, "disque : Projects/ supprimé ; Note App v2.md et Untitled.md présents",
    !exists("Projects") && exists("Note App v2.md") && exists("Untitled.md"), fs.readdirSync(WS_DIR));
  const favs = readJson(path.join(WS_DIR, ".note/favorites.json"));
  record(P, "disque : favorites.json vide après suppression de la page favorite", favs.length === 0, favs);
  const index = readJson(path.join(WS_DIR, ".note/index.json"));
  record(P, "disque : index.json = 2 pages", index.length === 2 && !JSON.stringify(index).includes(ctx.q3.id), index.map((e) => e.relativePath ?? e.RelativePath ?? e));
  const cdir = path.join(WS_DIR, ".note/comments");
  const left = fs.existsSync(cdir) ? fs.readdirSync(cdir) : [];
  record(P, "disque : commentaires de la page supprimée retirés de .note/comments/", left.length === 0, left);
}

// App en cours : tuée avant la restauration si le runner est interrompu (Ctrl+C).
let liveChild = null;
const guard = configGuard(STAMP, CONFIG_DIRS, { onAbort: () => liveChild && !liveChild.exitInfo && liveChild.kill() });
const backupConfig = () => guard.backup();
const restoreConfig = () => guard.restore(record);

// ---------------------------------------------------------------- main
async function main() {
  if (noteAppPids().length) throw new Error("un process note-app tourne déjà : fermez-le (instance unique) avant l'E2E");
  if (!SKIP_BUILD) build();
  fs.mkdirSync(RUN_DIR, { recursive: true });
  const exe = path.join(RUN_DIR, "note-app.exe");
  fs.copyFileSync(path.join(NOTE_RS, "target", "debug", "note-app.exe"), exe);
  log(`dossier de travail : ${RUN_DIR}`);
  let child, cdp, ctx;
  let watcher = null;
  const appPids = [];
  try {
    backupConfig(); // dans le try : restaurée par le finally même si la sauvegarde échoue à mi-chemin
    // Tout claude.exe lancé par l'app serait relevé (sessions Claude Code du poste exclues par le parent).
    watcher = watchClaude(path.join(RUN_DIR, "claude-watch.jsonl"));
    if (!(await watcher.ready())) throw new Error("surveillance des processus claude.exe non démarrée");
    // ---- lancement 1
    log("== lancement 1");
    child = liveChild = launch(exe, BASE_PORT, path.join(RUN_DIR, "app-1.log"));
    appPids.push(child.pid);
    ({ cdp } = await attach(BASE_PORT, child, "lancement-1"));
    const p1 = await runPhase(cdp, "phase-1", `window.__e2e.phase1(${JSON.stringify(WS_DIR)})`);
    ctx = p1.ctx;
    if (!ctx.W || !ctx.q3) throw new Error("phase 1 incomplète, arrêt");
    record("disque-0", "disque (app ouverte) : Projects/_index.md créé", exists("Projects/_index.md"), fs.readdirSync(WS_DIR));
    // Fichier non-page dans Archive/ (deletePreview doit le compter), puis
    // modification EXTERNE de Q3 Planning.md en gardant son frontmatter.
    fs.writeFileSync(path.join(WS_DIR, "Archive", "image.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    // Attente bornée : le watcher a pris en compte image.png (l'arbre la contient)
    // avant la modification externe de Q3, pour ne pas mêler leurs événements.
    const img = await waitFor(cdp, `window.__e2e.treeHas(${JSON.stringify(ctx.W)}, "image.png")`, 10000);
    record("disque-0", "watcher : image.png (écrite hors de l'app) visible dans l'arbre", !!img, img);
    const since = await cdp.eval("Date.now()");
    const q3File = path.join(WS_DIR, "Projects", "Q3 Planning.md");
    const { head } = frontmatter(q3File);
    const external = "contenu modifié externe hors de l'app, voir [[Note App v2]] et ==important==\n";
    fs.writeFileSync(q3File, head + external);
    await runPhase(cdp, "phase-2", `window.__e2e.phase2(${JSON.stringify(ctx)}, ${since}, ${JSON.stringify(external)})`);
    const p3 = await runPhase(cdp, "phase-3", `window.__e2e.phase3(${JSON.stringify(ctx)})`);
    ctx = p3.ctx;
    log("événements reçus (lancement 1) : " + JSON.stringify(ctx.eventCounts));
    await uiLog(cdp, "lancement-1", results.filter((r) => /^phase-[123]$/.test(r.phase)).length);
    await aiChecks(cdp, ctx);
    if (cdp.console.length) log("console (lancement 1) :\n  " + cdp.console.join("\n  "));
    cdp.close();
    await closeApp(child, "lancement-1");
    diskChecksRun1(ctx);

    // ---- lancement 2 : persistance
    log("== lancement 2 (même configuration)");
    child = liveChild = launch(exe, BASE_PORT + 1, path.join(RUN_DIR, "app-2.log"));
    appPids.push(child.pid);
    const a2 = await attach(BASE_PORT + 1, child, "lancement-2");
    cdp = a2.cdp;
    // L'interface rouvre le workspace actif et sa session (onglet Q3 Planning + panneau Note App v2).
    const ui2 = await waitFor(cdp, `(() => {
      const ws = document.querySelector('[data-testid="ws-button"],[data-testid="spine"]');
      const panes = [...document.querySelectorAll("section[data-page]")].map((s) => s.dataset.page);
      return ws && ws.textContent.includes("E2E") && panes.length === 2 ? { workspace: ws.textContent.trim(), panes } : null;
    })()`, 15000);
    record("lancement-2", "interface : workspace « E2E » rouvert, session restaurée (Q3 Planning + panneau Note App v2)",
      ui2 && ui2.panes[0] === "Q3 Planning" && ui2.panes[1] === "Note App v2", ui2 ?? a2.status);
    await runPhase(cdp, "phase-4", `window.__e2e.phase4(${JSON.stringify(ctx)})`);
    await uiLog(cdp, "lancement-2", results.filter((r) => r.phase === "phase-4").length);
    if (cdp.console.length) log("console (lancement 2) :\n  " + cdp.console.join("\n  "));
    cdp.close();
    await closeApp(child, "lancement-2");
    diskChecksRun2(ctx);
  } catch (e) {
    record("runner", "exception", false, e.stack || String(e));
  } finally {
    if (cdp) cdp.close();
    if (child && !child.exitInfo) { child.kill(); await sleep(1000); }
    for (const f of ["app-1.log", "app-2.log"]) {
      const p = path.join(RUN_DIR, f);
      if (fs.existsSync(p) && fs.statSync(p).size) log(`--- ${f}\n` + fs.readFileSync(p, "utf8").trim());
    }
    const pids = noteAppPids();
    record("nettoyage", "aucun process note-app restant", pids.length === 0, pids);
    if (watcher) {
      await sleep(800);
      watcher.stop();
      const byApp = watcher.launchedBy(appPids);
      record("nettoyage", "aucun claude.exe (ni fake-claude.exe) lancé par l'app pendant l'E2E (relevé des processus toutes les 300 ms)", byApp.length === 0,
        { appPids, byApp, releves: watcher.read().length });
    }
    await restoreConfig();
    if (!KEEP) {
      await rmRetry(WS_DIR);
      await rmRetry(exe);
    }
    fs.writeFileSync(path.join(RUN_DIR, "report.json"), JSON.stringify({ ctx, results }, null, 2));
  }
  const ko = results.filter((r) => !r.ok);
  log(`\n== ${results.length - ko.length}/${results.length} OK${ko.length ? ", KO : " + ko.map((r) => `[${r.phase}] ${r.name}`).join(" ; ") : ""}`);
  log(`rapport : ${path.join(RUN_DIR, "report.json")}${KEEP ? `  (workspace conservé : ${WS_DIR})` : ""}`);
  process.exit(ko.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(2); });
