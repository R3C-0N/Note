// Outils communs aux E2E de l'app réelle (run-e2e.mjs : backend via IPC ;
// run-ui-e2e.mjs : interface Svelte pilotée au clavier/à la souris).
import { spawn, spawnSync, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "..", "..");
export const UI_DIR = path.join(REPO_ROOT, "ui");
export const IDENT = "com.noteapp.desktop";
export const CONFIG_DIRS = [path.join(process.env.APPDATA, IDENT), path.join(process.env.LOCALAPPDATA, IDENT)];
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const log = (...a) => console.log(...a);

// ---------------------------------------------------------------- processus
export function noteAppPids() {
  const out = execFileSync("tasklist", ["/FI", "IMAGENAME eq note-app.exe", "/FO", "CSV", "/NH"], { encoding: "utf8" });
  return out.split(/\r?\n/).filter((l) => l.startsWith('"note-app.exe"')).map((l) => Number(l.split('","')[1]));
}

/**
 * Construit le front (ui/dist, embarqué par `tauri::generate_context!`) puis
 * `note-app` avec `tauri/custom-protocol` (sert ui/dist, pas Vite) et
 * `test-hooks` (lanceur factice des blocs de code : `NOTEAPP_FAKE_LAUNCH`,
 * `NOTEAPP_FAKE_TOOLCHAIN`, src-tauri/src/lib.rs), avec le faux CLI `fake-claude`
 * (pièces jointes de l'assistant, run-ui-e2e.mjs). Binaires de test seulement :
 * l'installeur (build-installer.mjs, `npm run tauri build`) n'active pas
 * `test-hooks`.
 */
export function build() {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  if (!fs.existsSync(path.join(UI_DIR, "node_modules"))) {
    log("== npm ci (ui)");
    const r = spawnSync(npm, ["ci"], { cwd: UI_DIR, stdio: "inherit", timeout: 15 * 60 * 1000, shell: true });
    if (r.status !== 0) throw new Error(`npm ci a échoué (status ${r.status})`);
  }
  log("== npm run build (ui)");
  const f = spawnSync(npm, ["run", "build"], { cwd: UI_DIR, stdio: "inherit", timeout: 10 * 60 * 1000, shell: true });
  if (f.status !== 0) throw new Error(`build du front a échoué (status ${f.status})`);
  log("== cargo build -p note-app --bin note-app --bin fake-claude --features tauri/custom-protocol,test-hooks");
  const r = spawnSync("cargo", ["build", "-p", "note-app", "--bin", "note-app", "--bin", "fake-claude", "--features", "tauri/custom-protocol,test-hooks"],
    { cwd: REPO_ROOT, stdio: "inherit", timeout: 30 * 60 * 1000, shell: false });
  if (r.status !== 0) throw new Error(`cargo build a échoué (status ${r.status}, ${r.error || ""})`);
}

/**
 * Lance l'app. `browserArgs` : arguments WebView2 ajoutés au port de débogage
 * (ex. `--disable-webgl`). **Jamais la vraie CLI Claude** : sans scénario
 * fourni (`NOTEAPP_FAKE_AI`) ni faux CLI (`NOTEAPP_CLAUDE_PATH`),
 * `NOTEAPP_FAKE_AI` pointe sur un chemin absent : la doublure sans processus
 * (feature `test-hooks`) répond `testing::SUCCESS` et l'état du CLI
 * (`ai_status`, ouvert par les Réglages) ne lance pas `claude.exe --version`.
 * `args` : arguments de la ligne de commande (fichiers à ouvrir, mode fichier simple).
 */
export function launch(exe, port, logFile, cwd, { browserArgs = [], args = [] } = {}) {
  const out = fs.openSync(logFile, "a");
  // Les deux variables : NOTEAPP_E2E_BROWSER_ARGS est lue par l'app (feature
  // test-hooks), car WebView2 ignore WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
  // sur les runners GitHub.
  const webviewArgs = [`--remote-debugging-port=${port}`, ...browserArgs].join(" ");
  const env = { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: webviewArgs, NOTEAPP_E2E_BROWSER_ARGS: webviewArgs };
  if (!env.NOTEAPP_FAKE_AI && !env.NOTEAPP_CLAUDE_PATH) env.NOTEAPP_FAKE_AI = path.join(cwd, "fake-ai-absent");
  const child = spawn(exe, args, {
    cwd,
    env,
    stdio: ["ignore", out, out],
  });
  child.exitInfo = null;
  child.logDir = path.dirname(logFile);
  child.on("exit", (code, signal) => (child.exitInfo = { code, signal }));
  return child;
}

