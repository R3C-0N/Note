#!/usr/bin/env node
// E2E de l'INTERFACE réelle : vrai binaire (front Svelte embarqué), vraie WebView2,
// pilotée comme un utilisateur (clics, saisie, raccourcis) par CDP, sur un workspace
// de démonstration créé dans %TEMP%. Captures d'écran PNG de la vraie fenêtre.
//
//   node note-rs/src-tauri/e2e/run-ui-e2e.mjs [--skip-build] [--keep] [--port 9343] [--shots <dossier>]
//
// La configuration de l'utilisateur (%APPDATA% / %LOCALAPPDATA%\com.noteapp.desktop)
// est mise de côté puis restaurée ; aucun process note-app ne reste. Code 0 si tout passe.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { CONFIG_DIRS, Cdp, NOTE_RS, build, closeApp, configGuard, findPageTarget, launch, log, noteAppPids, rmRetry, sleep, waitUiReady } from "./lib.mjs";

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const SKIP_BUILD = args.includes("--skip-build");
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
  Enter: { code: "Enter", vk: 13, text: "\r" }, Escape: { code: "Escape", vk: 27 }, End: { code: "End", vk: 35 },
  k: { code: "KeyK", vk: 75 }, z: { code: "KeyZ", vk: 90 }, y: { code: "KeyY", vk: 89 }, w: { code: "KeyW", vk: 87 }, a: { code: "KeyA", vk: 65 },
  PageUp: { code: "PageUp", vk: 33 }, PageDown: { code: "PageDown", vk: 34 },
  ArrowRight: { code: "ArrowRight", vk: 39 }, 1: { code: "Digit1", vk: 49 }, 2: { code: "Digit2", vk: 50 },
  Tab: { code: "Tab", vk: 9 },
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
  const p = await treePoint(from, "middle");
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
    const v = await waitFor(`(() => {
      const ws = document.querySelector('[data-testid="ws-button"]')?.textContent.trim();
      const nodes = [...document.querySelectorAll("[data-node]")].map((e) => e.dataset.node);
      const recent = [...document.querySelectorAll("[data-recent]")].map((e) => e.dataset.recent);
      const favs = [...document.querySelectorAll("[data-fav]")].map((e) => e.dataset.fav);
      return ws === "Notes perso" && nodes.includes("Projets") && recent.length === 2 && favs.length === 1 ? { ws, nodes, recent, favs } : null;
    })()`, 10000);
    return { ok: v && v.recent[0] === "Liste de lecture" && v.favs[0] === "Liste de lecture", detail: v };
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
    // Chemins affichés : dossier personnel abrégé en « ~ » (homeDir()), le compte n'apparaît pas.
    const paths = await ev(`[...document.querySelectorAll('[data-testid="workspace-picker"] .path')].map((e) => ({ shown: e.textContent, full: e.title }))`);
    const home = process.env.USERPROFILE.toLowerCase();
    const pathsOk = paths.length === 2 && paths.every((p) => p.shown.startsWith("~\\") && p.full.toLowerCase().startsWith(home) && !p.shown.toLowerCase().includes(home));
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
      return { tab, pane: true, crumb: s.querySelector(".crumb")?.textContent.trim(), text: s.querySelector(".cm-content").textContent.includes(${J(typed.trim())}), projets: order.slice(i + 1, i + 4) };
    })()`, 6000);
    await click(byText('[role="tab"]', "Planning T3")); // la suite du scénario part de « Planning T3 »
    return {
      ok: unsentAtStart && expandedAtArrival === false && unfolded && unfoldMs >= 350 && unfoldMs < 1500 && insideHint === "inside" && lineHint === "before" && !!ok && orders.join(",") === "0,1,2" && !!link && ui && ui.crumb === "Projets /" && ui.text && ui.projets.join("|") === "Planning T3|Liste de lecture|Note App",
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
      const clip = await ev(`navigator.clipboard.readText().catch((e) => "ERREUR " + e)`);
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

// ---------------------------------------------------------------- main
async function main() {
  if (noteAppPids().length) throw new Error("un process note-app tourne déjà : fermez-le (instance unique) avant l'E2E");
  if (!SKIP_BUILD) build();
  fs.mkdirSync(RUN_DIR, { recursive: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  const exe = path.join(RUN_DIR, "note-app.exe");
  fs.copyFileSync(path.join(NOTE_RS, "target", "debug", "note-app.exe"), exe);
  log(`dossier de travail : ${RUN_DIR}\ncaptures : ${SHOTS}`);
  let child;
  // Ctrl+C / fermeture de la console : l'app est tuée puis la configuration restaurée.
  const guard = configGuard(STAMP, CONFIG_DIRS, { onAbort: () => child && !child.exitInfo && child.kill() });
  try {
    guard.backup(); // dans le try : restaurée par le finally même si la sauvegarde échoue à mi-chemin
    // Blocs de code : lanceur factice (feature `test-hooks`, lib.rs) ; aucun terminal lancé.
    process.env.NOTEAPP_FAKE_LAUNCH = path.join(RUN_DIR, "fake-launch.jsonl");
    process.env.NOTEAPP_FAKE_TOOLCHAIN = "1";
    child = launch(exe, PORT, path.join(RUN_DIR, "app.log"), RUN_DIR);
    const target = await findPageTarget(PORT, child);
    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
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
  } catch (e) {
    record("runner", "exception", false, e.stack || String(e));
  } finally {
    if (cdp) cdp.close();
    if (child && !child.exitInfo) { child.kill(); await sleep(1000); }
    const lf = path.join(RUN_DIR, "app.log");
    if (fs.existsSync(lf) && fs.statSync(lf).size) log("--- app.log\n" + rd(lf).trim());
    const pids = noteAppPids();
    record("nettoyage", "aucun process note-app restant", pids.length === 0, pids);
    await guard.restore(record);
    if (!KEEP) {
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
