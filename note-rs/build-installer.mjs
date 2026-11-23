#!/usr/bin/env node
// Construit les installateurs Windows de Note (NSIS + MSI) avec un numéro de version donné.
//
//   node note-rs/build-installer.mjs --version 1.2.3
//
// 1. vérifie le numéro (X.Y.Z, contraintes du MSI : X et Y <= 255, Z <= 65535) ;
// 2. l'écrit dans les fichiers versionnés : `src-tauri/tauri.conf.json`,
//    `Cargo.toml` ([workspace.package], donc tous les crates), `ui/package.json`
//    et `ui/package-lock.json` (Cargo.lock est mis à jour par le build) ;
// 3. installe les dépendances du front si `ui/node_modules` manque (`npm ci`) ;
// 4. lance `npm run tauri build` (front + note-app en release + installateurs) ;
// 5. affiche les installateurs produits sous `target/release/bundle/`.
//
// Les fichiers modifiés restent modifiés (à committer avec la version publiée).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const NOTE_RS = path.dirname(fileURLToPath(import.meta.url));
const UI = path.join(NOTE_RS, "ui");

function fail(msg) {
  console.error(`erreur : ${msg}`);
  process.exit(1);
}

function usage() {
  console.log("usage : node note-rs/build-installer.mjs --version X.Y.Z");
}

// --- Arguments ---------------------------------------------------------------
const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  usage();
  process.exit(0);
}
let version;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--version") version = args[++i];
  else if (a.startsWith("--version=")) version = a.slice("--version=".length);
  else {
    usage();
    fail(`argument inconnu : ${a}`);
  }
}
if (!version) {
  usage();
  fail("--version manquant");
}

// WiX (MSI) n'accepte que des nombres : major.minor.patch avec major/minor <= 255
// et patch <= 65535. Pas de suffixe (-beta…) pour rester compatible avec les deux cibles.
const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
if (!m) fail(`version invalide « ${version} » : format attendu X.Y.Z (ex. 1.2.3)`);
const [major, minor, patch] = m.slice(1).map(Number);
if (major > 255 || minor > 255 || patch > 65535)
  fail(`version « ${version} » refusée par le MSI : X et Y <= 255, Z <= 65535`);

// --- Écriture de la version --------------------------------------------------
// Remplacements textuels ciblés pour garder la mise en forme et les commentaires.
function rewrite(rel, transform) {
  const file = path.join(NOTE_RS, rel);
  const before = fs.readFileSync(file, "utf8");
  const after = transform(before);
  if (after === null) fail(`version introuvable dans ${rel}`);
  if (after !== before) fs.writeFileSync(file, after);
  console.log(`  ${rel}${after === before ? " (déjà à jour)" : ""}`);
}

// Premier `"version": "…"` de premier niveau (indentation de 2 espaces).
const jsonTopVersion = (text) => {
  const re = /^( {2}"version":\s*")[^"]*(")/m;
  return re.test(text) ? text.replace(re, `$1${version}$2`) : null;
};

console.log(`Version ${version} :`);
rewrite("src-tauri/tauri.conf.json", jsonTopVersion);
rewrite("ui/package.json", jsonTopVersion);
rewrite("ui/package-lock.json", (text) => {
  // Racine du lockfile + entrée `packages[""]` (le projet lui-même).
  const top = jsonTopVersion(text);
  if (top === null) return null;
  const re = /^( {4}"": \{\r?\n(?: {6}.*\r?\n)*? {6}"version":\s*")[^"]*(")/m;
  return re.test(top) ? top.replace(re, `$1${version}$2`) : null;
});
rewrite("Cargo.toml", (text) => {
  const re = /(\[workspace\.package\][^\[]*?^version\s*=\s*")[^"]*(")/m;
  return re.test(text) ? text.replace(re, `$1${version}$2`) : null;
});

// --- Build -------------------------------------------------------------------
function run(cmd, cwd) {
  console.log(`\n> ${cmd}   (${path.relative(NOTE_RS, cwd) || "."})`);
  const r = spawnSync(cmd, { cwd, stdio: "inherit", shell: true });
  if (r.status !== 0) fail(`« ${cmd} » a échoué (code ${r.status})`);
}

if (!fs.existsSync(path.join(UI, "node_modules"))) run("npm ci", UI);
const started = Date.now();
run("npm run tauri build", UI);

// --- Résultat ----------------------------------------------------------------
const bundle = path.join(NOTE_RS, "target", "release", "bundle");
const produced = ["nsis", "msi"].flatMap((dir) => {
  const d = path.join(bundle, dir);
  if (!fs.existsSync(d)) return [];
  return fs.readdirSync(d)
    .filter((f) => f.includes(`_${version}_`) && /\.(exe|msi)$/i.test(f))
    .map((f) => path.join(d, f));
});
if (produced.length === 0) fail(`aucun installateur ${version} trouvé sous ${bundle}`);

const mins = ((Date.now() - started) / 60000).toFixed(1);
console.log(`\nInstallateurs ${version} (build : ${mins} min) :`);
for (const f of produced) {
  const mb = (fs.statSync(f).size / 1024 / 1024).toFixed(1);
  console.log(`  ${f}  (${mb} Mo)`);
}