export async function closeApp(child, record, phase) {
  if (child.exitInfo) {
    record(phase, "l'app tournait encore avant la fermeture", false, child.exitInfo);
    return;
  }
  // WM_CLOSE sur la fenêtre principale = l'utilisateur ferme la fenêtre.
  spawnSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${child.pid}).CloseMainWindow() | Out-Null`], { timeout: 20000 });
  const end = Date.now() + 30000;
  while (!child.exitInfo && Date.now() < end) await sleep(200);
  if (!child.exitInfo) {
    child.kill();
    await sleep(1000);
    record(phase, "fermeture de la fenêtre ⇒ sortie propre du process", false, "pas sorti en 30 s : tué");
  } else {
    record(phase, "fermeture de la fenêtre ⇒ sortie propre du process", child.exitInfo.code === 0, child.exitInfo);
  }
}

// ---------------------------------------------------------------- CDP
export async function findPageTarget(port, child, timeoutMs = 90000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    if (child.exitInfo) throw new Error("l'app s'est arrêtée au démarrage : " + JSON.stringify(child.exitInfo));
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      last = list;
      const t = list.find((x) => x.type === "page" && /^https?:\/\/tauri\.localhost\//.test(x.url));
      if (t) return t;
    } catch { /* port pas encore ouvert */ }
    await sleep(250);
  }
  const diag = startupDiagnostics(child);
  throw new Error("cible CDP tauri.localhost introuvable ; dernière liste : " + JSON.stringify(last) + "\n" + diag);
}

/**
 * Diagnostic quand la page n'apparaît pas : version du runtime WebView2,
 * processus WebView2 de l'app, fenêtres visibles et capture d'écran
 * (`startup.png`, à côté du journal de l'app). Sert surtout en CI.
 */
function startupDiagnostics(child) {
  const shot = path.join(child.logDir ?? process.cwd(), "startup.png").replaceAll("'", "''");
  const ps = `
