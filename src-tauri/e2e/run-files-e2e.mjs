#!/usr/bin/env node
// E2E du mode fichier simple (docs/decisions-2026-12-16-fichier-simple.md) :
// vrai binaire lancé avec des fichiers en argument (comme « Ouvrir avec »),
// fenêtre « Fichiers » pilotée par CDP.
//
//   node src-tauri/e2e/run-files-e2e.mjs [--skip-build] [--keep] [--port 9353]
//
// Vérifie : démarrage à froid sans espace (aucun workspace ouvert), fichier
// intact tant qu'il n'est pas modifié, frappe enregistrée ~1 s après avec CRLF
// et BOM gardés, 2e lancement transmis à l'instance unique (nouvel onglet,
// même fichier réactivé), rechargement après une modification externe,
// fichier non UTF-8 en lecture seule et jamais réécrit, fermeture propre.
//
// Même garde que les autres E2E : configuration de l'utilisateur
// (%APPDATA% / %LOCALAPPDATA%\com.noteapp.desktop) mise de côté puis
// restaurée ; refus de démarrer si un process note-app tourne. Jamais la vraie
// CLI Claude (`launch` : doublure `NOTEAPP_FAKE_AI`).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { CONFIG_DIRS, Cdp, REPO_ROOT, build, closeApp, configGuard, findPageTarget, launch, log, noteAppPids, rmRetry, sleep, waitUiReady } from "./lib.mjs";

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const SKIP_BUILD = args.includes("--skip-build");
const KEEP = args.includes("--keep");
const PORT = Number(opt("--port")) || 9353;
const STAMP = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const RUN_DIR = path.join(os.tmpdir(), `note-files-e2e-${STAMP}`);
const DOCS = path.join(RUN_DIR, "docs");

const results = [];
function record(phase, name, ok, detail) {
  results.push({ phase, name, ok: !!ok, detail: detail ?? null });
  log(`${ok ? "OK  " : "KO  "} [${phase}] ${name}${ok || detail === undefined ? "" : " : " + JSON.stringify(detail)}`);
}

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const MD = path.join(DOCS, "Compte rendu.md");
const TXT = path.join(DOCS, "notes.txt");
const BAD = path.join(DOCS, "latin1.md");
const MD_BYTES = Buffer.concat([BOM, Buffer.from("---\r\nauteur: moi\r\n---\r\n# Réunion\r\n\r\nPoints abordés.\r\n", "utf8")]);
const TXT_BYTES = Buffer.from("ligne 1\nligne 2\n", "utf8");
// « café » en Latin-1 : pas de l'UTF-8 valide.
const BAD_BYTES = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0d, 0x0a]);

const read = (p) => fs.readFileSync(p);

async function waitFor(cdp, expr, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  let v;
  while (Date.now() < end) {
    v = await cdp.eval(expr).catch(() => null);
    if (v) return v;
    await sleep(100);
  }
  return v;
}

async function waitDisk(pred, timeoutMs = 6000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return true;
    await sleep(100);
  }
  return pred();
}

const tabs = (cdp) => cdp.eval(`[...document.querySelectorAll('[data-testid="files-tab"]')].map((b) => ({ name: b.textContent.trim(), on: b.getAttribute("aria-selected") === "true" }))`);
const activeEditor = `document.querySelector('[data-testid="file-editor"]:not([hidden]) .cm-content')`;

async function typeAtEnd(cdp, text) {
  await cdp.eval(`(() => { ${activeEditor}.focus(); return true; })()`);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "End", code: "End", windowsVirtualKeyCode: 35, modifiers: 2 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "End", code: "End", windowsVirtualKeyCode: 35, modifiers: 2 });
  await cdp.send("Input.insertText", { text });
}

