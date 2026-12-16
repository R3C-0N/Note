<script lang="ts">
  // Réglages : thème, correcteur orthographique, barre latérale, assistant IA,
  // mises à jour, espace de travail.
  import { onMount } from "svelte";
  import { app, type Motion } from "../lib/app.svelte";
  import { ai, SETUP_PROGRESS } from "../lib/ai/service.svelte";
  import type { AiModel, AiScope, Theme } from "../lib/api";
  import { displayPath } from "../lib/search";
  import { manualText, updater } from "../lib/updater.svelte";
  import Svg from "./Svg.svelte";

  const THEMES: { v: Theme; label: string }[] = [
    { v: "system", label: "Système" },
    { v: "light", label: "Clair" },
    { v: "dark", label: "Sombre" },
  ];
  const MOTIONS: { v: Motion; label: string }[] = [
    { v: "system", label: "Système" },
    { v: "on", label: "Toujours" },
    { v: "off", label: "Jamais" },
  ];
  const LANGS = [
    { v: "fr-FR", label: "Français (France)" },
    { v: "en-US", label: "English (US)" },
    { v: "en-GB", label: "English (UK)" },
    { v: "de-DE", label: "Deutsch" },
    { v: "es-ES", label: "Español" },
    { v: "it-IT", label: "Italiano" },
  ];

  const MODELS: { v: AiModel; label: string }[] = [
    { v: "haiku", label: "Haiku (rapide)" },
    { v: "sonnet", label: "Sonnet (équilibré)" },
    { v: "opus", label: "Opus (le plus capable, plus lent)" },
  ];
  const SCOPES: { v: AiScope; label: string }[] = [
    { v: "note", label: "Cette note" },
    { v: "workspace", label: "Tout l'espace" },
  ];

  /** État de Claude Code pour la section « Assistant IA » (aucun appel à l'IA). */
  function cliSummary(): { text: string; detail: string | null; bad: boolean } {
    const st = ai.status;
    if (!ai.enabled) return { text: "Assistant désactivé", detail: null, bad: false };
    if (!st) return { text: "Vérification…", detail: null, bad: false };
    if (!st.cliFound) return { text: "Introuvable", detail: st.problem?.message ?? null, bad: true };
    const version = st.version ? `Version ${st.version}` : "Version inconnue";
    // Version égale ou plus récente que celle vérifiée avec Note : rien à signaler.
    const parts = [st.versionOk || !st.version ? version : `${version} (plus ancienne que celle vérifiée avec Note)`];
    const notLogged = st.loggedIn === false || ai.cli === "notLoggedIn";
    const apiKey = ai.cli === "apiKey" || st.authMode === "console";
    if (notLogged) parts.push("non connecté");
    else if (apiKey) parts.push("connecté avec une clé API");
    else if (st.loggedIn === true) parts.push("connecté");
    else parts.push("connexion inconnue");
    const detail = notLogged || apiKey ? (ai.cliMessage ?? st.problem?.message ?? null) : !st.versionOk ? (st.problem?.message ?? null) : null;
    return { text: parts.join(" · "), detail, bad: notLogged || apiKey };
  }
  const cli = $derived(cliSummary());

  /** Bouton d'action de la ligne « Claude Code » : installer, se connecter ou se déconnecter. */
  const account = $derived.by(() => {
    const st = ai.status;
    if (!ai.enabled || !st) return null;
    if (!st.cliFound) return "install" as const;
    if (st.loggedIn === false || ai.cli === "notLoggedIn" || ai.cli === "apiKey") return "login" as const;
    if (st.loggedIn === true) return "logout" as const;
    return null;
  });
  /** Version de Claude Code plus ancienne que celle vérifiée avec Note : mise à jour proposée (jamais pour une version plus récente). */
  const canUpdate = $derived(!!ai.status?.cliFound && !!ai.status.version && ai.status.versionOk === false);
  /** Déconnexion : un second clic confirme (aucune fenêtre de plus). */
  let confirmLogout = $state(false);
  let logoutBtn = $state<HTMLButtonElement | null>(null);
  let accountBtn = $state<HTMLButtonElement | null>(null);

  function askLogout() {
    confirmLogout = true;
    setTimeout(() => logoutBtn?.focus(), 0);
  }
  function cancelLogout() {
    confirmLogout = false;
    setTimeout(() => accountBtn?.focus(), 0);
  }
  function doLogout() {
    confirmLogout = false;
    void ai.runSetup("logout");
  }

  onMount(() => {
    void ai.loadPrefs().then(() => {
      if (ai.enabled) void ai.refreshStatus();
    });
  });

  let consentState = $state<HTMLElement | null>(null);

  /** « Retirer l'accord » : le bouton disparaît ; le focus passe au texte de
   * l'état (annoncé par sa région `status`) au lieu de se perdre. */
  function revoke() {
    consentState?.focus();
    void ai.revokeConsent();
  }

  /** Réglage « Rechercher les mises à jour au démarrage » ; désactivé, la
   * recherche du démarrage pas encore partie est annulée. */
  function setUpdateCheck(on: boolean) {
    if (!on) updater.cancelStartupCheck();
    void app.updateSettings({ updateCheckEnabled: on });
  }

  let wsName = $state(app.ws?.name ?? "");
  const close = () => (app.settingsOpen = false);
