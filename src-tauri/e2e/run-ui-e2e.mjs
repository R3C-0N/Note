#!/usr/bin/env node
// E2E de l'INTERFACE réelle : vrai binaire (front Svelte embarqué), vraie WebView2,
// pilotée comme un utilisateur (clics, saisie, raccourcis) par CDP, sur un workspace
// de démonstration créé dans %TEMP%. Captures d'écran PNG de la vraie fenêtre.
//
//   node src-tauri/e2e/run-ui-e2e.mjs [--skip-build] [--keep] [--port 9343] [--shots <dossier>]
//     (mise au point : [--ai-only] seulement l'assistant IA, [--skip-fallback] sans le 2e lancement sans WebGL)
//
// Assistant IA (1.4.0) : jamais la vraie CLI Claude. Réponses rejouées sans processus
// (`NOTEAPP_FAKE_AI`, feature `test-hooks`) ; tout claude.exe lancé par l'app est relevé
// (lib.mjs, `watchClaude`) et fait échouer l'E2E. 2e lancement (port + 1) avec
// `--disable-gpu --disable-webgl` : orbe en repli CSS.
//
// 1.5.0 : collage formaté dans l'éditeur par le VRAI presse-papiers Windows (rempli par
// PowerShell, Ctrl+V / Ctrl+Maj+V envoyés par CDP ; texte de l'utilisateur remis à la fin) ;
// pièces jointes de l'assistant au 3e lancement (port + 2) avec le faux CLI `fake-claude.exe`
// (`NOTEAPP_CLAUDE_PATH`), qui rapporte la ligne stream-json reçue (blocs image / document).
//
// La configuration de l'utilisateur (%APPDATA% / %LOCALAPPDATA%\com.noteapp.desktop)
// est mise de côté puis restaurée ; aucun process note-app ne reste. Code 0 si tout passe.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { CONFIG_DIRS, Cdp, REPO_ROOT, build, closeApp, configGuard, findPageTarget, launch, log, noteAppPids, rmRetry, sleep, waitUiReady, watchClaude } from "./lib.mjs";

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const SKIP_BUILD = args.includes("--skip-build");
// Mise au point seulement : --ai-only saute les scénarios d'avant l'assistant ; --skip-fallback, le lancement sans WebGL.
const AI_ONLY = args.includes("--ai-only");
const SKIP_FALLBACK = args.includes("--skip-fallback");
// Mise au point seulement : --only-150 ne joue que les scénarios de la 1.5.0 (collage formaté, pièces jointes de l'assistant).
const ONLY_150 = args.includes("--only-150");
const KEEP = args.includes("--keep");
const PORT = Number(opt("--port")) || 9343;
const STAMP = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
const RUN_DIR = path.join(os.tmpdir(), `note-ui-e2e-${STAMP}`);
const WS1 = path.join(RUN_DIR, "Notes perso");
const WS2 = path.join(RUN_DIR, "Travail");
const SHOTS = path.resolve(opt("--shots") || path.join(RUN_DIR, "captures"));
// Fichiers « de l'Explorateur » déposés par les scénarios d'import (dossier temporaire du run).
const SRC = path.join(RUN_DIR, "sources");

const results = [];
function record(phase, name, ok, detail) {
  results.push({ phase, name, ok: !!ok, detail });
  const d = detail === undefined ? "" : JSON.stringify(detail);
  log(`${ok ? "OK" : "KO"}  [${phase}] ${name}${!ok || phase.startsWith("disque") ? "\n      " + (d.length > 600 ? d.slice(0, 600) + "…" : d) : ""}`);
  return !!ok;
}

// ---------------------------------------------------------------- pilotage
let cdp;
const ev = (expr) => cdp.eval(expr);
const J = JSON.stringify;

async function waitFor(expr, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    let v = null;
    try { v = await ev(expr); } catch { v = null; }
    if (v || Date.now() > end) return v;
    await sleep(120);
  }
}

/** Centre (coordonnées CSS) d'un élément trouvé par une expression JS ; null s'il est absent ou invisible. */
async function center(elExpr) {
  return ev(`(() => { const el = (${elExpr}); if (!el) return null; el.scrollIntoView({ block: "nearest" });
    const r = el.getBoundingClientRect(); return r.width && r.height ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; })()`);
}
const $ = (sel) => `document.querySelector(${J(sel)})`;
const byText = (sel, text) => `[...document.querySelectorAll(${J(sel)})].find((e) => e.textContent.includes(${J(text)}))`;

async function mouse(type, x, y, extra = {}) {
  await cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1, ...extra });
}
async function clickAt(p, opts = {}) {
  const button = opts.right ? "right" : "left";
  await mouse("mouseMoved", p.x, p.y, { button: "none" });
  await mouse("mousePressed", p.x, p.y, { button, clickCount: opts.count ?? 1, modifiers: opts.modifiers ?? 0 });
  await mouse("mouseReleased", p.x, p.y, { button, clickCount: opts.count ?? 1, modifiers: opts.modifiers ?? 0 });
  await sleep(opts.wait ?? 250);
}
/** Centre d'un élément une fois immobile (fin d'un dépliage animé, d'une cascade…). */
async function stableCenter(elExpr) {
  let prev = await center(elExpr);
  for (let i = 0; i < 20; i++) {
    await sleep(50);
    const c = await center(elExpr);
    if (c && prev && Math.abs(c.x - prev.x) < 0.5 && Math.abs(c.y - prev.y) < 0.5) return c;
    prev = c;
  }
  return prev;
}
async function click(elExpr, opts) {
  // Pas dans un sous-arbre replié (`inert`, hauteur nulle) : seulement un élément réellement cliquable.
  const p = await waitFor(`(async () => { const el = (${elExpr}); if (!el || el.closest("[inert]")) return null; const r = el.getBoundingClientRect(); return r.width ? 1 : null; })()`, opts?.timeout ?? 6000);
  if (!p) throw new Error("élément introuvable : " + elExpr);
  await clickAt(await stableCenter(elExpr), opts);
}
async function hover(elExpr) {
  const p = await center(elExpr);
  if (p) await mouse("mouseMoved", p.x, p.y, { button: "none" });
  await sleep(450);
}

const KEYS = {
  Backspace: { code: "Backspace", vk: 8 },
  Enter: { code: "Enter", vk: 13, text: "\r" }, Escape: { code: "Escape", vk: 27 }, End: { code: "End", vk: 35 },
  k: { code: "KeyK", vk: 75 }, z: { code: "KeyZ", vk: 90 }, y: { code: "KeyY", vk: 89 }, w: { code: "KeyW", vk: 87 }, a: { code: "KeyA", vk: 65 },
  PageUp: { code: "PageUp", vk: 33 }, PageDown: { code: "PageDown", vk: 34 },
  ArrowRight: { code: "ArrowRight", vk: 39 }, 1: { code: "Digit1", vk: 49 }, 2: { code: "Digit2", vk: 50 },
  Tab: { code: "Tab", vk: 9 }, j: { code: "KeyJ", vk: 74 },
};
async function key(k, modifiers = 0) {
  const d = KEYS[k];
  const base = { key: k, code: d.code, windowsVirtualKeyCode: d.vk, nativeVirtualKeyCode: d.vk, modifiers };
  await cdp.send("Input.dispatchKeyEvent", { type: d.text && !modifiers ? "keyDown" : "rawKeyDown", ...base, ...(d.text && !modifiers ? { text: d.text } : {}) });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  await sleep(200);
}
const CTRL = 2;
const type = async (text) => { await cdp.send("Input.insertText", { text }); await sleep(150); };

/** Sélectionne `needle` dans l'éditeur de la colonne `pane` par un glisser de souris réel. */
async function dragSelect(paneSel, needle) {
  const pts = await ev(`(() => {
    const root = document.querySelector(${J(paneSel + " .cm-content")});
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n; (n = w.nextNode()); ) {
      const i = n.data.indexOf(${J(needle)});
      if (i < 0) continue;
      const r = document.createRange();
      r.setStart(n, i); r.setEnd(n, i + 1); const a = r.getBoundingClientRect();
      r.setStart(n, i + ${needle.length} - 1); r.setEnd(n, i + ${needle.length}); const b = r.getBoundingClientRect();
      return { x1: a.left + 1, y: (a.top + a.bottom) / 2, x2: b.right - 1 };
    }
    return null; })()`);
  if (!pts) throw new Error("texte introuvable dans l'éditeur : " + needle);
  await mouse("mouseMoved", pts.x1, pts.y, { button: "none" });
  await mouse("mousePressed", pts.x1, pts.y);
  for (let i = 1; i <= 5; i++) await mouse("mouseMoved", pts.x1 + ((pts.x2 - pts.x1) * i) / 5, pts.y, { buttons: 1 });
  await mouse("mouseReleased", pts.x2, pts.y);
  await sleep(350);
}

/** Ligne de l'arbre (`.row[data-node]`) visible : pas dans un dossier replié. */
const treeRow = (title) => `[...document.querySelectorAll('.row[data-node]')].find((e) => e.dataset.node === ${J(title)} && !e.closest("[inert]"))`;
/** Point d'une ligne de l'arbre : avant (haut), après (bas), dedans (milieu, dossier) ; « end » = sous la dernière ligne. */
async function treePoint(title, pos) {
  if (title === "end") return center(`document.querySelector("[data-drop-end]")`);
  // Ligne amenée au MILIEU de l'arbre : « nearest » la colle au bord de `.scroll`, dans la bande où
  // l'arbre défile tout seul pendant un glisser (EDGE, treeDrag.svelte.ts) ; le dépôt tomberait sur une autre ligne.
  return ev(`(() => { const el = ${treeRow(title)}; if (!el) return null; el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect(); const f = ${J(pos)} === "before" ? 0.12 : ${J(pos)} === "after" ? 0.88 : 0.5;
    return { x: r.left + Math.min(90, r.width / 2), y: r.top + r.height * f }; })()`);
}
// Glisser à la souris (pointeur réel par CDP, comme dragSelect) : appui, seuil franchi, trajet, relâché.
let dragAt = null;
async function dragStart(from) {
  // Point stable : juste après un dépliage animé, les lignes glissent encore (le glisser partirait d'une autre ligne).
  const p = await stableTreePoint(from, "middle");
  if (!p) throw new Error("ligne introuvable : " + from);
  await mouse("mouseMoved", p.x, p.y, { button: "none" });
  await mouse("mousePressed", p.x, p.y);
  await mouse("mouseMoved", p.x + 3, p.y + 4, { buttons: 1 }); // au-delà du seuil (4 px)
  dragAt = { x: p.x + 3, y: p.y + 4 };
  await sleep(60);
}
/** Point d'une ligne une fois immobile (fin d'un dépliage animé : les lignes glissent), comme stableCenter. */
async function stableTreePoint(title, pos) {
  let prev = await treePoint(title, pos);
  for (let i = 0; i < 20; i++) {
    await sleep(50);
    const c = await treePoint(title, pos);
    if (c && prev && Math.abs(c.x - prev.x) < 0.5 && Math.abs(c.y - prev.y) < 0.5) return c;
    prev = c;
  }
  return prev;
}
async function dragTo(title, pos, steps = 8) {
  const p = await stableTreePoint(title, pos);
  if (!p) throw new Error("ligne introuvable : " + title);
  for (let i = 1; i <= steps; i++) {
    await mouse("mouseMoved", dragAt.x + ((p.x - dragAt.x) * i) / steps, dragAt.y + ((p.y - dragAt.y) * i) / steps, { buttons: 1 });
    await sleep(25);
  }
  dragAt = p;
  await sleep(60);
}
async function dragEnd() {
  await mouse("mouseReleased", dragAt.x, dragAt.y);
  dragAt = null;
  await sleep(300);
}
/** Glisse la ligne `from` sur `to` (avant / après / dedans), garde `hold` ms (pendant lesquelles `during()` s'exécute), relâche. */
async function dragTree(from, to, pos, { hold = 0, during = null, escape = false } = {}) {
  await dragStart(from);
  await dragTo(to, pos);
  const t0 = Date.now();
  const r = during ? await during() : undefined;
  const left = hold - (Date.now() - t0);
  if (left > 0) await sleep(left);
  if (escape) await key("Escape");
  await dragEnd();
  return r;
}

async function shot(name, what, { keepToasts = false } = {}) {
  // Ferme les notifications restées d'une étape précédente (bouton « × » de chacune).
  for (let i = 0; i < (keepToasts ? 0 : 5); i++) {
    const p = await center(`document.querySelector('[aria-label="Fermer la notification"]')`);
    if (!p) break;
    await clickAt(p, { wait: 150 });
  }
  await sleep(450); // fin des animations (.in / .fadein / pilule)
  const r = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  const file = path.join(SHOTS, name);
  fs.writeFileSync(file, Buffer.from(r.data, "base64"));
  record("captures", `${name} — ${what}`, fs.statSync(file).size > 10000, { file, bytes: fs.statSync(file).size });
}

// ---------------------------------------------------------------- disque
const rd = (p) => fs.readFileSync(p, "utf8").replace(/^﻿/, "");
function body(file) {
  const t = rd(file);
  // Format du coeur : `---`, lignes, `---`, ligne vide, corps (note-core/src/frontmatter.rs).
  const m = /^---\r?\n[\s\S]*?\r?\n---\r?\n(?:\r?\n)?([\s\S]*)$/.exec(t);
  return { text: t, body: m ? m[1] : t, fm: m ? t.slice(0, t.length - m[1].length) : "" };
}
async function waitDisk(pred, timeoutMs = 6000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    let v = null;
    try { v = pred(); } catch { v = null; }
    if (v || Date.now() > end) return v;
    await sleep(150);
  }
}