async function scenario(cdp, exe) {
  // 1. Démarrage à froid : fenêtre « Fichiers », aucun espace.
  const ui = await waitUiReady(cdp);
  record("démarrage", "fenêtre prête", ui?.ui === true, ui);
  const first = await waitFor(cdp, `document.querySelector('[data-testid="files-title"]')?.textContent.trim()`);
  record("démarrage", "titre : nom du fichier", typeof first === "string" && first.includes("Compte rendu.md"), first);
  const noWs = await cdp.eval(`!document.querySelector('[data-testid="sidebar"],[data-testid="spine"],[data-testid="workspace-picker"]')`);
  record("démarrage", "ni barre latérale ni choix d'espace", noWs);
  const shown = await cdp.eval(`${activeEditor}?.textContent ?? ""`);
  record("démarrage", "frontmatter affiché tel quel", shown.includes("auteur: moi"), shown.slice(0, 120));

  // 2. Rien d'écrit sans modification.
  await sleep(2500);
  record("fidélité", "fichier ouvert non modifié : octets identiques", read(MD).equals(MD_BYTES));

  // 3. Frappe : enregistrée ~1 s après, CRLF et BOM gardés.
  await typeAtEnd(cdp, "Fin.");
  const saved = await waitDisk(() => read(MD).toString("utf8").includes("Fin."), 5000);
  const bytes = read(MD);
  const text = bytes.toString("utf8");
  record("enregistrement", "frappe écrite sur le disque", saved, text.slice(-40));
  record("enregistrement", "BOM gardé", bytes.subarray(0, 3).equals(BOM));
  record("enregistrement", "fins de ligne CRLF gardées", !/[^\r]\n/.test(text), JSON.stringify(text.slice(-40)));

  // 4. Instance unique : 2e lancement avec un autre fichier, puis avec le même.
  spawnSync(exe, [TXT], { cwd: RUN_DIR, timeout: 30000 });
  const two = await waitFor(cdp, `document.querySelectorAll('[data-testid="files-tab"]').length === 2`);
  const t2 = await tabs(cdp);
  record("instance unique", "2e lancement : nouvel onglet actif dans la même fenêtre", two && t2[1]?.on && t2[1]?.name.startsWith("notes.txt"), t2);
  spawnSync(exe, [MD], { cwd: RUN_DIR, timeout: 30000 });
  await waitFor(cdp, `[...document.querySelectorAll('[data-testid="files-tab"]')][0]?.getAttribute("aria-selected") === "true"`);
  const t3 = await tabs(cdp);
  record("instance unique", "même fichier : son onglet réactivé, pas de doublon", t3.length === 2 && t3[0].on, t3);
  record("fidélité", ".txt ouvert non modifié : octets identiques", read(TXT).equals(TXT_BYTES));

  // 5. Modification externe sans frappe en attente : rechargé.
  fs.writeFileSync(MD, Buffer.concat([BOM, Buffer.from("# Réunion\r\n\r\nModifié dehors.\r\n", "utf8")]));
  const reloaded = await waitFor(cdp, `(${activeEditor}?.textContent ?? "").includes("Modifié dehors.")`, 6000);
  record("externe", "modification externe rechargée dans l'éditeur", reloaded);
  const noConflict = await cdp.eval(`!document.querySelector('[data-testid="conflict-banner"]')`);
  record("externe", "pas de bandeau de conflit sans frappe en attente", noConflict);

  // 6. Non UTF-8 : lecture seule, jamais réécrit.
  spawnSync(exe, [BAD], { cwd: RUN_DIR, timeout: 30000 });
  const ro = await waitFor(cdp, `!!document.querySelector('[data-testid="files-readonly"]')`);
  record("lecture seule", "fichier non UTF-8 : bandeau de lecture seule", ro);
  await typeAtEnd(cdp, "x");
  await sleep(2000);
  record("lecture seule", "fichier non UTF-8 jamais réécrit", read(BAD).equals(BAD_BYTES));
}

async function main() {
  if (noteAppPids().length) throw new Error("un process note-app tourne déjà : fermez-le (instance unique) avant l'E2E");
  if (!SKIP_BUILD) build();
  fs.mkdirSync(DOCS, { recursive: true });
  fs.writeFileSync(MD, MD_BYTES);
  fs.writeFileSync(TXT, TXT_BYTES);
  fs.writeFileSync(BAD, BAD_BYTES);
  const exe = path.join(RUN_DIR, "note-app.exe");
  fs.copyFileSync(path.join(REPO_ROOT, "target", "debug", "note-app.exe"), exe);
  log(`dossier de travail : ${RUN_DIR}`);
  let child;
  let cdp;
  const guard = configGuard(STAMP, CONFIG_DIRS, { onAbort: () => child && !child.exitInfo && child.kill() });
  try {
    guard.backup();
    delete process.env.NOTEAPP_CLAUDE_PATH;
    child = launch(exe, PORT, path.join(RUN_DIR, "app.log"), RUN_DIR, { args: [MD] });
    const target = await findPageTarget(PORT, child);
    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Runtime.enable");
    await scenario(cdp, exe);
    if (cdp.console.length) log("console :\n  " + cdp.console.join("\n  "));
    cdp.close();
    cdp = null;
    await closeApp(child, record, "fermeture");
  } catch (e) {
    record("runner", "exception", false, e.stack || String(e));
  } finally {
    if (cdp) cdp.close();
    if (child && !child.exitInfo) {
      child.kill();
      await sleep(1000);
    }
    const lfile = path.join(RUN_DIR, "app.log");
    if (fs.existsSync(lfile) && fs.statSync(lfile).size) log("--- app.log\n" + fs.readFileSync(lfile, "utf8").trim());
    const pids = noteAppPids();
    record("nettoyage", "aucun process note-app restant", pids.length === 0, pids);
    await guard.restore(record);
    if (!KEEP) {
      await rmRetry(DOCS);
      await rmRetry(exe);
    }
    fs.writeFileSync(path.join(RUN_DIR, "report.json"), JSON.stringify({ results }, null, 2));
  }
  const ko = results.filter((r) => !r.ok);
  log(`\n== ${results.length - ko.length}/${results.length} OK${ko.length ? ", KO : " + ko.map((r) => `[${r.phase}] ${r.name}`).join(" ; ") : ""}`);
  log(`rapport : ${path.join(RUN_DIR, "report.json")}`);
  process.exit(ko.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