</script>

<svelte:window onkeydown={(e) => e.key === "Escape" && close()} />

<div class="scrim fadein" role="presentation" onmousedown={(e) => e.target === e.currentTarget && close()}>
  <div class="dlg" role="dialog" aria-modal="true" aria-labelledby="st-title" data-testid="settings">
    <header>
      <h2 id="st-title">Réglages</h2>
      <button type="button" class="u x" aria-label="Fermer les réglages" onclick={close}><Svg name="close-lg" size={14} color="var(--text-2)" /></button>
    </header>

    <section>
      <h3>Apparence</h3>
      <div class="row">
        <div class="lbl"><span>Thème</span><small>« Système » suit le réglage de Windows.</small></div>
        <div role="group" aria-label="Thème" class="seg">
          {#each THEMES as t}
            <button type="button" class="u" aria-pressed={app.settings.theme === t.v} onclick={() => app.updateSettings({ theme: t.v })} data-theme-choice={t.v}>{t.label}</button>
          {/each}
        </div>
      </div>
      <div class="row">
        <div class="lbl"><span>Éditeur par défaut</span><small>Le fichier reste toujours du Markdown.</small></div>
        <div role="group" aria-label="Mode de l'éditeur" class="seg">
          <button type="button" class="u" aria-pressed={app.mode === "rich"} onclick={() => app.setMode("rich")}>Richtext</button>
          <button type="button" class="u" aria-pressed={app.mode === "markdown"} onclick={() => app.setMode("markdown")}>Markdown</button>
        </div>
      </div>
      <div class="row">
        <div class="lbl"><span>Animations</span><small>« Système » suit le réglage « Effets d'animation » de Windows.</small></div>
        <div role="group" aria-label="Animations" class="seg">
          {#each MOTIONS as m}
            <button type="button" class="u" aria-pressed={app.motion === m.v} onclick={() => app.setMotion(m.v)} data-motion-choice={m.v}>{m.label}</button>
          {/each}
        </div>
      </div>
      <label class="row">
        <div class="lbl"><span>Replier la barre latérale</span><small>Réglage par défaut de tous les espaces.</small></div>
        <input type="checkbox" class="switch" checked={app.settings.sidebarCollapsed} data-testid="sidebar-collapse-toggle" onchange={(e) => app.updateSettings({ sidebarCollapsed: e.currentTarget.checked })} />
      </label>
    </section>

    <section>
      <h3>Correcteur orthographique</h3>
      <label class="row">
        <div class="lbl"><span>Vérifier l'orthographe</span><small>Souligne les fautes pendant la frappe.</small></div>
        <input type="checkbox" class="switch" checked={app.settings.spellcheckEnabled} onchange={(e) => app.updateSettings({ spellcheckEnabled: e.currentTarget.checked })} data-testid="spellcheck-toggle" />
      </label>
      <label class="row">
        <div class="lbl"><span>Langue</span></div>
        <select value={app.settings.spellcheckLanguage} disabled={!app.settings.spellcheckEnabled} onchange={(e) => app.updateSettings({ spellcheckLanguage: e.currentTarget.value })}>
          {#each LANGS as l}<option value={l.v}>{l.label}</option>{/each}
          {#if !LANGS.some((l) => l.v === app.settings.spellcheckLanguage)}<option value={app.settings.spellcheckLanguage}>{app.settings.spellcheckLanguage}</option>{/if}
        </select>
      </label>
    </section>

    <section data-testid="settings-ai">
      <h3>Assistant IA</h3>
      <label class="row">
        <div class="lbl"><span>Activer l'assistant</span><small>Panneau (Ctrl J), actions sur la sélection et commande « / ». Utilise Claude Code et votre abonnement Claude.</small></div>
        <input type="checkbox" class="switch" checked={ai.prefs.enabled} onchange={(e) => ai.updatePrefs({ enabled: e.currentTarget.checked })} data-testid="ai-enabled-toggle" />
      </label>
      {#if ai.prefs.enabled}
        <div class="row">
          <div class="lbl">
            <span>Claude Code</span>
            <span class="status" role="status" aria-live="polite">
              <small class:bad={cli.bad} data-testid="ai-cli-state">{cli.text}</small>
              {#if cli.detail}<small class="detail" data-testid="ai-cli-detail">{cli.detail}</small>{/if}
            </span>
          </div>
          <div class="btns">
            {#if confirmLogout}
              <button type="button" class="u btn danger" bind:this={logoutBtn} onclick={doLogout} data-testid="ai-logout-confirm">Confirmer la déconnexion</button>
              <button type="button" class="u btn" onclick={cancelLogout} data-testid="ai-logout-cancel">Annuler</button>
            {:else}
              {#if account === "install"}
                <button type="button" class="u btn" bind:this={accountBtn} disabled={ai.setupBusy !== null} onclick={() => void ai.runSetup("install")} data-testid="ai-install">Installer</button>
              {:else if account === "login"}
                <button type="button" class="u btn" bind:this={accountBtn} disabled={ai.setupBusy !== null} onclick={() => void ai.runSetup("login")} data-testid="ai-login">Se connecter</button>
              {:else if account === "logout"}
                <button type="button" class="u btn" bind:this={accountBtn} disabled={ai.setupBusy !== null} onclick={askLogout} data-testid="ai-logout">Se déconnecter</button>
              {/if}
              <button type="button" class="u btn" onclick={() => ai.refreshStatus(true)} data-testid="ai-cli-refresh">Vérifier</button>
            {/if}
          </div>
        </div>
        {#if confirmLogout}
          <p class="note" role="alert" data-testid="ai-logout-question">Se déconnecter de Claude ? L'assistant ne fonctionnera plus jusqu'à la prochaine connexion.</p>
        {/if}
        <p class="note" role="status" aria-live="polite" data-testid="ai-setup-state">{ai.setupBusy ? SETUP_PROGRESS[ai.setupBusy] : ""}</p>
        {#if ai.setupError}
          <p class="note bad" role="alert" data-testid="ai-setup-error">{ai.setupError.message}</p>
        {/if}
        {#if canUpdate}
          <div class="row">
            <div class="lbl"><span>Mise à jour de Claude Code</span><small>Version installée plus ancienne que celle vérifiée avec Note. Une fenêtre s'ouvre pendant la mise à jour.</small></div>
            <button type="button" class="u btn" disabled={ai.setupBusy !== null} onclick={() => void ai.runSetup("update")} data-testid="ai-update">Mettre à jour Claude Code</button>
          </div>
        {/if}
        <label class="row">
          <div class="lbl"><span>Modèle du panneau</span><small>Questions et explications.</small></div>
          <select value={ai.prefs.panelModel} onchange={(e) => ai.updatePrefs({ panelModel: e.currentTarget.value as AiModel })} data-testid="ai-panel-model">
            {#each MODELS as m}<option value={m.v}>{m.label}</option>{/each}
          </select>
        </label>
        <label class="row">
          <div class="lbl"><span>Modèle des actions courtes</span><small>Réécrire, traduire, « / », graphiques, emojis.</small></div>
          <select value={ai.prefs.inlineModel} onchange={(e) => ai.updatePrefs({ inlineModel: e.currentTarget.value as AiModel })} data-testid="ai-inline-model">
            {#each MODELS as m}<option value={m.v}>{m.label}</option>{/each}
          </select>
        </label>
        <div class="row">
          <div class="lbl"><span>Le panneau peut lire</span><small>Portée proposée à l'ouverture.</small></div>
          <div role="group" aria-label="Portée par défaut du panneau" class="seg">
            {#each SCOPES as sc}
              <button type="button" class="u" aria-pressed={ai.prefs.defaultScope === sc.v} onclick={() => ai.updatePrefs({ defaultScope: sc.v })} data-ai-scope-choice={sc.v}>{sc.label}</button>
            {/each}
          </div>
        </div>
        <div class="row">
          <div class="lbl">
            <span>Envoi des données à Anthropic</span>
            <small data-testid="ai-consent-state" role="status" aria-live="polite" tabindex="-1" bind:this={consentState}>
              {ai.consented
                ? "Accepté : le texte nécessaire (note, sélection, question) est envoyé à Anthropic à chaque demande."
                : "Pas encore accepté : l'accord est demandé à la première utilisation."}
            </small>
          </div>
          {#if ai.consented}
            <button type="button" class="u btn" onclick={revoke} data-testid="ai-consent-revoke">Retirer l'accord</button>
          {/if}
        </div>
      {/if}
    </section>

    <section data-testid="settings-updates">
      <h3>Mises à jour</h3>
      <label class="row">
        <div class="lbl"><span>Rechercher les mises à jour au démarrage</span><small>Une nouvelle version vous est proposée ; rien n'est installé sans votre accord.</small></div>
        <input type="checkbox" class="switch" checked={app.settings.updateCheckEnabled !== false} onchange={(e) => setUpdateCheck(e.currentTarget.checked)} data-testid="update-check-toggle" />
      </label>
      <div class="row">
        <div class="lbl">
          <span>Version de Note</span>
          <span class="status" role="status" aria-live="polite">
            <small class:bad={updater.manual?.kind === "error"} data-testid="update-manual-state">{manualText(updater.manual) ?? "Recherche manuelle d'une version plus récente."}</small>
            {#if updater.manual?.kind === "error"}<small class="detail" data-testid="update-manual-detail">{updater.manual.message}</small>{/if}
          </span>
        </div>
        <button type="button" class="u btn" disabled={updater.manual?.kind === "checking" || updater.busy} onclick={() => updater.checkNow()} data-testid="update-check-now">Rechercher maintenant</button>
      </div>
    </section>

    {#if app.ws}
      <section>
        <h3>Espace de travail</h3>
        <label class="row">
          <div class="lbl"><span>Nom</span></div>
          <input class="text" bind:value={wsName} onchange={() => app.renameWorkspace(wsName)} onkeydown={(e) => e.key === "Enter" && app.renameWorkspace(wsName)} />
        </label>
        <div class="row">
          <div class="lbl"><span>Dossier</span><small class="path" title={app.ws.root}>{displayPath(app.ws.root, app.home)}</small></div>
          <button type="button" class="u btn" onclick={() => ((app.settingsOpen = false), (app.pickerOpen = true))}>Changer d'espace…</button>
        </div>
      </section>
    {/if}

    <section>
      <h3>Raccourcis</h3>
      <dl class="keys">
        <dt>Ctrl K</dt><dd>Rechercher</dd>
        <dt>Ctrl N</dt><dd>Nouvelle note</dd>
        <dt>Ctrl Tab</dt><dd>Onglet suivant</dd>
        <dt>Ctrl W</dt><dd>Fermer l'onglet</dd>
        <dt>Ctrl B / I</dt><dd>Gras / italique</dd>
        <dt>Ctrl clic</dt><dd>Ouvrir un lien dans un onglet</dd>
        {#if ai.enabled}<dt>Ctrl J</dt><dd>Assistant</dd>{/if}
      </dl>
    </section>
  </div>
</div>

<style>
  .scrim {
    position: fixed;
    inset: 0;
    z-index: 70;
    background: rgba(15, 17, 19, 0.32);
    display: grid;
    place-items: center;
    padding: 16px;
  }
  .dlg {
    width: min(560px, 100%);
    max-height: calc(100vh - 32px);
    overflow: auto;
    background: var(--surface);
    border-radius: 14px;
    box-shadow: var(--shadow-pop);
    padding: 8px 24px 20px;
  }
  header {
    display: flex;
    align-items: center;
    padding: 12px 0 4px;
  }
  h2 {
    margin: 0;
    font-size: 22px;
    letter-spacing: -0.015em;
  }
  .x {
    margin-left: auto;
    width: 36px;
    height: 36px;
    border-radius: 8px;
    display: grid;
    place-content: center;
  }
  .x:hover {
    background: var(--hover);
  }
  section {
    padding: 14px 0 6px;
    border-top: 1px solid var(--border);
    margin-top: 10px;
  }
  h3 {
    margin: 0 0 6px;
    font-size: 12px;
    font-weight: 600;
    color: var(--muted);
  }
  .row {
    display: flex;
    align-items: center;
    gap: 16px;
    min-height: 52px;
  }
  .lbl {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .lbl span {
    font-weight: 500;
  }
  .lbl small {
    font-size: 12px;
    color: var(--muted);
  }
  .path {
    word-break: break-all;
  }
  .lbl small.bad {
    color: var(--danger);
  }
  .lbl .status {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .lbl small:focus {
    outline: none;
  }
  .lbl small.detail {
    line-height: 1.35;
  }
  .btns {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 6px;
  }
  .note {
    margin: 0 0 6px;
    font-size: 12px;
    line-height: 1.4;
    color: var(--text-2);
  }
  .note:empty {
    margin: 0;
  }
  .note.bad {
    color: var(--danger);
  }
  .btn.danger {
    background: var(--danger-soft);
    color: var(--danger);
  }
  .seg {
    display: flex;
    padding: 3px;
    border-radius: 9px;
    background: var(--surface-2);
    font-size: 13px;
  }
  .seg button {
    min-height: 28px;
    padding: 0 12px;
    border-radius: 7px;
    color: var(--muted);
    display: flex;
    align-items: center;
  }
  .seg button[aria-pressed="true"] {
    background: var(--surface);
    color: var(--text);
    font-weight: 600;
    box-shadow: var(--shadow-tab);
  }
  .switch {
    appearance: none;
    width: 38px;
    height: 22px;
    border-radius: 999px;
    background: var(--tile-hover);
    position: relative;
    cursor: pointer;
    transition: background 0.15s;
    margin: 0;
  }
  .switch::after {
    content: "";
    position: absolute;
    top: 3px;
    left: 3px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: #fff;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
    transition: transform 0.15s;
  }
  .switch:checked {
    background: var(--accent);
  }
  .switch:checked::after {
    transform: translateX(16px);
  }
  select,
  .text {
    font: inherit;
    min-height: 36px;
    padding: 0 10px;
    border-radius: 9px;
    border: none;
    background: var(--surface-2);
    color: var(--text);
    min-width: 200px;
  }
  .text:focus,
  select:focus {
    outline: 2px solid var(--accent);
  }
  .btn {
    min-height: 36px;
    padding: 0 14px;
    border-radius: 9px;
    background: var(--surface-2);
    font-weight: 600;
    white-space: nowrap;
  }
  .btn:hover:not(:disabled) {
    background: var(--tile-hover);
  }
  .btn:disabled {
    opacity: 0.6;
    cursor: default;
  }
  .keys {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 6px 16px;
    margin: 4px 0 0;
    font-size: 13px;
  }
  .keys dt {
    font-family: var(--mono);
    font-size: 12px;
    color: var(--text-2);
    background: var(--surface-2);
    padding: 2px 8px;
    border-radius: 6px;
  }
  .keys dd {
    margin: 0;
    color: var(--body);
    align-self: center;
  }
</style>