// ---------------------------------------------------------------- dépôt de fichiers (Explorateur simulé)
/** PNG valide w×h d'une seule couleur (décodable par la WebView : `naturalWidth` = w). */
function png(w, h, [r, g, b]) {
  const chunk = (type, data) => {
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // 8 bits par canal
  ihdr[9] = 2; // RVB
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([r, g, b], y * (w * 3 + 1) + 1 + x * 3);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
/** Mêmes octets (les deux fichiers existent). */
const sameBytes = (a, b) => fs.existsSync(a) && fs.existsSync(b) && fs.readFileSync(a).equals(fs.readFileSync(b));
const lf = (s) => s.replace(/\r\n/g, "\n");

/**
 * Dépôt de fichiers de l'Explorateur simulé par CDP `Input.dispatchDragEvent`
 * (`data.files` = chemins absolus : la WebView2 en fait de vrais
 * `ICoreWebView2File`, lus par le handler Rust). dragEnter, dragOver répétés
 * pendant `hold` ms (dépliage au survol), `during()` puis drop au même point.
 * `modifiers` 8 = Maj (déplacer).
 */
async function dropFiles(p, files, { modifiers = 0, hold = 0, during = null } = {}) {
  const data = { items: [], files, dragOperationsMask: 1 | 16 };
  const drag = (type) => cdp.send("Input.dispatchDragEvent", { type, x: p.x, y: p.y, data, modifiers }, 15000);
  await drag("dragEnter");
  const end = Date.now() + hold;
  do {
    await drag("dragOver");
    await sleep(60);
  } while (Date.now() < end);
  const r = during ? await during() : undefined;
  await drag("drop");
  await sleep(300);
  return r;
}

// ---------------------------------------------------------------- contenu de démonstration
const Q3 = [
  "Trois paris pour le trimestre, chacun avec un résultat mesurable. Garder une surface réduite — **livrer, puis élargir.**",
  "",
  "## Objectifs",
  "",
  "- [x] Recherche plein texte dans tous les espaces",
  "- [ ] Exporter une note en PDF",
  "- [ ] Autosave sans conflit entre deux machines",
  "",
  "L'autosave dépend du travail de surveillance des fichiers décrit dans [[Note App]]. Ouvrir un lien l'empile à côté de cette note au lieu de la remplacer.",
  "",
].join("\n");
const NOTE_APP = [
  "Les fichiers Markdown restent la source de vérité. L'app est une loupe sur un dossier : rien n'est enfermé dans une base de données.",
  "",
  "## Surveillance des fichiers",
  "",
  "Surveiller le dossier de l'espace ; quand un fichier change sur le disque, recharger le panneau ouvert et garder le curseur où il était.",
  "",
].join("\n");

const SEED = `(async () => {
  const ipc = window.__TAURI_INTERNALS__;
  const inv = (c, a) => ipc.invoke(c, a);
  await inv("set_settings", { settings: { theme: "light", spellcheckEnabled: true, spellcheckLanguage: "fr-FR", sidebarCollapsed: false } });
  const travail = await inv("create_workspace", { path: ${J(WS2)}, name: "Travail" });
  const ws = await inv("create_workspace", { path: ${J(WS1)}, name: "Notes perso" });
  await inv("set_active_workspace", { id: ws.id });
  const W = ws.id;
  const folder = (parentId, title, icon) => inv("create_folder", { expectedWorkspaceId: W, parentId, title }).then(async (p) => (icon && await inv("update_icon", { expectedWorkspaceId: W, id: p.id, icon }), p));
  const page = async (parentId, title, icon, content) => {
    const p = await inv("create_page", { expectedWorkspaceId: W, parentId, title });
    if (icon) await inv("update_icon", { expectedWorkspaceId: W, id: p.id, icon });
    if (content) await inv("update_content", { expectedWorkspaceId: W, id: p.id, content });
    return p;
  };
  const journal = await folder(null, "Journal", "📓");
  const projets = await folder(null, "Projets", "📁");
  await page(journal.id, "18 novembre", null, "Revue de la semaine : la recherche tolère les fautes de frappe.\\n");
  await page(journal.id, "19 novembre", null, "Atelier maquette : panneaux empilés retenus.\\n");
  await page(journal.id, "20 novembre", null, "Brancher le front Svelte sur le backend Tauri.\\n");
  const q3 = await page(projets.id, "Planning T3", "🎯", ${J(Q3)});
  const app = await page(projets.id, "Note App", "🗒️", ${J(NOTE_APP)});
  const mixer = await page(projets.id, "Mixeur", "🎛️", "Tranche de console : gain, égaliseur, départs A/B, mute et solo. Tenir sur un écran.\\n");
  const lecture = await page(null, "Liste de lecture", "📖", "Un livre à la fois. Les notes vont sous chaque titre une fois terminé.\\n\\n- [x] Le Mythe de Sisyphe\\n- [ ] Les Années\\n- [ ] Vingt mille lieues sous les mers\\n");
  await page(null, "Idées", "💡", "- Raccourci pour épingler\\n- Thème sombre automatique le soir\\n");
  await inv("toggle_favorite", { expectedWorkspaceId: W, id: lecture.id });
  await inv("mark_opened", { expectedWorkspaceId: W, id: mixer.id });
  await inv("mark_opened", { expectedWorkspaceId: W, id: lecture.id });
  await inv("add_comment_thread", { expectedWorkspaceId: W, pageId: q3.id,
    anchor: { quote: "livrer, puis élargir.", prefix: "surface réduite — **", suffix: "**" }, body: "On garde ce principe pour la v2 ?", author: "Camille" });
  return { W, travail: travail.id, q3: q3.id, app: app.id, journal: journal.id, lecture: lecture.id, projets: projets.id };
})()`;

// ---------------------------------------------------------------- scénario
async function scenario(child) {
  const P = "ui";
  const step = async (name, fn) => {
    try {
      const r = await fn();
      return record(P, name, r?.ok ?? r, r?.detail ?? r);
    } catch (e) {
      return record(P, name, false, String(e && e.stack ? e.stack : e));
    }
  };

  // ---- premier lancement : aucun workspace
  const st = await waitUiReady(cdp);
  record(P, "premier lancement : écran de choix d'espace (aucun workspace enregistré)", st?.screen === "workspace-picker", st);
  await ev(`window.__TAURI_INTERNALS__.invoke("set_settings", { settings: { theme: "light", spellcheckEnabled: true, spellcheckLanguage: "fr-FR", sidebarCollapsed: false } })`);
  await ev("location.reload()").catch(() => {});
  await sleep(800);
  await waitUiReady(cdp);
  await shot("08-premier-lancement.png", "premier lancement, aucun espace : écran de choix");

  // ---- données de démonstration (vrai IPC), l'interface suit par les événements
  const ids = await ev(SEED);
  const q3File = path.join(WS1, "Projets", "Planning T3.md");
  await step("l'interface suit l'activation (workspace-changed) : barre latérale, arbre, récents, épinglées", async () => {
    // Les récents arrivent par événements pendant l'amorçage : on attend l'état final (sinon on lit un état intermédiaire).
    const v = await waitFor(`(() => {
      const ws = document.querySelector('[data-testid="ws-button"]')?.textContent.trim();
      const nodes = [...document.querySelectorAll("[data-node]")].map((e) => e.dataset.node);
      const recent = [...document.querySelectorAll("[data-recent]")].map((e) => e.dataset.recent);
      const favs = [...document.querySelectorAll("[data-fav]")].map((e) => e.dataset.fav);
      return ws === "Notes perso" && nodes.includes("Projets") && recent.length === 2 && recent[0] === "Liste de lecture" && favs.length === 1 ? { ws, nodes, recent, favs } : null;
    })()`, 10000) ?? (await ev(`({ recent: [...document.querySelectorAll("[data-recent]")].map((e) => e.dataset.recent), favs: [...document.querySelectorAll("[data-fav]")].map((e) => e.dataset.fav) })`));
    return { ok: v && v.ws === "Notes perso" && v.recent[0] === "Liste de lecture" && v.favs[0] === "Liste de lecture", detail: v };
  });

  await step("clic sur le dossier « Projets » : déplié, 3 pages", async () => {
    await click(`document.querySelector('[data-node="Projets"] .name')`);
    const v = await waitFor(`["Planning T3","Note App","Mixeur"].every((t) => document.querySelector('[data-node="' + t + '"]'))`);
    return { ok: v, detail: await ev(`[...document.querySelectorAll("[data-node]")].map((e) => e.dataset.node)`) };
  });

  const MAIN = 'section[data-page="Planning T3"]';
  await step("ouvrir « Planning T3 » : onglet, fil d'Ariane, rendu riche (cases, lien wiki, gras sans **)", async () => {
    await click(`document.querySelector('[data-node="Planning T3"] .name')`);
    const v = await waitFor(`(() => {
      const s = document.querySelector(${J(MAIN)}); if (!s) return null;
      const c = s.querySelector(".cm-content"); if (!c || !c.textContent.includes("Trois paris")) return null;
      return { tabs: [...document.querySelectorAll('[role="tab"]')].map((t) => t.textContent.trim()),
        crumb: s.querySelector(".crumb").textContent.trim(), title: s.querySelector("h1").textContent,
        boxes: s.querySelectorAll(".cm-task-box").length, checked: s.querySelectorAll(".cm-task-box:checked").length,
        wiki: [...s.querySelectorAll(".cm-wl")].map((e) => e.textContent), stars: c.textContent.includes("**"),
        h2: !!s.querySelector(".cm-md-h2"), edited: s.querySelector(".edited").textContent.trim() };
    })()`);
    return { ok: v && v.crumb === "Projets /" && v.title === "Planning T3" && v.boxes === 3 && v.checked === 1 && v.wiki[0] === "Note App" && !v.stars && v.h2 && /^Modifié/.test(v.edited), detail: v };
  });

  if (AI_ONLY || ONLY_150) {
    if (ONLY_150) {
      await htmlPasteScenarios(step, ids);
      await click(`document.querySelector('[data-node="Planning T3"] .name')`);
      await waitFor(`document.querySelector(${J(MAIN + " .cm-content")})?.textContent.includes("Trois paris")`);
    } else await aiScenarios(step, ids);
    await ev(`document.querySelector(${J(MAIN + " .cm-content")}).focus()`);
    await key("End", CTRL);
    await type(" Fin.");
    return { pendingAtClose: await ev(`document.querySelector(${J(MAIN)}).dataset.saveState`) };
  }

  await step("sélection à la souris ⇒ pilule de mise en forme", async () => {
    await dragSelect(MAIN, "Garder une surface réduite");
    const v = await waitFor(`!!document.querySelector('[data-testid="format-pill"]')`);
    return { ok: v, detail: v };
  });
  await shot("01-vue-principale.png", "vue principale : barre latérale (récents, épinglées, arbre), onglet, page riche, pilule de mise en forme sur la sélection");

  await step("pilule « Gras » ⇒ **…** dans le fichier, puis Ctrl+Z ⇒ fichier identique à l'original (octet près)", async () => {
    const before = body(q3File);
    await click(`document.querySelector('[data-testid="format-pill"] [aria-label="Gras"]')`);
    const bold = await waitDisk(() => body(q3File).body.includes("**Garder une surface réduite**") && body(q3File).body);
    await key("z", CTRL);
    const back = await waitDisk(() => body(q3File).body === before.body && body(q3File).body, 6000);
    const noTs = (fm) => fm.replace(/^updatedAt:.*$/m, "");
    const fmSame = noTs(body(q3File).fm) === noTs(before.fm);
    return { ok: bold && back === Q3 && fmSame, detail: { bold: !!bold, restoredExact: back === Q3, frontmatterSameExceptUpdatedAt: fmSame } };
  });

  await step("saisie au clavier ⇒ autosave débouncé : fichier = original + ajout, frontmatter intact", async () => {
    await ev(`document.querySelector(${J(MAIN + " .cm-content")}).focus()`);
    await key("End", CTRL);
    const t0 = Date.now();
    await key("Enter");
    await type("Ajouté depuis l'interface.");
    const early = body(q3File).body.includes("Ajouté depuis");
    const state = await ev(`document.querySelector(${J(MAIN)}).dataset.saveState`);
    const ok = await waitDisk(() => body(q3File).body === Q3 + "\nAjouté depuis l'interface.", 5000);
    return { ok: ok && !early, detail: { pendingState: state, writtenBeforeDebounce: early, ms: Date.now() - t0, body: body(q3File).body.slice(-60) } };
  });

  await step("clic sur une case à cocher ⇒ « - [x] Exporter… » sur le disque (un seul caractère change)", async () => {
    const before = body(q3File).body;
    await click(`document.querySelectorAll(${J(MAIN + " .cm-task-box")})[1]`);
    const ok = await waitDisk(() => body(q3File).body === before.replace("- [ ] Exporter", "- [x] Exporter"));
    return { ok, detail: body(q3File).body.split("\n").filter((l) => l.startsWith("- [")) };
  });

  await step("B2 : modification externe puis onglet fermé et rouvert ⇒ le nouveau panneau montre la version du disque (pas un texte diffusé périmé)", async () => {
    await sleep(900); // les frappes précédentes sont enregistrées (diffusées aux autres panneaux)
    const f = body(q3File);
    fs.writeFileSync(q3File, f.fm + f.body + "\nLigne externe B2.");
    const seen = await waitFor(`document.querySelector(${J(MAIN + " .cm-content")})?.textContent.includes("Ligne externe B2")`, 10000);
    await click(`[...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent.includes("Planning T3"))?.parentElement.querySelector(".x")`);
    await waitFor(`!document.querySelector(${J(MAIN)})`);
    await click(`document.querySelector('[data-node="Planning T3"] .name')`);
    await waitFor(`document.querySelector(${J(MAIN + " .cm-content")})?.textContent.includes("Trois paris")`);
    // Un AUTRE panneau enregistre pendant que le panneau recréé est affiché :
    // la diffusion ne doit pas lui réappliquer l'ancien texte de « Planning T3 ».
    await ev(`document.activeElement && document.activeElement.blur()`);
    await click(`document.querySelector(${J(MAIN + " .cm-wl")})`);
    const P2 = 'section.pane-stacked[data-page="Note App"]';
    await waitFor(`document.querySelector(${J(P2 + " .cm-content")})?.textContent.includes("source de vérité")`);
    await ev(`document.querySelector(${J(P2 + " .cm-content")}).focus()`);
    await key("End", CTRL);
    await type(" ");
    await waitFor(`document.querySelector(${J(P2)}).dataset.saveState === "idle"`, 5000);
    await sleep(600);
    const text = await ev(`document.querySelector(${J(MAIN + " .cm-content")}).textContent`);
    await click($('[data-testid="spine"]')); // referme le panneau
    await waitFor(`!document.querySelector("section.pane-stacked")`);
    return { ok: seen && text.includes("Ligne externe B2"), detail: { reloadedInPlace: seen, afterOtherPaneSaved: text.slice(-80) } };
  });

  await step("clic sur [[Note App]] ⇒ panneau empilé, barre latérale repliée en dos, « Lié depuis »", async () => {
    await click(`document.querySelector(${J(MAIN + " .cm-wl")})`);
    const v = await waitFor(`(() => {
      const p = document.querySelector('section.pane-stacked[data-page="Note App"]');
      if (!p || !p.querySelector(".cm-content")?.textContent.includes("source de vérité")) return null;
      return { spine: !!document.querySelector('[data-testid="spine"]'), sidebar: !!document.querySelector('[data-testid="sidebar"]'),
        crumb: p.querySelector(".crumb").textContent.trim(), backlinks: p.querySelector('[data-testid="backlinks"]')?.textContent.trim() };
    })()`);
    return { ok: v && v.spine && !v.sidebar && v.crumb === "Projets /" && /Planning T3/.test(v.backlinks), detail: v };
  });
  await ev(`document.activeElement && document.activeElement.blur()`);
  await shot("02-panneaux-empiles.png", "panneaux empilés : lien suivi ouvert à droite, navigation repliée en dos, « Lié depuis »");

  await step("clic sur le dos ⇒ panneaux refermés, barre latérale de retour (comme la maquette)", async () => {
    await click($('[data-testid="spine"]'));
    const v = await waitFor(`!!document.querySelector('[data-testid="sidebar"]') && !document.querySelector("section.pane-stacked")`);
    return { ok: v, detail: v };
  });

  await step("commentaires : panneau avec le fil existant, réponse au clavier ⇒ .note/comments", async () => {
    await click($(`${MAIN} [data-testid="comments-button"]`));
    await waitFor(`!!document.querySelector('[data-testid="comments-panel"] .thread')`);
    await click($('[data-testid="comments-panel"] .reply'));
    await type("Oui : c'est la règle pour chaque version.");
    await key("Enter");
    const v = await waitFor(`document.querySelector('[data-testid="comments-panel"]').textContent.includes("règle pour chaque version")`);
    const dir = path.join(WS1, ".note", "comments");
    const disk = await waitDisk(() => fs.readdirSync(dir).map((f) => rd(path.join(dir, f))).join("").includes("règle pour chaque version"));
    const hl = await ev(`document.querySelectorAll(${J(MAIN + " .cm-comment")}).length`);
    return { ok: v && disk && hl >= 1, detail: { panel: v, disk: !!disk, highlights: hl } };
  });

  await step("nouveau fil depuis la pilule (« ⋯ » puis Commenter) sur « Exporter une note en PDF »", async () => {
    await dragSelect(MAIN, "Exporter une note en PDF");
    await waitFor(`!!document.querySelector('[data-testid="format-pill"]')`);
    await hover(`document.querySelector('[data-testid="format-pill"] .dots')`);
    await click($('[data-testid="pill-comment"]'));
    await waitFor(`!!document.querySelector('[data-testid="comment-draft"]')`);
    await click($('[data-testid="comment-draft"]'));
    await type("Prévoir la mise en page A4 et les liens cliquables.");
    await click(byText('[data-testid="comments-panel"] button', "Commenter"));
    const v = await waitFor(`document.querySelectorAll('[data-testid="comments-panel"] article.thread').length === 2`);
    const n = await waitDisk(() => {
      const dir = path.join(WS1, ".note", "comments");
      const all = fs.readdirSync(dir).map((f) => rd(path.join(dir, f))).join("");
      return all.includes("mise en page A4") && all.includes("Exporter une note en PDF");
    });
    return { ok: v && n, detail: { threads: await ev(`document.querySelectorAll('[data-testid="comments-panel"] article.thread').length`), disk: !!n } };
  });
  await ev(`document.activeElement && document.activeElement.blur()`);
  await shot("04-commentaires.png", "commentaires : passages surlignés dans la page, colonne des fils (réponse, nouveau fil)");
  await click($('[aria-label="Fermer les commentaires"]'));

  await step("recherche Ctrl+K « surveilance » (faute) ⇒ « Note App » avec extrait surligné", async () => {
    await key("k", CTRL);
    for (const ch of "surveilance") await cdp.send("Input.insertText", { text: ch }); // frappe lettre à lettre
    await sleep(150);
    const typed = await ev(`document.querySelector('[data-testid="search-input"]').value`);
    if (typed !== "surveilance") throw new Error("saisie lettre à lettre altérée : " + typed);
    const v = await waitFor(`(() => { const r = document.querySelector('[data-testid="search-results"]'); if (!r) return null;
      const hits = [...r.querySelectorAll('[role="option"] .t')].map((e) => e.textContent); return hits.length ? { hits, marks: r.querySelectorAll("mark").length } : null; })()`);
    return { ok: v && v.hits.some((h) => h.startsWith("Note App")) && v.marks > 0, detail: v };
  });
  await shot("03-recherche.png", "recherche plein texte tolérante (« surveilance ») : résultats avec extraits surlignés");

  await step("Entrée ⇒ ouvre le résultat dans un onglet", async () => {
    const idx = await ev(`[...document.querySelectorAll('[data-testid="search-results"] [role="option"] .t')].findIndex((e) => e.textContent.startsWith("Note App"))`);
    for (let i = 0; i < idx; i++) await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 }), await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
    await key("Enter");
    const v = await waitFor(`(() => { const t = document.querySelector('[role="tab"][aria-selected="true"]'); return t && t.textContent.includes("Note App") ? [...document.querySelectorAll('[role="tab"]')].map((x) => x.textContent.trim()) : null; })()`);
    return { ok: v, detail: v };
  });

  const APP = 'section.main[data-page="Note App"]';
  const appFile = path.join(WS1, "Projets", "Note App.md");
  const PICKER = $('[data-testid="emoji-picker"]');
  await step("sélecteur d'icône de l'en-tête : monté dans <body>, au-dessus de la barre de mise en forme (elementFromPoint au centre et sur la bande commune = le sélecteur) ; Échap le ferme", async () => {
    await click($(`${APP} .bigicon`));
    const open = await waitFor(`!!${PICKER}`);
    await sleep(300);
    const r = await ev(`(() => { const p = ${PICKER}; const t = document.querySelector(${J(APP + ' [data-testid="format-toolbar"]')}); if (!p) return null;
      const a = p.getBoundingClientRect(), b = t?.getBoundingClientRect();
      const hit = (x, y) => { const e = document.elementFromPoint(x, y); return !!e && p.contains(e); };
      const cx = a.left + a.width / 2, cy = a.top + a.height / 2;
      const ix = b ? [Math.max(a.left, b.left), Math.min(a.right, b.right)] : null, iy = b ? [Math.max(a.top, b.top), Math.min(a.bottom, b.bottom)] : null;
      const overlap = !!b && ix[0] < ix[1] && iy[0] < iy[1];
      return { inBody: p.parentElement?.parentElement === document.body || p.parentElement === document.body, toolbar: !!t, center: hit(cx, cy), overlap,
        overlapHit: overlap ? hit((ix[0] + ix[1]) / 2, (iy[0] + iy[1]) / 2) : null, inWindow: a.left >= 0 && a.top >= 0 && a.right <= innerWidth && a.bottom <= innerHeight }; })()`);
    await key("Escape");
    const closed = await waitFor(`!${PICKER}`, 3000);
    return { ok: open && r && r.inBody && r.toolbar && r.center && r.overlapHit !== false && r.inWindow && closed, detail: { ...r, closed } };
  });

  await step("sélecteur d'icône (grande icône) ⇒ 🧭 dans le frontmatter", async () => {
    await click($(`${APP} .bigicon`));
    await waitFor(`!!document.querySelector('[data-testid="emoji-picker"]')`);
    await shot("10-selecteur-icone.png", "sélecteur d'icône de la page (suggestions, recherche, Retirer)");
    // Bouton d'un emoji : `aria-label` = son nom (« boussole »), l'emoji est dans `data-emoji` (EmojiPicker.svelte).
    await click($('[data-testid="emoji-picker"] [data-emoji="🧭"]'));
    const ok = await waitDisk(() => body(appFile).fm.includes("🧭"));
    const tab = await waitFor(`[...document.querySelectorAll('[role="tab"]')].some((t) => t.textContent.includes("🧭"))`);
    return { ok: ok && tab, detail: body(appFile).fm };
  });

  await step("arbre : clic sur l'icône d'une page (« Liste de lecture ») ⇒ sélecteur d'icône, la note ne s'ouvre pas (onglet actif inchangé) ; Échap le ferme", async () => {
    const tabs0 = await ev(`[...document.querySelectorAll('[role="tab"]')].filter((t) => !t.closest('[data-testid="emoji-picker"]')).map((t) => t.textContent.trim() + (t.getAttribute("aria-selected") === "true" ? "*" : ""))`);
    await click(`document.querySelector('[data-node="Liste de lecture"] .picbtn')`);
    const open = await waitFor(`!!${PICKER}`, 3000);
    const label = await ev(`document.querySelector('[data-node="Liste de lecture"] .picbtn')?.getAttribute("aria-label")`);
    await sleep(400);
    const tabs1 = await ev(`[...document.querySelectorAll('[role="tab"]')].filter((t) => !t.closest('[data-testid="emoji-picker"]')).map((t) => t.textContent.trim() + (t.getAttribute("aria-selected") === "true" ? "*" : ""))`);
    const opened = await ev(`!!document.querySelector('section[data-page="Liste de lecture"]')`);
    await key("Escape");
    const closed = await waitFor(`!${PICKER}`, 3000);
    return { ok: open && label === "Changer l'icône de Liste de lecture" && J(tabs0) === J(tabs1) && !opened && closed, detail: { open, label, tabs0, tabs1, opened, closed } };
  });

  await step("barre de mise en forme : boutons « Bloc de code », « Diagramme », « Tableau » présents (barre ou menu « Plus d'outils »), libellés accessibles", async () => {
    const r = await ev(`(() => { const bar = document.querySelector(${J(APP + ' [data-testid="format-toolbar"]')}); if (!bar) return null;
      return ["codeblock", "diagram", "table"].map((id) => { const b = bar.querySelector('[data-tool="' + id + '"]'); return { id, label: b?.getAttribute("aria-label") ?? null, visible: !!b && b.getBoundingClientRect().width > 0 }; }); })()`);
    const more = await ev(`!!document.querySelector(${J(APP + ' [data-testid="toolbar-more"]')})`);
    const want = { codeblock: "Bloc de code", diagram: "Diagramme", table: "Tableau" };
    const ok = !!r && r.every((b) => b.label === want[b.id]) && (r.every((b) => b.visible) || more);
    return { ok, detail: { r, more } };
  });

  await step("clic bien sous le texte (blanc de la page) ⇒ curseur dans l'éditeur, sur la dernière ligne", async () => {
    await ev(`(() => { document.activeElement?.blur?.(); const sc = document.querySelector(${J(APP + " .scroll")}); sc.scrollTop = sc.scrollHeight; })()`);
    await sleep(300);
    const pt = await ev(`(() => { const sc = document.querySelector(${J(APP + " .scroll")}); const lines = [...document.querySelectorAll(${J(APP + " .cm-line")})];
      const last = lines.at(-1).getBoundingClientRect(), s = sc.getBoundingClientRect(), c = document.querySelector(${J(APP + " .cm-content")}).getBoundingClientRect();
      // Sous tout le contenu de la page (texte, encadrés « Lié depuis »…) : le blanc du bas.
      const low = Math.max(last.bottom, ...[...document.querySelectorAll(${J(APP + " article > *")})].map((e) => e.getBoundingClientRect().bottom));
      const y = Math.min(s.bottom - 12, low + 60); const x = c.left + Math.min(200, c.width / 2);
      const e = document.elementFromPoint(x, y);
      return { x, y, gap: Math.round(y - last.bottom), below: Math.round(y - low), target: e ? e.tagName + "." + String(e.className).slice(0, 40) : null, onLine: !!e?.closest(".cm-line, .box, button, a") }; })()`);
    await clickAt(pt);
    const r = await ev(`(() => { const ed = document.querySelector(${J(APP + " .cm-editor")}); const sel = getSelection();
      const line = sel.focusNode && (sel.focusNode.nodeType === 1 ? sel.focusNode : sel.focusNode.parentElement)?.closest(".cm-line");
      const lines = [...ed.querySelectorAll(".cm-line")];
      return { focused: !!document.activeElement?.closest(${J(APP + " .cm-editor")}), lastLine: !!line && line === lines.at(-1) }; })()`);
    return { ok: pt.gap > 40 && pt.below > 20 && !pt.onLine && r.focused && r.lastLine, detail: { pt, ...r } };
  });

  await step("épingler (étoile) ⇒ section « Épinglées » + .note/favorites.json", async () => {
    await click($(`${APP} [data-testid="pin-button"]`));
    const v = await waitFor(`[...document.querySelectorAll("[data-fav]")].map((e) => e.dataset.fav).includes("Note App")`);
    const disk = await waitDisk(() => rd(path.join(WS1, ".note", "favorites.json")).includes(ids.app));
    return { ok: v && disk, detail: rd(path.join(WS1, ".note", "favorites.json")) };
  });

  await step("modification externe de « Note App.md » ⇒ le panneau recharge le texte", async () => {
    const f = body(appFile);
    fs.writeFileSync(appFile, f.fm + NOTE_APP + "\nAjout fait dans un autre éditeur.\n");
    const v = await waitFor(`document.querySelector(${J(APP + " .cm-content")})?.textContent.includes("autre éditeur")`, 10000);
    return { ok: v, detail: v };
  });

  // Frappe continue (le debounce n'expire jamais) pendant qu'un autre éditeur écrit le fichier.
  async function typeDuringExternalWrite(external) {
    await ev(`document.querySelector(${J(APP + " .cm-content")}).focus()`);
    await key("End", CTRL);
    let banner = false;
    for (let i = 0; i < 80 && !banner; i++) {
      await cdp.send("Input.insertText", { text: "z" });
      if (i === 2) fs.writeFileSync(appFile, body(appFile).fm + external);
      await sleep(150);
      banner = await ev(`!!document.querySelector(${J(APP + ' [data-testid="conflict-banner"]')})`);
    }
    await sleep(1600); // plus de deux fois le délai d'autosave
    return banner;
  }

  await step("B1 : modification externe pendant une frappe non envoyée ⇒ autosave suspendu (disque intact) ; « Recharger » = version du disque", async () => {
    const external = NOTE_APP + "\nModif externe concurrente 1.\n";
    const banner = await typeDuringExternalWrite(external);
    const diskWhileConflict = body(appFile).body;
    await click($(`${APP} [data-testid="conflict-reload"]`));
    const ed = await waitFor(`(() => { const t = document.querySelector(${J(APP + " .cm-content")}).textContent; return t.includes("concurrente 1") && !t.includes("zzz"); })()`);
    await sleep(1200);
    return {
      ok: banner && diskWhileConflict === external && ed && body(appFile).body === external,
      detail: { banner, diskKeptExternal: diskWhileConflict === external, editorReloaded: ed, diskTail: body(appFile).body.slice(-50) },
    };
  });

  await step("B1 : même conflit, « Garder ma version » ⇒ seule alors la version locale est écrite", async () => {
    const external = NOTE_APP + "\nModif externe concurrente 2.\n";
    const banner = await typeDuringExternalWrite(external);
    const diskWhileConflict = body(appFile).body;
    await click($(`${APP} [data-testid="conflict-keep"]`));
    const mine = await waitDisk(() => /concurrente 1\.\nz{3,}$/.test(body(appFile).body.trimEnd()) || body(appFile).body.includes("zzz"));
    return {
      ok: banner && diskWhileConflict === external && mine && !body(appFile).body.includes("concurrente 2"),
      detail: { banner, diskKeptExternal: diskWhileConflict === external, diskTail: body(appFile).body.slice(-60) },
    };
  });

  await step("C-a : conflit affiché ⇒ changer d'onglet puis revenir ⇒ texte local et bandeau toujours là, disque intact", async () => {
    await waitFor(`document.querySelector(${J(APP)}).dataset.saveState === "idle"`);
    const external = NOTE_APP + "\nModif externe concurrente 3.\n";
    const banner = await typeDuringExternalWrite(external);
    await click(byText('[role="tab"]', "Planning T3"));
    const away = await waitFor(`!document.querySelector(${J(APP)}) && !!document.querySelector(${J(MAIN)})`);
    await sleep(1200);
    const diskWhileAway = body(appFile).body;
    await click(byText('[role="tab"]', "Note App"));
    const back = await waitFor(`(() => {
      const s = document.querySelector(${J(APP)}); if (!s) return null;
      const t = s.querySelector(".cm-content")?.textContent ?? "";
      return t ? { banner: !!s.querySelector('[data-testid="conflict-banner"]'), local: t.includes("zzz") && !t.includes("concurrente 3") } : null;
    })()`);
    await sleep(1200);
    const diskAfterReturn = body(appFile).body;
    // le conflit se règle ensuite normalement (« Recharger » = version du disque)
    await click($(`${APP} [data-testid="conflict-reload"]`));
    const reloaded = await waitFor(`document.querySelector(${J(APP + " .cm-content")}).textContent.includes("concurrente 3")`);
    return {
      ok: banner && away && back && back.banner && back.local && diskWhileAway === external && diskAfterReturn === external && reloaded,
      detail: { banner, away, back, diskKeptExternal: diskWhileAway === external && diskAfterReturn === external, reloaded },
    };
  });

  await step("changement d'attributs seul (lecture seule puis écriture) pendant une frappe ⇒ pas de faux conflit, texte enregistré", async () => {
    await waitFor(`document.querySelector(${J(APP)}).dataset.saveState === "idle"`);
    await ev(`document.querySelector(${J(APP + " .cm-content")}).focus()`);
    await key("End", CTRL);
    let falseConflict = false;
    for (let i = 0; i < 20; i++) {
      await cdp.send("Input.insertText", { text: "y" });
      if (i === 2) fs.chmodSync(appFile, 0o444);
      if (i === 4) fs.chmodSync(appFile, 0o666);
      await sleep(150);
      falseConflict ||= await ev(`!!document.querySelector(${J(APP + ' [data-testid="conflict-banner"]')})`);
    }
    const saved = await waitDisk(() => body(appFile).body.includes("yyyyyyyyyyyyyyyyyyyy"), 8000);
    await sleep(800);
    falseConflict ||= await ev(`!!document.querySelector(${J(APP + ' [data-testid="conflict-banner"]')})`);
    return { ok: !falseConflict && saved, detail: { falseConflict, saved: !!saved } };
  });

  await step("B3 : écriture refusée (fichier en lecture seule) ⇒ texte gardé ; renommage refusé avec avertissement ; Ctrl+W demande confirmation (focus sur « Annuler ») ; après correction, Ctrl+W enregistre puis ferme", async () => {
    await waitFor(`document.querySelector(${J(APP)}).dataset.saveState === "idle"`);
    fs.chmodSync(appFile, 0o444);
    try {
      await ev(`document.querySelector(${J(APP + " .cm-content")}).focus()`);
      await key("End", CTRL);
      await type(" (échec B3)");
      const err = await waitFor(`!!document.querySelector(${J(APP + ' [data-testid="save-error"]')})`, 8000);
      // Renommer pendant qu'une modification n'est pas enregistrée : refusé, avec un avertissement.
      await click(`document.querySelector(${J(APP + " h1")})`);
      await key("a", CTRL);
      await type("Note App renommée");
      await key("Enter");
      const renameWarned = await waitFor(`[...document.querySelectorAll('[role="status"]')].some((t) => t.textContent.includes("Renommage annulé"))`, 6000);
      const notRenamed = fs.existsSync(appFile) && !fs.existsSync(path.join(WS1, "Projets", "Note App renommée.md"));
      const titleBack = await waitFor(`document.querySelector(${J(APP + " h1")}).textContent === "Note App"`);
      await key("w", CTRL);
      const dlg = await waitFor(`document.querySelector('[data-testid="confirm-dialog"]')?.textContent`, 8000);
      const focus = await ev(`document.activeElement?.dataset.testid ?? document.activeElement?.textContent`);
      await click($('[data-testid="confirm-cancel"]'));
      const stillOpen = await waitFor(`!!document.querySelector(${J(APP)})`);
      const notOnDisk = !body(appFile).body.includes("(échec B3)");
      fs.chmodSync(appFile, 0o666);
      await key("w", CTRL);
      const closed = await waitFor(`!document.querySelector(${J(APP)}) && !document.querySelector('[data-testid="confirm-dialog"]')`, 8000);
      const saved = await waitDisk(() => body(appFile).body.includes("(échec B3)"));
      return {
        ok: err && renameWarned && notRenamed && titleBack && /Fermer sans enregistrer/.test(dlg ?? "") && focus === "confirm-cancel" && stillOpen && notOnDisk && closed && saved,
        detail: { err, renameWarned, notRenamed, titleBack, dlg, focus, stillOpen, notOnDisk, closed, saved: !!saved },
      };
    } finally {
      try { fs.chmodSync(appFile, 0o666); } catch { /* absent */ }
    }
  });

  await step("R1 : écriture refusée (unsafeWrite) ⇒ onglet changé (brouillon gardé) ⇒ page supprimée dans l'app ⇒ brouillon purgé : renommer une autre page fonctionne", async () => {
    const mixFile = path.join(WS1, "Projets", "Mixeur.md");
    const MIX = 'section.main[data-page="Mixeur"]';
    // Fichier réécrit hors de l'app en Latin-1 (octet 0xE9 isolé) : le coeur ne le
    // réécrira jamais (encodage non reconnu ⇒ unsafeWrite).
    const { fm } = body(mixFile);
    fs.writeFileSync(mixFile, Buffer.concat([Buffer.from(fm, "utf8"), Buffer.from("Tranche de console : gain, ", "latin1"), Buffer.from([0xe9]), Buffer.from("galiseur.\r\n", "latin1")]));
    await sleep(1200);
    await click(`document.querySelector('[data-node="Mixeur"] .name')`);
    await waitFor(`!!document.querySelector(${J(MIX + " .cm-content")})`);
    await ev(`document.querySelector(${J(MIX + " .cm-content")}).focus()`);
    await key("End", CTRL);
    await type(" (brouillon R1)");
    const err = await waitFor(`document.querySelector(${J(MIX + ' [data-testid="save-error"]')})?.textContent`, 8000);
    await waitFor(`document.querySelector(${J(MIX)})?.dataset.saveState === "error"`, 8000);
    await sleep(800);
    await click(byText('[role="tab"]', "Planning T3")); // panneau détruit : brouillon gardé
    const away = await waitFor(`!document.querySelector(${J(MIX)})`);
    await sleep(500);
    // suppression dans l'app (menu contextuel ⇒ confirmation)
    await click(`document.querySelector('[data-node="Mixeur"] .name')`, { right: true });
    await click(byText('[data-testid="context-menu"] button', "Supprimer"));
    await waitFor(`!!document.querySelector('[data-testid="confirm-dialog"]')`);
    await click(byText('[data-testid="confirm-dialog"] button', "Supprimer"));
    const gone = await waitDisk(() => !fs.existsSync(mixFile), 6000);
    const goneUi = await waitFor(`!document.querySelector('[data-node="Mixeur"]')`, 6000);
    // renommer une autre page : aucun brouillon orphelin ne doit le bloquer
    await click(`document.querySelector('[data-node="Idées"] .name')`, { right: true });
    await click(byText('[data-testid="context-menu"] button', "Renommer"));
    await waitFor(`!!document.querySelector('[data-testid="prompt-dialog"] input')`);
    await key("a", CTRL);
    await type("Idées v2");
    await key("Enter");
    const renamed = await waitDisk(() => fs.existsSync(path.join(WS1, "Idées v2.md")), 6000);
    const warned = await ev(`[...document.querySelectorAll('[role="status"]')].some((t) => t.textContent.includes("Renommage annulé"))`);
    const noOrphanPrompt = !(await ev(`!!document.querySelector('[data-testid="confirm-dialog"]')`));
    return {
      ok: /Écriture refusée/.test(err ?? "") && away && gone && goneUi && !!renamed && !warned && noOrphanPrompt && !fs.existsSync(mixFile),
      detail: { err, away, gone: !!gone, goneUi, renamed: !!renamed, warned, noOrphanPrompt, recreated: fs.existsSync(mixFile) },
    };
  });

  await step("« Nouvelle note » ⇒ onglet, titre à renommer au clavier ⇒ fichier renommé + contenu", async () => {
    await click($('[data-testid="new-note"]'));
    await waitFor(`document.activeElement && document.activeElement.tagName === "H1"`);
    await type("Courses de la semaine");
    await key("Enter");
    await type("- [ ] Pain");
    await key("Enter"); // la liste continue toute seule (« - [ ] »)
    await type("Café");
    const f = path.join(WS1, "Courses de la semaine.md");
    // C1 : note neuve ⇒ fin de ligne de la plateforme (CRLF sous Windows, comme le
    // frontmatter écrit par le coeur) : aucun fichier mixte.
    const ok = await waitDisk(() => fs.existsSync(f) && body(f).body === "- [ ] Pain\r\n- [ ] Café", 8000);
    const raw = fs.existsSync(f) ? rd(f) : "";
    const mixed = /(^|[^\r])\n/.test(raw);
    const tree = await waitFor(`!!document.querySelector('[data-node="Courses de la semaine"]')`);
    return { ok: ok && !mixed && tree, detail: { exists: fs.existsSync(f), body: fs.existsSync(f) ? body(f).body : null, mixedLineEndings: mixed } };
  });

  await step("F1 : fichier supprimé puis recréé hors de l'app (< 1,5 s, comme git checkout) pendant une frappe ⇒ page toujours affichée et onglet ouvert, texte local conservé ; il finit sur le disque", async () => {
    const f = path.join(WS1, "Courses de la semaine.md");
    const C = 'section.main[data-page="Courses de la semaine"]';
    await waitFor(`document.querySelector(${J(C)})?.dataset.saveState === "idle"`, 8000);
    const original = fs.readFileSync(f); // octets exacts (frontmatter + corps)
    await ev(`document.querySelector(${J(C + " .cm-content")}).focus()`);
    await key("End", CTRL);
    let sawMissing = false;
    for (let i = 0; i < 24; i++) {
      await cdp.send("Input.insertText", { text: "v" });
      if (i === 2) fs.rmSync(f); // l'outil supprime…
      if (i === 8) fs.writeFileSync(f, original); // … puis recrée le fichier ~0,9 s plus tard
      await sleep(150);
      const probe = await ev(`(() => { const s = document.querySelector(${J(C)}); if (!s) return "pane-absent:" + [...document.querySelectorAll("section[data-page]")].map((x) => x.dataset.page).join("|"); const m = s.querySelector(".missing"); return m ? "missing:" + m.textContent.trim() : null; })()`);
      if (probe && !sawMissing) sawMissing = { i, probe };
    }
    await sleep(2500); // au-delà du délai de confirmation
    const state = await ev(`(() => {
      const s = document.querySelector(${J(C)}); if (!s) return null;
      return { missing: !!s.querySelector(".missing"), local: (s.querySelector(".cm-content")?.textContent ?? "").includes("vvvvvvvvvvvvvvvvvvvvvvvv"),
        conflict: !!s.querySelector('[data-testid="conflict-banner"]'), tabOpen: [...document.querySelectorAll('[role="tab"]')].some((t) => t.textContent.includes("Courses de la semaine")) };
    })()`);
    if (state?.conflict) await click($(`${C} [data-testid="conflict-keep"]`));
    const onDisk = await waitDisk(() => fs.existsSync(f) && body(f).body.includes("vvvvvvvvvvvvvvvvvvvvvvvv"), 8000);
    return {
      ok: !sawMissing && state && !state.missing && state.local && state.tabOpen && !!onDisk,
      detail: { sawMissing, state, onDisk: !!onDisk },
    };
  });

  await step("mode Markdown : texte brut (`**`, `- [x]`, `[[…]]`) visible ; retour en Richtext", async () => {
    await click(byText('[role="tab"]', "Planning T3"));
    await click(byText(`${MAIN} .seg button`, "Markdown"));
    const v = await waitFor(`(() => { const c = document.querySelector(${J(MAIN + " .cm-content")}); return c && c.closest(".cm-mode-markdown") ? c.textContent : null; })()`);
    await ev(`document.activeElement && document.activeElement.blur()`);
    await shot("09-mode-markdown.png", "mode Markdown : le texte exact du fichier (syntaxe visible)");
    await click(byText(`${MAIN} .seg button`, "Richtext"));
    return { ok: v && v.includes("**livrer, puis élargir.**") && v.includes("- [x] Exporter") && v.includes("[[Note App]]"), detail: v && v.slice(0, 160) };
  });

  await step("réglages : thème Sombre ⇒ <html data-theme=dark> + settings.json", async () => {
    await click($('[data-testid="settings-button"]'));
    await waitFor(`!!document.querySelector('[data-testid="settings"]')`);
    await shot("05-reglages.png", "réglages : thème, éditeur, barre latérale, correcteur orthographique, espace, raccourcis");
    await click($('[data-theme-choice="dark"]'));
    const v = await waitFor(`document.documentElement.dataset.theme === "dark"`);
    const disk = await waitDisk(() => JSON.parse(rd(path.join(process.env.APPDATA, "com.noteapp.desktop", "settings.json"))).theme === "dark");
    await key("Escape");
    return { ok: v && disk, detail: rd(path.join(process.env.APPDATA, "com.noteapp.desktop", "settings.json")) };
  });

  await step("correcteur : désactivé dans les réglages ⇒ spellcheck=false sur l'éditeur", async () => {
    await click($('[data-testid="settings-button"]'));
    await click($('[data-testid="spellcheck-toggle"]'));
    const off = await waitFor(`document.querySelector(${J(MAIN + " .cm-content")}).getAttribute("spellcheck") === "false"`);
    await click($('[data-testid="spellcheck-toggle"]'));
    const on = await waitFor(`document.querySelector(${J(MAIN + " .cm-content")}).getAttribute("spellcheck") === "true" && document.querySelector(${J(MAIN + " .cm-content")}).getAttribute("lang") === "fr-FR"`);
    await key("Escape");
    return { ok: off && on, detail: { off, on } };
  });

  await step("mise à jour inactive en E2E : aucun bandeau ni connexion réseau de l'app (recherche au démarrage passée) ; « Rechercher maintenant » ⇒ indisponible ; réglage « au démarrage » enregistré", async () => {
    // La recherche au démarrage part 4 s après le chargement (STARTUP_DELAY_MS) : déjà passée ici.
    // Binaire `test-hooks` : `DisabledSource` (updater.rs), aucun appel réseau ; le Rust le confirme.
    const banner = await ev(`!!document.querySelector('[data-testid="update-banner"]')`);
    const rust = await ev(`window.__TAURI_INTERNALS__.invoke("check_update")`);
    // Connexions TCP du processus de l'app (le plugin updater tournerait dans note-app.exe) : aucune hors boucle locale.
    const ps = spawnSync("powershell", ["-NoProfile", "-Command",
      // Aucune connexion : Get-NetTCPConnection lève ObjectNotFound (le cas attendu) ; toute autre erreur fait échouer l'étape.
      `try { $c = @(Get-NetTCPConnection -OwningProcess ${child.pid} -ErrorAction Stop) } catch { if ($_.CategoryInfo.Category -ne 'ObjectNotFound') { throw }; $c = @() }; $c | Where-Object { $_.RemoteAddress -notmatch '^(127\\.|::1$|0\\.0\\.0\\.0$|::$)' } | ForEach-Object { "$($_.RemoteAddress):$($_.RemotePort)" }`],
      { encoding: "utf8", timeout: 20000 });
    const remote = (ps.stdout || "").split(/\r?\n/).filter(Boolean);
    await click($('[data-testid="settings-button"]'));
    await waitFor(`!!document.querySelector('[data-testid="settings-updates"]')`);
    await click($('[data-testid="update-check-now"]'));
    const state = await waitFor(`(() => { const t = document.querySelector('[data-testid="update-manual-state"]')?.textContent ?? ""; return /indisponible/i.test(t) ? t : null; })()`);
    const toggle = () => ev(`document.querySelector('[data-testid="update-check-toggle"]').checked`);
    const on0 = await toggle();
    await click($('[data-testid="update-check-toggle"]'));
    const offDisk = await waitDisk(() => settingsOnDisk()?.updateCheckEnabled === false);
    const off = await toggle();
    await click($('[data-testid="update-check-toggle"]'));
    const onDisk = await waitDisk(() => settingsOnDisk()?.updateCheckEnabled === true);
    const on1 = await toggle();
    await key("Escape");
    const bannerAfter = await ev(`!!document.querySelector('[data-testid="update-banner"]')`);
    return {
      ok: !banner && !bannerAfter && rust?.status === "disabled" && ps.status === 0 && remote.length === 0 && !!state && on0 === true && !!offDisk && off === false && !!onDisk && on1 === true,
      detail: { banner, bannerAfter, rust, psStatus: ps.status, remote, state, on0, offDisk: !!offDisk, off, onDisk: !!onDisk, on1 },
    };
  });

  await step("thème sombre : panneaux empilés", async () => {
    await click(`document.querySelector(${J(MAIN + " .cm-wl")})`);
    const v = await waitFor(`!!document.querySelector('section.pane-stacked[data-page="Note App"]')`);
    await ev(`document.activeElement && document.activeElement.blur()`);
    return { ok: v, detail: v };
  });
  await shot("06-theme-sombre.png", "thème sombre : page + panneau empilé");
  await click($('[data-testid="spine"]'));

  await step("thème clair rétabli depuis les réglages", async () => {
    await click($('[data-testid="settings-button"]'));
    await click($('[data-theme-choice="light"]'));
    const v = await waitFor(`document.documentElement.dataset.theme === "light"`);
    await key("Escape");
    return { ok: v, detail: v };
  });

  await step("C2 : réglage « Replier la barre latérale » toujours effectif après un dépliage manuel du dos", async () => {
    const toggle = async () => {
      await click($('[data-testid="settings-button"]'));
      await click($('[data-testid="sidebar-collapse-toggle"]'));
      await key("Escape");
      await sleep(300);
    };
    const spine = () => ev(`!!document.querySelector('[data-testid="spine"]') && !document.querySelector('[data-testid="sidebar"]')`);
    await toggle(); // replier : on
    const s1 = await spine();
    await click($('[data-testid="spine"]')); // dépliage manuel (surcharge du workspace)
    const s2 = await ev(`!!document.querySelector('[data-testid="sidebar"]')`);
    await toggle(); // off
    await toggle(); // on à nouveau : doit replier
    const s3 = await spine();
    await click($('[data-testid="spine"]'));
    await toggle(); // off : état initial pour la suite
    const s4 = await ev(`!!document.querySelector('[data-testid="sidebar"]')`);
    return { ok: s1 && s2 && s3 && s4, detail: { collapsedBySetting: s1, expandedBySpine: s2, collapsedAgainBySetting: s3, restored: s4 } };
  });

  await step("menu du workspace ⇒ « Gérer les espaces… » ⇒ écran de choix (2 espaces)", async () => {
    await click($('[data-testid="ws-button"]'));
    await waitFor(`!!document.querySelector('[data-testid="workspace-menu"]')`);
    await shot("12-menu-workspace.png", "menu du sélecteur d'espace de travail");
    await click(byText('[data-testid="workspace-menu"] button', "Gérer les espaces"));
    const v = await waitFor(`(() => { const s = document.querySelector('[data-testid="workspace-picker"]'); return s ? [...s.querySelectorAll("[data-ws]")].map((e) => e.dataset.ws) : null; })()`);
    // Chemins affichés : dossier personnel abrégé en « ~ » (homeDir()), le compte n'apparaît pas ;
    // hors du dossier personnel (en CI, TEMP est sur un autre lecteur), chemin complet.
    const paths = await ev(`[...document.querySelectorAll('[data-testid="workspace-picker"] .path')].map((e) => ({ shown: e.textContent, full: e.title }))`);
    const home = process.env.USERPROFILE.toLowerCase();
    const shownOk = (p) => p.full.toLowerCase().startsWith(home + "\\")
      ? p.shown.startsWith("~\\") && !p.shown.toLowerCase().includes(home)
      : p.shown === p.full;
    const pathsOk = paths.length === 2 && paths.every(shownOk);
    return { ok: v && v.length === 2 && v.includes("Travail") && v.includes("Notes perso") && pathsOk, detail: { v, pathsOk, shown: paths.map((p) => p.shown.slice(0, 2)) } };
  });
  await shot("07-choix-workspace.png", "écran de choix d'espace : espaces enregistrés, ouvrir un dossier, créer un espace");

  await step("bascule vers « Travail » (vide) puis retour : session (onglets) restaurée", async () => {
    await click($('[data-ws="Travail"]'));
    const empty = await waitFor(`document.querySelector('[data-testid="ws-button"]')?.textContent.includes("Travail") && !!document.querySelector(".emptystate")`, 8000);
    await click($('[data-testid="ws-button"]'));
    await click(byText('[data-testid="workspace-menu"] button', "Notes perso"));
    const back = await waitFor(`(() => { const t = [...document.querySelectorAll('[role="tab"]')].map((x) => x.textContent.trim()); return document.querySelector('[data-testid="ws-button"]')?.textContent.includes("Notes perso") && t.length >= 3 ? t : null; })()`, 8000);
    // C3 : la lecture seule posée pendant la bascule est levée ensuite.
    const editable = await waitFor(`[...document.querySelectorAll(".cm-content")].length > 0 && [...document.querySelectorAll(".cm-content")].every((c) => c.getAttribute("contenteditable") === "true")`);
    return { ok: empty && back && back.some((t) => t.includes("Planning T3")) && editable, detail: { empty, back, editable } };
  });

  // ---- onglets : réordonner par glisser (pointeur réel) et au clavier
  const tabTitles = () => ev(`[...document.querySelectorAll('[data-testid="tabbar"] [role="tab"]')].map((t) => t.textContent.trim())`);
  const activeTabTitle = () => ev(`document.querySelector('[data-testid="tabbar"] [role="tab"][aria-selected="true"]')?.textContent.trim()`);
  const sessionTabs = () => {
    try {
      return JSON.parse(rd(path.join(process.env.APPDATA, "com.noteapp.desktop", "sessions", `${ids.W}.json`))).openTabs.map((t) => t.pageId);
    } catch {
      return null;
    }
  };
  /** Onglet de la barre dont le texte est EXACTEMENT `title` (pas une inclusion : « Note » ≠ « Note App »). */
  // Le texte d'un onglet porte l'icône de la page (« 🎯 Planning T3 ») ; son attribut `title` (TabBar.svelte) le titre seul.
  const tabExact = (title) => `[...document.querySelectorAll('[data-testid="tabbar"] [role="tab"]')].find((t) => t.textContent.trim() === ${J(title)} || t.title === ${J(title)})`;
  /** Centre du libellé de l'onglet d'index `i` (dans la barre). */
  const tabCenter = (i) => center(`document.querySelectorAll('[data-testid="tabbar"] [role="tab"]')[${i}]`);
  /** Glisse l'onglet `i` jusqu'au point `x` (même hauteur), `during` appelé avant le relâché ; `escape` : Échap avant le relâché. */
  async function dragTab(i, x, { during, escape } = {}) {
    const p = await tabCenter(i);
    if (!p) throw new Error("onglet introuvable : " + i);
    await mouse("mouseMoved", p.x, p.y, { button: "none" });
    await mouse("mousePressed", p.x, p.y);
    for (let k = 1; k <= 10; k++) {
      await mouse("mouseMoved", p.x + ((x - p.x) * k) / 10, p.y, { buttons: 1 });
      await sleep(25);
    }
    await sleep(250); // fin de l'écartement (180 ms)
    const seen = during ? await during() : null;
    if (escape) await key("Escape");
    await mouse("mouseReleased", x, p.y);
    await sleep(400);
    return seen;
  }

  await step("onglets : glisser le 1er onglet après le 2e ⇒ les onglets s'écartent pendant le glisser, ordre changé (barre et session), l'onglet glissé devient actif ; Ctrl+Maj+PgPréc le ramène", async () => {
    const t0 = await tabTitles();
    const active0 = await activeTabTitle();
    if (t0.length < 2) return { ok: false, detail: { raison: "au moins 2 onglets attendus", t0 } };
    const sess0 = await waitDisk(() => { const s = sessionTabs(); return s && s.length === t0.length ? s : null; });
    // Au-delà du milieu du 2e onglet (vers son bord droit).
    const r1 = await ev(`(() => { const r = document.querySelectorAll('[data-testid="tabbar"] [role="tab"]')[1].parentElement.getBoundingClientRect(); return { right: r.right }; })()`);
    const during = await dragTab(0, r1.right - 4, {
      during: () => ev(`(() => { const t = [...document.querySelectorAll('[data-testid="tabbar"] .tab[data-key]')];
        return { held: t[0]?.classList.contains("held"), shift1: t[1]?.style.transform, dragging: document.documentElement.classList.contains("dragging") }; })()`),
    });
    const t1 = await tabTitles();
    const active1 = await activeTabTitle();
    const sess1 = await waitDisk(() => { const s = sessionTabs(); return s && s[0] === sess0[1] && s[1] === sess0[0] ? s : null; });
    const leftovers = await ev(`({ dragging: document.documentElement.classList.contains("dragging"), moved: [...document.querySelectorAll('[data-testid="tabbar"] .tab[data-key]')].some((t) => t.style.transform) })`);
    // Retour à l'ordre d'origine au clavier : l'onglet déplacé (2e, actif) remonte d'un cran.
    await key("PageUp", CTRL | 8);
    const t2 = await waitFor(`(() => { const t = [...document.querySelectorAll('[data-testid="tabbar"] [role="tab"]')].map((x) => x.textContent.trim()); return t[0] === ${J(t0[0])} ? t : null; })()`);
    const active2 = await activeTabTitle();
    await click(tabExact(active0)); // onglet actif d'origine rétabli pour la suite
    const active3 = await activeTabTitle();
    const swapped = t1[0] === t0[1] && t1[1] === t0[0] && t1.slice(2).join("|") === t0.slice(2).join("|");
    return {
      ok: during?.held && /translateX\(-/.test(during.shift1 ?? "") && during.dragging && swapped && active1 === t0[0] && !!sess1 && !leftovers.dragging && !leftovers.moved && t2 && t2.join("|") === t0.join("|") && active2 === t0[0] && active3 === active0,
      detail: { t0, t1, t2, active0, active1, active2, active3, during, sess0, sess1, leftovers },
    };
  });

  await step("onglets : Échap pendant le glisser d'un onglet ⇒ ordre inchangé, onglet actif inchangé (aucun clic)", async () => {
    const t0 = await tabTitles();
    const active0 = await activeTabTitle();
    if (t0.length < 2) return { ok: false, detail: { raison: "au moins 2 onglets attendus", t0 } };
    const r1 = await ev(`document.querySelectorAll('[data-testid="tabbar"] [role="tab"]')[1].parentElement.getBoundingClientRect().right`);
    await dragTab(0, r1 - 4, { escape: true });
    await sleep(300);
    const t1 = await tabTitles();
    const active1 = await activeTabTitle();
    const moved = await ev(`[...document.querySelectorAll('[data-testid="tabbar"] .tab[data-key]')].some((t) => t.style.transform)`);
    return { ok: t1.join("|") === t0.join("|") && active1 === active0 && !moved, detail: { t0, t1, active0, active1, moved } };
  });

  // ---- glisser-déposer dans l'arbre (pointeur réel)
  const sortOrder = (file) => Number(/^sortOrder:\s*(-?\d+)/m.exec(body(file).fm)?.[1]);
  const visibleRows = () => ev(`[...document.querySelectorAll('.row[data-node]')].filter((e) => !e.closest("[inert]")).map((e) => e.dataset.node)`);
  const toastCount = () => ev(`document.querySelectorAll('[role="status"]').length`);
  const ensureExpanded = async (title, open) => {
    const sel = `document.querySelector('.row[data-node="${title}"] .name')`;
    if ((await ev(`${sel}.getAttribute("aria-expanded")`)) !== String(open)) await click(sel);
    await waitFor(`${sel}.getAttribute("aria-expanded") === "${open}"`);
    await sleep(400); // fin du dépliage animé
  };
  const snapshot = () => {
    const list = (d) => fs.readdirSync(d).filter((f) => !f.startsWith(".")).sort();
    const orders = (d) => list(d).filter((f) => f.endsWith(".md") && f !== "_index.md").map((f) => `${f}:${sortOrder(path.join(d, f))}`);
    return JSON.stringify({ root: list(WS1), projets: list(path.join(WS1, "Projets")), journal: orders(path.join(WS1, "Journal")), projetsOrder: orders(path.join(WS1, "Projets")) });
  };

  await step("glisser-déposer : réordonner dans « Journal » (« 20 novembre » avant « 18 novembre ») ⇒ sortOrder sur le disque et ordre de l'arbre", async () => {
    await ensureExpanded("Journal", true);
    const J1 = (t) => path.join(WS1, "Journal", t + ".md");
    const before = ["18 novembre", "19 novembre", "20 novembre"].map((t) => sortOrder(J1(t)));
    await dragTree("20 novembre", "18 novembre", "before", { hold: 150 });
    const disk = await waitDisk(() => sortOrder(J1("20 novembre")) === 0 && sortOrder(J1("18 novembre")) === 1 && sortOrder(J1("19 novembre")) === 2);
    const dom = await waitFor(`(() => { const o = [...document.querySelectorAll('.row[data-node]')].map((e) => e.dataset.node).filter((t) => / novembre$/.test(t)); return o.join("|") === "20 novembre|18 novembre|19 novembre" ? o : null; })()`);
    return { ok: !!disk && !!dom, detail: { before, after: ["18 novembre", "19 novembre", "20 novembre"].map((t) => `${t}:${sortOrder(J1(t))}`), dom } };
  });

  await step("glisser-déposer refusé : « Projets » sur son enfant « Planning T3 » ⇒ indication de refus pendant le glisser, rien de déplacé, aucune notification", async () => {
    await ensureExpanded("Projets", true);
    const disk0 = snapshot();
    const toasts0 = await toastCount();
    const during = await dragTree("Projets", "Planning T3", "before", {
      hold: 300,
      during: () => waitFor(`(() => { const r = document.querySelector('[data-drop="refuse"]'); return r ? { on: r.dataset.node, refuseCursor: document.documentElement.classList.contains("drag-refuse") } : null; })()`, 2000),
    });
    await sleep(700);
    const disk1 = snapshot();
    const toasts1 = await toastCount();
    const leftovers = await ev(`({ hints: document.querySelectorAll("[data-drop]:not([data-drop=''])").length, ghost: !!document.querySelector('[data-testid="drag-ghost"]'), dragging: document.documentElement.classList.contains("dragging") })`);
    return {
      ok: during?.on === "Planning T3" && during.refuseCursor && disk0 === disk1 && toasts1 === toasts0 && !leftovers.hints && !leftovers.ghost && !leftovers.dragging,
      detail: { during, unchanged: disk0 === disk1, toasts0, toasts1, leftovers },
    };
  });

  await step("glisser-déposer : Échap pendant un glisser ⇒ annulé, rien de déplacé, l'onglet actif reste", async () => {
    const disk0 = snapshot();
    const tab0 = await ev(`document.querySelector('[role="tab"][aria-selected="true"]')?.textContent.trim()`);
    const during = await dragTree("Liste de lecture", "Journal", "inside", {
      hold: 150, escape: true,
      during: () => waitFor(`document.querySelector('.row[data-node="Journal"]')?.dataset.drop === "inside"`, 2000),
    });
    const after = await ev(`({ hints: document.querySelectorAll("[data-drop]:not([data-drop=''])").length, ghost: !!document.querySelector('[data-testid="drag-ghost"]'), dragging: document.documentElement.classList.contains("dragging") })`);
    await sleep(700);
    const disk1 = snapshot();
    const tab1 = await ev(`document.querySelector('[role="tab"][aria-selected="true"]')?.textContent.trim()`);
    return { ok: during && disk0 === disk1 && tab0 === tab1 && !after.hints && !after.ghost && !after.dragging, detail: { insideHintBeforeEscape: during, unchanged: disk0 === disk1, tab0, tab1, after } };
  });

  await step("glisser-déposer : Échap puis relâché sur la ligne de départ ⇒ aucun clic (dossier ni plié ni déplié, onglet actif inchangé)", async () => {
    const tabNow = () => ev(`document.querySelector('[role="tab"][aria-selected="true"]')?.textContent.trim()`);
    const expandedNow = (t) => ev(`document.querySelector('.row[data-node="${t}"] .name').getAttribute("aria-expanded")`);
    const res = {};
    // Un dossier (un clic le plierait) puis une page non active (un clic l'ouvrirait).
    for (const from of ["Journal", "Liste de lecture"]) {
      const tab0 = await tabNow();
      const exp0 = from === "Journal" ? await expandedNow(from) : null;
      const origin = await stableTreePoint(from, "middle");
      await dragStart(from);
      await dragTo("Projets", "before");
      await key("Escape");
      const cancelled = await ev(`!document.documentElement.classList.contains("dragging") && !document.querySelector('[data-testid="drag-ghost"]')`);
      // Retour sur la ligne de départ, bouton toujours enfoncé, après un délai (bien plus que setTimeout(0)).
      for (let i = 1; i <= 6; i++) {
        await mouse("mouseMoved", dragAt.x + ((origin.x - dragAt.x) * i) / 6, dragAt.y + ((origin.y - dragAt.y) * i) / 6, { buttons: 1 });
        await sleep(25);
      }
      dragAt = origin;
      await sleep(250);
      await dragEnd();
      await sleep(300);
      res[from] = { cancelled, tab0, tab1: await tabNow(), exp0, exp1: from === "Journal" ? await expandedNow(from) : null };
    }
    const ok = Object.values(res).every((r) => r.cancelled && r.tab0 === r.tab1 && r.exp0 === r.exp1);
    return { ok, detail: res };
  });

  await step("glisser-déposer : « Liste de lecture » (frappe non envoyée) sur « Projets » replié ⇒ déplié après ~400 ms ; déposée avant « Note App » ⇒ fichier déplacé, texte gardé, sortOrder, lien réécrit ; onglet et panneau toujours ouverts", async () => {
    // Préparation par l'IPC : « 18 novembre » pointe vers « Liste de lecture » (wiki + Markdown relatif).
    const n18 = path.join(WS1, "Journal", "18 novembre.md");
    await ev(`(async () => {
      const inv = (c, a) => window.__TAURI_INTERNALS__.invoke(c, a);
      const W = ${J(ids.W)};
      const find = (ns, t) => { for (const n of ns) { if (n.title === t) return n; const c = find(n.children, t); if (c) return c; } return null; };
      const p = find(await inv("get_tree", { expectedWorkspaceId: W }), "18 novembre");
      await inv("update_content", { expectedWorkspaceId: W, id: p.id, content: "Revue de la semaine : voir [[Liste de lecture]] et [la liste](../Liste%20de%20lecture.md).\\n" });
    })()`);
    await ensureExpanded("Projets", false);
    const LL = 'section.main[data-page="Liste de lecture"]';
    await click(`document.querySelector('.row[data-node="Liste de lecture"] .name')`);
    await waitFor(`document.querySelector(${J(LL + " .cm-content")})?.textContent.includes("Un livre")`);
    await ev(`document.querySelector(${J(LL + " .cm-content")}).focus()`);
    await key("End", CTRL);
    const typed = " Relu en novembre.";
    await type(typed);
    await dragStart("Liste de lecture");
    // Le glisser commence avant l'autosave : le texte tapé n'est pas encore sur le disque.
    const unsentAtStart = !body(path.join(WS1, "Liste de lecture.md")).body.includes(typed.trim());
    // Délai de dépliage mesuré dans la page : de la PREMIÈRE apparition de data-drop="inside"
    // sur « Projets » au passage de aria-expanded à "true" (pas depuis la fin de dragTo).
    await ev(`(() => {
      const row = document.querySelector('.row[data-node="Projets"]'), name = row.querySelector(".name");
      const t = (window.__unfold = { inside: null, expanded: null, expandedAtInside: null });
      const look = () => {
        if (t.inside === null && row.dataset.drop === "inside") { t.inside = performance.now(); t.expandedAtInside = name.getAttribute("aria-expanded") === "true"; }
        if (t.expanded === null && name.getAttribute("aria-expanded") === "true") t.expanded = performance.now();
        if (t.inside !== null && t.expanded !== null) mo.disconnect();
      };
      const mo = new MutationObserver(look);
      mo.observe(row, { attributes: true, attributeFilter: ["data-drop"] });
      mo.observe(name, { attributes: true, attributeFilter: ["aria-expanded"] });
    })()`);
    await dragTo("Projets", "inside");
    const unfoldT = await waitFor(`(() => { const t = window.__unfold; return t.inside !== null && t.expanded !== null ? t : null; })()`, 3000);
    const expandedAtArrival = unfoldT ? unfoldT.expandedAtInside : null;
    const unfolded = !!unfoldT;
    const unfoldMs = unfoldT ? Math.round(unfoldT.expanded - unfoldT.inside) : null;
    const insideHint = await ev(`document.querySelector('.row[data-node="Projets"]')?.dataset.drop`);
    await shot("13-glisser-deposer.png", "glisser-déposer : pilule fantôme, dossier « Projets » déplié au survol et surligné (dépôt dedans)", { keepToasts: true });
    await dragTo("Note App", "before");
    const lineHint = await ev(`document.querySelector('.row[data-node="Note App"]')?.dataset.drop`);
    await dragEnd();
    const moved = path.join(WS1, "Projets", "Liste de lecture.md");
    const ok = await waitDisk(() => fs.existsSync(moved) && !fs.existsSync(path.join(WS1, "Liste de lecture.md")) && body(moved).body.includes(typed.trim()), 8000);
    const orders = ["Planning T3", "Liste de lecture", "Note App"].map((t) => sortOrder(path.join(WS1, "Projets", t + ".md")));
    const link = await waitDisk(() => { const b = body(n18).body; return b.includes("[[Liste de lecture]]") && b.includes("[la liste](../Projets/Liste%20de%20lecture.md)") && b; });
    const ui = await waitFor(`(() => {
      const tab = [...document.querySelectorAll('[role="tab"]')].some((t) => t.textContent.includes("Liste de lecture"));
      const s = document.querySelector(${J(LL)}); if (!s || !tab) return null;
      const order = [...document.querySelectorAll('.row[data-node]')].filter((e) => !e.closest("[inert]")).map((e) => e.dataset.node);
      const i = order.indexOf("Projets");
      const crumb = s.querySelector(".crumb")?.textContent.trim();
      // Fil d'Ariane mis à jour après le déplacement (événement) : on attend « Projets / » plutôt que lire l'état de passage.
      return crumb === "Projets /" ? { tab, pane: true, crumb, text: s.querySelector(".cm-content").textContent.includes(${J(typed.trim())}), projets: order.slice(i + 1, i + 4) } : null;
    })()`, 6000) ?? (await ev(`document.querySelector(${J(LL)})?.querySelector(".crumb")?.textContent.trim() ?? null`));
    await click(byText('[role="tab"]', "Planning T3")); // la suite du scénario part de « Planning T3 »
    return {
      ok: unsentAtStart && expandedAtArrival === false && unfolded && unfoldMs >= 350 && unfoldMs < 1500 && insideHint === "inside" && lineHint === "before" && !!ok && orders.join(",") === "0,1,2" && !!link && ui?.crumb === "Projets /" && ui.text && ui.projets.join("|") === "Planning T3|Liste de lecture|Note App",
      detail: { unsentAtStart, expandedAtArrival, unfolded, unfoldMs, insideHint, lineHint, moved: !!ok, orders, link: link || body(n18).body, ui },
    };
  });

  await step("supprimer « Journal » : aperçu ⇒ confirmation (4 pages et 1 pièce jointe, aucun autre fichier) ⇒ dossier supprimé", async () => {
    fs.writeFileSync(path.join(WS1, "Journal", "photo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    // Le watcher relit l'arbre : attendre la ligne de la pièce jointe sous « Journal »
    // (montée même repliée, déjà dépliée plus haut) plutôt qu'un délai fixe.
    const seen = await waitFor(`[...document.querySelectorAll('.row[data-attachment]')].some((e) => e.dataset.node === "photo.png" && e.closest(".fnode")?.querySelector('.row[data-node="Journal"]'))`, 8000);
    await click(`document.querySelector('[data-node="Journal"] .name')`, { right: true });
    await click(byText('[data-testid="context-menu"] button', "Supprimer"));
    const d = await waitFor(`document.querySelector('[data-testid="confirm-dialog"]')?.textContent`);
    const focus = await ev(`document.activeElement?.dataset.testid ?? null`); // action dangereuse : focus sur « Annuler »
    await shot("11-confirmation-suppression.png", "suppression d'un dossier : confirmation avec pages et fichiers non-pages");
    await click(byText('[data-testid="confirm-dialog"] button', "Supprimer"));
    const gone = await waitDisk(() => !fs.existsSync(path.join(WS1, "Journal")), 6000);
    const ui = await waitFor(`!document.querySelector('[data-node="Journal"]')`);
    return { ok: seen && d && /4 pages et 1 pièce jointe/.test(d) && !/autre fichier/.test(d) && focus === "confirm-cancel" && gone && ui, detail: { seen, d, focus } };
  });

  await step("lien vers une page inexistante ⇒ proposition de création ⇒ page créée et ouverte à côté", async () => {
    await ev(`document.querySelector(${J(MAIN + " .cm-content")}).focus()`);
    await key("End", CTRL);
    await type(" Voir aussi [[Rétrospective]].");
    await ev(`document.activeElement.blur()`);
    await sleep(300);
    await click(`[...document.querySelectorAll(${J(MAIN + " .cm-wl")})].find((e) => e.textContent.includes("Rétrospective"))`);
    await waitFor(`!!document.querySelector('[data-testid="confirm-dialog"]')`);
    await click(byText('[data-testid="confirm-dialog"] button', "Créer la page"));
    const v = await waitFor(`!!document.querySelector('section.pane-stacked[data-page="Rétrospective"]')`);
    const f = await waitDisk(() => fs.existsSync(path.join(WS1, "Projets", "Rétrospective.md")));
    await click($('[data-testid="spine"]'));
    return { ok: v && f, detail: { pane: v, file: !!f } };
  });

  await importScenarios(step, ids);

  await step("tâche cochée sur plusieurs lignes visuelles : chaque ligne barrée en son milieu (span en ligne dans .cm-task-text), texte grisé comme une tâche d'une ligne", async () => {
    const LONG = "Quand on ouvre la page d'accueil, le tableau n'affiche pas un chargement. Aussi, on se retrouve avec les données précédemment chargées mais quand on change de base, il faut tout recharger à la main avant de pouvoir continuer.";
    const TASKS = `- [x] Retirer la version matérielle des certificats\n- [x] ${LONG}\n- [x] Trier les appareils « en cours » en premier\n- [ ] ${LONG}\n`;
    await ev(`(async () => { const inv = (c, a) => window.__TAURI_INTERNALS__.invoke(c, a);
      const p = await inv("create_page", { expectedWorkspaceId: ${J(ids.W)}, parentId: null, title: "Tâches longues" });
      await inv("update_content", { expectedWorkspaceId: ${J(ids.W)}, id: p.id, content: ${J(TASKS)} }); })()`);
    await waitFor(`!!document.querySelector('[data-node="Tâches longues"] .name')`, 8000);
    await click(`document.querySelector('[data-node="Tâches longues"] .name')`);
    const TP = 'section[data-page="Tâches longues"]';
    await waitFor(`document.querySelectorAll(${J(TP + " .cm-line.cm-md-task")}).length === 4`, 8000);
    await sleep(900); // fin de l'animation du trait
    const v = await ev(`[...document.querySelectorAll(${J(TP + " .cm-line.cm-md-task")})].map((line) => {
      const text = [...line.children].find((c) => c.classList.contains("cm-task-text"));
      const inner = text && text.firstElementChild;
      const strike = line.querySelector(".cm-task-strike"); // mesuré même mal placé (diagnostic)
      const s = strike ? getComputedStyle(strike) : null;
      const rects = strike ? [...strike.getClientRects()].filter((r) => r.width > 1) : [];
      return { done: line.classList.contains("cm-md-task-done"), textIsLineChild: !!text, strikeOutside: !!line.querySelector(":scope > .cm-task-strike"),
        strikeInText: !!inner && inner === strike && text.children.length === 1,
        display: s && s.display, bgSize: s && s.backgroundSize, breakClone: s && (s.boxDecorationBreak || s.webkitBoxDecorationBreak) === "clone",
        color: getComputedStyle(line.querySelector(".cm-task-text") || line).color, visualLines: rects.length };
    })`);
    const single = v[0];
    const checks = {
      structure: v.length === 4 && v.every((t) => t.textIsLineChild && !t.strikeOutside && t.strikeInText && t.display === "inline" && t.breakClone),
      wrapped: v[1]?.visualLines >= 2 && v[3]?.visualLines >= 2,
      doneStruckAndGrey: [0, 1, 2].every((i) => v[i]?.done && v[i].bgSize === "100% 1.5px" && v[i].color === single.color),
      openNotStruck: !!v[3] && !v[3].done && String(v[3].bgSize).startsWith("0%") && v[3].color !== single.color,
    };
    const ok = Object.values(checks).every(Boolean);
    await shot("15-tache-multiligne-barree.png", "tâches cochées dont une sur plusieurs lignes : chaque ligne barrée, texte grisé");
    // Animations « Jamais » : aucune transition sur le trait.
    const off = await ev(`(() => { const h = document.documentElement, prev = h.dataset.motion; h.dataset.motion = "off";
      const d = getComputedStyle(document.querySelector(${J(TP + " .cm-task-strike")})).transitionDuration;
      if (prev === undefined) delete h.dataset.motion; else h.dataset.motion = prev; return d; })()`);
    await click(`document.querySelector('[data-node="Planning T3"] .name')`);
    await waitFor(`document.querySelector(${J(MAIN + " .cm-content")})?.textContent.includes("Trois paris")`);
    // 0s (thème) ou 0.01ms (règle globale d'app.css, « 1e-05s ») : coupée.
    const offOk = typeof off === "string" && off.split(",").every((d) => parseFloat(d) <= 1e-5);
    return { ok: ok && offOk, detail: { checks, motionOffTransition: off, colors: v.map((t) => t.color), outside: v.map((t) => t.strikeOutside), strike: v.map((t) => [t.display, t.bgSize, t.visualLines]) } };
  });

  // Tableaux en mode Riche (lot 3, fc40502) : dans les plafonds (MAX_TABLE_COLUMNS = 100,
  // table/blocks.ts), le tableau reste du TEXTE habillé en grille, modifiable (lignes
  // .cm-md-trow, cellules .cm-md-tcell) ; au-delà, vrai <table> en lecture seule
  // (widget .cm-md-table, table/extension.ts), qui défile dans son cadre et se
  // sélectionne d'un clic.
  await step("tableaux en mode Riche : petit tableau en grille modifiable (en-têtes, alignements, gras, aucun « |---| » visible, HTML non interprété) ; 30 colonnes : grille resserrée, page pas élargie ; 101 colonnes (au-delà du plafond) : vrai <table> qui défile dans son cadre, clic ⇒ sélectionné, .md inchangé ; clic dans une cellule de la grille ⇒ curseur dedans", async () => {
    const TABLE = "| Tâche | Qui | Jours |\n|:---|:---:|---:|\n| **Export** PDF | Camille | 3 |\n| Recherche <b>floue</b> | Léo | 12 |\n";
    // 30 colonnes (dans les plafonds) : grille dont les colonnes se resserrent.
    const WIDE = `|${Array.from({ length: 30 }, (_, i) => ` Colonne_${i + 1} `).join("|")}|\n|${"---|".repeat(30)}\n|${" valeur_longue |".repeat(30)}\n`;
    // 101 colonnes (au-delà de MAX_TABLE_COLUMNS) : widget <table> non modifiable.
    const HUGE = `|${Array.from({ length: 101 }, (_, i) => ` H${i + 1} `).join("|")}|\n|${"---|".repeat(101)}\n|${" cellule |".repeat(101)}\n`;
    const content = `Avant le tableau.\n\n${TABLE}\nAprès le tableau.\n\n${WIDE}\nEntre deux.\n\n${HUGE}`;
    await ev(`(async () => { const inv = (c, a) => window.__TAURI_INTERNALS__.invoke(c, a);
      const p = await inv("create_page", { expectedWorkspaceId: ${J(ids.W)}, parentId: null, title: "Tableau" });
      await inv("update_content", { expectedWorkspaceId: ${J(ids.W)}, id: p.id, content: ${J(content)} }); })()`);
    await waitFor(`!!document.querySelector('[data-node="Tableau"] .name')`, 8000);
    await click(`document.querySelector('[data-node="Tableau"] .name')`);
    const TB = 'section[data-page="Tableau"]';
    const rendered = await waitFor(`document.querySelectorAll(${J(TB + " .cm-line.cm-md-thead")}).length === 2`, 8000);
    // Petit tableau : 1re ligne d'en-tête de la grille, puis ses rangées jusqu'à la première ligne hors tableau.
    const v = await ev(`(() => { const c = document.querySelector(${J(TB + " .cm-content")});
      const h0 = c.querySelector(".cm-line.cm-md-thead"); if (!h0) return null;
      const cells = [...h0.querySelectorAll(":scope > .cm-md-tcell")];
      let rows = 0;
      for (let l = h0.nextElementSibling; l; l = l.nextElementSibling) { if (l.classList.contains("cm-md-tdelim")) continue; if (!l.classList.contains("cm-md-tbody")) break; rows++; }
      const delim = c.querySelector(".cm-line.cm-md-tdelim");
      return { grid: getComputedStyle(h0).display, th: cells.map((e) => e.textContent.trim()),
        alignClass: cells.map((e) => [...e.classList].find((k) => k.startsWith("cm-md-tcell-")) ?? null),
        align: cells.map((e) => getComputedStyle(e).textAlign), rows,
        bold: c.querySelector(".cm-md-tbody .cm-md-strong")?.textContent ?? null, injected: !!c.querySelector("b"),
        delimHeight: delim ? Math.round(delim.getBoundingClientRect().height) : null, editable: c.getAttribute("contenteditable") }; })()`);
    // 30 colonnes : grille resserrée, aucune rangée qui déborde, page pas élargie.
    const wide = await ev(`(() => { const h = document.querySelectorAll(${J(TB + " .cm-line.cm-md-thead")})[1]; if (!h) return null;
      const sec = document.querySelector(${J(TB)});
      return { cells: h.querySelectorAll(":scope > .cm-md-tcell").length, rowNotOverflowing: h.scrollWidth <= h.clientWidth + 1,
        pageNotWider: document.documentElement.scrollWidth <= window.innerWidth && sec.scrollWidth <= sec.clientWidth + 1 }; })()`);
    await shot("16-tableau-mode-riche.png", "tableaux en mode Riche : grille modifiable, grille resserrée (30 colonnes)");
    // 101 colonnes : vrai <table> qui défile dans son cadre. En bas de la page, hors de la
    // zone rendue par CodeMirror tant qu'on n'y défile pas : page défilée jusqu'en bas.
    await ev(`(() => { const sc = document.querySelector(${J(TB + " .scroll")}); sc.scrollTop = sc.scrollHeight; })()`);
    const hugeShown = await waitFor(`!!document.querySelector(${J(TB + " .cm-md-table table")})`, 5000);
    const huge = await ev(`(() => { const t = document.querySelector(${J(TB + " .cm-md-table")}); if (!t) return null;
      const w = t.querySelector(".cm-md-table-scroll"); const overflow = w.scrollWidth > w.clientWidth;
      w.scrollLeft = 200; const left = w.scrollLeft; w.scrollLeft = 0;
      const sec = document.querySelector(${J(TB)});
      // L'éditeur ne s'élargit pas non plus : sinon les grilles des autres tableaux s'étirent hors de la vue.
      const sc = sec.querySelector(".cm-scroller"), cc = sec.querySelector(".cm-content");
      return { th: t.querySelectorAll("thead th").length, rows: t.querySelectorAll("tbody tr").length, overflowX: getComputedStyle(w).overflowX, overflow, left,
        pageNotWider: document.documentElement.scrollWidth <= window.innerWidth && sec.scrollWidth <= sec.clientWidth + 1,
        editor: { scrollerScroll: sc.scrollWidth, scrollerClient: sc.clientWidth, content: Math.round(cc.getBoundingClientRect().width), frame: w.clientWidth },
        editorNotWider: sc.scrollWidth <= sc.clientWidth + 1 && cc.getBoundingClientRect().width <= sc.clientWidth + 1 }; })()`);
    await shot("16-tableau-repli.png", "tableau au-delà du plafond (101 colonnes) : vrai <table> en lecture seule, défilant dans son cadre");
    const file = path.join(WS1, "Tableau.md");
    await click(`document.querySelector(${J(TB + " .cm-md-table tbody td")})`);
    const selected = await waitFor(`document.querySelector(${J(TB + " .cm-md-table")})?.classList.contains("cm-md-table-selected")`, 3000);
    await sleep(900); // plus que le délai de l'autosave : rien ne doit être écrit
    const disk = [TABLE, WIDE, HUGE].every((t) => lf(body(file).body).includes(t));
    // Clic dans la cellule « Camille » de la grille : curseur dans cette cellule, plus de bloc sélectionné.
    await click(`[...document.querySelectorAll(${J(TB + " .cm-md-tcell")})].find((e) => e.textContent.trim() === "Camille")`);
    const caret = await waitFor(`(() => { const n = getSelection().anchorNode; const el = n && (n.nodeType === 1 ? n : n.parentElement); const cell = el?.closest(".cm-md-tcell");
      return cell && cell.textContent.trim() === "Camille" && !document.querySelector(${J(TB + " .cm-md-table-selected")}) ? true : null; })()`, 3000);
    await click(`document.querySelector('[data-node="Planning T3"] .name')`);
    await waitFor(`document.querySelector(${J(MAIN + " .cm-content")})?.textContent.includes("Trois paris")`);
    const ok = !!rendered && !!v && v.grid === "grid" && v.th.join("|") === "Tâche|Qui|Jours" && v.alignClass.join("|") === "cm-md-tcell-left|cm-md-tcell-center|cm-md-tcell-right"
      && v.align[1] === "center" && v.align[2] === "right" && v.rows === 2 && v.bold === "Export" && !v.injected && v.delimHeight !== null && v.delimHeight <= 2 && v.editable === "true"
      && !!wide && wide.cells === 30 && wide.rowNotOverflowing && wide.pageNotWider
      && !!hugeShown && !!huge && huge.th === 101 && huge.rows === 1 && huge.overflowX === "auto" && huge.overflow && huge.left > 0 && huge.pageNotWider && huge.editorNotWider
      && !!selected && disk && !!caret;
    return { ok, detail: { rendered, ...v, wide, hugeShown, huge, selected, disk, caret } };
  });

  await step("insertion « Tableau… » (lot 8) : menu de style ⇒ grille de taille, Entrée = 3 × 3 ; frappe, Tab, frappe ; sortie du tableau ⇒ Markdown aligné sur le disque (lot 7)", async () => {
    await ev(`(async () => { const inv = (c, a) => window.__TAURI_INTERNALS__.invoke(c, a);
      await inv("create_page", { expectedWorkspaceId: ${J(ids.W)}, parentId: null, title: "Tableau inséré" }); })()`);
    await waitFor(`!!document.querySelector('[data-node="Tableau inséré"] .name')`, 8000);
    await click(`document.querySelector('[data-node="Tableau inséré"] .name')`);
    const TI = 'section[data-page="Tableau inséré"]';
    await waitFor(`!!document.querySelector(${J(TI + " .cm-content")})`, 8000);
    await ev(`document.querySelector(${J(TI + " .cm-content")}).focus()`);
    await click(`document.querySelector('[data-testid="block-select"]')`);
    const menu = await waitFor(`!!document.querySelector('[data-testid="block-menu"] [data-entry="insert-table"]')`, 3000);
    await click(`document.querySelector('[data-testid="block-menu"] [data-entry="insert-table"]')`);
    const picker = await waitFor(`!!document.querySelector('[data-testid="table-size-picker"]')`, 3000);
    const label = await ev(`document.querySelector('[data-testid="table-size-label"]')?.textContent ?? null`);
    // Focus dans la grille (sinon Entrée irait à l'éditeur) : vérifié dans WebView2.
    const focused = await waitFor(`document.activeElement?.getAttribute("data-testid") === "table-size-grid"`, 2000);
    await shot("16-tableau-grille.png", "grille de taille de l'entrée « Tableau… »");
    await key("Enter");
    const inserted = await waitFor(`!document.querySelector('[data-testid="table-size-picker"]') && !!document.querySelector(${J(TI + " .cm-md-trow")})`, 3000);
    await type("Nom");
    await key("Tab");
    await type("Valeur");
    await key("End", CTRL); // ligne vide sous le tableau : sortie ⇒ alignement
    const file = path.join(WS1, "Tableau inséré.md");
    const ALIGNED = "| Nom | Valeur |     |\n| --- | ------ | --- |\n|     |        |     |\n|     |        |     |";
    const disk = await waitDisk(() => body(file).body.replace(/\r\n/g, "\n").includes(ALIGNED) || null, 8000);
    await click(`document.querySelector('[data-node="Planning T3"] .name')`);
    await waitFor(`document.querySelector(${J(MAIN + " .cm-content")})?.textContent.includes("Trois paris")`);
    return { ok: menu && picker && focused && label === "3 × 3" && inserted && !!disk, detail: { menu, picker, focused, label, inserted, disk: !!disk, body: fs.existsSync(file) ? body(file).body : null } };
  });

  // ---- tableaux, lot 10 : collage d'un tableau dans une cellule (début du bloc)
  await step("collage d'un tableau (lot 10) : TSV 2 × 2 (ClipboardEvent) dans la cellule « a1 » ⇒ cellules remplies à partir d'elle, rangée ajoutée ; Markdown du tableau sur le disque", async () => {
    const content = "Avant.\n\n| A | B |\n|---|---|\n| a1 | b1 |\n\nAprès.\n";
    await ev(`(async () => { const inv = (c, a) => window.__TAURI_INTERNALS__.invoke(c, a);
      const p = await inv("create_page", { expectedWorkspaceId: ${J(ids.W)}, parentId: null, title: "Tableau collé" });
      await inv("update_content", { expectedWorkspaceId: ${J(ids.W)}, id: p.id, content: ${J(content)} }); })()`);
    await waitFor(`!!document.querySelector('[data-node="Tableau collé"] .name')`, 8000);
    await click(`document.querySelector('[data-node="Tableau collé"] .name')`);
    const TC = 'section[data-page="Tableau collé"]';
    const grid = await waitFor(`!!document.querySelector(${J(TC + " .cm-md-trow")})`, 8000);
    // Curseur dans « a1 » (sélection DOM, lue par CodeMirror), puis collage simulé.
    const placed = await ev(`(() => {
      const root = document.querySelector(${J(TC + " .cm-content")}); root.focus();
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT); let n;
      while ((n = w.nextNode())) { const i = n.data.indexOf("a1"); if (i < 0) continue;
        const r = document.createRange(); r.setStart(n, i + 2); r.collapse(true);
        const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r); return true; }
      return false; })()`);
    await sleep(200);
    await ev(`(() => { const dt = new DataTransfer(); dt.setData("text/plain", "x1\\ty1\\r\\nx2\\ty2\\r\\n");
      document.querySelector(${J(TC + " .cm-content")}).dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })); })()`);
    const file = path.join(WS1, "Tableau collé.md");
    // Cellules du tableau sur le disque (alignement du lot 7 toléré : espaces et tirets ignorés).
    const cells = () => body(file).body.replace(/\r\n/g, "\n").split("\n").filter((l) => l.startsWith("|"))
      .map((l) => l.replace(/^\||\|$/g, "").split("|").map((c) => c.trim().replace(/^-+$/, "---")).join(","));
    const WANT = ["A,B", "---,---", "x1,y1", "x2,y2"].join("\n");
    const disk = await waitDisk(() => cells().join("\n") === WANT || null, 8000);
    const rest = fs.existsSync(file) && body(file).body.includes("Avant.") && body(file).body.includes("Après.");
    await click(`document.querySelector('[data-node="Planning T3"] .name')`);
    await waitFor(`document.querySelector(${J(MAIN + " .cm-content")})?.textContent.includes("Trois paris")`);
    return { ok: grid && placed && !!disk && rest, detail: { grid, placed, disk: !!disk, rest, body: fs.existsSync(file) ? body(file).body : null } };
  });
  // ---- tableaux, lot 10 (fin du bloc)

  // ---- tableaux, lot 9 : barre d'outils du tableau (début du bloc)
  await step("barre d'outils du tableau (lot 9) : clic dans « a1 » ⇒ barre ; « + colonne à droite », Ctrl+Z, de nouveau, frappe (focus gardé) ; « Supprimer la rangée » ; poignée « + » au survol du bas du tableau, atteinte en glissant jusqu'à elle ⇒ rangée ajoutée ; Markdown sur le disque", async () => {
    const content = "Avant.\n\n| A | B |\n|---|---|\n| a1 | b1 |\n\nAprès.\n";
    await ev(`(async () => { const inv = (c, a) => window.__TAURI_INTERNALS__.invoke(c, a);
      const p = await inv("create_page", { expectedWorkspaceId: ${J(ids.W)}, parentId: null, title: "Tableau barre" });
      await inv("update_content", { expectedWorkspaceId: ${J(ids.W)}, id: p.id, content: ${J(content)} }); })()`);
    await waitFor(`!!document.querySelector('[data-node="Tableau barre"] .name')`, 8000);
    await click(`document.querySelector('[data-node="Tableau barre"] .name')`);
    const TB9 = 'section[data-page="Tableau barre"]';
    const grid = await waitFor(`!!document.querySelector(${J(TB9 + " .cm-md-trow")})`, 8000);
    const cellA1 = `[...document.querySelectorAll(${J(TB9 + " .cm-md-tcell")})].find((e) => e.textContent.trim() === "a1")`;
    await click(cellA1);
    const BAR = TB9 + ' [data-testid="table-toolbar"]';
    const bar = await waitFor(`!!document.querySelector(${J(BAR)})`, 3000);
    const btn = (act) => `document.querySelector(${J(`${BAR} [data-act="${act}"]`)})`;
    const exists = await ev(`!!${btn("col-right")} && !!${btn("delete-row")} && !!${btn("delete-table")}`);
    await shot("16-tableau-barre.png", "barre d'outils au-dessus du tableau actif (lot 9)");
    const headCells = `document.querySelectorAll(${J(TB9 + " .cm-md-thead .cm-md-tcell")}).length`;
    await click(btn("col-right"));
    const added = await waitFor(`${headCells} === 3`, 3000);
    // Ctrl+Z : l'action entière annulée d'un coup (focus resté dans l'éditeur).
    await key("z", CTRL);
    const undone = await waitFor(`${headCells} === 2`, 3000);
    await click(btn("col-right"));
    const again = await waitFor(`${headCells} === 3`, 3000);
    // Frappe juste après le clic : le curseur est dans la nouvelle cellule de la rangée « a1 ».
    await type("N");
    const typed = await waitFor(`[...document.querySelectorAll(${J(TB9 + " .cm-md-tbody .cm-md-tcell")})].some((e) => e.textContent.trim() === "N")`, 3000);
    const enabled = await ev(`!${btn("delete-row")}?.disabled`);
    await click(btn("delete-row"));
    const removed = await waitFor(`!document.querySelector(${J(TB9 + " .cm-md-tbody")})`, 3000);
    // Poignée « + » : survol du bas du tableau (rangée d'en-tête seule), puis clic.
    const edge = await ev(`(() => { const l = document.querySelector(${J(TB9 + " .cm-md-thead")}); if (!l) return null;
      const r = l.getBoundingClientRect(); return { x: r.left + 30, y: r.bottom - 1, left: r.left, bottom: r.bottom }; })()`);
    if (edge) {
      await mouse("mouseMoved", edge.x - 10, edge.y - 12, { button: "none" });
      await mouse("mouseMoved", edge.x, edge.y, { button: "none" });
    }
    const HANDLE = TB9 + " .cm-table-handles.cm-table-handles-on .cm-table-handle";
    const handleOn = await waitFor(`!!document.querySelector(${J(HANDLE)})`, 3000);
    const hpos = await ev(`(() => { const b = document.querySelector(${J(HANDLE)}); if (!b) return null; const r = b.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, kind: b.dataset.kind }; })()`);
    // Centre du « + » : dans la marge gauche (12 px avant le tableau), sur le bord bas (2 px de tolérance).
    const placedOk = !!(edge && hpos && hpos.kind === "row" && Math.abs(hpos.x - (edge.left - 12)) <= 2 && Math.abs(hpos.y - edge.bottom) <= 2);
    // Trajet réel du bord au « + » (marge gauche, hors du cadre de l'éditeur) : la poignée ne doit pas disparaître en chemin.
    let reached = false;
    if (edge && hpos) {
      for (const [dx, dy] of [[4, 0], [-2, 2], [-6, 3], [-9, 1]]) await mouse("mouseMoved", edge.left + dx, edge.bottom + dy, { button: "none" });
      await mouse("mouseMoved", hpos.x, hpos.y, { button: "none" });
      // Au-delà du délai de grâce (300 ms) : la poignée doit tenir sous le pointeur, pas seulement ne pas encore être masquée.
      await sleep(350);
      reached = await ev(`(() => { const b = document.querySelector(${J(HANDLE)}); const at = document.elementFromPoint(${hpos.x}, ${hpos.y});
        return !!b && !!at && (at === b || b.contains(at)); })()`);
    }
    if (hpos) await clickAt(hpos);
    const file = path.join(WS1, "Tableau barre.md");
    // Cellules du tableau sur le disque (alignement du lot 7 toléré : espaces et tirets ignorés).
    const cells = () => body(file).body.replace(/\r\n/g, "\n").split("\n").filter((l) => l.startsWith("|"))
      .map((l) => l.replace(/^\||\|$/g, "").split("|").map((c) => c.trim().replace(/^-+$/, "---")).join(","));
    const WANT = ["A,,B", "---,---,---", ",,"].join("\n");
    const disk = await waitDisk(() => cells().join("\n") === WANT || null, 8000);
    const rest = fs.existsSync(file) && body(file).body.includes("Avant.") && body(file).body.includes("Après.") && !body(file).body.includes("a1");
    await click(`document.querySelector('[data-node="Planning T3"] .name')`);
    await waitFor(`document.querySelector(${J(MAIN + " .cm-content")})?.textContent.includes("Trois paris")`);
    const checks = { grid, bar, exists, added, undone, again, typed, enabled, removed, handleOn, placedOk, reached, disk: !!disk, rest };
    return { ok: Object.values(checks).every(Boolean), detail: { ...checks, edge, hpos, body: fs.existsSync(file) ? body(file).body : null } };
  });
  // ---- tableaux, lot 9 (fin du bloc)

  // ---- blocs de code (1.3.0, lot 8) : coloration, numéros de ligne, barre du
  // bloc, exécution simulée (lanceur factice `NOTEAPP_FAKE_LAUNCH` de la
  // feature `test-hooks`, lib.rs : aucun terminal n'est lancé).
  await step("blocs de code (1.3.0) : coloration Python complète, générique (bloc sans langage, code en ligne), aucune dans le Mermaid ni le tableau ; numéros de ligne ; barre : « ps1 » ⇒ ```powershell, Ctrl+Z ⇒ ```python ; Copier ⇒ presse-papiers = code ; Exécuter (clic réel) ⇒ lancement simulé Python, dossier de la note, snippet = code, journal sans le code ; SQL sans Exécuter ; captures clair/sombre", async () => {
    const PY = ["# calcul du carré", "def carre(x):", "    return x * 2", 'print("ok", carre(21))'].join("\n");
    const content = [
      "Démonstration des blocs de code : `let n = 42;` en ligne.", "",
      "```python", PY, "```", "",
      "```sql", "SELECT id, 'nom' FROM t WHERE n = 3;", "```", "",
      "```", 'if (x == 1) { return "oui"; } // fin', "```", "",
      "```mermaid", "graph TD", '  A["Début 42"] --> B["Fin"]', "```", "",
      "| Code | Valeur |", "|---|---|", '| return 1 | "x" 42 |', "",
      "Fin de la démonstration.", "",
    ].join("\n");
    const file = path.join(WS1, "Blocs de code.md");
    const pageId = await ev(`(async () => { const inv = (c, a) => window.__TAURI_INTERNALS__.invoke(c, a);
      const p = await inv("create_page", { expectedWorkspaceId: ${J(ids.W)}, parentId: null, title: "Blocs de code" });
      await inv("update_content", { expectedWorkspaceId: ${J(ids.W)}, id: p.id, content: ${J(content)} }); return p.id; })()`);
    await waitFor(`!!document.querySelector('[data-node="Blocs de code"] .name')`, 8000);
    await click(`document.querySelector('[data-node="Blocs de code"] .name')`);
    const SEC = 'section[data-page="Blocs de code"]';
    const CM = SEC + " .cm-content";
    try {
      /** Milieu (coordonnées CSS) de `needle` dans l'éditeur de la page (texte coupé en jetons colorés : plage sur plusieurs nœuds). */
      const textPoint = async (needle) => {
        const p = await ev(`(() => {
          const root = document.querySelector(${J(CM)}); if (!root) return null;
          const line = [...root.querySelectorAll(".cm-line")].find((l) => l.textContent.includes(${J(needle)})); if (!line) return null;
          const start = line.textContent.indexOf(${J(needle)}), end = start + ${needle.length};
          const r = document.createRange();
          const w = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
          for (let n, at = 0; (n = w.nextNode()); at += n.data.length) {
            if (start >= at && start < at + n.data.length) r.setStart(n, start - at);
            if (end > at && end <= at + n.data.length) { r.setEnd(n, end - at); break; }
          }
          const b = r.getBoundingClientRect(); return b.width ? { x: b.left + b.width / 2, y: (b.top + b.bottom) / 2 } : null; })()`);
        if (!p) throw new Error("texte introuvable dans l'éditeur : " + needle);
        return p;
      };
      // Jetons colorés de l'éditeur : générique = marque cm-gtok-* (autour du texte) ; sinon coloration
      // complète = classe générée du HighlightStyle (préfixe « ͼ »), catégorie retrouvée par la couleur
      // calculée (variables --code-*).
      const tokens = () => ev(`(() => {
        const root = document.querySelector(${J(CM)}); if (!root) return null;
        const probe = document.createElement("span"); document.body.appendChild(probe);
        const cats = {};
        for (const c of ["kw", "str", "num", "com", "type", "fn", "prop", "tag", "meta", "op", "esc", "var"]) { probe.style.color = "var(--code-" + c + ")"; cats[getComputedStyle(probe).color] ??= c; }
        probe.remove();
        const out = [];
        for (const s of root.querySelectorAll(".cm-line span")) {
          if (s.children.length) continue;
          const gm = s.closest('[class*="cm-gtok-"]');
          const g = gm ? [...gm.classList].find((x) => x.startsWith("cm-gtok-")) : null;
          const full = !g && [...s.classList].some((x) => x.startsWith("ͼ")) ? (cats[getComputedStyle(s).color] ?? null) : null;
          if (!g && !full) continue;
          out.push({ t: s.textContent, g, full, line: s.closest(".cm-line").textContent, table: !!s.closest(".cm-md-trow, .cm-md-tcell, table") });
        }
        return out; })()`);
      const loaded = await waitFor(`document.querySelector(${J(CM)})?.textContent.includes("def carre")`, 8000);
      // Grammaire Python chargée à la demande : attendre ses jetons.
      let tk = [];
      for (let i = 0; i < 50; i++) {
        tk = (await tokens()) ?? [];
        if (tk.some((x) => x.full === "kw" && x.line.includes("def carre"))) break;
        await sleep(150);
      }
      const inPy = (x) => ["calcul du carr", "def carre", "return x", 'print("ok"'].some((n) => x.line.includes(n));
      const pyTok = tk.filter((x) => x.full && inPy(x));
      const pyCats = [...new Set(pyTok.map((x) => x.full))];
      const pyFull = ["kw", "str", "num", "com"].every((c) => pyCats.includes(c)) && pyTok.some((x) => x.t === "def" && x.full === "kw");
      const gen = tk.filter((x) => x.g);
      const genLine = (cls) => gen.some((x) => x.line.includes("if (x == 1)") && x.g === cls);
      const genBlock = genLine("cm-gtok-kw") && genLine("cm-gtok-str") && genLine("cm-gtok-com");
      const genInline = gen.some((x) => x.line.includes("Démonstration") && x.t === "42" && x.g === "cm-gtok-num");
      const genOnlyThere = gen.every((x) => x.line.includes("if (x == 1)") || x.line.includes("Démonstration"));
      const noMermaid = !tk.some((x) => x.line.includes("-->") || x.t.includes("Début"));
      // Le tableau (après le diagramme) peut être hors de la partie rendue : défilement jusqu'à la fin de la page.
      const lastLine = (where) => ev(`(() => { const l = [...document.querySelectorAll(${J(CM + " .cm-line")})]; l.${where}?.scrollIntoView({ block: "end" }); })()`);
      let tableShown = false;
      for (let i = 0; i < 20 && !tableShown; i++) {
        await lastLine("at(-1)");
        await sleep(150);
        tableShown = await ev(`[...document.querySelectorAll(${J(SEC + " .cm-md-tcell")})].some((c) => c.textContent.includes("return 1")) && document.querySelector(${J(CM)}).textContent.includes("Fin de la démonstration")`);
      }
      const tkEnd = (await tokens()) ?? [];
      const noTable = tableShown && !tkEnd.some((x) => x.table || x.line.includes("return 1")) && !tkEnd.some((x) => x.line.includes("-->"));
      await lastLine("at(0)");
      await sleep(300);
      // Numéros de ligne (data-ln) du bloc Python : 1 à 4.
      const lns = await ev(`(() => { const root = document.querySelector(${J(CM)});
        const ln = (needle) => [...root.querySelectorAll(".cm-line")].find((l) => l.textContent.includes(needle))?.dataset.ln ?? null;
        return [ln("calcul du carr"), ln("def carre"), ln("return x"), ln('print("ok"')]; })()`);
      const lnOk = lns.join(",") === "1,2,3,4";

      // Barre : clic (souris) dans le bloc Python.
      await clickAt(await textPoint("carre(x)"));
      const BAR = SEC + ' [data-testid="code-toolbar"]';
      const btn = (act) => `document.querySelector(${J(`${BAR} [data-act="${act}"]`)})`;
      const bar = await waitFor(`!!${btn("lang")} && ${btn("lang")}.textContent.includes("Python")`, 4000);
      const runShown = await ev(`!!${btn("run")} && !${btn("run")}.hidden`);
      await shot("19-bloc-code-clair.png", "blocs de code : Python coloré, numéros de ligne, barre du bloc (thème clair)");
      // Sélecteur : « ps1 » ⇒ PowerShell seul proposé ; choix à la souris (focus rendu à l'éditeur).
      await click(btn("lang"));
      const pickerOpen = await waitFor(`document.activeElement?.classList.contains("cm-code-picker-input")`, 3000);
      await type("ps1");
      const optsExpr = `[...document.querySelectorAll(${J(BAR + " .cm-code-picker-opt")})].map((e) => e.textContent.trim())`;
      await waitFor(`${optsExpr}.length === 1`, 3000);
      const opts = await ev(optsExpr);
      await click(`document.querySelector(${J(BAR + ' .cm-code-picker-opt[data-lang="powershell"]')})`);
      const fenceOf = () => lf(body(file).body).split("\n").find((l) => /^```(python|powershell)/.test(l)) ?? null;
      const toPs = await waitDisk(() => fenceOf() === "```powershell", 8000);
      const barPs = await waitFor(`${btn("lang")}?.textContent.includes("PowerShell")`, 3000);
      await key("z", CTRL);
      const backPy = await waitDisk(() => fenceOf() === "```python", 8000);
      const barPy = await waitFor(`${btn("lang")}?.textContent.includes("Python")`, 3000);

      // Copier ⇒ presse-papiers, relu par la page (permission accordée par CDP si besoin).
      try { await cdp.send("Browser.grantPermissions", { permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] }); } catch { /* déjà permis */ }
      await click(btn("copy"));
      const copied = await waitFor(`${btn("copy")}?.classList.contains("cm-code-toolbar-done")`, 3000);
      // Presse-papiers du système : relu quelques fois (un autre programme peut l'occuper un instant).
      let clip = null;
      for (let i = 0; i < 10 && lf(clip ?? "") !== PY; i++) {
        if (i) await sleep(200);
        clip = await ev(`navigator.clipboard.readText().catch((e) => "ERREUR " + e)`);
      }
      const clipOk = lf(clip ?? "") === PY;

      // Exécuter : vrai clic (isTrusted), après la fin d'une garde éventuelle.
      const fake = process.env.NOTEAPP_FAKE_LAUNCH;
      const fakeLines = () => (fs.existsSync(fake) ? lf(rd(fake)).split("\n").filter(Boolean) : []);
      const before = fakeLines().length;
      const runReady = await waitFor(`!!${btn("run")} && !${btn("run")}.hidden && !${btn("run")}.hasAttribute("aria-disabled")`, 5000);
      await click(btn("run"));
      const launched = await waitDisk(() => { const l = fakeLines(); return l.length > before ? JSON.parse(l[l.length - 1]) : null; }, 10000);
      const norm = (p) => path.resolve(String(p).replace(/^\\\\\?\\/, "")).toLowerCase();
      let job = null;
      try { job = launched && JSON.parse(rd(path.join(launched.spec.cwd, "job.json"))); } catch (e) { job = { erreur: String(e) }; }
      const runOk = !!launched && fakeLines().length === before + 1 && lf(launched.snippet ?? "").replace(/\n$/, "") === PY
        && /snippet\.py$/.test(job?.args?.at(-1) ?? "") && /py\.exe$/i.test(job?.exe ?? "") && norm(job?.cwd ?? "") === norm(WS1);
      const toast = await waitFor(`[...document.querySelectorAll('[role="status"]')].map((t) => t.textContent.trim()).find((t) => t.includes("Lancé dans")) ?? null`, 5000);
      // Journal local (D7) : une ligne pour ce lancement, sans le code.
      const logFile = CONFIG_DIRS.map((d) => path.join(d, "run-log.jsonl")).find((p) => fs.existsSync(p)) ?? null;
      const runLog = logFile ? lf(rd(logFile)).split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
      const logOk = runLog.some((e) => e.ok && e.language === "python" && e.pageId === pageId) && !rd(logFile).includes("carre(21)");
      // Fichiers du lancement simulé (%TEMP%\NoteApp-run\<id>) : retirés.
      if (launched?.spec?.cwd && /NoteApp-run/i.test(launched.spec.cwd)) await rmRetry(launched.spec.cwd);

      // SQL : barre sans Exécuter (langage non exécutable, D14).
      await clickAt(await textPoint("FROM t"));
      const sqlBar = await waitFor(`${btn("lang")}?.textContent.includes("SQL")`, 3000);
      const sqlNoRun = await ev(`!${btn("run")} || ${btn("run")}.hidden`);

      // Capture en thème sombre (barre sur le bloc Python), puis thème clair rétabli.
      await click($('[data-testid="settings-button"]'));
      await click($('[data-theme-choice="dark"]'));
      const dark = await waitFor(`document.documentElement.dataset.theme === "dark"`);
      await key("Escape");
      // Notifications fermées AVANT le clic dans le bloc (fermer un toast prend le focus : la barre disparaîtrait).
      for (let i = 0; i < 6; i++) {
        const p = await center(`document.querySelector('[aria-label="Fermer la notification"]')`);
        if (!p) break;
        await clickAt(p, { wait: 150 });
      }
      await clickAt(await textPoint("carre(x)"));
      const darkBar = await waitFor(`${btn("lang")}?.textContent.includes("Python")`, 3000);
      await shot("20-bloc-code-sombre.png", "blocs de code : Python coloré, numéros de ligne, barre du bloc (thème sombre)", { keepToasts: true });
      const darkBarShot = await ev(`!!${btn("lang")}`);
      await click($('[data-testid="settings-button"]'));
      await click($('[data-theme-choice="light"]'));
      const light = await waitFor(`document.documentElement.dataset.theme === "light"`);
      await key("Escape");

      const disk = lf(body(file).body) === content;
      const checks = { loaded, pyFull, genBlock, genInline, genOnlyThere, noMermaid, tableShown, noTable, lnOk, bar, runShown, pickerOpen, opts: J(opts) === J(["PowerShell"]), toPs: !!toPs, barPs, backPy: !!backPy, barPy, copied, clipOk, runReady, runOk, toast: !!toast, logOk, sqlBar, sqlNoRun, dark, darkBar, darkBarShot, light, disk };
      return { ok: Object.values(checks).every(Boolean), detail: { ...checks, pyCats, lns, opts, clip, launched, job, toast, runLog, tokens: tk, tokensEnd: tkEnd } };
    } finally {
      // Remise en état pour la suite (même en cas d'échec) : thème clair, « Planning T3 » au premier plan.
      if ((await ev(`document.documentElement.dataset.theme`)) !== "light") {
        await key("Escape");
        await click($('[data-testid="settings-button"]'));
        await click($('[data-theme-choice="light"]'));
        await waitFor(`document.documentElement.dataset.theme === "light"`);
        await key("Escape");
      }
      await click(`document.querySelector('[data-node="Planning T3"] .name')`);
      await waitFor(`document.querySelector(${J(MAIN + " .cm-content")})?.textContent.includes("Trois paris")`);
    }
  });

  // ---- assistant IA (1.4.0, lot 12) : panneau, consentement, pilule, menu « / »,
  // graphique, sécurité d'exécution, réglages, orbe. Scénarios rejoués (FAKE_AI).
  await aiScenarios(step, ids);

  // ---- collage formaté (1.5.0) : vrai presse-papiers (Word, page web avec image data:, Ctrl+Maj+V), Markdown vérifié sur le disque.
  await htmlPasteScenarios(step, ids);
  await click(`document.querySelector('[data-node="Planning T3"] .name')`);
  await waitFor(`document.querySelector(${J(MAIN + " .cm-content")})?.textContent.includes("Trois paris")`);

  // ---- vue scindée : zones côte à côte (lot 5). Sélecteurs ciblant une zone :
  // [data-testid="zone"] (de gauche à droite), chacune avec sa barre d'onglets.
  const ZONES = `[...document.querySelectorAll('[data-testid="zone"]')]`;
  const zoneSel = (i) => `${ZONES}[${i}]`;
  const zoneEditor = (i) => `${zoneSel(i)}?.querySelector('section.main .cm-content')`;
  const sessionGroups = () => {
    try {
      return JSON.parse(rd(path.join(process.env.APPDATA, "com.noteapp.desktop", "sessions", `${ids.W}.json`))).groups ?? null;
    } catch {
      return null;
    }
  };

  await step("AltGr+8 (AZERTY, = Ctrl+Alt sous Windows) ⇒ « \\ » tapé dans l'éditeur, aucune colonne ouverte", async () => {
    await ev(`document.querySelector(${J(MAIN + " .cm-content")}).focus()`);
    await key("End", CTRL);
    await type(" C:");
    // Touche « 8 » avec Ctrl+Alt (AltGr) produisant « \ » : vrai keyDown avec texte.
    const base = { key: "\\", code: "Digit8", windowsVirtualKeyCode: 56, nativeVirtualKeyCode: 56, modifiers: 3 };
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...base, text: "\\", unmodifiedText: "8" });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    await sleep(200);
    await type("x");
    const BS = "C:\\x"; // « C:\x »
    const typed = await waitFor(`document.querySelector(${J(MAIN + " .cm-content")})?.textContent.includes(${J(BS)})`);
    const zones = await ev(`${ZONES}.length`);
    const disk = await waitDisk(() => body(q3File).body.includes(BS) || null, 8000);
    return { ok: typed && zones === 1 && !!disk, detail: { typed, zones, disk: !!disk } };
  });

  await step("vue scindée : Ctrl+Alt+→ ⇒ deux barres d'onglets, « Planning T3 » dans les deux zones, zone de droite active (contour) ; boutons de fenêtre uniques, au coin de la fenêtre (place gardée dans la barre de droite)", async () => {
    await ev(`document.querySelector(${J(MAIN + " .cm-content")}).focus()`);
    await key("ArrowRight", CTRL | 1);
    const two = await waitFor(`document.querySelectorAll('[data-testid="tabbar"]').length === 2 && document.querySelectorAll('section.main[data-page="Planning T3"]').length === 2`);
    await sleep(400);
    const v = await ev(`(() => { const z = ${ZONES};
      const caps = [...document.querySelectorAll('[role="group"][aria-label="Fenêtre"]')];
      const r = caps[0]?.getBoundingClientRect();
      const w = document.querySelector(".work");
      return { zones: z.length, splitter: !!document.querySelector('[data-testid="splitter"]'),
        focused: z.map((x) => x.classList.contains("focused")),
        caps: caps.length, capsInZone: caps.some((c) => !!c.closest('[data-testid="zone"]')),
        capsCorner: !!r && Math.round(r.right) === window.innerWidth && Math.round(r.top) === 0,
        capspace: z.map((x) => !!x.querySelector(".capspace")),
        scroll: w ? { x: w.scrollWidth > w.clientWidth, y: w.scrollHeight > w.clientHeight } : null,
        selected: z.map((x) => [...x.querySelectorAll('[role="tab"][aria-selected="true"]')].map((t) => t.textContent.trim())) }; })()`);
    const sess = await waitDisk(() => { const g = sessionGroups(); return g && g.length === 2 ? g : null; });
    await shot("16-vue-scindee.png", "vue scindée : deux zones côte à côte, même note");
    return {
      ok: two && v.zones === 2 && v.splitter && v.focused.join() === "false,true" && v.caps === 1 && !v.capsInZone && v.capsCorner && v.capspace.join() === "false,true"
        && v.selected.every((s) => s.length === 1 && s[0].includes("Planning T3")) && !!sess,
      detail: { v, sess },
    };
  });

  await step("vue scindée : même note dans deux zones ⇒ frappe dans la zone de gauche (Ctrl+1), zone de droite synchronisée après l'enregistrement", async () => {
    await key("1", CTRL);
    const leftActive = await waitFor(`${zoneSel(0)}?.classList.contains("focused") && document.activeElement === ${zoneEditor(0)}`);
    if (!leftActive) await ev(`${zoneEditor(0)}.focus()`);
    await key("End", CTRL);
    await type(" Zones côte à côte.");
    const disk = await waitDisk(() => body(q3File).body.includes("Zones côte à côte.") || null, 8000);
    const synced = await waitFor(`${zoneEditor(1)}?.textContent.includes("Zones côte à côte.")`, 8000);
    const saved = await waitFor(`${zoneSel(0)}?.querySelector('section.main')?.dataset.saveState === "idle"`, 8000);
    await key("2", CTRL);
    const rightActive = await waitFor(`${zoneSel(1)}?.classList.contains("focused")`);
    return { ok: !!leftActive && !!disk && synced && saved && rightActive, detail: { leftActive, disk: !!disk, synced, saved, rightActive } };
  });

  await step("vue scindée : glisser le séparateur ⇒ parts changées ; relance de l'interface ⇒ deux zones, tailles conservées", async () => {
    const sp = await center($('[data-testid="splitter"]'));
    if (!sp) return { ok: false, detail: "séparateur introuvable" };
    const w0 = await ev(`${ZONES}.map((z) => z.offsetWidth)`);
    await mouse("mouseMoved", sp.x, sp.y, { button: "none" });
    await mouse("mousePressed", sp.x, sp.y);
    for (let k = 1; k <= 8; k++) {
      await mouse("mouseMoved", sp.x + (120 * k) / 8, sp.y, { buttons: 1 });
      await sleep(25);
    }
    await mouse("mouseReleased", sp.x + 120, sp.y);
    await sleep(300);
    const w1 = await ev(`${ZONES}.map((z) => z.offsetWidth)`);
    const sess = await waitDisk(() => { const g = sessionGroups(); return g && g.length === 2 && g[0].size > g[1].size + 0.05 ? g : null; });
    await ev("location.reload()").catch(() => {});
    await sleep(800);
    await waitUiReady(cdp);
    const back = await waitFor(`${ZONES}.length === 2 && document.querySelectorAll('[data-testid="tabbar"]').length === 2`, 8000);
    await sleep(500);
    const w2 = await ev(`${ZONES}.map((z) => z.offsetWidth)`);
    const ratio = (w) => w[0] / (w[0] + w[1]);
    const kept = !!w2 && w2.length === 2 && Math.abs(ratio(w2) - ratio(w1)) < 0.02;
    return { ok: w1[0] > w0[0] + 60 && !!sess && back && kept, detail: { w0, w1, w2, sess } };
  });

  await step("vue scindée : fermer le dernier onglet d'une zone ⇒ la zone se ferme (une seule barre, plus de séparateur, session à une zone)", async () => {
    const before = await ev(`${ZONES}.length`);
    await click(`${zoneSel(1)}.querySelector('.tab[data-key] .x')`);
    const one = await waitFor(`${ZONES}.length === 1 && document.querySelectorAll('[data-testid="tabbar"]').length === 1 && !document.querySelector('[data-testid="splitter"]')`);
    const sess = await waitDisk(() => { const g = sessionGroups(); return g === null || g.length <= 1 ? { groups: g } : null; });
    const main = await waitFor(`document.querySelectorAll(${J(MAIN)}).length === 1 && document.querySelectorAll('[role="tab"][aria-selected="true"]').length === 1`);
    return { ok: before === 2 && one && !!sess && main, detail: { before, one, sess, main } };
  });

  // ---- vue scindée : glisser un onglet entre zones (lot 6). Glisser réel à la
  // souris (CDP), du centre de l'onglet jusqu'à un point de la fenêtre.
  /** Glisse l'onglet d'index `i` de la zone `z` jusqu'au point `to` ; `during` appelé avant le relâché. */
  async function dragTabTo(z, i, to, { during } = {}) {
    const p = await center(`${zoneSel(z)}?.querySelectorAll('[data-testid="tabbar"] [role="tab"]')[${i}]`);
    if (!p) throw new Error(`onglet introuvable : zone ${z}, onglet ${i}`);
    await mouse("mouseMoved", p.x, p.y, { button: "none" });
    await mouse("mousePressed", p.x, p.y);
    for (let k = 1; k <= 12; k++) {
      await mouse("mouseMoved", p.x + ((to.x - p.x) * k) / 12, p.y + ((to.y - p.y) * k) / 12, { buttons: 1 });
      await sleep(25);
    }
    await sleep(250);
    const seen = during ? await during() : null;
    await mouse("mouseReleased", to.x, to.y);
    await sleep(400);
    return seen;
  }
  let activeBeforeDrag = null;
  let orderBeforeDrag = [];
  const zoneRect = (z) => ev(`(() => { const r = ${zoneSel(z)}?.getBoundingClientRect(); return r ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom } : null; })()`);
  const zoneTabs = () => ev(`${ZONES}.map((z) => [...z.querySelectorAll('[data-testid="tabbar"] [role="tab"]')].map((t) => t.textContent.trim()))`);
  /** Titres seuls des onglets de chaque zone (attribut `title`, sans l'icône affichée devant). */
  const zoneTabTitles = () => ev(`${ZONES}.map((z) => [...z.querySelectorAll('[data-testid="tabbar"] [role="tab"]')].map((t) => t.title))`);

  await step("vue scindée : glisser un onglet sur le bord droit de la zone ⇒ pilule et aperçu fantôme pendant le glisser, puis deux colonnes, l'onglet glissé actif dans la nouvelle zone (active)", async () => {
    const t0 = await zoneTabs();
    if (t0.length !== 1 || t0[0].length < 2) return { ok: false, detail: { raison: "une zone d'au moins 2 onglets attendue", t0 } };
    orderBeforeDrag = t0[0];
    activeBeforeDrag = await ev(`${zoneSel(0)}?.querySelector('[role="tab"][aria-selected="true"]')?.textContent.trim()`);
    const r = await zoneRect(0);
    const moved = t0[0][0];
    const during = await dragTabTo(0, 0, { x: r.right - 30, y: (r.top + r.bottom) / 2 }, {
      during: () => ev(`({ pill: !!document.querySelector('[data-testid="tab-drag-pill"]'), ghost: document.querySelector('[data-testid="drop-ghost"]')?.dataset.side ?? null })`),
    });
    const two = await waitFor(`${ZONES}.length === 2`);
    const t1 = await zoneTabs();
    const v = await ev(`({ focused: ${ZONES}.map((z) => z.classList.contains("focused")), active: ${zoneSel(1)}?.querySelector('[role="tab"][aria-selected="true"]')?.textContent.trim(),
      pill: !!document.querySelector('[data-testid="tab-drag-pill"]'), ghost: !!document.querySelector('[data-testid="drop-ghost"]'), dragging: document.documentElement.classList.contains("dragging") })`);
    const sess = await waitDisk(() => { const g = sessionGroups(); return g && g.length === 2 ? g : null; });
    await shot("17-glisser-nouvelle-colonne.png", "onglet déposé sur le bord droit : nouvelle colonne");
    return {
      ok: during?.pill && during.ghost === "right" && two && t1[1]?.length === 1 && t1[1][0] === moved && t1[0].length === t0[0].length - 1 && v.focused.join() === "false,true" && v.active === moved && !v.pill && !v.ghost && !v.dragging && !!sess,
      detail: { t0, t1, during, v, sess },
    };
  });

  await step("vue scindée : ramener l'onglet au centre de la zone de gauche ⇒ la zone vidée se referme, l'onglet est au bout de la zone de gauche et actif", async () => {
    const t0 = await zoneTabs();
    if (t0.length !== 2 || t0[1].length !== 1) return { ok: false, detail: { raison: "deux zones, la droite avec un seul onglet, attendues", t0 } };
    const r = await zoneRect(0);
    const moved = t0[1][0];
    const during = await dragTabTo(1, 0, { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 }, {
      during: () => ev(`document.querySelector('[data-testid="drop-ghost"]')?.dataset.side ?? null`),
    });
    const one = await waitFor(`${ZONES}.length === 1 && !document.querySelector('[data-testid="splitter"]')`);
    const t1 = await zoneTabs();
    const active = await ev(`${zoneSel(0)}?.querySelector('[role="tab"][aria-selected="true"]')?.textContent.trim()`);
    const sess = await waitDisk(() => { const g = sessionGroups(); return g === null || g.length <= 1 ? { groups: g } : null; });
    // Ordre d'origine rétabli (l'onglet ramené est au bout, actif) : Ctrl+Maj+PgPréc jusqu'à sa place.
    for (let k = 0; k < t1[0].length - 1; k++) await key("PageUp", CTRL | 8);
    const order = await waitFor(`(() => { const t = ${ZONES}.map((z) => [...z.querySelectorAll('[data-testid="tabbar"] [role="tab"]')].map((x) => x.textContent.trim())); return t.length === 1 && t[0].join("|") === ${J(orderBeforeDrag.join("|"))} ? t[0] : null; })()`);
    if (activeBeforeDrag) await click(tabExact(activeBeforeDrag)); // onglet actif d'origine rétabli pour la suite
    const main = await waitFor(`document.querySelectorAll(${J(MAIN)}).length === 1`);
    return {
      ok: during === "center" && !!order && main && one && t1[0]?.at(-1) === moved && t1[0].length === t0[0].length + 1 && active === moved && !!sess,
      detail: { t0, t1, during, active, sess, order },
    };
  });

  await step("vue scindée : frappe non enregistrée puis onglet glissé aussitôt dans une nouvelle colonne ⇒ texte sur le disque et dans le panneau de la nouvelle zone (curseur gardé) ; puis ramené, ordre rétabli", async () => {
    const t0 = await zoneTabs();
    if (t0.length !== 1 || t0[0].length < 2) return { ok: false, detail: { raison: "une zone d'au moins 2 onglets attendue", t0 } };
    const i = (await zoneTabTitles())[0].indexOf("Planning T3"); // texte de l'onglet = icône + titre
    if (i < 0) return { ok: false, detail: { raison: "onglet « Planning T3 » attendu", t0 } };
    await click(tabExact("Planning T3"));
    await ev(`document.querySelector(${J(MAIN + " .cm-content")}).focus()`);
    await key("End", CTRL);
    await type(" Glissé avant l'enregistrement.");
    // Avant la fin du délai de l'autosave (700 ms) : rien d'écrit encore.
    const early = body(q3File).body.includes("Glissé avant");
    const r = await zoneRect(0);
    await dragTabTo(0, i, { x: r.right - 30, y: (r.top + r.bottom) / 2 });
    const two = await waitFor(`${ZONES}.length === 2`);
    const disk = await waitDisk(() => body(q3File).body.endsWith(" Glissé avant l'enregistrement."), 6000);
    const shown = await waitFor(`${zoneSel(1)}?.querySelector(${J(MAIN + " .cm-content")})?.textContent.includes("Glissé avant l'enregistrement.")`, 6000);
    const one = await waitFor(`document.querySelectorAll(${J(MAIN)}).length === 1`); // plus dans la zone de gauche
    // Rangement : ramené au centre de la zone de gauche, puis à sa place d'origine.
    const r0 = await zoneRect(0);
    await dragTabTo(1, 0, { x: (r0.left + r0.right) / 2, y: (r0.top + r0.bottom) / 2 });
    const back = await waitFor(`${ZONES}.length === 1`);
    const t1 = await zoneTabs();
    for (let k = 0; k < t1[0].length - 1 - i; k++) await key("PageUp", CTRL | 8);
    const order = await waitFor(`(() => { const t = [...${zoneSel(0)}.querySelectorAll('[data-testid="tabbar"] [role="tab"]')].map((x) => x.textContent.trim()); return t.join("|") === ${J(t0[0].join("|"))} ? t : null; })()`);
    return { ok: !early && two && !!disk && shown && one && back && !!order, detail: { t0, t1, early, two, disk: !!disk, shown, one, back, order } };
  });

  // ---- vue scindée : glisser une page depuis l'arbre (lot 7). Déposer dans
  // l'arbre range ; déposer sur une barre d'onglets ou une zone ouvre (doublon permis).
  /** Glisse la ligne `title` de l'arbre jusqu'au point `to` ; `during` appelé avant le relâché. */
  async function dragTreeRowTo(title, to, { during } = {}) {
    const p = await treePoint(title, "middle");
    if (!p) throw new Error("ligne introuvable : " + title);
    await mouse("mouseMoved", p.x, p.y, { button: "none" });
    await mouse("mousePressed", p.x, p.y);
    for (let k = 1; k <= 12; k++) {
      await mouse("mouseMoved", p.x + ((to.x - p.x) * k) / 12, p.y + ((to.y - p.y) * k) / 12, { buttons: 1 });
      await sleep(25);
    }
    await sleep(250);
    const seen = during ? await during() : null;
    await mouse("mouseReleased", to.x, to.y);
    await sleep(400);
    return seen;
  }
  /** Ferme l'onglet d'index `i` de la zone `z` (bouton de fermeture). */
  const closeZoneTab = (z, i) => click(`${zoneSel(z)}?.querySelectorAll('[data-testid="tabbar"] .tab[data-key]')[${i}]?.querySelector('.x')`);
  const TREE_PAGE = "Note App";

  await step("arbre → bord droit d'une zone : aperçu fantôme pendant le glisser, puis nouvelle colonne avec cette page (onglet actif, zone active), arbre inchangé ; refermée ensuite", async () => {
    await ensureExpanded("Projets", true); // « Note App » visible dans l'arbre
    const t0 = await zoneTabs();
    if (t0.length !== 1) return { ok: false, detail: { raison: "une seule zone attendue", t0 } };
    const treeBefore = await ev(`[...document.querySelectorAll('.row[data-node]')].map((e) => e.dataset.node).join("|")`);
    const r = await zoneRect(0);
    const during = await dragTreeRowTo(TREE_PAGE, { x: r.right - 30, y: (r.top + r.bottom) / 2 }, {
      during: () => ev(`({ pill: !!document.querySelector('[data-testid="drag-ghost"]'), ghost: document.querySelector('[data-testid="drop-ghost"]')?.dataset.side ?? null })`),
    });
    const two = await waitFor(`${ZONES}.length === 2`);
    const t1 = await zoneTabs();
    const n1 = await zoneTabTitles(); // titres seuls : le texte d'un onglet porte l'icône de la page
    const v = await ev(`({ focused: ${ZONES}.map((z) => z.classList.contains("focused")), active: ${zoneSel(1)}?.querySelector('[role="tab"][aria-selected="true"]')?.title,
      ghost: !!document.querySelector('[data-testid="drop-ghost"]'), dragging: document.documentElement.classList.contains("dragging"),
      tree: [...document.querySelectorAll('.row[data-node]')].map((e) => e.dataset.node).join("|") })`);
    await shot("18-arbre-nouvelle-colonne.png", "page glissée depuis l'arbre sur le bord droit : nouvelle colonne");
    // Remise en état : l'onglet de la nouvelle zone fermé, la zone se referme.
    await closeZoneTab(1, 0);
    const one = await waitFor(`${ZONES}.length === 1`);
    const back = await zoneTabs();
    return {
      ok: during?.pill && during.ghost === "right" && two && n1[1]?.join("|") === TREE_PAGE && t1[0].join("|") === t0[0].join("|") && v.focused.join() === "false,true" && v.active === TREE_PAGE && !v.ghost && !v.dragging && v.tree === treeBefore && one && back[0].join("|") === t0[0].join("|"),
      detail: { t0, t1, n1, during, v, treeBefore, one, back },
    };
  });

  await step("arbre → barre d'onglets : nouvel onglet inséré à l'index visé (entre le 1er et le 2e), actif, même si la page est déjà ouverte ; retiré ensuite", async () => {
    await ensureExpanded("Projets", true);
    const t0 = await zoneTabs();
    if (t0.length !== 1 || t0[0].length < 2) return { ok: false, detail: { raison: "une zone d'au moins 2 onglets attendue", t0 } };
    const activeBefore = await ev(`${zoneSel(0)}?.querySelector('[role="tab"][aria-selected="true"]')?.textContent.trim()`);
    // Frontière entre le 1er et le 2e onglet : index d'insertion 1.
    const at = await ev(`(() => { const t = ${zoneSel(0)}.querySelectorAll('[data-testid="tabbar"] .tab[data-key]'); const a = t[0].getBoundingClientRect(), b = t[1].getBoundingClientRect();
      return { x: (a.right + b.left) / 2, y: (a.top + a.bottom) / 2 }; })()`);
    const during = await dragTreeRowTo(TREE_PAGE, at, {
      during: () => ev(`[...${zoneSel(0)}.querySelectorAll('[data-testid="tabbar"] .tab[data-key]')].map((t) => !!t.style.transform)`),
    });
    const t1 = await waitFor(`(() => { const t = ${ZONES}.map((z) => [...z.querySelectorAll('[data-testid="tabbar"] [role="tab"]')].map((x) => x.textContent.trim())); return t[0].length === ${t0[0].length + 1} ? t : null; })()`);
    const n1 = t1 && (await zoneTabTitles()); // titres seuls (sans l'icône)
    if (!t1) return { ok: false, detail: { raison: `aucun onglet ajouté à la zone de gauche après le dépôt de « ${TREE_PAGE} » sur sa barre (attendu : ${t0[0].length + 1} onglets)`, t0, during, now: await zoneTabs() } };
    const active = await ev(`[...${zoneSel(0)}.querySelectorAll('[data-testid="tabbar"] [role="tab"]')].findIndex((t) => t.getAttribute("aria-selected") === "true")`);
    // Remise en état : l'onglet inséré fermé, l'onglet actif d'origine rétabli.
    await closeZoneTab(0, 1);
    const back = await waitFor(`[...${zoneSel(0)}.querySelectorAll('[data-testid="tabbar"] [role="tab"]')].map((x) => x.textContent.trim()).join("|") === ${J(t0[0].join("|"))}`);
    if (activeBefore) await click(tabExact(activeBefore));
    return {
      ok: t1.length === 1 && n1[0][1] === TREE_PAGE && t1[0].filter((x, k) => k !== 1).join("|") === t0[0].join("|") && active === 1 && during?.[0] === false && during?.[1] === true && back,
      detail: { t0, t1, n1, during, active, back },
    };
  });

  // Dernière frappe, fenêtre fermée tout de suite : l'autosave en attente doit partir (onCloseRequested).
  await ev(`document.querySelector(${J(MAIN + " .cm-content")}).focus()`);
  await key("End", CTRL);
  await type(" Fin.");
  const pendingAtClose = await ev(`document.querySelector(${J(MAIN)}).dataset.saveState`);
  return { pendingAtClose, before: body(q3File).body };
}

// ---------------------------------------------------------------- import de fichiers (lot 6)
// Dépôts simulés par CDP `Input.dispatchDragEvent` (vrais `ICoreWebView2File`,
// transport `note-drop:<id>` puis commande d'import) ; sources dans `SRC`
// (dossier temporaire du run), vérifications sur le disque. `openAttachment` /
// `revealAttachment` ne sont jamais déclenchés : un clic qui atteindrait une
// pièce jointe de l'arbre est bloqué et compté (il lancerait une application).
async function importScenarios(step, ids) {
  const src = (...p) => path.join(SRC, ...p);
  const ws1 = (...p) => path.join(WS1, ...p);
  /** Entrées de `.note/paste-undo` (dossiers de jetons, marqueurs) ; mises de côté comptées par différence. */
  const stashList = () => (fs.existsSync(ws1(".note", "paste-undo")) ? fs.readdirSync(ws1(".note", "paste-undo")) : []);
  const stashedSince = (before) => stashList().some((n) => !before.includes(n));
  const W = ids.W;
  const visible = (t) => `!!${treeRow(t)}`;
  const toasts = () => ev(`[...document.querySelectorAll('[role="status"]')].map((t) => t.textContent.trim())`);
  const closeToasts = async () => {
    for (let i = 0; i < 6; i++) {
      const p = await center(`document.querySelector('[aria-label="Fermer la notification"]')`);
      if (!p) break;
      await clickAt(p, { wait: 150 });
    }
  };
  const ensureExpanded = async (title, open) => {
    const sel = `document.querySelector('.row[data-node="${title}"] .name')`;
    if ((await ev(`${sel}.getAttribute("aria-expanded")`)) !== String(open)) await click(sel);
    await waitFor(`${sel}.getAttribute("aria-expanded") === "${open}"`);
    await sleep(400);
  };

  // Sources « de l'Explorateur ».
  const PDF = Buffer.concat([Buffer.from("%PDF-1.4\n"), crypto.randomBytes(300 * 1024)]);
  const MOVED = Buffer.from("Fichier à déplacer (Maj).\r\n", "utf8");
  fs.mkdirSync(src("Lot", "Sous"), { recursive: true });
  fs.writeFileSync(src("rapport.pdf"), PDF);
  fs.writeFileSync(src("Compte rendu.md"), "# Compte rendu\n\nImporté depuis l'Explorateur.\n");
  fs.writeFileSync(src("deplace.txt"), MOVED);
  fs.writeFileSync(src("Lot", "_index.md"), "Présentation du lot.\n");
  fs.writeFileSync(src("Lot", "a.txt"), "contenu a\n");
  fs.writeFileSync(src("Lot", "~$verrou.docx"), "verrou Office");
  fs.writeFileSync(src("Lot", "Sous", "b.md"), "Sous-page du lot.\n");
  fs.writeFileSync(src("~$x.docx"), "verrou Office");
  fs.writeFileSync(src("photo.png"), png(40, 30, [220, 40, 40]));
  fs.writeFileSync(src("notes.txt"), "notes jointes\n");
  fs.writeFileSync(src("lien-seul.txt"), "déposé avec Maj sur l'éditeur\n");
  fs.writeFileSync(src("schema.png"), png(64, 48, [40, 90, 220]));

  // Garde : un clic sur une ligne de pièce jointe ne doit jamais arriver (il l'ouvrirait).
  // En capture sur `document` : APRÈS le piège à clic de TreeDrag (capture sur `window`).
  await ev(`(() => { if (window.__attClicks) return; window.__attClicks = [];
    document.addEventListener("click", (e) => { const r = e.target instanceof Element ? e.target.closest(".row[data-attachment]") : null;
      if (r) { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); window.__attClicks.push(r.dataset.node); } }, true); })()`);

  // Préparation par l'IPC : dossier « Classeur » (une page dedans) et page « Galerie » à la racine.
  const GAL_BODY = "Ligne un\nLigne deux\nLigne trois\n";
  const prep = await ev(`(async () => {
    const inv = (c, a) => window.__TAURI_INTERNALS__.invoke(c, a);
    const W = ${J(W)};
    const classeur = await inv("create_folder", { expectedWorkspaceId: W, parentId: null, title: "Classeur" });
    await inv("create_page", { expectedWorkspaceId: W, parentId: classeur.id, title: "Sommaire" });
    const gal = await inv("create_page", { expectedWorkspaceId: W, parentId: null, title: "Galerie" });
    await inv("update_content", { expectedWorkspaceId: W, id: gal.id, content: ${J(GAL_BODY)} });
    return { classeur: classeur.id, galerie: gal.id };
  })()`);
  await waitFor(`${visible("Classeur")} && ${visible("Galerie")}`, 8000);
  const galFile = ws1("Galerie.md");

  await step("import : importFiles avec un dropId inconnu (IPC de la page) ⇒ invalidInput, rien d'importé", async () => {
    const r = await ev(`window.__TAURI_INTERNALS__.invoke("import_files", { expectedWorkspaceId: ${J(W)}, dropId: "e2e-ui-inconnu", parentId: null, index: 0, mode: "copy" }).then(() => ({ resolved: true }), (e) => e)`);
    return { ok: r && r.kind === "invalidInput", detail: r };
  });

  await step("import : « rapport.pdf » + « Compte rendu.md » déposés DANS « Classeur » replié ⇒ déplié ~400 ms après la première indication « dedans » ; copie à l'octet près, sources gardées ; .md ⇒ page (frontmatter complété) dans l'arbre", async () => {
    await ensureExpanded("Classeur", false);
    await closeToasts();
    await ev(`(() => {
      const row = document.querySelector('.row[data-node="Classeur"]'), name = row.querySelector(".name");
      const t = (window.__unfold2 = { inside: null, expanded: null, expandedAtInside: null });
      const look = () => {
        if (t.inside === null && row.dataset.drop === "inside") { t.inside = performance.now(); t.expandedAtInside = name.getAttribute("aria-expanded") === "true"; }
        if (t.expanded === null && name.getAttribute("aria-expanded") === "true") t.expanded = performance.now();
        if (t.inside !== null && t.expanded !== null) mo.disconnect();
      };
      const mo = new MutationObserver(look);
      mo.observe(row, { attributes: true, attributeFilter: ["data-drop"] });
      mo.observe(name, { attributes: true, attributeFilter: ["aria-expanded"] });
    })()`);
    const p = await stableTreePoint("Classeur", "inside");
    const hint = await dropFiles(p, [src("rapport.pdf"), src("Compte rendu.md")], {
      hold: 900, during: () => ev(`document.querySelector('.row[data-node="Classeur"]')?.dataset.drop`),
    });
    const t = await waitFor(`(() => { const t = window.__unfold2; return t.inside !== null && t.expanded !== null ? t : null; })()`, 3000);
    const unfoldMs = t ? Math.round(t.expanded - t.inside) : null;
    const md = ws1("Classeur", "Compte rendu.md");
    const copied = await waitDisk(() => sameBytes(src("rapport.pdf"), ws1("Classeur", "rapport.pdf")) && fs.existsSync(md), 10000);
    const page = fs.existsSync(md) ? body(md) : { fm: "", body: "" };
    const fmOk = /^id:\s*\S+/m.test(page.fm) && /^sortOrder:/m.test(page.fm) && /^createdAt:/m.test(page.fm);
    const tree = await waitFor(`${visible("rapport.pdf")} && ${visible("Compte rendu")}`, 8000);
    const kept = fs.existsSync(src("rapport.pdf")) && fs.existsSync(src("Compte rendu.md"));
    return {
      ok: hint === "inside" && t && t.expandedAtInside === false && unfoldMs >= 350 && unfoldMs < 1500 && !!copied && fmOk && lf(page.body).includes("Importé depuis l'Explorateur.") && tree && kept,
      detail: { hint, unfoldMs, expandedAtInside: t?.expandedAtInside, copied: !!copied, fmOk, body: page.body.slice(0, 80), tree, sourcesKept: kept, toasts: await toasts() },
    };
  });

  await step("import : « deplace.txt » déposé avec Maj (modifiers 8) ⇒ déplacé : copie identique dans « Classeur », source supprimée", async () => {
    await closeToasts();
    const p = await stableTreePoint("Classeur", "inside");
    await dropFiles(p, [src("deplace.txt")], { modifiers: 8 });
    const dst = ws1("Classeur", "deplace.txt");
    const done = await waitDisk(() => fs.existsSync(dst) && fs.readFileSync(dst).equals(MOVED) && !fs.existsSync(src("deplace.txt")), 10000);
    const tree = await waitFor(visible("deplace.txt"), 8000);
    return { ok: !!done && tree, detail: { exact: fs.existsSync(dst) && fs.readFileSync(dst).equals(MOVED), sourceGone: !fs.existsSync(src("deplace.txt")), tree, toasts: await toasts() } };
  });

  await step("import : dossier « Lot » déposé ⇒ import récursif : _index.md repris (dossier-page), sous-dossier avec _index.md créé, .md ⇒ pages, autre fichier copié, ~$verrou ignoré sans bruit ; source gardée", async () => {
    await closeToasts();
    const p = await stableTreePoint("Classeur", "inside");
    await dropFiles(p, [src("Lot")]);
    const idx = ws1("Classeur", "Lot", "_index.md");
    const ok = await waitDisk(() => fs.existsSync(idx) && fs.existsSync(ws1("Classeur", "Lot", "Sous", "b.md")) && sameBytes(src("Lot", "a.txt"), ws1("Classeur", "Lot", "a.txt")), 10000);
    const lot = fs.existsSync(idx) ? body(idx) : { fm: "", body: "" };
    const sousIdx = ws1("Classeur", "Lot", "Sous", "_index.md");
    const sous = fs.existsSync(sousIdx) ? body(sousIdx) : { fm: "" };
    const b = fs.existsSync(ws1("Classeur", "Lot", "Sous", "b.md")) ? body(ws1("Classeur", "Lot", "Sous", "b.md")) : { fm: "", body: "" };
    const noLock = !fs.existsSync(ws1("Classeur", "Lot", "~$verrou.docx"));
    const tree = await waitFor(visible("Lot"), 8000);
    await sleep(500);
    const t = await toasts();
    const silent = !t.some((x) => x.includes("verrou"));
    const kept = fs.existsSync(src("Lot", "_index.md")) && fs.existsSync(src("Lot", "Sous", "b.md"));
    return {
      ok: !!ok && /^isFolder:\s*true/m.test(lot.fm) && /^id:\s*\S+/m.test(lot.fm) && lf(lot.body).includes("Présentation du lot.") &&
        /^isFolder:\s*true/m.test(sous.fm) && /^id:\s*\S+/m.test(b.fm) && lf(b.body).includes("Sous-page du lot.") && noLock && tree && silent && kept,
      detail: { files: !!ok, lotFm: lot.fm, lotBody: lot.body.slice(0, 60), sousFm: sous.fm, bBody: b.body.slice(0, 40), noLock, tree, silent, sourceKept: kept, toasts: t },
    };
  });

  await step("import : « rapport.pdf » déposé une 2e fois ⇒ collision ⇒ « rapport (2).pdf » (octets identiques), l'existant intact", async () => {
    await closeToasts();
    const p = await stableTreePoint("Classeur", "inside");
    await dropFiles(p, [src("rapport.pdf")]);
    const ok = await waitDisk(() => sameBytes(src("rapport.pdf"), ws1("Classeur", "rapport (2).pdf")), 10000);
    const tree = await waitFor(visible("rapport (2).pdf"), 8000);
    return { ok: !!ok && sameBytes(src("rapport.pdf"), ws1("Classeur", "rapport.pdf")) && tree, detail: { copy2: !!ok, tree, dir: fs.readdirSync(ws1("Classeur")) } };
  });

  await step("import : nom masqué « ~$x.docx » déposé directement ⇒ refusé (rien sur le disque) et signalé par un toast", async () => {
    await closeToasts();
    const p = await stableTreePoint("Classeur", "inside");
    await dropFiles(p, [src("~$x.docx")]);
    const toast = await waitFor(`[...document.querySelectorAll('[role="status"]')].map((t) => t.textContent.trim()).find((t) => t.includes("~$x.docx")) ?? null`, 8000);
    const absent = !fs.existsSync(ws1("Classeur", "~$x.docx")) && fs.existsSync(src("~$x.docx"));
    // « Classeur » et ce qui vient d'y être importé en haut de l'arbre visible.
    await ev(`${treeRow("Classeur")}?.scrollIntoView({ block: "start" })`);
    await shot("14-import.png", "import depuis l'Explorateur : fichiers, page .md, dossier récursif et copie « (2) » dans « Classeur » ; toast du nom masqué refusé", { keepToasts: true });
    return { ok: !!toast && /non importé/.test(toast) && absent, detail: { toast, absent } };
  });

  await step("menu d'une pièce jointe : « Ouvrir » (pdf, liste blanche) et « Afficher dans l'Explorateur » proposés (non déclenchés)", async () => {
    await closeToasts();
    await click(`${treeRow("rapport.pdf")}`, { right: true });
    const items = await waitFor(`(() => { const m = document.querySelector('[data-testid="context-menu"]'); return m ? [...m.querySelectorAll("button")].map((b) => b.textContent.trim()) : null; })()`);
    await key("Escape");
    const closed = await waitFor(`!document.querySelector('[data-testid="context-menu"]')`);
    return { ok: items && items[0] === "Ouvrir" && items.includes("Afficher dans l'Explorateur") && items.some((i) => i.startsWith("Renommer")) && closed, detail: { items, closed } };
  });

  const GAL = 'section.main[data-page="Galerie"]';
  /** Point au bout du texte de la ligne `text` de « Galerie » (dépôt ⇒ liens insérés sous cette ligne). */
  const lineEnd = (text) => ev(`(() => {
    const l = [...document.querySelectorAll(${J(GAL + " .cm-line")})].find((e) => e.textContent === ${J(text)}); if (!l) return null;
    l.scrollIntoView({ block: "nearest" });
    const r = document.createRange(); r.selectNodeContents(l); const b = r.getBoundingClientRect(), lr = l.getBoundingClientRect();
    return { x: Math.min(b.right + 30, lr.right - 4), y: (lr.top + lr.bottom) / 2 }; })()`);

  // Lot L6 (décisions du 27/11/2026, section 8) : un dépôt en COPIE se comporte comme
  // un collage : Ctrl+Z retire les liens ET met les fichiers de côté
  // (.note/paste-undo), Ctrl+Y les remet. L'étape finit liens et fichiers remis
  // (« photo.png » sert ensuite au protocole noteatt).
  await step("éditeur : « photo.png » + « notes.txt » déposés (copie) au bout de « Ligne deux » ⇒ copiés dans le dossier de la page, liens ![…](<…>) / […](<…>) insérés sous cette ligne ; Ctrl+Z ⇒ liens retirés (.md = original) ET fichiers mis de côté ; Ctrl+Y ⇒ fichiers (mêmes octets) et liens remis", async () => {
    await closeToasts();
    await click(`document.querySelector('.row[data-node="Galerie"] .name')`);
    await waitFor(`document.querySelector(${J(GAL + " .cm-content")})?.textContent.includes("Ligne deux")`);
    await ev(`document.activeElement && document.activeElement.blur()`);
    const before = body(galFile).body;
    const p = await lineEnd("Ligne deux");
    if (!p) throw new Error("ligne « Ligne deux » introuvable");
    await dropFiles(p, [src("photo.png"), src("notes.txt")]);
    const want = "Ligne un\nLigne deux\n![photo.png](<photo.png>)\n[notes.txt](<notes.txt>)\nLigne trois\n";
    const inserted = await waitDisk(() => lf(body(galFile).body) === want, 8000);
    const files = sameBytes(src("photo.png"), ws1("photo.png")) && sameBytes(src("notes.txt"), ws1("notes.txt"));
    const afterDrop = body(galFile).body;
    const stash0 = stashList(); // relatif : un reste d'une étape précédente ne compte pas
    await ev(`document.querySelector(${J(GAL + " .cm-content")}).focus()`);
    await key("z", CTRL);
    const undone = await waitDisk(() => body(galFile).body === before, 6000);
    const editor = await ev(`document.querySelector(${J(GAL + " .cm-content")}).textContent`);
    const setAside = await waitDisk(() => !fs.existsSync(ws1("photo.png")) && !fs.existsSync(ws1("notes.txt")), 6000);
    const stashed = stashedSince(stash0);
    await key("y", CTRL);
    const back = await waitDisk(() => sameBytes(src("photo.png"), ws1("photo.png")) && sameBytes(src("notes.txt"), ws1("notes.txt")) && lf(body(galFile).body) === want, 6000);
    await sleep(1200);
    const stable = fs.existsSync(ws1("photo.png")) && fs.existsSync(ws1("notes.txt")) && lf(body(galFile).body) === want;
    await ev(`document.activeElement && document.activeElement.blur()`);
    return {
      ok: !!inserted && files && !!undone && !editor.includes("photo.png") && !editor.includes("notes.txt") && !!setAside && stashed && !!back && stable,
      detail: { afterDrop: lf(afterDrop), files, undoneExact: !!undone, editor: editor.slice(0, 80), setAside: !!setAside, stashed, back: !!back, stable, toasts: await toasts() },
    };
  });

  // Lot L6 : dépôt avec Maj (déplacement) sur l'éditeur : aucun jeton, Ctrl+Z ne retire
  // que le lien ; le fichier déplacé reste dans le dossier de la page.
  await step("éditeur : « lien-seul.txt » déposé avec Maj (déplacement) au bout de « Ligne trois » ⇒ source déplacée, lien inséré ; Ctrl+Z ⇒ lien retiré, fichier GARDÉ (pas mis de côté)", async () => {
    await closeToasts();
    const before = body(galFile).body;
    const stash = () => stashList().sort().join("|");
    const stash0 = stash();
    const p = await lineEnd("Ligne trois");
    if (!p) throw new Error("ligne « Ligne trois » introuvable");
    await dropFiles(p, [src("lien-seul.txt")], { modifiers: 8 });
    const linked = await waitDisk(() => lf(body(galFile).body).includes("[lien-seul.txt](<lien-seul.txt>)"), 8000);
    const moved = fs.existsSync(ws1("lien-seul.txt")) && !fs.existsSync(src("lien-seul.txt"));
    await ev(`document.querySelector(${J(GAL + " .cm-content")}).focus()`);
    await key("z", CTRL);
    const undone = await waitDisk(() => body(galFile).body === before, 6000);
    await sleep(1500); // un undoPaste éventuel aurait le temps de passer
    const kept = fs.existsSync(ws1("lien-seul.txt"));
    const noStash = stash() === stash0;
    await ev(`document.activeElement && document.activeElement.blur()`);
    return {
      ok: !!linked && moved && !!undone && kept && noStash,
      detail: { linked: !!linked, moved, undone: !!undone, kept, noStash, toasts: await toasts() },
    };
  });

  await step("image : « schema.png » déposé au bout de « Ligne un » ⇒ affiché en mode Riche (img.cm-md-img, naturalWidth > 0 : protocole noteatt + CSP) ; syntaxe visible en mode Markdown ; .md identique à l'octet après les deux bascules", async () => {
    await closeToasts();
    const p = await lineEnd("Ligne un");
    await dropFiles(p, [src("schema.png")]);
    const linked = await waitDisk(() => lf(body(galFile).body).startsWith("Ligne un\n![schema.png](<schema.png>)\nLigne deux\n"), 8000);
    await ev(`document.activeElement && document.activeElement.blur()`);
    await sleep(900); // autosave du dépôt passé : plus rien en attente
    const shown = await waitFor(`(() => { const i = document.querySelector(${J(GAL + " img.cm-md-img")}); return i && i.complete && i.naturalWidth > 0 ? { src: i.getAttribute("src"), w: i.naturalWidth, h: i.naturalHeight, broken: i.classList.contains("cm-md-img-broken") } : null; })()`, 8000);
    const bytes0 = fs.readFileSync(galFile);
    await click(byText(`${GAL} .seg button`, "Markdown"));
    const raw = await waitFor(`(() => { const c = document.querySelector(${J(GAL + " .cm-content")}); return c && c.closest(".cm-mode-markdown") && !document.querySelector(${J(GAL + " img.cm-md-img")}) ? c.textContent : null; })()`);
    await click(byText(`${GAL} .seg button`, "Richtext"));
    const back = await waitFor(`(() => { const i = document.querySelector(${J(GAL + " img.cm-md-img")}); return !!i && i.naturalWidth > 0; })()`);
    await sleep(1200);
    const same = fs.readFileSync(galFile).equals(bytes0);
    return {
      ok: !!linked && shown && shown.w === 64 && shown.h === 48 && !shown.broken && /^http:\/\/noteatt\.localhost\//.test(shown.src) && raw && raw.includes("![schema.png](<schema.png>)") && back && same,
      detail: { linked: !!linked, shown, rawHasSyntax: raw && raw.includes("![schema.png](<schema.png>)"), back, mdIdentical: same },
    };
  });

  // Décision 20 révisée : en mode Richtext, l'image est un bloc ; le clic la sélectionne
  // entière (Suppr la retirerait), la syntaxe n'est jamais montrée.
  await step("clic (souris) sur l'image en mode Richtext ⇒ image sélectionnée entière (cm-md-img-selected), syntaxe jamais montrée, rien n'est ouvert ni modifié", async () => {
    const bytes0 = fs.readFileSync(galFile);
    const c = await center(`document.querySelector(${J(GAL + " img.cm-md-img")})`);
    if (!c) throw new Error("image introuvable");
    await clickAt(c, { wait: 500 });
    const v = await ev(`(() => {
      const s = document.querySelector(${J(GAL)});
      const img = s.querySelector("img.cm-md-img");
      const line = img ? img.closest(".cm-line") : null;
      return { focused: s.querySelector(".cm-editor").classList.contains("cm-focused"), img: !!img, selected: !!img && img.classList.contains("cm-md-img-selected"),
        line: line ? line.textContent : null, syntax: s.querySelector(".cm-content").textContent.includes("![schema.png]") };
    })()`);
    await ev(`document.activeElement && document.activeElement.blur()`);
    const back = await waitFor(`(() => { const i = document.querySelector(${J(GAL + " img.cm-md-img")}); return !!i && i.naturalWidth > 0; })()`);
    await sleep(800);
    const same = fs.readFileSync(galFile).equals(bytes0);
    const clicks = await ev(`window.__attClicks.slice()`);
    return { ok: v.focused && v.img && v.selected && v.line === "" && !v.syntax && back && same && clicks.length === 0, detail: { ...v, imageBackAfterBlur: back, mdIdentical: same, attachmentClicks: clicks } };
  });

  // Lot L5b (décisions du 27/11/2026, section 8) : Ctrl+V d'une capture (File PNG en
  // mémoire, sans chemin) ⇒ canal d'octets `paste_image`, nom horodaté ; Ctrl+Z met
  // le fichier de côté (.note/paste-undo), Ctrl+Y le remet. ClipboardEvent simulé.
  await step("collage : capture PNG (ClipboardEvent, File en mémoire) au bout de « Ligne trois » ⇒ « Image collée … .png » dans le dossier de la note et lien dans le .md ; Ctrl+Z ⇒ fichier mis de côté (absent du dossier), lien retiré ; Ctrl+Y ⇒ fichier et lien remis ; Ctrl+Z puis Ctrl+Y rapprochés ⇒ fichier et lien présents", async () => {
    await closeToasts();
    const pasted = () => fs.readdirSync(WS1).filter((n) => /^Image collée .+\.png$/.test(n));
    const before = body(galFile).body;
    const already = pasted();
    await ev(`(() => {
      const view = document.querySelector(${J(GAL + " .cm-content")});
      view.focus();
      const line = [...view.querySelectorAll(".cm-line")].find((l) => l.textContent.includes("Ligne trois"));
      const sel = getSelection(); const r = document.createRange(); r.selectNodeContents(line); r.collapse(false); sel.removeAllRanges(); sel.addRange(r);
    })()`);
    await sleep(200);
    const b64 = png(32, 24, [200, 40, 40]).toString("base64");
    await ev(`(() => {
      const bin = atob(${J(b64)}); const bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const dt = new DataTransfer(); dt.items.add(new File([bytes], "image.png", { type: "image/png" }));
      document.querySelector(${J(GAL + " .cm-content")}).dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    })()`);
    const created = await waitDisk(() => { const n = pasted().filter((x) => !already.includes(x)); return n.length === 1 ? n[0] : null; }, 8000);
    const linked = created && (await waitDisk(() => lf(body(galFile).body).includes(`![${created}](<${created}>)`), 8000));
    const bytesOk = !!created && fs.readFileSync(ws1(created)).equals(png(32, 24, [200, 40, 40]));
    const stash0 = stashList(); // relatif : les dépôts précédents ont pu laisser des entrées
    await ev(`document.querySelector(${J(GAL + " .cm-content")}).focus()`);
    await key("z", CTRL);
    const undone = await waitDisk(() => body(galFile).body === before, 6000);
    const setAside = !!created && (await waitDisk(() => !fs.existsSync(ws1(created)), 6000));
    const stashed = stashedSince(stash0);
    await key("y", CTRL);
    const back = !!created && (await waitDisk(() => fs.existsSync(ws1(created)) && lf(body(galFile).body).includes(`![${created}](<${created}>)`), 6000));
    // Ctrl+Z puis Ctrl+Y rapprochés (Mod-y : historyKeymap de CodeMirror) : opérations du
    // même collage en série (undoPaste attend flushAll) ⇒ fichier et lien présents, et stables.
    await key("z", CTRL);
    await key("y", CTRL);
    const linkedAgain = () => !!created && fs.existsSync(ws1(created)) && lf(body(galFile).body).includes(`![${created}](<${created}>)`);
    const rapid = await waitDisk(linkedAgain, 6000);
    await sleep(1500);
    const rapidStable = linkedAgain();
    // État de départ rendu aux étapes suivantes : nouveau Ctrl+Z (lien retiré, fichier de côté).
    await key("z", CTRL);
    await waitDisk(() => body(galFile).body === before, 6000);
    await ev(`document.activeElement && document.activeElement.blur()`);
    return {
      ok: !!created && !!linked && bytesOk && !!undone && !!setAside && stashed && !!back && !!rapid && rapidStable,
      detail: { created, linked: !!linked, bytesOk, undone: !!undone, setAside: !!setAside, stashed, back: !!back, rapid: !!rapid, rapidStable, toasts: await toasts() },
    };
  });

  await step("protocole noteatt : image du workspace servie ; refus (onerror) de .note/…, `..` (encodé ou non), un autre workspace, une extension hors liste (.exe)", async () => {
    fs.writeFileSync(ws1(".note", "x.png"), png(8, 8, [0, 0, 0]));
    fs.writeFileSync(path.join(RUN_DIR, "secret.png"), png(8, 8, [0, 0, 0]));
    fs.writeFileSync(path.join(WS2, "photo.png"), png(8, 8, [0, 0, 0]));
    fs.writeFileSync(ws1("outil.exe"), png(8, 8, [0, 0, 0]));
    const O = "http://noteatt.localhost";
    const urls = {
      servie: `${O}/${W}/photo.png`,
      dotNote: `${O}/${W}/.note/x.png`,
      dotDotEncode: `${O}/${W}/..%2Fsecret.png`,
      dotDot: `${O}/${W}/%2E%2E/secret.png`,
      dotDotSousDossier: `${O}/${W}/Classeur/..%2F..%2Fsecret.png`,
      autreWorkspace: `${O}/${ids.travail}/photo.png`,
      exe: `${O}/${W}/outil.exe`,
    };
    const r = await ev(`(async (urls) => Object.fromEntries(await Promise.all(Object.entries(urls).map(([k, u]) => new Promise((res) => {
      const i = new Image(); const t = setTimeout(() => res([k, "délai"]), 8000);
      i.onload = () => { clearTimeout(t); res([k, "load:" + i.naturalWidth]); };
      i.onerror = () => { clearTimeout(t); res([k, "error"]); };
      i.src = u; })))))(${J(urls)})`);
    const refused = Object.entries(r).filter(([k]) => k !== "servie");
    return { ok: r.servie === "load:40" && refused.every(([, v]) => v === "error"), detail: r };
  });

  await step("menu d'une pièce jointe hors liste blanche (.exe) : pas d'« Ouvrir », seulement « Afficher dans l'Explorateur » (non déclenché)", async () => {
    await waitFor(visible("outil.exe"), 8000);
    await click(`${treeRow("outil.exe")}`, { right: true });
    const items = await waitFor(`(() => { const m = document.querySelector('[data-testid="context-menu"]'); return m ? [...m.querySelectorAll("button")].map((b) => b.textContent.trim()) : null; })()`);
    await key("Escape");
    await waitFor(`!document.querySelector('[data-testid="context-menu"]')`);
    return { ok: items && !items.includes("Ouvrir") && items[0] === "Afficher dans l'Explorateur", detail: items };
  });

  await step("pièce jointe glissée au pointeur dans l'arbre (« schema.png » ⇒ dans « Classeur ») ⇒ fichier déplacé, lien de « Galerie » réécrit sur le disque, image toujours affichée", async () => {
    await closeToasts();
    await dragTree("schema.png", "Classeur", "inside", { hold: 150 });
    const moved = await waitDisk(() => fs.existsSync(ws1("Classeur", "schema.png")) && !fs.existsSync(ws1("schema.png")), 8000);
    const link = await waitDisk(() => { const b = lf(body(galFile).body); return /!\[schema\.png\]\(<?Classeur\/schema\.png>?\)/.test(b) && b; }, 8000);
    const img = await waitFor(`(() => { const i = document.querySelector(${J(GAL + " img.cm-md-img")}); return i && i.naturalWidth > 0 && /\\/Classeur\\/schema\\.png$/.test(i.getAttribute("src")) ? i.getAttribute("src") : null; })()`, 8000);
    const clicks = await ev(`window.__attClicks.slice()`);
    return { ok: !!moved && !!link && !!img && clicks.length === 0, detail: { moved: !!moved, link: link || lf(body(galFile).body), img, attachmentClicks: clicks } };
  });

  await step("dossier à pièces jointes seules (créé hors de l'app) : affiché, déplié, et RESTE déplié (même id) après l'ajout externe d'un fichier", async () => {
    fs.mkdirSync(ws1("Annexes"));
    fs.writeFileSync(ws1("Annexes", "a.txt"), "a\n");
    const shown = await waitFor(visible("Annexes"), 8000);
    await ensureExpanded("Annexes", true);
    const id0 = await ev(`document.querySelector('.row[data-node="Annexes"]').dataset.id`);
    const a = await waitFor(visible("a.txt"), 4000);
    fs.writeFileSync(ws1("Annexes", "b.txt"), "b\n");
    const b = await waitFor(visible("b.txt"), 8000);
    await sleep(500);
    const after = await ev(`(() => { const r = document.querySelector('.row[data-node="Annexes"]'); return r ? { id: r.dataset.id, expanded: r.querySelector(".name").getAttribute("aria-expanded") } : null; })()`);
    return { ok: shown && a && b && after && after.id === id0 && after.expanded === "true", detail: { shown, a, b, id0, after } };
  });

  await step("fichier ajouté puis retiré hors de l'app (« externe.csv » à la racine) ⇒ arbre à jour", async () => {
    fs.writeFileSync(ws1("externe.csv"), "a;b\n1;2\n");
    const added = await waitFor(visible("externe.csv"), 8000);
    fs.rmSync(ws1("externe.csv"));
    const removed = await waitFor(`!${treeRow("externe.csv")}`, 8000);
    return { ok: added && removed, detail: { added, removed } };
  });

  await step("aucun clic n'a atteint une pièce jointe pendant les scénarios d'import (rien n'a été ouvert)", async () => {
    const clicks = await ev(`window.__attClicks.slice()`);
    return { ok: clicks.length === 0, detail: clicks };
  });

  await closeToasts();
  await click(byText('[role="tab"]', "Planning T3")); // la suite part de « Planning T3 »
  return prep;
}

// ---------------------------------------------------------------- assistant IA (1.4.0, lot 12)
// Aucun vrai appel : la doublure sans processus de la feature `test-hooks`
// (`NOTEAPP_FAKE_AI` = FAKE_AI) rejoue, à chaque demande, `<action>.jsonl`
// (sinon `default.jsonl`) ; un fichier `cliMissing` simule un CLI absent
// (src-tauri/src/ai/mod.rs, `ScriptedCli`). Format : src-tauri/src/ai/testing.rs.
const FAKE_AI = path.join(RUN_DIR, "fake-ai");
const AI_INIT = J({ type: "system", subtype: "init", cwd: "C:\\tmp", session_id: "e2e", tools: [], mcp_servers: [], model: "claude-haiku-5-5", permissionMode: "dontAsk", slash_commands: [], apiKeySource: "none", claude_code_version: "2.1.339" });
/** Scénario d'une réponse `text` : `first` ms avant le premier morceau, `chunks` morceaux espacés de `gap` ms ; `hang` : jamais de fin (Stop / Échap). */
function aiScenario(text, { first = 0, chunks = 3, gap = 40, hang = false } = {}) {
  const se = (event) => J({ type: "stream_event", event });
  const L = [AI_INIT, se({ type: "message_start", message: { model: "claude-haiku-5-5", id: "msg_e2e", type: "message", role: "assistant", content: [] } }),
    se({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })];
  if (first) L.push(`#sleep ${first}`);
  const chars = Array.from(text);
  const n = Math.max(1, Math.min(chunks, chars.length));
  for (let i = 0; i < n; i++) {
    L.push(se({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: chars.slice(Math.floor((i * chars.length) / n), Math.floor(((i + 1) * chars.length) / n)).join("") } }));
    if (gap) L.push(`#sleep ${gap}`);
  }
  if (hang) return L.concat("#hang").join("\n") + "\n";
  L.push(J({ type: "assistant", message: { model: "claude-haiku-5-5", id: "msg_e2e", type: "message", role: "assistant", content: [{ type: "text", text }] } }));
  L.push(se({ type: "content_block_stop", index: 0 }), se({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 2, output_tokens: 10 } }), se({ type: "message_stop" }));
  L.push(J({ type: "result", subtype: "success", is_error: false, duration_ms: 100, num_turns: 1, result: text, total_cost_usd: 0, usage: { input_tokens: 2, output_tokens: 10 }, permission_denials: [], terminal_reason: "completed", api_error_status: null }));
  return L.join("\n") + "\n";
}
/** Réponse rejouée pour l'action `action` (id du contrat : chat, rewrite, summarize, chart…). */
function setAi(action, text, opts) {
  fs.mkdirSync(FAKE_AI, { recursive: true });
  fs.writeFileSync(path.join(FAKE_AI, `${action}.jsonl`), aiScenario(text, opts));
}

