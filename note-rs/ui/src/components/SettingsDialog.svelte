<script lang="ts">
  // Réglages : thème, correcteur orthographique, barre latérale, espace de travail.
  import { app, type Motion } from "../lib/app.svelte";
  import type { Theme } from "../lib/api";
  import { displayPath } from "../lib/search";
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
  .btn:hover {
    background: var(--tile-hover);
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
