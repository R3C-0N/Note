#!/usr/bin/env node
// Auto-test de `configGuard` (lib.mjs) sur des dossiers TEMPORAIRES (jamais la
// vraie configuration) : un runner interrompu après la sauvegarde doit quand
// même restaurer la configuration.
//
//   node note-rs/src-tauri/e2e/guard-selftest.mjs
//
// Cas : sortie par process.exit sans restaurer, exception non rattrapée, Ctrl+C
// (SIGINT, simulé par process.emit : sous Windows un vrai signal envoyé par un
// autre process tue sans exécuter les handlers), et restauration normale.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { HERE } from "./lib.mjs";

const LIB = pathToFileURL(path.join(HERE, "lib.mjs")).href;
const results = [];
const check = (name, ok, detail) => {
  results.push(ok);
  console.log(`${ok ? "OK" : "KO"}  ${name}${ok ? "" : "\n      " + JSON.stringify(detail)}`);
};

function scenario(name, ending) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "note-guard-"));
  const A = path.join(root, "Roaming", "com.noteapp.desktop"); // existait : doit revenir intact
  const B = path.join(root, "Local", "com.noteapp.desktop"); // n'existait pas : doit disparaître
  fs.mkdirSync(A, { recursive: true });
  fs.writeFileSync(path.join(A, "workspaces.json"), '{"vraie":"config"}');
  const code = `
    import fs from "node:fs";
    import { configGuard } from ${JSON.stringify(LIB)};
    const g = configGuard("T", ${JSON.stringify([A, B])}, { onAbort: () => console.log("onAbort") });
    g.backup();
    fs.mkdirSync(${JSON.stringify(B)}, { recursive: true });            // l'app écrit sa config de test
    fs.mkdirSync(${JSON.stringify(A)}, { recursive: true });
    fs.writeFileSync(${JSON.stringify(path.join(A, "workspaces.json"))}, '{"config":"de test"}');
    ${ending}
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 30000 });
  const a = fs.existsSync(path.join(A, "workspaces.json")) ? fs.readFileSync(path.join(A, "workspaces.json"), "utf8") : null;
  const leftovers = fs.readdirSync(path.dirname(A)).concat(fs.existsSync(path.dirname(B)) ? fs.readdirSync(path.dirname(B)) : []).filter((n) => n.includes("e2e-backup"));
  check(`${name} ⇒ vraie config restaurée, config de test supprimée, aucune sauvegarde orpheline`,
    a === '{"vraie":"config"}' && !fs.existsSync(B) && leftovers.length === 0,
    { status: r.status, a, bExists: fs.existsSync(B), leftovers, out: r.stdout + r.stderr });
  fs.rmSync(root, { recursive: true, force: true });
  return r;
}

scenario("process.exit(3) sans restore", "process.exit(3);");
scenario("exception non rattrapée", "throw new Error('plantage du runner');");
const s = scenario("Ctrl+C (SIGINT)", "process.emit('SIGINT', 'SIGINT'); setTimeout(() => {}, 5000);");
check("Ctrl+C : onAbort appelé (l'app est tuée avant la restauration), code 130", /onAbort/.test(s.stdout) && s.status === 130, { status: s.status, out: s.stdout });
scenario("restauration normale", "await g.restore(() => {});");

// ---- N1 : un renommage de sauvegarde qui échoue ne doit JAMAIS supprimer la vraie config.
function failingRename(name, how) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "note-guard-"));
  const A = path.join(root, "Roaming", "com.noteapp.desktop"); // déplacé avec succès
  const B = path.join(root, "Local", "com.noteapp.desktop"); // renommage impossible
  for (const [d, v] of [[A, "VRAIE A"], [B, "VRAIE B"]]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "workspaces.json"), v);
  }
  const orphan = `${B}.e2e-backup-T`;
  if (how === "cible") {
    // cible de sauvegarde déjà là et non vide (reproduction de la relecture, guardsim/sim.mjs)
    fs.mkdirSync(orphan, { recursive: true });
    fs.writeFileSync(path.join(orphan, "x"), "ancienne sauvegarde");
  }
  const code = `
    import fs from "node:fs";
    import { configGuard } from ${JSON.stringify(LIB)};
    ${how === "EPERM" ? `const real = fs.renameSync;
    fs.renameSync = (a, b) => { if (a === ${JSON.stringify(B)}) throw Object.assign(new Error("EPERM simulé"), { code: "EPERM" }); return real(a, b); };` : ""}
    const g = configGuard("T", ${JSON.stringify([A, B])});
    try { g.backup(); } catch (e) { console.log("backup a échoué : " + e.message); }
    // le runner abandonne : sortie (le handler 'exit' restaure)
    process.exit(2);
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 30000 });
  const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null);
  const a = read(path.join(A, "workspaces.json"));
  const b = read(path.join(B, "workspaces.json"));
  const orphanKept = how === "cible" ? read(path.join(orphan, "x")) === "ancienne sauvegarde" : !fs.existsSync(orphan);
  const leftA = fs.existsSync(`${A}.e2e-backup-T`);
  check(`N1 ${name} ⇒ backup en échec, les DEUX vraies configs intactes (déplacée remise, non déplacée jamais supprimée)`,
    /backup a échoué/.test(r.stdout) && a === "VRAIE A" && b === "VRAIE B" && orphanKept && !leftA,
    { status: r.status, a, b, orphanKept, leftA, out: r.stdout + r.stderr });
  fs.rmSync(root, { recursive: true, force: true });
}
failingRename("cible de sauvegarde déjà existante", "cible");
failingRename("renameSync en EPERM", "EPERM");

const ko = results.filter((x) => !x).length;
console.log(`\n== ${results.length - ko}/${results.length} OK`);
process.exit(ko ? 1 : 0);