const AIP = '[data-testid="ai-panel"]';
const aiQ = (sel) => `document.querySelector(${J(AIP + " " + sel)})`;
const LAST_ANSWER = `(() => { const a = [...document.querySelectorAll(${J(AIP + ' [data-testid="ai-answer"]')})].at(-1); if (!a) return null;
  const ans = a.querySelector(".answer");
  return { state: a.dataset.state, text: ans?.textContent ?? "", strong: ans?.querySelectorAll("strong").length ?? 0, active: !!ans?.querySelector("script,img,a,iframe,object"),
    reads: [...a.querySelectorAll('[data-testid="ai-reads"] .rchip')].map((e) => e.textContent), readsLabel: a.querySelector('[data-testid="ai-reads"] .rl')?.textContent ?? null,
    cites: [...a.querySelectorAll(".ai-cite")].map((e) => ({ n: e.textContent, title: e.title })), sources: [...a.querySelectorAll('[data-testid="ai-sources"] .cite')].map((e) => e.title),
    cancelled: !!a.querySelector('[data-testid="ai-cancelled"]'), error: a.querySelector('[data-testid="ai-error"]')?.dataset.code ?? null,
    insert: !!a.querySelector('[data-testid="ai-insert"]'), count: document.querySelectorAll(${J(AIP + ' [data-testid="ai-answer"]')}).length }; })()`;