$ErrorActionPreference = 'Continue'
$k = 'SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
foreach ($h in 'HKLM:','HKCU:') { $v = (Get-ItemProperty "$h\\$k" -ErrorAction SilentlyContinue).pv; "WebView2 ($h) : $v" }
"Session : $([System.Diagnostics.Process]::GetCurrentProcess().SessionId) ; interactif : $([Environment]::UserInteractive)"
Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'msedgewebview2|note-app' } | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.Name) $($_.CommandLine)" }
Get-Process | Where-Object { $_.MainWindowTitle } | ForEach-Object { "fenêtre : $($_.ProcessName) « $($_.MainWindowTitle) »" }
try {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
  $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
  [System.Drawing.Graphics]::FromImage($bmp).CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)
  $bmp.Save('${shot}'); "capture : ${shot}"
} catch { "capture impossible : $_" }`;
  const r = spawnSync("powershell", ["-NoProfile", "-Command", ps], { encoding: "utf8", timeout: 30000 });
  return "diagnostic :\n" + (r.stdout || "") + (r.stderr || "");
}

export class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.next = 1;
    this.pending = new Map();
    this.console = [];
    this.log = [];
    this.ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      } else if (msg.method === "Runtime.consoleAPICalled") {
        this.console.push(`${msg.params.type}: ` + msg.params.args.map((a) => a.value ?? a.description).join(" "));
      } else if (msg.method === "Log.entryAdded") {
        // Journal du navigateur (violations CSP, erreurs réseau…) : après `Log.enable`, qui renvoie aussi les entrées antérieures.
        const e = msg.params.entry;
        this.log.push({ level: e.level, source: e.source, text: e.text, url: e.url ?? null });
      } else if (msg.method === "Runtime.exceptionThrown") {
        this.console.push("exception: " + JSON.stringify(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text));
      }
    };
    this.ready = new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
  }
  send(method, params = {}, timeoutMs = 120000) {
    const id = this.next++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => this.pending.has(id) && (this.pending.delete(id), reject(new Error(`CDP ${method} : délai dépassé`))), timeoutMs);
    });
  }
  async eval(expression, timeoutMs) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
    if (r.exceptionDetails) throw new Error("évaluation : " + (r.exceptionDetails.exception?.description ?? r.exceptionDetails.text));
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch { /* déjà fermé */ } }
}

/** Attend que le front Svelte soit monté (`<html data-ready="1">`, posé après getActiveWorkspace). */
export async function waitUiReady(cdp, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  let status = null;
  while (Date.now() < end) {
    // Document en cours de création (navigation, rechargement) : `documentElement` peut encore être nul.
    status = await cdp.eval(`(() => ({
      ipc: !!window.__TAURI_INTERNALS__, ready: document.readyState, ui: document.documentElement?.dataset.ready === "1",
      theme: document.documentElement?.dataset.theme || null, title: document.title, url: location.href,
      screen: document.querySelector('[data-testid="workspace-picker"]') ? "workspace-picker" : document.querySelector('[data-testid="sidebar"],[data-testid="spine"]') ? "notes" : null,
      workspace: document.querySelector('[data-testid="ws-button"]')?.textContent.trim() || null,
    }))()`).catch((e) => ({ error: String(e) }));
    if (status.ipc && status.ready === "complete" && status.ui) return status;
    await sleep(200);
  }
  return status;
}

// ---------------------------------------------------------------- configuration de l'utilisateur
async function rmRetryImpl(p) {
  for (let i = 0; i < 20; i++) {
    try { fs.rmSync(p, { recursive: true, force: true }); return true; } catch { await sleep(500); }
  }
  return !fs.existsSync(p);
}
export const rmRetry = rmRetryImpl;

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function rmRetrySync(p) {
  for (let i = 0; i < 20; i++) {
    try { fs.rmSync(p, { recursive: true, force: true }); return true; } catch { sleepSync(250); }
  }
  return !fs.existsSync(p);
}

const SIGNALS = ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"];

/**
 * Met de côté la configuration de l'app (restaurée à la fin ; absente avant ⇒ supprimée).
 * La restauration est garantie même si le runner est interrompu : handlers
 * `exit` (exception, process.exit) et SIGINT/SIGTERM/SIGBREAK/SIGHUP (Ctrl+C,
 * fermeture de la console), armés AVANT le premier renommage. `onAbort` (ex. tuer
 * l'app, qui tient ses fichiers ouverts) est appelé avant la restauration sur signal.
 */
export function configGuard(stamp, dirs = CONFIG_DIRS, { onAbort } = {}) {
  // État de chaque dossier, noté AVANT toute action :
  //   "absent"    : n'existait pas ⇒ ce que l'app y crée est supprimé à la fin ;
  //   "present"   : existe et n'a PAS (encore) été déplacé ⇒ jamais touché ;
  //   "moved"     : déplacé en sauvegarde ⇒ le dossier de test est supprimé puis la sauvegarde remise.
  // Un dossier « present » (renommage échoué, ou pas encore fait) n'est jamais supprimé.
  const state = new Map(); // dir → { kind, backup? }
  let armed = false;
  let restored = false;
  const backups = () => [...state].filter(([, s]) => s.kind === "moved").map(([dir, s]) => ({ dir, backup: s.backup }));
  const deletable = () => [...state].filter(([, s]) => s.kind === "absent" || s.kind === "moved").map(([dir]) => dir);
  const restoreSync = () => {
    if (!armed || restored) return;
    restored = true;
    disarm();
    for (const d of deletable()) rmRetrySync(d);
    for (const { dir, backup } of backups()) {
      try {
        // Dossier de test pas supprimé (fichier encore tenu, ex. profil WebView2) : mis à part sous un autre nom,
        // sinon le renommage de la sauvegarde échoue et la vraie configuration resterait en sauvegarde.
        if (fs.existsSync(dir)) {
          const residue = `${dir}.e2e-residu-${stamp}`;
          for (let i = 0; i < 20 && fs.existsSync(dir); i++) {
            try { fs.renameSync(dir, residue); log(`dossier de test non supprimé, mis à part : ${residue}`); } catch { sleepSync(500); }
          }
        }
        fs.renameSync(backup, dir);
        log(`restauré : ${dir}`);
      } catch (e) { log(`RESTAURATION IMPOSSIBLE : ${backup} → ${dir} (${e}) — la sauvegarde est conservée`); }
    }
  };
  const onExit = () => restoreSync();
  const onSignal = (sig) => {
    log(`\n${sig} reçu : arrêt, restauration de la configuration de l'utilisateur`);
    try { onAbort?.(); } catch { /* déjà arrêté */ }
    sleepSync(500);
    restoreSync();
    process.exit(130);
  };
  function arm() {
    armed = true;
    process.on("exit", onExit);
    for (const s of SIGNALS) { try { process.on(s, onSignal); } catch { /* signal absent sur cette plateforme */ } }
  }
  function disarm() {
    process.off("exit", onExit);
    for (const s of SIGNALS) process.off(s, onSignal);
  }
  return {
    /**
     * Déplace les dossiers existants en sauvegarde. Lève une erreur (sans rien
     * supprimer) si un renommage est impossible ou si la cible de sauvegarde
     * existe déjà : l'E2E ne doit alors pas lancer l'app sur la vraie config.
     */
    backup() {
      for (const d of dirs) state.set(d, { kind: fs.existsSync(d) ? "present" : "absent" });
      arm(); // avant tout renommage : une interruption pendant la sauvegarde restaure aussi
      for (const d of dirs) {
        if (state.get(d).kind !== "present") continue;
        const b = `${d}.e2e-backup-${stamp}`;
        if (fs.existsSync(b)) throw new Error(`sauvegarde impossible : ${b} existe déjà (rien n'a été supprimé)`);
        fs.renameSync(d, b); // en cas d'échec, l'état reste « present » : jamais supprimé
        state.set(d, { kind: "moved", backup: b });
        log(`sauvegarde : ${d} → ${b}`);
      }
    },
    restoreSync,
    async restore(record) {
      const name = "configuration de l'utilisateur restaurée (absente avant ⇒ supprimée ; non déplacée ⇒ intacte)";
      if (!armed || restored) {
        record?.("nettoyage", name, armed && restored, "déjà restaurée");
        return;
      }
      for (const d of deletable()) await rmRetryImpl(d);
      restoreSync();
      // Restaurée = la sauvegarde a bien été remise (elle n'existe plus sous son nom de sauvegarde), pas seulement « le dossier existe ».
      const res = dirs.map((d) => { const s = state.get(d); return { dir: d, before: s?.kind, exists: fs.existsSync(d), backupLeft: s?.backup ? fs.existsSync(s.backup) : false }; });
      record?.("nettoyage", name, res.every((s) => s.exists === (s.before !== "absent") && !s.backupLeft), res);
    },
  };
}

