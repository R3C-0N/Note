<script lang="ts">
  // Bandeau « Nouvelle version de Note » : version, notes de version (texte
  // brut de la release, jamais interprété comme du HTML), « Installer et
  // redémarrer » / « Plus tard », progression du téléchargement, erreur.
  import { percent, updater } from "../lib/updater.svelte";
  import Svg from "./Svg.svelte";

  const pct = $derived(percent(updater.downloaded, updater.total));

  /** Taille lisible (Mo, une décimale). */
  const mb = (n: number) => `${(n / 1_048_576).toLocaleString("fr-FR", { minimumFractionDigits: 1, maximumFractionDigits: 1 })} Mo`;
</script>

{#if updater.bannerOpen && updater.info}
  {@const info = updater.info}
  <div class="upd fadein" role="region" aria-label="Mise à jour de Note" data-testid="update-banner" data-phase={updater.phase}>
    <header>
      <h2>Nouvelle version de Note : {info.version}</h2>
      {#if !updater.busy}
        <button type="button" class="u x" aria-label="Plus tard" onclick={() => updater.later()}><Svg name="close" size={9} color="var(--muted)" /></button>
      {/if}
    </header>
    <p class="cur">Version installée : {info.currentVersion}</p>

    {#if info.notes}
      <div class="notes" tabindex="-1" data-testid="update-notes">{info.notes}</div>
    {/if}

    {#if updater.phase === "downloading" || updater.phase === "installing"}
      <div class="prog" role="status" aria-live="polite">
        <div
          class="bar"
          role="progressbar"
          aria-label="Téléchargement de la mise à jour"
          aria-valuemin="0"
          aria-valuemax="100"
          aria-valuenow={updater.phase === "installing" ? 100 : (pct ?? undefined)}
          data-testid="update-progress"
        >
          <span class:indeterminate={updater.phase === "downloading" && pct === null} style:width={updater.phase === "installing" ? "100%" : pct === null ? undefined : `${pct}%`}></span>
        </div>
        <small data-testid="update-progress-text">
          {#if updater.phase === "installing"}
            Installation… Note va se fermer puis redémarrer.
          {:else if pct !== null && updater.total}
            Téléchargement… {pct} % ({mb(updater.downloaded)} sur {mb(updater.total)})
          {:else}
            Téléchargement… {mb(updater.downloaded)}
          {/if}
        </small>
        <small class="ro" data-testid="update-readonly">Les notes sont en lecture seule jusqu'au redémarrage.</small>
      </div>
    {:else}
      {#if updater.phase === "error"}
        <div class="err" role="alert" data-testid="update-error">
          <span>{updater.error}</span>
          {#if updater.errorDetail}<small>{updater.errorDetail}</small>{/if}
        </div>
      {/if}
      <div class="actions">
        <button type="button" class="u btn" onclick={() => updater.later()} data-testid="update-later">Plus tard</button>
        <button type="button" class="u btn primary" onclick={() => updater.install()} data-testid="update-install">
          {updater.phase === "error" ? "Réessayer" : "Installer et redémarrer"}
        </button>
      </div>
    {/if}
  </div>
{/if}

<style>
  .upd {
    position: fixed;
    top: 52px;
    right: 16px;
    z-index: 85;
    width: min(400px, calc(100vw - 32px));
    padding: 14px 16px 14px;
    border-radius: 12px;
    background: var(--surface);
    box-shadow: var(--shadow-pop);
    font-size: 13px;
    line-height: 1.45;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  header {
    display: flex;
    align-items: flex-start;
    gap: 8px;
  }
  h2 {
    flex: 1;
    margin: 0;
    font-size: 15px;
    font-weight: 600;
    letter-spacing: -0.01em;
  }
  .x {
    width: 24px;
    height: 24px;
    border-radius: 6px;
    display: grid;
    place-content: center;
    margin: -2px -4px 0 0;
  }
  .x:hover {
    background: var(--hover);
  }
  .cur {
    margin: -4px 0 0;
    color: var(--muted);
    font-size: 12px;
  }
  .notes {
    max-height: 168px;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    padding: 8px 10px;
    border-radius: 8px;
    background: var(--surface-2);
    color: var(--body);
    font-size: 12.5px;
  }
  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 2px;
  }
  .btn {
    min-height: 32px;
    padding: 0 12px;
    border-radius: 8px;
    background: var(--surface-2);
    font-weight: 600;
  }
  .btn:hover {
    background: var(--tile-hover);
  }
  .btn.primary {
    background: var(--accent);
    color: #fff;
  }
  .btn.primary:hover {
    background: var(--accent-hover);
  }
  .prog {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .prog small {
    color: var(--muted);
    font-size: 12px;
  }
  .prog small.ro {
    color: var(--text-2);
    font-weight: 500;
  }
  .bar {
    height: 6px;
    border-radius: 999px;
    background: var(--surface-2);
    overflow: hidden;
  }
  .bar span {
    display: block;
    height: 100%;
    width: 0;
    background: var(--accent);
    border-radius: inherit;
    transition: width 0.15s;
  }
  .bar span.indeterminate {
    width: 30%;
    animation: slide 1.2s ease-in-out infinite;
  }
  @keyframes slide {
    from {
      transform: translateX(-100%);
    }
    to {
      transform: translateX(340%);
    }
  }
  .err {
    display: flex;
    flex-direction: column;
    gap: 2px;
    color: var(--danger);
  }
  .err small {
    color: var(--muted);
    font-size: 11.5px;
    overflow-wrap: anywhere;
  }
</style>