const HERO_ORB = `document.querySelector(${J(AIP + " .hero .ai-orb")})`;
const panelShown = () => ev(`!!${$(AIP)}`);

/** Point (milieu ou fin) de `needle` dans l'éditeur de la section `sec` (texte coupé en jetons : plage sur plusieurs nœuds). */
async function edPoint(sec, needle, where = "mid") {
  const p = await ev(`(() => {
    const root = document.querySelector(${J(sec + " .cm-content")}); if (!root) return null;
    const line = [...root.querySelectorAll(".cm-line")].find((l) => l.textContent.includes(${J(needle)})); if (!line) return null;
    line.scrollIntoView({ block: "nearest" });
    const start = line.textContent.indexOf(${J(needle)}), end = start + ${needle.length};
    const r = document.createRange(); const w = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    for (let n, at = 0; (n = w.nextNode()); at += n.data.length) {
      if (start >= at && start < at + n.data.length) r.setStart(n, start - at);
      if (end > at && end <= at + n.data.length) { r.setEnd(n, end - at); break; }
    }
    const b = r.getBoundingClientRect(); if (!b.width) return null;
    return { x: ${J(where)} === "end" ? b.right - 1 : b.left + b.width / 2, y: (b.top + b.bottom) / 2 }; })()`);
  if (!p) throw new Error("texte introuvable dans l'éditeur : " + needle);
  return p;
}