// ---------------------------------------------------------------- surveillance des CLI Claude
/**
 * Relève toutes les 300 ms les processus `claude.exe` / `fake-claude.exe` (pid,
 * parent, création) dans `outFile` (une ligne JSON par processus vu). Les
 * sessions Claude Code déjà ouvertes sur le poste y figurent aussi : on ne
 * retient (`launchedBy`) que ceux créés après le départ ET dont le parent est
 * l'un des `note-app` lancés par l'E2E. Ligne de commande non relevée.
 */
export function watchClaude(outFile) {
  const startedAt = new Date();
  const ps = `$out = ${JSON.stringify(outFile).replace(/"/g, "'")}; $seen = @{};
    while ($true) {
      Get-CimInstance Win32_Process -Filter "Name='claude.exe' OR Name='fake-claude.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
        if (-not $seen.ContainsKey($_.ProcessId)) {
          $seen[$_.ProcessId] = 1
          $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($_.ParentProcessId)" -ErrorAction SilentlyContinue
          [pscustomobject]@{ pid = $_.ProcessId; name = $_.Name; ppid = $_.ParentProcessId; parent = $p.Name; created = $_.CreationDate.ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress | Add-Content -Path $out -Encoding utf8
        }
      }
      if (-not $ready) { $ready = 1; '{"ready":1}' | Add-Content -Path $out -Encoding utf8 }
      Start-Sleep -Milliseconds 300
    }`;
  fs.writeFileSync(outFile, "");
  const w = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { stdio: "ignore", windowsHide: true });
  // PowerShell écrit pendant qu'on lit : EBUSY possible, quelques reprises.
  const readText = () => { for (let i = 0; i < 20; i++) { try { return fs.readFileSync(outFile, "utf8"); } catch { sleepSync(50); } } return ""; };
  const read = () => readText().split(/\r?\n/).map((l) => l.replace(/^\uFEFF/, "")).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((x) => x && x.pid);
  const raw = readText;
  return {
    startedAt,
    /** Premier relevé écrit (PowerShell et CIM démarrent en quelques secondes). */
    async ready(timeoutMs = 30000) {
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) { if (raw().includes('"ready"')) return true; await sleep(200); }
      return false;
    },
    stop() { try { w.kill(); } catch { /* déjà arrêté */ } },
    read,
    /** Processus Claude créés pendant l'E2E par un des `appPids` (ou par un process nommé note-app.exe). */
    launchedBy(appPids) {
      return read().filter((x) => new Date(x.created) >= startedAt && (appPids.includes(x.ppid) || /^note-app\.exe$/i.test(x.parent ?? "")));
    },
  };
}