/** Thème appliqué par l'attribut `<html data-theme>` (celui que suivent l'app, l'orbe et Mermaid) sans passer par les réglages : le focus, la pilule et les sessions IA restent en place. */
async function setThemeAttr(t) {
  await ev(`document.documentElement.dataset.theme = ${J(t)}`);
  await sleep(450);
}
/** Capture en clair puis en sombre (thème clair remis). */
async function shotPair(base, what) {
  for (const [t, fr] of [["light", "clair"], ["dark", "sombre"]]) {
    await setThemeAttr(t);
    await shot(`${base}-${fr}.png`, `${what} (thème ${fr})`, { keepToasts: true });
  }
  await setThemeAttr("light");
}
/** Capture d'un élément (marge `pad`), clair puis sombre. */
async function shotElPair(base, what, elExpr, pad = 14) {
  for (const [t, fr] of [["light", "clair"], ["dark", "sombre"]]) {
    await setThemeAttr(t);
    const r = await ev(`(() => { const e = ${elExpr}; if (!e) return null; const b = e.getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height, state: e.dataset.state ?? null, renderer: e.dataset.renderer ?? null }; })()`);
    const name = `${base}-${fr}.png`;
    if (!r || !r.w) { record("captures", `${name} — ${what}`, false, "élément absent"); continue; }
    const clip = { x: Math.max(0, r.x - pad), y: Math.max(0, r.y - pad), width: r.w + 2 * pad, height: r.h + 2 * pad, scale: 1 };
    const s = await cdp.send("Page.captureScreenshot", { format: "png", clip });
    const file = path.join(SHOTS, name);
    fs.writeFileSync(file, Buffer.from(s.data, "base64"));
    record("captures", `${name} — ${what} (thème ${fr})`, fs.statSync(file).size > 300, { file, bytes: fs.statSync(file).size, state: r.state, renderer: r.renderer });
  }
  await setThemeAttr("light");
}

/** Réglage « Animations » par le dialogue des réglages (panneau Assistant fermé : navigation dépliée). */
async function setMotion(v) {
  await click($('[data-testid="settings-button"]'));
  await click(`document.querySelector('[data-motion-choice="${v}"]')`);
  const ok = await waitFor(`document.documentElement.dataset.motion === ${J(v)}`);
  await key("Escape");
  await waitFor(`!document.querySelector('[data-testid="settings"]')`);
  return ok;
}

/** Réglages de l'app sur le disque (settings.json de la configuration de test). */
function settingsOnDisk() {
  const f = CONFIG_DIRS.map((d) => path.join(d, "settings.json")).find((p) => fs.existsSync(p));
  try { return f ? JSON.parse(rd(f)) : null; } catch { return null; }
}

async function aiScenarios(step, ids) {
  const MAIN = 'section[data-page="Planning T3"]';
  const q3File = path.join(WS1, "Projets", "Planning T3.md");
  const openQ3 = async () => {
    if (await panelShown()) await closePanel();
    await click(`document.querySelector('[data-node="Planning T3"] .name')`);
    await waitFor(`document.querySelector(${J(MAIN + " .cm-content")})?.textContent.includes("Trois paris")`);
  };
  const openPanel = async () => {
    if (await panelShown()) return true;
    await key("j", CTRL);
    return waitFor(`!!${$(AIP)}`, 5000);
  };
  const closePanel = async () => {
    if (!(await panelShown())) return true;
    await click(aiQ('[data-testid="ai-close"]'));
    const closed = await waitFor(`!${$(AIP)}`, 5000);
    // Panneau fermé : la navigation se redéplie et la page glisse (animation). Un clic calculé pendant ce
    // glissement tomberait à côté (barre latérale repliée par erreur) : on attend une mise en page immobile.
    await stableCenter(`document.querySelector(${J(MAIN)}) ?? document.querySelector("main")`);
    return closed;
  };
  const ask = async (q) => {
    await click(aiQ('[data-testid="ai-input"]'));
    await type(q);
    await key("Enter");
  };
  const waitAnswer = (cond, ms = 10000) => waitFor(`(() => { const a = ${LAST_ANSWER}; return a && (${cond}) ? a : null; })()`, ms);
  const targets = async () => (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).map((t) => ({ id: t.id, type: t.type, url: t.url, title: t.title }));
  const fakeLaunch = process.env.NOTEAPP_FAKE_LAUNCH;
  const launches = () => (fs.existsSync(fakeLaunch) ? lf(rd(fakeLaunch)).split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const runDirs = [];

  // Ctrl+J vu par la page (après le gestionnaire de l'app : la touche doit être neutralisée) ; violations CSP de la page.
  await ev(`(() => { window.__ctrlJ = []; window.addEventListener("keydown", (e) => { if (e.ctrlKey && e.key.toLowerCase() === "j") window.__ctrlJ.push(e.defaultPrevented); });
    window.__csp = []; document.addEventListener("securitypolicyviolation", (e) => window.__csp.push(e.violatedDirective + " " + e.blockedURI)); })()`);
  const motion0 = (await ev(`document.documentElement.dataset.motion`)) || "system";

  await step("IA : Ctrl+J (éditeur) ouvre le panneau Assistant, focus dans le champ ; WebView2 n'ouvre pas ses Téléchargements (ni cible edge://, ni fenêtre) ; Ctrl+J le referme ; touche neutralisée (defaultPrevented)", async () => {
    await openQ3();
    await clickAt(await edPoint(MAIN, "Trois paris"));
    const before = await targets();
    await key("j", CTRL);
    const open = await waitFor(`!!${$(AIP)}`, 5000);
    const focus = await waitFor(`document.activeElement?.dataset.testid === "ai-input"`, 3000);
    await sleep(1200);
    const after = await targets();
    const added = after.filter((t) => !before.some((b) => b.id === t.id));
    const foreign = after.filter((t) => !/^https?:\/\/tauri\.localhost\//.test(t.url));
    const wins = spawnSync("powershell", ["-NoProfile", "-Command", "Get-Process | Where-Object { $_.MainWindowTitle -match 'Téléchargements|Downloads' } | ForEach-Object { $_.ProcessName + ': ' + $_.MainWindowTitle }"], { encoding: "utf8", timeout: 20000 }).stdout.trim();
    const status = await ev(`${aiQ('[data-testid="ai-status"]')}?.textContent.trim()`);
    const toggle = await ev(`document.querySelector('[data-testid="ai-toggle"]')?.getAttribute("aria-pressed")`);
    await shotPair("ia-01-panneau-vide", "Assistant : panneau vide (orbe, suggestions, « Peut lire »)");
    await shotElPair("ia-02-orbe-repos", "orbe du panneau au repos", HERO_ORB);
    await key("j", CTRL);
    const closed = await waitFor(`!${$(AIP)}`, 5000);
    const prevented = await ev(`window.__ctrlJ.slice()`);
    return { ok: open && focus && closed && added.length === 0 && foreign.length === 0 && !wins && prevented.length === 2 && prevented.every(Boolean) && status === "Prêt" && toggle === "true",
      detail: { open, focus, closed, added, foreign, wins, prevented, status, toggle } };
  });

  await step("IA : 1re question ⇒ dialogue de consentement (focus dedans ; clavier bloqué derrière : Ctrl+J, frappe, Tab) ; Échap le ferme sans rien lancer, la question reste ; Entrée ⇒ dialogue ; Accepter ⇒ flux puis réponse rendue (gras, sans HTML actif) ; aiConsent sur le disque", async () => {
    setAi("chat", "Le chat dort **sur le canapé**.", { chunks: 6, gap: 150 });
    await openQ3();
    await clickAt(await edPoint(MAIN, "Trois paris"));
    await openPanel();
    const Q = "Que fait le chat ?";
    await ask(Q);
    const dialog = await waitFor(`!!document.querySelector('[data-testid="ai-consent"]')`, 4000);
    const focusIn = await waitFor(`!!document.activeElement?.closest('[data-testid="ai-consent"]')`, 2000);
    const edBefore = await ev(`document.querySelector(${J(MAIN + " .cm-content")}).textContent`);
    await key("j", CTRL);
    const stillOpen = (await panelShown()) && (await ev(`!!document.querySelector('[data-testid="ai-consent"]')`));
    await type("zzz");
    const tabs = [];
    for (let i = 0; i < 4; i++) {
      await key("Tab");
      tabs.push(await ev(`(() => { const a = document.activeElement; return !a || a === document.body ? "body" : a.closest('[data-testid="ai-consent"]') ? "dialogue" : a.closest(${J(AIP)}) ? "panneau" : a.closest(".cm-editor") ? "éditeur" : a.tagName; })()`));
    }
    const inputVal = await ev(`${aiQ('[data-testid="ai-input"]')}.value`);
    const edAfter = await ev(`document.querySelector(${J(MAIN + " .cm-content")}).textContent`);
    const blocked = stillOpen && inputVal === Q && edAfter === edBefore && tabs.every((t) => t === "dialogue" || t === "body");
    await key("Escape");
    const declined = await waitFor(`!document.querySelector('[data-testid="ai-consent"]')`, 3000);
    await sleep(400);
    const noAnswer = (await ev(LAST_ANSWER)) === null;
    const kept = await ev(`${aiQ('[data-testid="ai-input"]')}.value`);
    const consent0 = settingsOnDisk()?.aiConsent ?? null;
    await click(aiQ('[data-testid="ai-input"]'));
    await key("Enter");
    const again = await waitFor(`!!document.querySelector('[data-testid="ai-consent"]')`, 4000);
    await click(`document.querySelector('[data-testid="ai-consent-accept"]')`);
    const gone = await waitFor(`!document.querySelector('[data-testid="ai-consent"]')`, 3000);
    const streaming = await waitAnswer(`a.state === "streaming" && a.text.length > 0`, 6000);
    const done = await waitAnswer(`a.state === "done"`, 20000);
    const user = await ev(`[...document.querySelectorAll(${J(AIP + ' [data-testid="ai-user-msg"]')})].map((e) => e.textContent)`);
    const consent1 = await waitDisk(() => settingsOnDisk()?.aiConsent === true, 4000);
    await shotPair("ia-03-panneau-reponse", "Assistant : question et réponse rendue");
    await shotElPair("ia-04-orbe-termine", "orbe du panneau, réponse terminée", HERO_ORB);
    const ok = dialog && focusIn && blocked && declined && noAnswer && kept === Q && consent0 !== true && again && gone && !!streaming && done?.text === "Le chat dort sur le canapé." && done.strong === 1 && !done.active && done.insert && J(user) === J([Q]) && consent1;
    return { ok, detail: { dialog, focusIn, stillOpen, inputVal, tabs, edUnchanged: edAfter === edBefore, declined, noAnswer, kept, consent0, again, gone, streaming, done, user, consent1 } };
  });

  await step("IA : « Insérer dans la note » ⇒ réponse au curseur (fin de « Planning T3 ») sur le disque, focus rendu à l'éditeur ; un Ctrl+Z ⇒ fichier d'avant", async () => {
    const before = body(q3File).body;
    await clickAt(await edPoint(MAIN, "Trois paris"));
    await key("End", CTRL);
    await click(`[...document.querySelectorAll(${J(AIP + ' [data-testid="ai-insert"]')})].at(-1)`);
    const after = await waitDisk(() => { const b = body(q3File).body; return b !== before && b.includes("Le chat dort **sur le canapé**.") ? b : null; }, 6000);
    const atEnd = !!after && after.startsWith(before.replace(/\n+$/, "")) && after.trimEnd().endsWith("Le chat dort **sur le canapé**.");
    const focusBack = await waitFor(`!!document.activeElement?.closest(${J(MAIN + " .cm-editor")})`, 2000);
    if (!focusBack) await ev(`document.querySelector(${J(MAIN + " .cm-content")}).focus()`);
    await key("z", CTRL);
    const undone = await waitDisk(() => body(q3File).body === before, 6000);
    return { ok: atEnd && focusBack && undone, detail: { atEnd, focusBack, undone, tail: after?.slice(-120) } };
  });

  await step("IA : portée « Tout l'espace » ⇒ « Lecture… » puis puces des notes lues, orbe « réflexion » avant le 1er mot ; [n] ⇒ sources cliquables ; clic sur une source ⇒ la page s'ouvre", async () => {
    setAi("chat", "La surveillance recharge le panneau ouvert [1]. Le planning en dépend [2].", { first: 2500, chunks: 4, gap: 150 });
    await openPanel();
    await click(`[...document.querySelectorAll(${J(AIP + ' [data-testid="ai-scope"] button')})].find((b) => b.textContent.includes("Tout l'espace"))`);
    const scopeOn = await ev(`[...document.querySelectorAll(${J(AIP + ' [data-testid="ai-scope"] button')})].find((b) => b.textContent.includes("Tout l'espace"))?.getAttribute("aria-pressed")`);
    await ask("Comment fonctionne la surveillance des fichiers ?");
    const reading = await waitAnswer(`a.state === "streaming" && a.readsLabel === "Lecture…" && a.reads.length > 0`, 4000);
    const listen = await ev(`${HERO_ORB}?.dataset.state`);
    await shotElPair("ia-05-orbe-reflexion", "orbe du panneau, avant le premier mot (réflexion)", HERO_ORB);
    const done = await waitAnswer(`a.state === "done" && a.count >= 2`, 12000);
    await shotPair("ia-06-panneau-sources", "Assistant : « Tout l'espace », notes lues et sources citées");
    const target = done?.cites.find((c) => c.title === "Note App")?.title ?? done?.cites[0]?.title;
    if (target) await click(`[...document.querySelectorAll(${J(AIP + " .ai-cite")})].find((e) => e.title === ${J(target)})`);
    const opened = target ? await waitFor(`!!document.querySelector(${J(`section[data-page="${target}"] .cm-content`)}) && [...document.querySelectorAll('[role="tab"][aria-selected="true"]')].some((t) => t.textContent.includes(${J(target)}))`, 5000) : false;
    // Portée remise à « Cette note » ; retour à « Planning T3 ».
    await click(`[...document.querySelectorAll(${J(AIP + ' [data-testid="ai-scope"] button')})].find((b) => b.textContent.includes("Cette note"))`);
    await openQ3();
    const ok = scopeOn === "true" && !!reading && listen === "listen" && done && done.reads.includes("Note App") && done.cites.length >= 1 && done.sources.length >= 1 && opened;
    return { ok, detail: { scopeOn, reading, listen, done, target, opened } };
  });

  await step("IA : Stop (bouton) puis Échap depuis le champ puis Échap depuis l'éditeur pendant une réponse ⇒ « Réponse interrompue », panneau ouvert ; orbe « rédaction » animée (Animations : Toujours) et figée (Jamais)", async () => {
    setAi("chat", "Une longue réponse qui arrive lentement, mot après mot, pour tester l'arrêt.", { chunks: 4, gap: 400, hang: true });
    const frames = async () => {
      const a = await ev(`document.querySelector(${J(AIP + " .hero canvas")})?.toDataURL() ?? null`);
      await sleep(450);
      const b = await ev(`document.querySelector(${J(AIP + " .hero canvas")})?.toDataURL() ?? null`);
      return a && b ? (a === b ? "figée" : "animée") : "sans canvas";
    };
    const motionOn = await setMotion("on");
    await clickAt(await edPoint(MAIN, "Trois paris"));
    await openPanel();
    await ask("Réponds lentement.");
    const s1 = await waitAnswer(`a.state === "streaming" && a.text.length > 0`, 6000);
    const write = await ev(`${HERO_ORB}?.dataset.state`);
    const animOn = await frames();
    await shotElPair("ia-07-orbe-redaction", "orbe du panneau pendant la rédaction", HERO_ORB);
    await shotPair("ia-08-panneau-flux", "Assistant : réponse en cours, bouton Stop");
    await click(aiQ('[data-testid="ai-stop"]'));
    const stopped = await waitAnswer(`a.cancelled && a.state === "cancelled"`, 5000);
    const sendBack = await waitFor(`!!${aiQ('[data-testid="ai-send"]')}`, 3000);

    await ask("Encore, lentement.");
    const s2 = await waitAnswer(`a.state === "streaming" && a.text.length > 0 && a.count >= 2`, 6000);
    const inInput = await ev(`document.activeElement?.dataset.testid === "ai-input"`);
    await key("Escape");
    const esc1 = await waitAnswer(`a.cancelled`, 5000);

    await closePanel();
    const motionOff = await setMotion("off");
    await clickAt(await edPoint(MAIN, "Trois paris"));
    await openPanel();
    await ask("Une dernière fois.");
    const s3 = await waitAnswer(`a.state === "streaming" && a.text.length > 0 && a.count >= 3`, 6000);
    const animOff = await frames();
    await clickAt(await edPoint(MAIN, "Trois paris"));
    const inEditor = await ev(`!!document.activeElement?.closest(${J(MAIN + " .cm-editor")})`);
    await key("Escape");
    const esc2 = await waitAnswer(`a.cancelled`, 5000);
    const stillOpen = await panelShown();
    await closePanel();
    const restored = await setMotion(motion0);
    const ok = motionOn && !!s1 && write === "write" && animOn === "animée" && !!stopped && sendBack && !!s2 && inInput && !!esc1 && motionOff && !!s3 && animOff === "figée" && inEditor && !!esc2 && stillOpen && restored;
    return { ok, detail: { motion0, motionOn, write, animOn, stopped: !!stopped, sendBack, inInput, esc1: !!esc1, motionOff, animOff, inEditor, esc2: esc2 ?? (await ev(LAST_ANSWER)), stillOpen, restored } };
  });

  await step("IA : CLI absente (scénario cliMissing) ⇒ carte « Installer Claude Code » (un bouton), statut « Indisponible », champ désactivé, orbe en erreur ; pilule sans bouton IA, « / » sans menu ; CLI revenue ⇒ carte retirée", async () => {
    fs.writeFileSync(path.join(FAKE_AI, "cliMissing"), "");
    let detail;
    try {
      await clickAt(await edPoint(MAIN, "Trois paris"));
      await openPanel();
      const banner = await waitFor(`${aiQ('[data-testid="ai-setup"]')}?.dataset.kind === "install" ? ${aiQ('[data-testid="ai-setup-primary"]')}.textContent.trim() : null`, 5000);
      const st = await ev(`({ status: ${aiQ('[data-testid="ai-status"]')}?.textContent.trim(), disabled: ${aiQ('[data-testid="ai-input"]')}?.disabled, orb: ${HERO_ORB}?.dataset.state,
        toggle: document.querySelector('[data-testid="ai-toggle"]')?.getAttribute("aria-label") })`);
      await ev(`(() => { const sc = ${aiQ(".scroll")}; if (sc) sc.scrollTop = 0; })()`);
      await sleep(200);
      await shotPair("ia-09-cli-absente", "Assistant : Claude Code introuvable");
      await shotElPair("ia-10-orbe-erreur", "orbe du panneau en erreur (CLI absente)", HERO_ORB);
      // Outils IA en ligne masqués (ai.inlineAvailable) : pilule sans bouton IA, « / » sans menu, fichier inchangé.
      await closePanel();
      const body0 = body(q3File).body;
      await clickAt(await edPoint(MAIN, "Trois paris"));
      await dragSelect(MAIN, "Garder une surface réduite");
      const pill = await waitFor(`!!document.querySelector('[data-testid="format-pill"]')`, 3000);
      const pillAiBtn = await ev(`!!document.querySelector('[data-testid="format-pill"] [data-testid="pill-ai"]')`);
      await clickAt(await edPoint(MAIN, "Trois paris", "end"));
      await key("End");
      await key("Enter");
      await type("/");
      await sleep(700);
      const slash = await ev(`!!document.querySelector('[data-testid="ai-slash-menu"]')`);
      await key("Backspace");
      await key("Backspace");
      await sleep(1500);
      const same = await waitDisk(() => body(q3File).body === body0, 6000);
      detail = { banner, ...st, pill, pillAiBtn, slash, same };
      await clickAt(await edPoint(MAIN, "Trois paris"));
      await openPanel();
    } finally {
      fs.rmSync(path.join(FAKE_AI, "cliMissing"), { force: true });
    }
    await closePanel();
    await clickAt(await edPoint(MAIN, "Trois paris"));
    await openPanel();
    const back = await waitFor(`!${aiQ('[data-testid="ai-setup"]')} && ${aiQ('[data-testid="ai-input"]')}?.disabled === false`, 5000);
    await closePanel();
    const ok = detail.banner === "Installer" && detail.status === "Indisponible" && detail.disabled === true && detail.orb === "error" && /Indisponible/.test(detail.toggle ?? "") && back
      && detail.pill && !detail.pillAiBtn && !detail.slash && detail.same;
    return { ok, detail: { ...detail, back } };
  });

  const SEL = "Garder une surface réduite";
  const pillAi = async () => {
    // Sélection précédente réduite d'abord (un Ctrl+Z la rétablit) : un appui DANS une sélection la glisserait (glisser-déposer du texte).
    await clickAt(await edPoint(MAIN, "Trois paris"));
    await edPoint(MAIN, SEL);
    await dragSelect(MAIN, SEL);
    await click(`document.querySelector('[data-testid="format-pill"] [data-testid="pill-ai"]')`);
    const menu = await waitFor(`!!document.querySelector('[data-testid="pill-ai-menu"]')`, 3000);
    return menu;
  };
  await step("IA : pilule ⇒ mode IA ⇒ Réécrire ⇒ réponse en flux sur place (disque inchangé pendant la génération) ⇒ Garder ⇒ disque ; un Ctrl+Z ⇒ fichier d'avant", async () => {
    // Flux assez long (≈ 6 s) pour que ia-12 (clair puis sombre) soit prise pendant la génération.
    setAi("rewrite", "Conserver une surface minimale", { chunks: 6, gap: 1000 });
    await openQ3();
    const before = body(q3File).body;
    const raw0 = fs.readFileSync(q3File);
    const menu = await pillAi();
    await shotPair("ia-11-pilule-menu", "pilule en mode IA : actions sur la sélection");
    await click(`document.querySelector('[data-testid="pill-ai-rewrite"]')`);
    const gen = await waitFor(`document.querySelector('[data-testid="pill-ai-gen"]')?.dataset.status ?? null`, 3000);
    await shotPair("ia-12-pilule-generation", "pilule en mode IA : génération sur place");
    const genAfterShot = await ev(`document.querySelector('[data-testid="pill-ai-gen"]')?.dataset.status ?? null`);
    const done = await waitFor(`document.querySelector('[data-testid="pill-ai-gen"]')?.dataset.status === "done" ? document.querySelector(".cm-ai-out")?.textContent : null`, 20000);
    // Si « done » n'arrive pas : toutes les pilules de génération présentes (une ancienne restée pendant son effacement ?).
    const afterWait = done ? null : await ev(`({ all: [...document.querySelectorAll('[data-testid="pill-ai-gen"]')].map((e) => e.dataset.status + (e.querySelector('[data-testid="pill-ai-keep"]') ? "+keep" : "")), pills: document.querySelectorAll('[data-testid="format-pill"]').length, out: document.querySelector(".cm-ai-out")?.textContent ?? null })`);
    const untouched = fs.readFileSync(q3File).equals(raw0);
    await shotPair("ia-13-pilule-suggestion", "pilule en mode IA : suggestion, Garder / Abandonner");
    await click(`document.querySelector('[data-testid="pill-ai-keep"]')`);
    const kept = await waitDisk(() => { const b = body(q3File).body; return b.includes("Conserver une surface minimale") && !b.includes(SEL) ? b : null; }, 6000);
    const exact = kept === before.replace(SEL, "Conserver une surface minimale");
    if (!(await ev(`!!document.activeElement?.closest(${J(MAIN + " .cm-editor")})`))) await ev(`document.querySelector(${J(MAIN + " .cm-content")}).focus()`);
    await key("z", CTRL);
    const undone = await waitDisk(() => body(q3File).body === before, 6000);
    return { ok: menu && !!gen && genAfterShot !== "done" && done === "Conserver une surface minimale" && untouched && exact && undone, detail: { menu, gen, genAfterShot, done, afterWait, untouched, exact, undone } };
  });

  await step("IA : pilule ⇒ Réécrire ⇒ Abandonner ⇒ fichier identique à l'octet, texte d'origine affiché", async () => {
    setAi("rewrite", "Texte à ne pas garder", { chunks: 2, gap: 100 });
    const raw0 = fs.readFileSync(q3File);
    const menu = await pillAi();
    await click(`document.querySelector('[data-testid="pill-ai-rewrite"]')`);
    const done = await waitFor(`document.querySelector('[data-testid="pill-ai-gen"]')?.dataset.status === "done"`, 8000);
    await click(`document.querySelector('[data-testid="pill-ai-discard"]')`);
    const cleared = await waitFor(`!document.querySelector('[data-testid="pill-ai-gen"]') && !document.querySelector(".cm-ai-out, [data-testid='ai-inline-pending']")`, 3000);
    await sleep(1500); // au-delà du débounce de l'autosave
    const same = fs.readFileSync(q3File).equals(raw0);
    const shown = await ev(`document.querySelector(${J(MAIN + " .cm-content")}).textContent.includes(${J(SEL)})`);
    const line = await ev(`[...document.querySelectorAll(${J(MAIN + " .cm-line")})].map((l) => l.textContent).find((t) => t.includes("Trois paris")) ?? null`);
    const paris = (t) => lf(t).split("\n").find((l) => l.includes("Trois paris"));
    const diskLine = paris(body(q3File).body);
    return { ok: menu && done && cleared && same && shown, detail: { menu, done, cleared, same, shown, line, diskLine, before: paris(raw0.toString("utf8")) } };
  });

  await step("IA : pilule ⇒ Réécrire ⇒ Échap pendant le flux (panneau Assistant ouvert à côté) ⇒ session close, fichier identique à l'octet ; le panneau n'est ni fermé ni touché", async () => {
    setAi("rewrite", "Une réécriture lente qui sera interrompue", { chunks: 5, gap: 500 });
    await clickAt(await edPoint(MAIN, "Trois paris"));
    await openPanel();
    const answers0 = (await ev(LAST_ANSWER))?.count ?? 0;
    const raw0 = fs.readFileSync(q3File);
    const menu = await pillAi();
    await click(`document.querySelector('[data-testid="pill-ai-rewrite"]')`);
    const gen = await waitFor(`document.querySelector('[data-testid="pill-ai-gen"]')?.dataset.status ?? null`, 3000);
    await sleep(700);
    await key("Escape");
    const cleared = await waitFor(`!document.querySelector('[data-testid="pill-ai-gen"]') && !document.querySelector(".cm-ai-out, [data-testid='ai-inline-pending']")`, 3000);
    await sleep(1500);
    const same = fs.readFileSync(q3File).equals(raw0);
    const panel = await panelShown();
    const answers1 = (await ev(LAST_ANSWER))?.count ?? 0;
    await closePanel();
    return { ok: menu && !!gen && cleared && same && panel && answers1 === answers0, detail: { menu, gen, cleared, same, panel, answers0, answers1 } };
  });

  // ---- menu « / », graphique et sécurité : page dédiée à la racine.
  const AI_PAGE = "Assistant IA";
  const SEC = `section[data-page="${AI_PAGE}"]`;
  const aiFile = path.join(WS1, `${AI_PAGE}.md`);
  const AI_CONTENT = ["Compte rendu : budget validé, recrutement en mars, lancement en juin.", "", "```python", 'print("main")', "```", "", "Fin du compte rendu.", ""].join("\n");
  await ev(`(async () => { const inv = (c, a) => window.__TAURI_INTERNALS__.invoke(c, a);
    const p = await inv("create_page", { expectedWorkspaceId: ${J(ids.W)}, parentId: null, title: ${J(AI_PAGE)} });
    await inv("update_content", { expectedWorkspaceId: ${J(ids.W)}, id: p.id, content: ${J(AI_CONTENT)} }); return p.id; })()`);
  await waitFor(`!!document.querySelector('[data-node="${AI_PAGE}"] .name')`, 8000);
  const openAiPage = async () => {
    if (await panelShown()) await closePanel();
    await click(`document.querySelector('[data-node="${AI_PAGE}"] .name')`);
    return waitFor(`document.querySelector(${J(SEC + " .cm-content")})?.textContent.includes("Fin du compte rendu")`);
  };
  const atDocEnd = async () => {
    await clickAt(await edPoint(SEC, "Fin du compte rendu", "end"));
    await key("End", CTRL);
  };
  const slashMenu = () => ev(`(() => { const m = document.querySelector('[data-testid="ai-slash-menu"]'); return m ? [...m.querySelectorAll('[role="option"]')].map((o) => o.dataset.testid.replace("ai-slash-opt-", "")) : null; })()`);
  const slashBlock = () => ev(`document.querySelector('[data-testid="ai-slash-block"]')?.dataset.status ?? null`);

  await step("IA : « / » en début de ligne ⇒ menu (6 entrées) ; « rés » filtre ⇒ « Résumer cette note » ⇒ aperçu dans un bloc (disque inchangé) ⇒ Garder ⇒ résumé à la place de « /rés » sur le disque", async () => {
    setAi("summarize", "Budget validé ; recrutement en mars ; lancement en juin.", { chunks: 3, gap: 150 });
    const opened = await openAiPage();
    await atDocEnd();
    await key("Enter");
    await type("/");
    const menu = await waitFor(`(() => { const m = document.querySelector('[data-testid="ai-slash-menu"]'); return m ? [...m.querySelectorAll('[role="option"]')].map((o) => o.dataset.testid.replace("ai-slash-opt-", "")) : null; })()`, 3000);
    await shotPair("ia-14-slash-menu", "menu « / » de l'assistant");
    for (const c of "rés") await type(c);
    const filtered = await slashMenu();
    // La saisie « /rés » est du texte ordinaire : enregistrée par l'autosave. Disque figé ensuite.
    const typed = await waitDisk(() => body(aiFile).body.includes("/rés"), 6000);
    const raw0 = fs.readFileSync(aiFile);
    await click(`document.querySelector('[data-testid="ai-slash-opt-summarize"]')`);
    const status = await waitFor(`(() => { const s = document.querySelector('[data-testid="ai-slash-block"]')?.dataset.status; return s === "done" ? s : null; })()`, 8000);
    const out = await ev(`document.querySelector('[data-testid="ai-slash-out"]')?.textContent ?? null`);
    await shotPair("ia-15-slash-bloc", "bloc « / » : résumé proposé, Garder / Réessayer / Abandonner");
    await sleep(900);
    const untouched = fs.readFileSync(aiFile).equals(raw0);
    await click(`document.querySelector('[data-testid="ai-slash-keep"]')`);
    const kept = await waitDisk(() => { const b = body(aiFile).body; return b.includes("Budget validé ; recrutement en mars ; lancement en juin.") && !b.includes("/rés") ? b : null; }, 6000);
    const ok = opened && typed && J(menu) === J(["summarize", "continue", "plan", "write", "chart", "table"]) && J(filtered) === J(["summarize"]) && status === "done" && /Budget validé/.test(out ?? "") && untouched && !!kept && !(await slashBlock());
    return { ok, detail: { opened, menu, filtered, status, out, untouched, kept: kept?.slice(-160) } };
  });

  await step("IA : « / » collé à un caractère (« 1/2 », URL « https://exemple.fr/a ») ⇒ aucun menu, texte tapé tel quel sur le disque", async () => {
    await atDocEnd();
    await key("Enter");
    const seen = [];
    for (const c of ["U", "n", "e", " ", "1", "/", "2", " ", "v", "o", "i", "r", " ", "https:", "/", "/", "exemple.fr", "/", "a"]) {
      await type(c);
      if (c === "/") seen.push(await slashMenu());
    }
    const disk = await waitDisk(() => body(aiFile).body.includes("Une 1/2 voir https://exemple.fr/a") || body(aiFile).body.includes("Une 1/2 voir <https://exemple.fr/a>"), 6000);
    return { ok: seen.length === 4 && seen.every((m) => m === null) && disk, detail: { seen, disk, tail: body(aiFile).body.slice(-120) } };
  });

  await step("IA : « / » ⇒ « Faire un graphique » ⇒ réponse Mermaid ⇒ Garder ⇒ bloc ```mermaid sur le disque", async () => {
    setAi("chart", '```mermaid\npie title Répartition\n  "Budget" : 60\n  "Équipe" : 40\n```', { chunks: 3, gap: 100 });
    await atDocEnd();
    await key("Enter");
    await type("/");
    for (const c of "graph") await type(c);
    const filtered = await slashMenu();
    await click(`document.querySelector('[data-testid="ai-slash-opt-chart"]')`);
    const status = await waitFor(`document.querySelector('[data-testid="ai-slash-block"]')?.dataset.status === "done"`, 8000);
    await click(`document.querySelector('[data-testid="ai-slash-keep"]')`);
    const kept = await waitDisk(() => lf(body(aiFile).body).includes('```mermaid\npie title Répartition\n  "Budget" : 60\n  "Équipe" : 40\n```') && !body(aiFile).body.includes("/graph"), 6000);
    return { ok: (filtered ?? []).includes("chart") && status && kept, detail: { filtered, status, kept, tail: body(aiFile).body.slice(-200) } };
  });

  await step("IA : « / » ⇒ « Faire un graphique » ⇒ réponse SVG ⇒ Garder ⇒ « Graphique …svg » écrit à côté de la note (assaini) et lien inséré ; Ctrl+Z ⇒ lien retiré, fichier mis de côté (.note/paste-undo)", async () => {
    const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60" width="120" height="60"><rect x="10" y="10" width="40" height="40" fill="#2a9d8f"/><rect x="70" y="25" width="40" height="25" fill="#7b5ea7"/></svg>';
    setAi("chart", "```svg\n" + SVG + "\n```", { chunks: 3, gap: 100 });
    const svgs = () => fs.readdirSync(WS1).filter((n) => /^Graphique .*\.svg$/.test(n));
    const stash = () => (fs.existsSync(path.join(WS1, ".note", "paste-undo")) ? fs.readdirSync(path.join(WS1, ".note", "paste-undo")) : []);
    const svgs0 = svgs();
    const stash0 = stash();
    await atDocEnd();
    await key("Enter");
    await type("/");
    for (const c of "graph") await type(c);
    await click(`document.querySelector('[data-testid="ai-slash-opt-chart"]')`);
    const status = await waitFor(`document.querySelector('[data-testid="ai-slash-block"]')?.dataset.status === "done"`, 8000);
    const summary = await ev(`document.querySelector('[data-testid="ai-slash-svg"]')?.textContent ?? null`);
    await shotPair("ia-16-slash-svg", "bloc « / » : graphique SVG proposé");
    const before = body(aiFile).body;
    await click(`document.querySelector('[data-testid="ai-slash-keep"]')`);
    const file = await waitDisk(() => svgs().find((n) => !svgs0.includes(n)) ?? null, 8000);
    const linked = file && (await waitDisk(() => { const b = body(aiFile).body; return (b.includes(file) || b.includes(encodeURI(file)) || b.includes(file.replace(/ /g, "%20"))) && !b.includes("/graph") ? b : null; }, 6000));
    const svgText = file ? rd(path.join(WS1, file)) : "";
    const clean = /^<svg/.test(svgText.trim()) && /<rect/.test(svgText) && !/script|foreignObject|href=["']http/i.test(svgText);
    await ev(`document.querySelector(${J(SEC + " .cm-content")}).focus()`);
    await key("z", CTRL);
    const unlinked = await waitDisk(() => { const b = body(aiFile).body; return file && !b.includes(file) && !b.includes(file.replace(/ /g, "%20")) ? b : null; }, 6000);
    const removed = await waitDisk(() => file && !fs.existsSync(path.join(WS1, file)), 6000);
    const stashed = stash().some((n) => !stash0.includes(n));
    return { ok: status && !!summary && !!file && !!linked && clean && !!unlinked && removed && stashed && unlinked === before, detail: { status, summary, file, linked: linked?.slice(-200), clean, svgText: svgText.slice(0, 300), unlinked: !!unlinked, sameAsBefore: unlinked === before, removed, stashed } };
  });

  await step("IA (sécurité) : bloc ```python inséré par l'IA ⇒ 1er Exécuter (clic réel) ⇒ confirmation montrant le code, lanceur factice muet ; Exécuter ⇒ un lancement ; bloc écrit par l'utilisateur ⇒ lancé sans confirmation", async () => {
    setAi("chat", 'Voici le script :\n\n```python\nprint("ia")\n```', { chunks: 3, gap: 100 });
    await atDocEnd();
    await openPanel();
    await ask("Écris un petit script Python.");
    const answered = await waitAnswer(`a.state === "done" && a.text.includes('print("ia")')`, 10000);
    await click(`[...document.querySelectorAll(${J(AIP + ' [data-testid="ai-insert"]')})].at(-1)`);
    const inserted = await waitDisk(() => lf(body(aiFile).body).includes('```python\nprint("ia")\n```'), 6000);
    await closePanel();
    const BAR = SEC + ' [data-testid="code-toolbar"]';
    const runBtn = `document.querySelector(${J(BAR + ' [data-act="run"]')})`;
    const runReady = `!!${runBtn} && !${runBtn}.hidden && !${runBtn}.hasAttribute("aria-disabled")`;
    await clickAt(await edPoint(SEC, 'print("ia")'));
    const ready1 = await waitFor(runReady, 6000);
    await sleep(600);
    const n0 = launches().length;
    await click(runBtn);
    const confirm = await waitFor(`document.querySelector('[data-testid="ai-run-confirm"]') ? document.querySelector('[data-testid="ai-run-confirm"] pre')?.textContent : null`, 3000);
    await sleep(800);
    const silent = launches().length === n0;
    await shotPair("ia-17-confirmation-execution", "confirmation avant d'exécuter un code écrit par l'assistant");
    await click(`document.querySelector('[data-testid="ai-run-ok"]')`);
    const l1 = await waitDisk(() => (launches().length === n0 + 1 ? launches().at(-1) : null), 8000);
    if (l1?.spec?.cwd) runDirs.push(l1.spec.cwd);
    await sleep(1300); // au-delà de RUN_COOLDOWN_MS
    await clickAt(await edPoint(SEC, 'print("main")'));
    const ready2 = await waitFor(runReady, 6000);
    await sleep(600); // la barre ignore un clic dans les RUN_ARM_MS (400 ms) qui suivent son apparition
    await click(runBtn);
    const l2 = await waitDisk(() => (launches().length === n0 + 2 ? launches().at(-1) : null), 8000);
    if (l2?.spec?.cwd) runDirs.push(l2.spec.cwd);
    const noConfirm = !(await ev(`!!document.querySelector('[data-testid="ai-run-confirm"]')`));
    for (const d of runDirs) if (/NoteApp-run/i.test(d)) await rmRetry(d);
    const ok = !!answered && inserted && ready1 && confirm === 'print("ia")' && silent && lf(l1?.snippet ?? "").trim() === 'print("ia")' && ready2 && lf(l2?.snippet ?? "").trim() === 'print("main")' && noConfirm;
    return { ok, detail: { answered: !!answered, inserted, ready1, confirm, silent, l1: l1?.snippet ?? null, ready2, l2: l2?.snippet ?? null, noConfirm, launches: launches().length - n0 } };
  });

  await step("IA : Réglages ⇒ désactiver l'assistant ⇒ ni bouton orbe, ni « Écrire avec l'IA », ni Ctrl+J (touche toujours neutralisée), ni bouton IA de la pilule ; réactivé ⇒ de retour ; aiEnabled sur le disque", async () => {
    await openAiPage();
    const toggleSettings = async () => {
      await click($('[data-testid="settings-button"]'));
      await click(`document.querySelector('[data-testid="ai-enabled-toggle"]')`);
      await sleep(300);
      await key("Escape");
      await waitFor(`!document.querySelector('[data-testid="settings"]')`);
    };
    const shown0 = await ev(`({ toggle: !!document.querySelector('[data-testid="ai-toggle"]'), end: !!document.querySelector('[data-testid="ai-write-end"]') })`);
    await toggleSettings();
    const off = await waitFor(`!document.querySelector('[data-testid="ai-toggle"]') && !document.querySelector('[data-testid="ai-write-end"]')`, 4000);
    const disk0 = await waitDisk(() => settingsOnDisk()?.aiEnabled === false, 4000);
    await clickAt(await edPoint(SEC, "Fin du compte rendu"));
    const n = (await ev(`window.__ctrlJ.length`)) ?? 0;
    await key("j", CTRL);
    await sleep(500);
    const noPanel = !(await panelShown());
    const prevented = await ev(`window.__ctrlJ.length === ${n + 1} && window.__ctrlJ.at(-1) === true`);
    await clickAt(await edPoint(SEC, "budget validé")); // ligne amenée dans la vue, sélection réduite
    await dragSelect(SEC, "budget validé");
    const pill = await waitFor(`!!document.querySelector('[data-testid="format-pill"]')`, 3000);
    const selText = await ev(`getSelection().toString()`);
    const active = await ev(`document.activeElement?.className ?? null`);
    const noPillAi = await ev(`!document.querySelector('[data-testid="format-pill"] [data-testid="pill-ai"]')`);
    await key("End", CTRL);
    await toggleSettings();
    const on = await waitFor(`!!document.querySelector('[data-testid="ai-toggle"]')`, 4000);
    const disk1 = await waitDisk(() => settingsOnDisk()?.aiEnabled === true, 4000);
    const ok = shown0.toggle && shown0.end && off && disk0 && noPanel && prevented && pill && noPillAi && on && disk1;
    return { ok, detail: { shown0, off, disk0, noPanel, prevented, pill, selText, active, noPillAi, on, disk1 } };
  });

  await step("IA : orbe WebGL (chunks OrbGl et engine chargés sous la CSP réelle, rendu « gl »), aucune violation CSP (page et journal du navigateur), Ctrl+J toujours neutralisé", async () => {
    await clickAt(await edPoint(SEC, "Fin du compte rendu"));
    await openPanel();
    const renderer = await waitFor(`(() => { const a = document.querySelector('[data-testid="ai-toggle"] .ai-orb')?.dataset.renderer, b = ${HERO_ORB}?.dataset.renderer; return a === "gl" && b === "gl" ? { toggle: a, hero: b } : null; })()`, 8000);
    const chunks = await ev(`performance.getEntriesByType("resource").map((e) => e.name.split("/").pop()).filter((n) => /^(OrbGl|engine)-.*\\.js$/.test(n))`);
    const csp = await ev(`window.__csp.slice()`);
    const logCsp = cdp.log.filter((e) => /Content Security Policy|Refused to/i.test(e.text));
    const conCsp = cdp.console.filter((l) => /Content Security Policy|Refused to/i.test(l));
    const prevented = await ev(`window.__ctrlJ.every(Boolean)`);
    await closePanel();
    const ok = !!renderer && chunks.some((n) => n.startsWith("OrbGl-")) && chunks.some((n) => n.startsWith("engine-")) && csp.length === 0 && logCsp.length === 0 && conCsp.length === 0 && prevented;
    return { ok, detail: { renderer, chunks, csp, logCsp, conCsp, prevented, logEntries: cdp.log.length } };
  });

  await setThemeAttr("light");
  if (await panelShown()) await closePanel();
  await click(`document.querySelector('[data-node="Planning T3"] .name')`);
  await waitFor(`document.querySelector(${J(MAIN + " .cm-content")})?.textContent.includes("Trois paris")`);
}

/**
 * Second lancement sans WebGL (`--disable-gpu --disable-webgl` passés à WebView2 par
 * WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS) : l'orbe se replie sur le CSS ; « Animations :
 * Jamais » coupe ses animations CSS. Même configuration de test que le 1er lancement.
 */
async function fallbackLaunch(exe, appPids, onChild) {
  const P = "orbe-css";
  const port = PORT + 1;
  const child = launch(exe, port, path.join(RUN_DIR, "app-2.log"), RUN_DIR, { browserArgs: ["--disable-gpu", "--disable-webgl"] });
  appPids.push(child.pid);
  onChild(child);
  try {
    const target = await findPageTarget(port, child);
    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Log.enable");
    const st = await waitUiReady(cdp);
    const ready = await waitFor(`!!document.querySelector('[data-testid="ai-toggle"]') && !!document.querySelector('section[data-page] .cm-content')`, 15000);
    const noGl = await ev(`!document.createElement("canvas").getContext("webgl2") && !document.createElement("canvas").getContext("webgl")`);
    const css = await waitFor(`document.querySelector('[data-testid="ai-toggle"] .ai-orb')?.dataset.renderer === "css"`, 10000);
    record(P, "relancé avec --disable-gpu --disable-webgl : WebGL indisponible ⇒ orbe de la barre d'onglets en repli CSS", st?.ui && ready && noGl && css, { st, ready, noGl, css });
    await click(`document.querySelector("section[data-page] .cm-line")`);
    await key("j", CTRL);
    const panel = await waitFor(`${HERO_ORB}?.dataset.renderer === "css"`, 8000);
    const anim = await ev(`(() => { const p = document.querySelector(${J(AIP + " .hero .ai-orb .pw")}); return p ? getComputedStyle(p).animationName : null; })()`);
    await shotPair("ia-18-orbe-css-panneau", "panneau Assistant, orbe en repli CSS (WebGL désactivé)");
    await shotElPair("ia-19-orbe-css", "orbe du panneau en repli CSS", HERO_ORB);
    record(P, "panneau ouvert (Ctrl+J) : grande orbe en repli CSS, pétales animés", panel && !!anim && anim !== "none", { panel, anim });
    await key("j", CTRL);
    await waitFor(`!${$(AIP)}`, 4000);
    const motion0 = (await ev(`document.documentElement.dataset.motion`)) || "system";
    const off = await setMotion("off");
    await key("j", CTRL);
    await waitFor(`!!${$(AIP)}`, 4000);
    const still = await ev(`(() => { const o = ${HERO_ORB}; if (!o) return null; const p = o.querySelector(".pw");
      return { still: o.classList.contains("still"), anim: p ? getComputedStyle(p).animationName : null, running: o.getAnimations({ subtree: true }).filter((a) => a.playState === "running").length }; })()`);
    await key("j", CTRL);
    await waitFor(`!${$(AIP)}`, 4000);
    const back = await setMotion(motion0);
    record(P, "Animations : Jamais (mouvement réduit) ⇒ orbe CSS sans animation en cours ; réglage remis", off && still && still.anim === "none" && still.running === 0 && back, { motion0, off, still, back });
    const csp = cdp.log.filter((e) => /Content Security Policy|Refused to/i.test(e.text));
    record(P, "aucune violation CSP (journal du navigateur)", csp.length === 0, csp);
    cdp.close();
    cdp = null;
    await closeApp(child, record, P);
  } catch (e) {
    record(P, "exception", false, e.stack || String(e));
    if (cdp) cdp.close();
    cdp = null;
    if (!child.exitInfo) { child.kill(); await sleep(1000); }
  }
}

// ---------------------------------------------------------------- presse-papiers natif (1.5.0)
// Collages « réels » : le presse-papiers Windows est rempli (CF_HTML, texte Unicode,
// image) par PowerShell / WinForms, puis Ctrl+V (ou Ctrl+Maj+V) est envoyé par CDP
// (`Input.dispatchKeyEvent` avec la commande d'édition `paste` / `pasteAndMatchStyle`) :
// l'événement `paste` est celui du navigateur (presse-papiers lu par Chromium).
// Le texte du presse-papiers de l'utilisateur est noté au premier usage et remis à la fin.
const CLIP_DIR = path.join(RUN_DIR, "presse-papiers");
let clipBackup; // undefined : jamais lu ; null : rien de textuel à remettre
function ps(script, timeout = 30000) {
  return spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-STA", "-Command", script], { encoding: "utf8", timeout, windowsHide: true });
}
/** HTML au format CF_HTML (en-tête à décalages en octets UTF-8, repères de fragment). */
function cfHtml(html) {
  if (!/<!--StartFragment-->/.test(html)) html = `<html><body><!--StartFragment-->${html}<!--EndFragment--></body></html>`;
  const head = (a, b, c, d) => `Version:0.9\r\nStartHTML:${a}\r\nEndHTML:${b}\r\nStartFragment:${c}\r\nEndFragment:${d}\r\n`;
  const pad = (n) => String(n).padStart(10, "0");
  const h0 = Buffer.byteLength(head(pad(0), pad(0), pad(0), pad(0)), "utf8");
  const sf = h0 + Buffer.byteLength(html.slice(0, html.indexOf("<!--StartFragment-->") + "<!--StartFragment-->".length), "utf8");
  const ef = h0 + Buffer.byteLength(html.slice(0, html.indexOf("<!--EndFragment-->")), "utf8");
  const end = h0 + Buffer.byteLength(html, "utf8");
  return Buffer.from(head(pad(h0), pad(end), pad(sf), pad(ef)) + html, "utf8");
}
/** Remplit le presse-papiers Windows : `html` (CF_HTML), `text` (Unicode), `png` (chemin d'une image, mise en bitmap). */
function setClipboard({ html = null, text = null, png = null }) {
  fs.mkdirSync(CLIP_DIR, { recursive: true });
  if (clipBackup === undefined) {
    const r = ps("$t = Get-Clipboard -Raw -Format Text -ErrorAction SilentlyContinue; if ($null -ne $t) { [Console]::OutputEncoding = [Text.Encoding]::UTF8; [Console]::Write('T' + $t) }");
    clipBackup = r.status === 0 && r.stdout.startsWith("T") ? r.stdout.slice(1) : null;
  }
  const h = path.join(CLIP_DIR, "html.bin"), t = path.join(CLIP_DIR, "texte.txt");
  for (const f of [h, t]) fs.rmSync(f, { force: true });
  if (html !== null) fs.writeFileSync(h, cfHtml(html));
  if (text !== null) fs.writeFileSync(t, text, "utf8");
  const q = (p) => `'${String(p).replace(/'/g, "''")}'`;
  const r = ps(`Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    $d = New-Object System.Windows.Forms.DataObject
    if (Test-Path ${q(h)}) { $ms = New-Object System.IO.MemoryStream(,[System.IO.File]::ReadAllBytes(${q(h)})); $d.SetData('HTML Format', $ms) }
    if (Test-Path ${q(t)}) { $d.SetData([System.Windows.Forms.DataFormats]::UnicodeText, [System.IO.File]::ReadAllText(${q(t)}, [System.Text.Encoding]::UTF8)) }
    ${png ? `$img = [System.Drawing.Image]::FromFile(${q(png)}); $d.SetImage($img)` : ""}
    [System.Windows.Forms.Clipboard]::SetDataObject($d, $true, 10, 100)
    'ok'`);
  if (r.status !== 0 || !/ok/.test(r.stdout)) throw new Error("presse-papiers non rempli : " + (r.stderr || r.stdout));
}
/** Remet le texte du presse-papiers de l'utilisateur (noté au premier usage). */
function restoreClipboard() {
  if (clipBackup === undefined) return { touched: false };
  // Texte vide : `Set-Clipboard -Value ""` échoue (argument vide) ; rien à remettre.
  if (clipBackup === null || clipBackup === "") return { touched: true, restored: false, raison: "aucun texte avant l'E2E" };
  const f = path.join(CLIP_DIR, "sauvegarde.txt");
  fs.mkdirSync(CLIP_DIR, { recursive: true });
  fs.writeFileSync(f, clipBackup, "utf8");
  const r = ps(`Set-Clipboard -Value ([System.IO.File]::ReadAllText('${f.replace(/'/g, "''")}', [System.Text.Encoding]::UTF8))`);
  fs.rmSync(f, { force: true });
  return { touched: true, restored: r.status === 0, chars: clipBackup.length };
}
/** Ctrl+V (ou Ctrl+Maj+V si `plain`) au clavier : keydown réel puis commande d'édition du navigateur. */
async function pasteKey(plain = false) {
  const modifiers = plain ? CTRL | 8 : CTRL;
  const base = { key: plain ? "V" : "v", code: "KeyV", windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers };
  await cdp.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base, commands: [plain ? "pasteAndMatchStyle" : "paste"] });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  await sleep(300);
}
/** PNG w×h en dégradé (assez lourd pour ne pas passer pour une image de substitution). */
function pngGradient(w, h) {
  const chunk = (type, data) => {
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([(x * 255 / w) | 0, (y * 255 / h) | 0, ((x ^ y) * 7) & 255], y * (w * 3 + 1) + 1 + x * 3);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

// ---------------------------------------------------------------- collage formaté dans l'éditeur (1.5.0)
/** Word (Windows) : titre, gras, couleur, liste numérotée commençant à 3 avec sous-liste, tableau à cellules `<p>`. */
const WORD_150 = `<html xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">
<head><meta http-equiv=Content-Type content="text/html; charset=utf-8"><meta name=ProgId content=Word.Document><meta name=Generator content="Microsoft Word 15">
<style><!-- p.MsoNormal {mso-style-parent:""; margin:0cm; font-size:11.0pt;} @list l1:level1 {mso-level-start-at:3;} --></style></head>
<body lang=FR style='tab-interval:35.4pt;word-wrap:break-word'>
<!--StartFragment-->
<p class=MsoTitle><span lang=FR>Compte rendu Word<o:p></o:p></span></p>
<h2><span lang=FR>Décisions<o:p></o:p></span></h2>
<p class=MsoNormal><span lang=FR>Budget <b>validé</b> et délai <span style='color:#C00000'>à risque</span>.<o:p></o:p></span></p>
<p class=MsoListParagraphCxSpFirst style='text-indent:-18.0pt;mso-list:l1 level1 lfo2'><![if !supportLists]><span lang=FR><span style='mso-list:Ignore'>3.<span style='font:7.0pt "Times New Roman"'>&nbsp;&nbsp;&nbsp; </span></span></span><![endif]><span lang=FR>Troisième étape<o:p></o:p></span></p>
<p class=MsoListParagraphCxSpMiddle style='margin-left:72.0pt;text-indent:-18.0pt;mso-list:l1 level2 lfo2'><![if !supportLists]><span lang=FR><span style='mso-list:Ignore'>a.<span style='font:7.0pt "Times New Roman"'>&nbsp;&nbsp;&nbsp; </span></span></span><![endif]><span lang=FR>Sous-étape imbriquée<o:p></o:p></span></p>
<p class=MsoListParagraphCxSpLast style='text-indent:-18.0pt;mso-list:l1 level1 lfo2'><![if !supportLists]><span lang=FR><span style='mso-list:Ignore'>4.<span style='font:7.0pt "Times New Roman"'>&nbsp;&nbsp;&nbsp; </span></span></span><![endif]><span lang=FR>Quatrième étape<o:p></o:p></span></p>
<table class=MsoTableGrid border=1 cellspacing=0 cellpadding=0 style='border-collapse:collapse;mso-yfti-tbllook:1184'>
<tr><td width=200 valign=top><p class=MsoNormal><span lang=FR>Nom<o:p></o:p></span></p></td><td width=200 valign=top><p class=MsoNormal><span lang=FR>Valeur<o:p></o:p></span></p></td></tr>
<tr><td width=200 valign=top><p class=MsoNormal><b><span lang=FR>Alpha<o:p></o:p></span></b></p></td><td width=200 valign=top><p class=MsoNormal><span lang=FR>42<o:p></o:p></span></p></td></tr>
</table>
<p class=MsoNormal><span lang=FR>Fin du compte rendu.<o:p></o:p></span></p>
<!--EndFragment-->
</body></html>`;
const WORD_150_TEXT = "Compte rendu Word\r\nDécisions\r\nBudget validé et délai à risque.\r\n3.\tTroisième étape\r\na.\tSous-étape imbriquée\r\n4.\tQuatrième étape\r\nNom\tValeur\r\nAlpha\t42\r\nFin du compte rendu.\r\n";

async function htmlPasteScenarios(step, ids) {
  const TITLE = "Collage formaté";
  const SEC = `section[data-page="${TITLE}"]`;
  const file = path.join(WS1, `${TITLE}.md`);
  const ed = `document.querySelector(${J(SEC + " .cm-content")})`;
  const imgs = () => fs.readdirSync(WS1).filter((n) => /\.(png|jpe?g|gif|webp)$/i.test(n));
  await ev(`window.__TAURI_INTERNALS__.invoke("create_page", { expectedWorkspaceId: ${J(ids.W)}, parentId: null, title: ${J(TITLE)} })`);
  const listed = await waitFor(`!!document.querySelector('[data-node=${J(TITLE)}] .name')`, 6000);
  if (listed) await click(`document.querySelector('[data-node=${J(TITLE)}] .name')`);
  await waitFor(`!!${ed}`, 6000);
  const toEnd = async () => {
    await ev(`${ed}.focus()`);
    await key("End", CTRL);
  };

  await step("collage formaté (1.5.0) : vrai presse-papiers Word (CF_HTML + texte) puis Ctrl+V ⇒ sur le disque : # titre, ## sous-titre, **gras**, couleur en <span style>, liste numérotée commençant à 3 avec sous-liste, tableau GFM (cellules <p>)", async () => {
    setClipboard({ html: WORD_150, text: WORD_150_TEXT });
    await toEnd();
    await pasteKey();
    const md = await waitDisk(() => { const b = lf(body(file).body); return b.includes("Fin du compte rendu.") ? b : null; }, 8000);
    const b = md ?? lf(body(file).body);
    const lines = b.split("\n");
    const at = (re) => lines.findIndex((l) => re.test(l));
    const l3 = at(/^3\. Troisième étape$/), lsub = at(/^ {2,4}(\d+\.|-) Sous-étape imbriquée$/), l4 = at(/^4\. Quatrième étape$/);
    const checks = {
      titre: lines.includes("# Compte rendu Word"),
      sousTitre: lines.includes("## Décisions"),
      gras: b.includes("Budget **validé**"),
      couleur: /<span style="color:#c00000">à risque<\/span>/i.test(b),
      listeA3: l3 >= 0 && l4 > l3 && lsub > l3 && lsub < l4,
      tableau: b.includes("| Nom | Valeur |\n| --- | --- |\n| **Alpha** | 42 |"),
      pasDeHtmlWord: !/mso-|<o:p>|MsoNormal|StartFragment/.test(b),
    };
    return { ok: !!md && Object.values(checks).every(Boolean), detail: { checks, body: b.slice(0, 900) } };
  });

  await step("collage formaté (1.5.0) : page web avec une image data: entre deux paragraphes, Ctrl+V ⇒ image écrite dans le dossier de la note et lien ![…] À SA PLACE (entre « Avant l'image » et « Après l'image ») sur le disque", async () => {
    const before = imgs();
    const data = pngGradient(160, 90).toString("base64");
    const html = `<html><body><!--StartFragment--><h3 style="color: rgb(31, 35, 40); font-family: sans-serif;">Rapport web</h3><p style="color: rgb(31, 35, 40);">Avant l'image.</p><p><img src="data:image/png;base64,${data}" alt="Graphique web" width="160" height="90"></p><p style="color: rgb(31, 35, 40);">Après l'image.</p><!--EndFragment--></body></html>`;
    setClipboard({ html, text: "Rapport web\r\nAvant l'image.\r\nAprès l'image.\r\n" });
    await toEnd();
    await key("Enter");
    await key("Enter");
    await pasteKey();
    const added = await waitDisk(() => { const n = imgs().filter((x) => !before.includes(x)); return n.length ? n : null; }, 8000);
    const md = await waitDisk(() => { const b = lf(body(file).body); const i = b.indexOf("Avant l'image."); return i >= 0 && b.includes("Après l'image.") && b.indexOf("![", i) > i ? b : null; }, 8000);
    const b = md ?? lf(body(file).body);
    const iA = b.indexOf("Avant l'image."), iL = b.indexOf("![", Math.max(0, iA)), iP = b.indexOf("Après l'image.");
    const link = iL >= 0 ? b.slice(iL).split("\n")[0] : null;
    const name = added?.[0] ?? null;
    const bytesOk = name ? fs.readFileSync(path.join(WS1, name)).equals(Buffer.from(data, "base64")) : false;
    const linkOk = !!link && !!name && (link.includes(name) || link.includes(encodeURI(name)));
    const ok = !!added && added.length === 1 && iA >= 0 && iL > iA && iP > iL && b.includes("### Rapport web") && linkOk && bytesOk;
    return { ok, detail: { added, link, bytesOk, order: { iA, iL, iP }, extrait: b.slice(Math.max(0, iA - 40), iP + 20) } };
  });

  await step("collage formaté (1.5.0) : Ctrl+Maj+V d'un presse-papiers HTML + texte ⇒ texte brut seul sur le disque (pas de « ### », HTML ignoré, aucune image créée)", async () => {
    const before = imgs();
    const html = `<html><body><!--StartFragment--><h3>Titre HTML ignoré</h3><p><b>gras HTML</b> <img src="data:image/png;base64,${pngGradient(64, 64).toString("base64")}" width="64" height="64"></p><!--EndFragment--></body></html>`;
    setClipboard({ html, text: "LIGNE BRUTE un\r\nLIGNE BRUTE **deux**" });
    await toEnd();
    await key("Enter");
    await key("Enter");
    await pasteKey(true);
    const md = await waitDisk(() => { const b = lf(body(file).body); return b.includes("LIGNE BRUTE un") ? b : null; }, 8000);
    const b = md ?? lf(body(file).body);
    await sleep(800);
    const after = imgs().filter((x) => !before.includes(x));
    const ok = !!md && b.includes("LIGNE BRUTE un\nLIGNE BRUTE **deux**") && !b.includes("Titre HTML ignoré") && !b.includes("gras HTML") && after.length === 0;
    return { ok, detail: { tail: b.slice(-120), newImages: after } };
  });
  await shot("150-01-collage-formate.png", "collage formaté : Word (titres, gras, couleur, liste à 3, tableau), page web avec image à sa place, Ctrl+Maj+V brut");
}

// ---------------------------------------------------------------- pièces jointes de l'assistant (1.5.0)
// 3e lancement : faux CLI `fake-claude.exe` (feature `test-hooks`, jamais livré) par
// `NOTEAPP_CLAUDE_PATH` ; il écrit dans `FAKE_CLAUDE_REPORT` l'entrée standard reçue
// (ligne stream-json : blocs texte, image, document) puis rejoue `FAKE_CLAUDE_SCENARIO`.
// Aucune IA, aucun réseau. Le relevé des processus n'autorise fake-claude.exe que
// pour ce lancement (claude.exe : jamais).
let attachPid = null;

/** Dimensions lues dans l'en-tête (PNG IHDR, JPEG SOF). */
function imgDims(b) {
  if (b[0] === 0x89 && b[1] === 0x50) return { type: "png", width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b[0] === 0xff && b[1] === 0xd8) {
    for (let i = 2; i + 9 < b.length;) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1];
      if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { i += 2; continue; }
      const len = b.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { type: "jpeg", width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
      i += 2 + len;
    }
  }
  return null;
}
/** Segments APP1 « Exif » d'un JPEG (avant le début de l'image). */
function jpegExifCount(b) {
  let n = 0;
  for (let i = 2; i + 4 < b.length;) {
    if (b[i] !== 0xff) break;
    const m = b[i + 1];
    if (m === 0xda) break;
    const len = b.readUInt16BE(i + 2);
    if (m === 0xe1 && b.subarray(i + 4, i + 10).toString("latin1") === "Exif\0\0") n++;
    i += 2 + len;
  }
  return n;
}
/** Segment APP1 EXIF (TIFF petit-boutiste) : description repérable, orientation 1, position GPS (Lyon). */
function exifSegment(marker) {
  const desc = Buffer.from(marker + "\0", "latin1");
  const descLen = desc.length + (desc.length % 2);
  const ifd0 = 8, gps = ifd0 + 2 + 3 * 12 + 4, data = gps + 2 + 4 * 12 + 4;
  const lat = data + descLen, lon = lat + 24;
  const t = Buffer.alloc(lon + 24);
  t.write("II", 0, "latin1");
  t.writeUInt16LE(42, 2);
  t.writeUInt32LE(ifd0, 4);
  const entry = (at, tag, type, count, value) => { t.writeUInt16LE(tag, at); t.writeUInt16LE(type, at + 2); t.writeUInt32LE(count, at + 4); t.writeUInt32LE(value, at + 8); };
  t.writeUInt16LE(3, ifd0);
  entry(ifd0 + 2, 0x010e, 2, desc.length, data);
  entry(ifd0 + 14, 0x0112, 3, 1, 1);
  entry(ifd0 + 26, 0x8825, 4, 1, gps);
  t.writeUInt32LE(0, ifd0 + 38);
  t.writeUInt16LE(4, gps);
  entry(gps + 2, 0x0001, 2, 2, 0);
  t.write("N\0", gps + 2 + 8, "latin1");
  entry(gps + 14, 0x0002, 5, 3, lat);
  entry(gps + 26, 0x0003, 2, 2, 0);
  t.write("E\0", gps + 26 + 8, "latin1");
  entry(gps + 38, 0x0004, 5, 3, lon);
  t.writeUInt32LE(0, gps + 50);
  desc.copy(t, data);
  [[45, 1], [45, 1], [5040, 100]].forEach(([n, d], k) => { t.writeUInt32LE(n, lat + 8 * k); t.writeUInt32LE(d, lat + 8 * k + 4); });
  [[4, 1], [50, 1], [852, 100]].forEach(([n, d], k) => { t.writeUInt32LE(n, lon + 8 * k); t.writeUInt32LE(d, lon + 8 * k + 4); });
  const seg = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), t]);
  const head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(seg.length + 2, 2);
  return Buffer.concat([head, seg]);
}

/** Outils de la page : images fabriquées par la WebView (OffscreenCanvas), collage d'un `File` en mémoire, décodage d'un échantillon. */
const ATT_TOOLS = `(() => {
  const file = async (canvas, type, name, opts) => new File([await canvas.convertToBlob({ type, ...(opts || {}) })], name, { type });
  window.__att = {
    files: {},
    b64(u8) { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); },
    fromB64(s) { const b = atob(s); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; },
    async screenshot(w, h) {
      const c = new OffscreenCanvas(w, h), x = c.getContext("2d");
      x.fillStyle = "#f4f5f7"; x.fillRect(0, 0, w, h); x.fillStyle = "#1f2937"; x.fillRect(0, 0, w, 64);
      x.fillStyle = "#ffffff"; x.fillRect(320, 100, w - 360, h - 140); x.fillStyle = "#e5e7eb";
      for (let i = 0; i < 30; i++) x.fillRect(20, 100 + i * 42, 260, 26);
      x.font = "26px Segoe UI"; x.fillStyle = "#111827";
      for (let i = 0; i < 38; i++) x.fillText("Ligne " + i + " : tableau de bord trimestriel, chiffre d'affaires et marge par région", 360, 150 + i * 32);
      x.fillStyle = "#2563eb"; for (let i = 0; i < 12; i++) x.fillRect(w - 760 + i * 52, 700 - i * 40, 40, 200 + i * 40);
      return file(c, "image/png", "image.png");
    },
    async noisyAlpha(w, h, hole) {
      const c = new OffscreenCanvas(w, h), x = c.getContext("2d"), d = x.createImageData(w, h), a = d.data;
      const r = new Uint8Array(65536);
      for (let i = 0; i < a.length; i += 65536) { crypto.getRandomValues(r); a.set(r.subarray(0, Math.min(65536, a.length - i)), i); }
      for (let i = 3; i < a.length; i += 4) a[i] = 255;
      for (let y = 0; y < hole; y++) for (let xx = 0; xx < hole; xx++) a[(y * w + xx) * 4 + 3] = 0;
      x.putImageData(d, 0, 0);
      return file(c, "image/png", "image.png");
    },
    async small(w, h, color) { const c = new OffscreenCanvas(w, h), x = c.getContext("2d"); x.fillStyle = color; x.fillRect(0, 0, w, h); x.fillStyle = "#fff"; x.fillRect(w / 4, h / 4, w / 2, h / 2); return file(c, "image/png", "image.png"); },
    async jpegB64(w, h) { const c = new OffscreenCanvas(w, h), x = c.getContext("2d"), g = x.createLinearGradient(0, 0, w, h); g.addColorStop(0, "#cc3333"); g.addColorStop(1, "#3333cc"); x.fillStyle = g; x.fillRect(0, 0, w, h);
      return this.b64(new Uint8Array(await (await c.convertToBlob({ type: "image/jpeg", quality: 0.9 })).arrayBuffer())); },
    paste(names, text) {
      const dt = new DataTransfer();
      for (const n of names) dt.items.add(this.files[n]);
      if (text) dt.setData("text/plain", text);
      const ta = document.querySelector('[data-testid="ai-panel"] [data-testid="ai-input"]');
      ta.focus();
      const e = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
      ta.dispatchEvent(e);
      return e.defaultPrevented;
    },
    async sample(b64, type, x0, y0, n) {
      const bmp = await createImageBitmap(new Blob([this.fromB64(b64)], { type }));
      const c = new OffscreenCanvas(bmp.width, bmp.height), x = c.getContext("2d"); x.drawImage(bmp, 0, 0);
      const d = x.getImageData(x0, y0, n, n).data; let r = 0, g = 0, b = 0, sq = 0;
      for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; sq += d[i] * d[i]; }
      const k = d.length / 4, mr = r / k;
      return { r: Math.round(mr), g: Math.round(g / k), b: Math.round(b / k), sdR: Math.round(Math.sqrt(Math.max(0, sq / k - mr * mr))), w: bmp.width, h: bmp.height };
    },
  };
  return true;
})()`;

async function attachScenarios(step, { report, scenarioFile }) {
  const MAIN = 'section[data-page="Planning T3"]';
  const cards = `[...document.querySelectorAll(${J(AIP + ' [data-testid="ai-attachment"]')})]`;
  const cardInfo = () => ev(`${cards}.map((c) => ({ kind: c.dataset.kind, name: c.querySelector(".nm")?.textContent ?? null, meta: c.querySelector(".mt")?.textContent ?? null, busy: c.getAttribute("aria-busy") === "true",
    thumb: (() => { const i = c.querySelector(".thumb img"); return i ? { data: i.src.startsWith("data:image/"), w: i.naturalWidth, h: i.naturalHeight } : null; })() }))`);
  const noticeList = `[...document.querySelectorAll(${J(AIP + ' [data-testid="ai-attach-notice"] li')})].map((x) => x.textContent)`;
  const waitCards = (n, ms = 20000) => waitFor(`(() => { const c = ${cards}; return c.length === ${n} && c.every((x) => x.getAttribute("aria-busy") !== "true") ? c.length : null; })()`, ms);
  const ask = async (q) => {
    await click(aiQ('[data-testid="ai-input"]'));
    await type(q);
    await key("Enter");
  };
  const setScenario = (text, opts) => fs.writeFileSync(scenarioFile, aiScenario(text, opts));
  /** Rapport du faux CLI pour la demande en cours (supprimé avant chaque envoi). */
  const readReport = async (ms = 15000) => {
    const r = await waitDisk(() => { try { return JSON.parse(fs.readFileSync(report, "utf8")); } catch { return null; } }, ms);
    if (!r) return null;
    const lines = lf(r.stdin).split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const blocks = lines.flatMap((l) => l?.message?.content ?? []);
    return { stdinBytes: Buffer.byteLength(r.stdin), lines: lines.length, blocks, text: blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n") };
  };
  const summary = (blocks) => blocks.map((b) => b.type === "text" ? { type: "text", chars: b.text.length }
    : { type: b.type, source: b.source?.type, media: b.source?.media_type, title: b.title ?? null, dataLen: b.source?.data?.length ?? 0, ...(b.type === "image" ? imgDims(Buffer.from(b.source.data, "base64")) : {}) });
  const doneAnswer = (ms = 15000) => waitFor(`(() => { const a = ${LAST_ANSWER}; return a && a.state === "done" ? a : null; })()`, ms);
  const panelOpen = async () => {
    if (await panelShown()) return true;
    await click(`document.querySelector(${J(MAIN + " .cm-content")})`);
    await key("j", CTRL);
    return waitFor(`!!${$(AIP)}`, 5000);
  };

  await ev(ATT_TOOLS);
  await click(`document.querySelector('[data-node="Planning T3"] .name')`).catch(() => {});
  await waitFor(`document.querySelector(${J(MAIN + " .cm-content")})?.textContent.includes("Trois paris")`, 8000);

  await step("pièces jointes (1.5.0) : capture PNG 2560×1440 collée dans le champ de l'assistant (File en mémoire, sans chemin) ⇒ une carte « Image collée 1.png » avec vignette data: et dimensions réduites (1568 × 882)", async () => {
    const open = await panelOpen();
    const srcBytes = await ev(`(async () => { window.__att.files.capture = await window.__att.screenshot(2560, 1440); return window.__att.files.capture.size; })()`);
    const prevented = await ev(`window.__att.paste(["capture"])`);
    const n = await waitCards(1);
    const c = await cardInfo();
    const ok = open && prevented && n === 1 && c[0].kind === "image" && c[0].name === "Image collée 1.png" && c[0].thumb?.data && c[0].thumb.w > 0 && /1568\s*×\s*882/.test(c[0].meta ?? "");
    return { ok, detail: { open, srcBytes, prevented, cards: c } };
  });
  await shotElPair("150-02-carte-capture", "carte de la capture collée (vignette, nom, dimensions)", `document.querySelector(${J(AIP + " .foot")}) ?? document.querySelector(${J(AIP + ' [data-testid="ai-attachments"]')})`);

  let first = null;
  await step("pièces jointes (1.5.0) : envoi ⇒ le faux CLI reçoit un bloc image PNG dont l'en-tête dit 1568 × 882 (grand côté ≤ 1568) et la question ; carte retirée, mention (miniature, titre « Image collée 1.png ») au-dessus de la bulle", async () => {
    fs.rmSync(report, { force: true });
    setScenario("Une capture de tableau de bord.");
    await ask("Que montre cette capture ?");
    first = await readReport();
    const done = await doneAnswer();
    const left = await ev(`${cards}.length`);
    // Mention de la question : miniature seule pour une image, nom en titre (AiMessage.svelte).
    const mention = await ev(`[...document.querySelectorAll(${J(AIP + ' [data-testid="ai-user-attachments"] li')})].map((l) => ({ title: l.title, label: l.getAttribute("aria-label"), thumb: !!l.querySelector("img") }))`);
    const imgs = first ? first.blocks.filter((b) => b.type === "image") : [];
    const d = imgs[0] ? imgDims(Buffer.from(imgs[0].source.data, "base64")) : null;
    const ok = !!first && imgs.length === 1 && imgs[0].source.media_type === "image/png" && d?.type === "png" && d.width === 1568 && Math.abs(d.height - 882) <= 1 &&
      first.text.includes("Que montre cette capture ?") && !!done?.text?.includes("Une capture") && left === 0 && mention.length === 1 && mention[0].title === "Image collée 1.png" && mention[0].thumb;
    return { ok, detail: { blocks: first && summary(first.blocks), stdinBytes: first?.stdinBytes, done: done && { state: done.state, text: done.text }, left, mention } };
  });
  await shotPair("150-03-bulle-mention", "bulle de la question avec la mention de la capture, réponse du faux CLI");

  await step("pièces jointes (1.5.0) : question suivante ⇒ l'historique ne renvoie pas l'image (aucun bloc image/document), seulement la mention « [image jointe : Image collée 1.png] »", async () => {
    fs.rmSync(report, { force: true });
    setScenario("Suite sans pièce.");
    await ask("Et la région la plus haute ?");
    const r = await readReport();
    await doneAnswer();
    const heavy = r ? r.blocks.filter((b) => b.type !== "text") : null;
    const ok = !!r && heavy.length === 0 && r.text.includes("[image jointe : Image collée 1.png]") && r.stdinBytes < 200_000 && r.stdinBytes < (first?.stdinBytes ?? Infinity) / 4;
    return { ok, detail: { blocks: r && summary(r.blocks), stdinBytes: r?.stdinBytes, firstStdinBytes: first?.stdinBytes, mentions: r && r.text.match(/\[image jointe[^\]]*\]/g) } };
  });

  await step("pièces jointes (1.5.0) : Stop pendant une réponse ⇒ demande annulée, la pièce ajoutée pendant la réponse reste en attente (carte gardée)", async () => {
    fs.rmSync(report, { force: true });
    setScenario("Réponse qui ne finit pas", { hang: true });
    await ask("Question qui ne finit pas");
    const busy = await waitFor(`!!${aiQ('[data-testid="ai-stop"]')}`, 8000);
    await ev(`(async () => { window.__att.files.petite = await window.__att.small(64, 64, "#16a34a"); return true; })()`);
    await ev(`window.__att.paste(["petite"])`);
    const n1 = await waitCards(1);
    await click(aiQ('[data-testid="ai-stop"]'));
    const stopped = await waitFor(`(() => { const a = ${LAST_ANSWER}; return a && a.state !== "streaming" ? a : null; })()`, 8000);
    await sleep(600);
    const c = await cardInfo();
    const ok = busy && n1 === 1 && !!stopped?.cancelled && c.length === 1 && c[0].name === "Image collée 1.png";
    return { ok, detail: { busy, n1, stopped: stopped && { state: stopped.state, cancelled: stopped.cancelled }, cards: c } };
  });

  // Fichiers « de l'Explorateur » : JPEG avec EXIF/GPS (fabriqué par la WebView, EXIF ajouté ici), texte, PDF, SVG.
  const dir = path.join(RUN_DIR, "pieces-jointes");
  fs.mkdirSync(dir, { recursive: true });
  const GPS_MARK = "NOTE-E2E-GPS 45.7640N 4.8357E";
  const jpgBase = Buffer.from(await ev(`window.__att.jpegB64(1200, 900)`), "base64");
  const jpgExif = Buffer.concat([jpgBase.subarray(0, 2), exifSegment(GPS_MARK), jpgBase.subarray(2)]);
  const F = { jpg: path.join(dir, "photo-gps.jpg"), txt: path.join(dir, "notes.txt"), pdf: path.join(dir, "rapport.pdf"), svg: path.join(dir, "schema.svg") };
  fs.writeFileSync(F.jpg, jpgExif);
  fs.writeFileSync(F.txt, "Notes de réunion : la ville retenue est Lyon.\n", "utf8");
  fs.writeFileSync(F.pdf, "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n", "latin1");
  fs.writeFileSync(F.svg, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>', "utf8");
  const panelPoint = () => center(aiQ('[data-testid="ai-input"]'));

  await step("pièces jointes (1.5.0) : PNG transparent lourd collé (2560×2560, bruit aléatoire : PNG réduit > 3,75 Mo) ⇒ 2e carte ; SVG déposé depuis le disque ⇒ refusé avec message, aucune carte ajoutée", async () => {
    const srcBytes = await ev(`(async () => { window.__att.files.transp = await window.__att.noisyAlpha(2560, 2560, 400); return window.__att.files.transp.size; })()`);
    await ev(`window.__att.paste(["transp"])`);
    const n2 = await waitCards(2, 40000);
    await dropFiles(await panelPoint(), [F.svg]);
    const refused = await waitFor(`(() => { const l = ${noticeList}; return l.some((t) => t.includes("schema.svg")) ? l : null; })()`, 8000);
    await sleep(400);
    const c = await cardInfo();
    const ok = n2 === 2 && !!refused && refused.some((t) => /SVG/i.test(t)) && c.length === 2;
    return { ok, detail: { srcBytes, n2, refused, cards: c } };
  });

  await step("pièces jointes (1.5.0) : JPEG (EXIF + GPS), notes.txt et rapport.pdf déposés depuis le disque (note-drop, lus par Rust) ⇒ 5 cartes (image, texte, PDF) ; 6e pièce collée ⇒ refusée « 5 pièces jointes au plus »", async () => {
    await dropFiles(await panelPoint(), [F.jpg, F.txt, F.pdf]);
    const n5 = await waitCards(5, 20000);
    await ev(`(async () => { window.__att.files.sixieme = await window.__att.small(48, 48, "#9333ea"); return true; })()`);
    await ev(`window.__att.paste(["sixieme"])`);
    const tooMany = await waitFor(`(() => { const l = ${noticeList}; return l.some((t) => t.includes("5 pièces jointes au plus")) ? l : null; })()`, 6000);
    await sleep(400);
    const c = await cardInfo();
    const kinds = c.map((x) => x.kind).sort().join(",");
    const ok = n5 === 5 && !!tooMany && c.length === 5 && kinds === "image,image,image,pdf,text" && c.some((x) => x.name === "photo-gps.jpg") && c.some((x) => x.name === "notes.txt") && c.some((x) => x.name === "rapport.pdf");
    return { ok, detail: { n5, tooMany, cards: c } };
  });
  await shotPair("150-04-cinq-pieces", "panneau Assistant : 5 pièces jointes (images, texte, PDF) et refus SVG / 6e pièce");

  await step("pièces jointes (1.5.0) : envoi des 5 pièces ⇒ blocs reçus : PNG 64×64 ; JPEG 1200×900 ré-encodé SANS EXIF ni GPS ; PNG transparent lourd ⇒ JPEG 1568×1568 au fond BLANC sous la zone transparente ; PDF (mêmes octets) ; texte (contenu, titre notes.txt)", async () => {
    fs.rmSync(report, { force: true });
    setScenario("Cinq pièces bien reçues.");
    await ask("Analyse ces pièces jointes.");
    const r = await readReport(20000);
    const done = await doneAnswer();
    if (!r) return { ok: false, detail: "aucun rapport du faux CLI" };
    const imgs = r.blocks.filter((b) => b.type === "image").map((b) => ({ b, bytes: Buffer.from(b.source.data, "base64") })).map((x) => ({ ...x, d: imgDims(x.bytes) }));
    const small = imgs.find((x) => x.d?.type === "png" && x.d.width === 64);
    const photo = imgs.find((x) => x.d?.type === "jpeg" && x.d.width === 1200);
    const transp = imgs.find((x) => x.d?.width === 1568 && x.d.height === 1568);
    const photoClean = photo ? { exif: jpegExifCount(photo.bytes), gps: photo.bytes.includes(Buffer.from(GPS_MARK, "latin1")), media: photo.b.source.media_type, srcExif: jpegExifCount(jpgExif), height: photo.d.height } : null;
    let hole = null, noise = null;
    if (transp) {
      const b64 = transp.b.source.data;
      hole = await ev(`window.__att.sample(${J(b64)}, ${J(transp.b.source.media_type)}, 40, 40, 60)`);
      noise = await ev(`window.__att.sample(${J(b64)}, ${J(transp.b.source.media_type)}, 900, 500, 60)`);
    }
    const pdf = r.blocks.find((b) => b.type === "document" && b.source?.media_type === "application/pdf");
    const txt = r.blocks.find((b) => b.type === "document" && b.source?.type === "text");
    const checks = {
      cinq: r.blocks.filter((b) => b.type !== "text").length === 5,
      petite: !!small && small.b.source.media_type === "image/png",
      photoSansExif: !!photoClean && photoClean.srcExif === 1 && photoClean.exif === 0 && !photoClean.gps && photoClean.media === "image/jpeg" && photoClean.height === 900,
      transparentJpeg: !!transp && transp.d.type === "jpeg" && transp.b.source.media_type === "image/jpeg" && transp.d.height === 1568,
      fondBlanc: !!hole && hole.r >= 245 && hole.g >= 245 && hole.b >= 245 && !!noise && noise.sdR > 15,
      pdf: !!pdf && Buffer.from(pdf.source.data, "base64").equals(fs.readFileSync(F.pdf)) && pdf.title === "rapport.pdf",
      texte: !!txt && txt.source.data.includes("la ville retenue est Lyon") && txt.title === "notes.txt",
      reponse: !!done?.text?.includes("Cinq pièces"),
      cartesVidees: (await ev(`${cards}.length`)) === 0,
    };
    return { ok: Object.values(checks).every(Boolean), detail: { checks, blocks: summary(r.blocks), photoClean, hole, noise, stdinBytes: r.stdinBytes } };
  });

  await step("pièces jointes (1.5.0) : collage Word avec capture Office (vrai presse-papiers : CF_HTML Word + texte + bitmap, Ctrl+V) dans le champ ⇒ texte collé dans le champ, AUCUNE pièce jointe", async () => {
    const shotPng = path.join(dir, "capture-office.png");
    fs.writeFileSync(shotPng, pngGradient(300, 120));
    setClipboard({ html: WORD_150, text: "Compte rendu Word : budget validé et délai à risque.", png: shotPng });
    await click(aiQ('[data-testid="ai-input"]'));
    await ev(`(() => { const t = document.querySelector(${J(AIP + ' [data-testid="ai-input"]')}); window.__clipFiles = null;
      t.addEventListener("paste", (e) => { window.__clipFiles = [...(e.clipboardData?.files ?? [])].map((f) => f.name + ":" + f.type); }, { once: true, capture: true }); })()`);
    await pasteKey();
    const val = await waitFor(`(() => { const v = document.querySelector(${J(AIP + ' [data-testid="ai-input"]')}).value; return v.includes("Compte rendu Word") ? v : null; })()`, 5000);
    await sleep(800);
    const c = await cardInfo();
    const seen = await ev(`window.__clipFiles`);
    const ok = !!val && c.length === 0 && Array.isArray(seen) && seen.some((s) => /^image\.png:image\/png$/.test(s));
    await ev(`document.querySelector(${J(AIP + ' [data-testid="ai-input"]')}).select()`);
    await key("Backspace");
    return { ok, detail: { value: val, cards: c, clipboardFiles: seen } };
  });
  await shotPair("150-05-panneau-final", "panneau Assistant après les échanges avec pièces jointes");
}

/**
 * 3e lancement (pièces jointes) : faux CLI par `NOTEAPP_CLAUDE_PATH` (jamais le vrai),
 * même configuration de test. Sans `fake-claude.exe` construit : étape en échec, rien lancé.
 */
async function attachLaunch(exe, appPids, onChild, fakeExe) {
  const P = "pieces-jointes";
  if (!fs.existsSync(fakeExe) || !/fake-claude\.exe$/i.test(fakeExe)) {
    record(P, "faux CLI fake-claude.exe disponible (sinon la recherche du CLI irait jusqu'au vrai claude.exe : lancement annulé)", false, fakeExe);
    return;
  }
  const port = PORT + 2;
  const report = path.join(RUN_DIR, "fake-claude-report.json");
  const scenarioFile = path.join(RUN_DIR, "fake-claude-scenario.jsonl");
  fs.writeFileSync(scenarioFile, aiScenario("Bonjour."));
  const saved = { NOTEAPP_FAKE_AI: process.env.NOTEAPP_FAKE_AI, NOTEAPP_CLAUDE_PATH: process.env.NOTEAPP_CLAUDE_PATH, FAKE_CLAUDE_REPORT: process.env.FAKE_CLAUDE_REPORT, FAKE_CLAUDE_SCENARIO: process.env.FAKE_CLAUDE_SCENARIO };
  delete process.env.NOTEAPP_FAKE_AI;
  process.env.NOTEAPP_CLAUDE_PATH = fakeExe;
  process.env.FAKE_CLAUDE_REPORT = report;
  process.env.FAKE_CLAUDE_SCENARIO = scenarioFile;
  let child;
  try {
    child = launch(exe, port, path.join(RUN_DIR, "app-3.log"), RUN_DIR);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  attachPid = child.pid;
  appPids.push(child.pid);
  onChild(child);
  const step = async (name, fn) => {
    try {
      const r = await fn();
      return record(P, name, r?.ok ?? r, r?.detail ?? r);
    } catch (e) {
      return record(P, name, false, String(e && e.stack ? e.stack : e));
    }
  };
  try {
    const target = await findPageTarget(port, child);
    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Log.enable");
    let st = await waitUiReady(cdp);
    if (st?.screen === "workspace-picker") {
      // Lancement seul (mise au point avec --only-150) : données de démonstration.
      await ev(SEED);
      await sleep(800);
    }
    const s = await ev(`window.__TAURI_INTERNALS__.invoke("get_settings")`);
    await ev(`window.__TAURI_INTERNALS__.invoke("set_settings", { settings: ${J({ ...s, aiConsent: true, aiEnabled: true })} })`);
    await ev("location.reload()").catch(() => {});
    await sleep(800);
    st = await waitUiReady(cdp);
    await waitFor(`!!document.querySelector('[data-node="Planning T3"]') || (document.querySelector('[data-node="Projets"] .name')?.click(), false)`, 8000);
    const status = await ev(`window.__TAURI_INTERNALS__.invoke("ai_status").catch((e) => ({ erreur: String(e) }))`);
    record(P, "relancé avec le faux CLI (NOTEAPP_CLAUDE_PATH = fake-claude.exe, jamais claude.exe) : interface prête, état de l'assistant lu", st?.screen === "notes" && !!status && !status.erreur, { st, status });
    await attachScenarios(step, { report, scenarioFile });
    const csp = cdp.log.filter((e) => /Content Security Policy|Refused to/i.test(e.text));
    record(P, "aucune violation CSP (journal du navigateur)", csp.length === 0, csp);
    const other = cdp.console.filter((l) => !/JSON error: expected ident/.test(l));
    if (other.length) log("console (pièces jointes) :\n  " + other.join("\n  "));
    cdp.close();
    cdp = null;
    await closeApp(child, record, P);
  } catch (e) {
    record(P, "exception", false, e.stack || String(e));
    if (cdp) cdp.close();
    cdp = null;
    if (!child.exitInfo) { child.kill(); await sleep(1000); }
  }
}

// ---------------------------------------------------------------- main
async function main() {
  if (noteAppPids().length) throw new Error("un process note-app tourne déjà : fermez-le (instance unique) avant l'E2E");
  if (!SKIP_BUILD) build();
  fs.mkdirSync(RUN_DIR, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  const exe = path.join(RUN_DIR, "note-app.exe");
  fs.copyFileSync(path.join(REPO_ROOT, "target", "debug", "note-app.exe"), exe);
  // Faux CLI des pièces jointes (3e lancement) : copié dans le dossier du run, jamais le vrai claude.exe.
  const fakeExe = path.join(RUN_DIR, "fake-claude.exe");
  const fakeSrc = path.join(REPO_ROOT, "target", "debug", "fake-claude.exe");
  if (fs.existsSync(fakeSrc)) fs.copyFileSync(fakeSrc, fakeExe);
  log(`dossier de travail : ${RUN_DIR}\ncaptures : ${SHOTS}`);
  let child;
  let watcher = null;
  const appPids = [];
  // Ctrl+C / fermeture de la console : l'app est tuée puis la configuration restaurée.
  const guard = configGuard(STAMP, CONFIG_DIRS, { onAbort: () => child && !child.exitInfo && child.kill() });
  try {
    guard.backup(); // dans le try : restaurée par le finally même si la sauvegarde échoue à mi-chemin
    // Blocs de code : lanceur factice (feature `test-hooks`, lib.rs) ; aucun terminal lancé.
    process.env.NOTEAPP_FAKE_LAUNCH = path.join(RUN_DIR, "fake-launch.jsonl");
    process.env.NOTEAPP_FAKE_TOOLCHAIN = "1";
    // Assistant IA : scénarios rejoués sans processus (jamais la vraie CLI) ; aucun faux CLI.
    fs.mkdirSync(FAKE_AI, { recursive: true });
    fs.writeFileSync(path.join(FAKE_AI, "default.jsonl"), aiScenario("Réponse par défaut."));
    process.env.NOTEAPP_FAKE_AI = FAKE_AI;
    delete process.env.NOTEAPP_CLAUDE_PATH;
    // Tout claude.exe lancé par l'app serait relevé ici (sessions Claude Code du poste exclues par le parent).
    watcher = watchClaude(path.join(RUN_DIR, "claude-watch.jsonl"));
    if (!(await watcher.ready())) throw new Error("surveillance des processus claude.exe non démarrée");
    child = launch(exe, PORT, path.join(RUN_DIR, "app.log"), RUN_DIR);
    appPids.push(child.pid);
    const target = await findPageTarget(PORT, child);
    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Log.enable");
    const end = await scenario(child);
    // Bruit connu : chaque message WebView2 `note-drop:<id>` est aussi lu par le handler IPC
    // de Tauri, qui le rejette (« JSON error: expected ident… ») sans effet (README, « Points ouverts »).
    const noise = cdp.console.filter((l) => /JSON error: expected ident/.test(l));
    const other = cdp.console.filter((l) => !/JSON error: expected ident/.test(l));
    if (noise.length) log(`console : ${noise.length} message(s) connu(s) « JSON error: expected ident… » (dépôts note-drop) filtré(s)`);
    if (other.length) log("console :\n  " + other.join("\n  "));
    cdp.close();
    await closeApp(child, record, "fermeture");
    const q3 = body(path.join(WS1, "Projets", "Planning T3.md")).body;
    record("disque", "frappe non encore envoyée à la fermeture ⇒ enregistrée (flush via onCloseRequested)",
      q3.endsWith(" Fin.") || q3.endsWith(" Fin.\n"), { saveStateAtClose: end.pendingAtClose, tail: q3.slice(-80) });
    // Orbe sans WebGL : second lancement (même configuration de test).
    if (!SKIP_FALLBACK && !ONLY_150) await fallbackLaunch(exe, appPids, (c) => (child = c));
    // Pièces jointes de l'assistant (1.5.0) : 3e lancement avec le faux CLI.
    await attachLaunch(exe, appPids, (c) => (child = c), fakeExe);
  } catch (e) {
    record("runner", "exception", false, e.stack || String(e));
  } finally {
    if (cdp) cdp.close();
    if (child && !child.exitInfo) { child.kill(); await sleep(1000); }
    for (const f of ["app.log", "app-2.log", "app-3.log"]) {
      const lfile = path.join(RUN_DIR, f);
      if (fs.existsSync(lfile) && fs.statSync(lfile).size) log(`--- ${f}\n` + rd(lfile).trim());
    }
    const pids = noteAppPids();
    record("nettoyage", "aucun process note-app restant", pids.length === 0, pids);
    if (watcher) {
      await sleep(800);
      watcher.stop();
      const byApp = watcher.launchedBy(appPids);
      // Le faux CLI (fake-claude.exe) n'est permis qu'au 3e lancement (pièces jointes) ; claude.exe, jamais.
      const real = byApp.filter((x) => !/^fake-claude.exe$/i.test(x.name));
      const fakeElsewhere = byApp.filter((x) => /^fake-claude.exe$/i.test(x.name) && x.ppid !== attachPid);
      record("nettoyage", "aucun claude.exe lancé par l'app pendant l'E2E ; fake-claude.exe seulement par le lancement des pièces jointes (relevé des processus toutes les 300 ms)", real.length === 0 && fakeElsewhere.length === 0,
        { appPids, attachPid, real, fakeElsewhere, fakeByAttachLaunch: byApp.length - real.length - fakeElsewhere.length, releves: watcher.read().length, fichier: path.join(RUN_DIR, "claude-watch.jsonl") });
    }
    await guard.restore(record);
    const clip = restoreClipboard();
    if (clip.touched) record("nettoyage", "texte du presse-papiers de l'utilisateur remis (collages réels de la 1.5.0)", clip.restored || clip.raison === "aucun texte avant l'E2E", clip);
    if (!KEEP) {
      await rmRetry(path.join(RUN_DIR, "pieces-jointes"));
      await rmRetry(CLIP_DIR);
      await rmRetry(fakeExe);
      await rmRetry(WS1);
      await rmRetry(WS2);
      await rmRetry(SRC);
      await rmRetry(path.join(RUN_DIR, "secret.png"));
      await rmRetry(exe);
    }
    fs.writeFileSync(path.join(RUN_DIR, "report.json"), JSON.stringify({ results }, null, 2));
  }
  const ko = results.filter((r) => !r.ok);
  log(`\n== ${results.length - ko.length}/${results.length} OK${ko.length ? ", KO : " + ko.map((r) => `[${r.phase}] ${r.name}`).join(" ; ") : ""}`);
  log(`rapport : ${path.join(RUN_DIR, "report.json")}`);
  process.exit(ko.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(2); });
