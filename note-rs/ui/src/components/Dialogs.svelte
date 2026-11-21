<script lang="ts">
  // Confirmation et saisie (promesses de app.confirm / app.prompt) + notifications.
  import { app } from "../lib/app.svelte";
  import { jobLabel, jobPercent } from "../lib/importJobs";
  import Svg from "./Svg.svelte";

  let value = $state("");
  let input = $state<HTMLInputElement | null>(null);

  let cancelBtn = $state<HTMLButtonElement | null>(null);
  let okBtn = $state<HTMLButtonElement | null>(null);

  // Focus explicite (l'éditeur peut l'avoir gardé si la confirmation arrive par
  // un raccourci) : « Annuler » pour une action dangereuse, sinon l'action.
  $effect(() => {
    const c = app.confirmReq;
    if (!c) return;
    const target = c.danger ? cancelBtn : okBtn;
    setTimeout(() => target?.focus(), 0);
  });

  $effect(() => {
    const p = app.promptReq;
    if (p) {
      value = p.value;
      // Présélection partielle (nom d'un fichier sans son extension), sinon tout.
      setTimeout(() => {
        if (!input) return;
        input.focus();
        if (p.selectEnd !== undefined) input.setSelectionRange(0, p.selectEnd);
        else input.select();
      }, 0);
    }
  });

  function key(e: KeyboardEvent) {
    if (e.key === "Escape") {
      if (app.promptReq) app.promptReq.resolve(null);
      else if (app.confirmReq) app.confirmReq.resolve(false);
    }
  }
</script>

<svelte:window onkeydown={key} />

{#if app.confirmReq}
  {@const c = app.confirmReq}
  <div class="scrim fadein" role="presentation" onmousedown={(e) => e.target === e.currentTarget && c.resolve(false)}>
    <div class="dlg" role="alertdialog" aria-modal="true" aria-labelledby="cf-title" data-testid="confirm-dialog">
      <h2 id="cf-title">{c.title}</h2>
      <p>{c.message}</p>
      {#if c.details?.length}
        <ul>
          {#each c.details as d}<li>{d}</li>{/each}
        </ul>
      {/if}
      <div class="actions">
        <!-- Action dangereuse : le focus (Entrée) va sur « Annuler ». -->
        <button type="button" class="u btn" bind:this={cancelBtn} onclick={() => c.resolve(false)} data-testid="confirm-cancel">Annuler</button>
        <button type="button" class="u btn primary" bind:this={okBtn} class:danger={c.danger} onclick={() => c.resolve(true)}>{c.confirmLabel}</button>
      </div>
    </div>
  </div>
{/if}

{#if app.promptReq}
  {@const p = app.promptReq}
  <div class="scrim fadein" role="presentation" onmousedown={(e) => e.target === e.currentTarget && p.resolve(null)}>
    <div role="dialog" aria-modal="true" aria-labelledby="pr-title" class="wrap" data-testid="prompt-dialog">
    <form class="dlg" onsubmit={(e) => (e.preventDefault(), p.resolve(value))}>
      <h2 id="pr-title">{p.title}</h2>
      <label class="field">
        <span>{p.label}</span>
        <input bind:this={input} bind:value />
      </label>
      <div class="actions">
        <button type="button" class="u btn" onclick={() => p.resolve(null)}>Annuler</button>
        <button type="submit" class="u btn primary" disabled={!value.trim()}>{p.confirmLabel}</button>
      </div>
    </form>
    </div>
  </div>
{/if}

<div class="toasts" aria-live="polite">
  <!-- Imports en cours : un toast par dépôt, retiré à la fin (le récapitulatif suit). -->
  {#each app.imports as j (j.dropId)}
    {@const pct = jobPercent(j)}
    <div class="toast fadein progress" role="group" aria-live="off" aria-label="Import en cours" data-testid="import-progress" data-drop-id={j.dropId}>
      <div class="pbody">
        <span class="pfile" title={j.file ?? undefined}>{jobLabel(j)}</span>
        <div
          class="bar"
          class:indeterminate={pct === null}
          role="progressbar"
          aria-label="Progression de l'import"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct ?? undefined}
          aria-valuetext={pct === null ? `en cours${j.file ? ` — ${j.file}` : ""}` : `${pct} %${j.file ? ` — ${j.file}` : ""}`}
        >
          <i style:width={pct === null ? undefined : `${pct}%`}></i>
        </div>
      </div>
      <button
        type="button"
        class="u btn sm"
        class:inactive={j.cancelling}
        aria-disabled={j.cancelling ? "true" : undefined}
        aria-label={j.file ? `Annuler l'import de « ${j.file} »` : j.count > 1 ? `Annuler l'import de ${j.count} éléments` : "Annuler l'import"}
        onclick={() => !j.cancelling && void app.cancelImport(j.dropId)}
        data-testid="import-cancel">Annuler</button>
    </div>
  {/each}
  {#each app.toasts as t (t.id)}
    <div class="toast fadein {t.kind}" role="status">
      {#if t.kind !== "info"}<Svg name="warn" size={15} color={t.kind === "error" ? "var(--danger)" : "var(--comment-line)"} />{/if}
      <span>{t.text}</span>
      <button type="button" class="u x" aria-label="Fermer la notification" onclick={() => app.dismiss(t.id)}><Svg name="close" size={9} color="var(--muted)" /></button>
    </div>
  {/each}
</div>

<style>
  .scrim {
    position: fixed;
    inset: 0;
    z-index: 80;
    background: rgba(15, 17, 19, 0.32);
    display: grid;
    place-items: center;
    padding: 16px;
  }
  .wrap {
    width: min(440px, 100%);
  }
  .dlg {
    width: min(440px, 100%);
    background: var(--surface);
    border-radius: 14px;
    box-shadow: var(--shadow-pop);
    padding: 22px 22px 18px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  h2 {
    margin: 0;
    font-size: 18px;
    font-weight: 700;
    letter-spacing: -0.01em;
  }
  p {
    margin: 0;
    color: var(--body);
    line-height: 1.5;
  }
  ul {
    margin: 0;
    padding: 10px 14px 10px 30px;
    border-radius: 10px;
    background: var(--soft);
    color: var(--text-2);
    font-size: 13px;
    line-height: 1.6;
    overflow-wrap: anywhere;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 12px;
    font-weight: 600;
    color: var(--muted);
  }
  .field input {
    all: unset;
    min-height: 40px;
    padding: 0 12px;
    border-radius: 10px;
    background: var(--surface-2);
    color: var(--text);
    font-size: 14px;
    font-weight: 400;
  }
  .field input:focus {
    box-shadow: 0 0 0 2px var(--accent);
  }
  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 6px;
  }
  .btn {
    min-height: 38px;
    padding: 0 16px;
    border-radius: 10px;
    background: var(--surface-2);
    font-weight: 600;
    display: inline-flex;
    align-items: center;
  }
  .btn:hover {
    background: var(--tile-hover);
  }
  .btn.primary {
    background: var(--primary);
    color: var(--primary-text);
  }
  .btn.primary.danger {
    background: var(--danger);
    color: #fff;
  }
  .btn:disabled,
  .btn.inactive {
    opacity: 0.45;
    cursor: default;
  }
  .toasts {
    position: fixed;
    right: 16px;
    bottom: 16px;
    z-index: 90;
    display: flex;
    flex-direction: column;
    gap: 8px;
    max-width: min(420px, calc(100vw - 32px));
  }
  .toast {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 12px 10px 12px 14px;
    border-radius: 12px;
    background: var(--surface);
    box-shadow: var(--shadow-pop);
    font-size: 13px;
    line-height: 1.45;
  }
  .toast span {
    flex: 1;
  }
  .toast.progress {
    align-items: center;
    padding: 10px 10px 10px 14px;
  }
  .pbody {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 7px;
  }
  .pfile {
    flex: none;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .bar {
    position: relative;
    height: 4px;
    border-radius: 2px;
    background: var(--surface-2);
    overflow: hidden;
  }
  .bar i {
    position: absolute;
    inset: 0 auto 0 0;
    border-radius: 2px;
    background: var(--accent);
    transition: width 0.12s linear;
  }
  .bar.indeterminate i {
    width: 35%;
    animation: import-slide 1.1s ease-in-out infinite;
  }
  @keyframes import-slide {
    from {
      transform: translateX(-100%);
    }
    to {
      transform: translateX(290%);
    }
  }
  .btn.sm {
    min-height: 30px;
    padding: 0 12px;
    font-size: 13px;
  }
  .x {
    width: 22px;
    height: 22px;
    border-radius: 6px;
    display: grid;
    place-content: center;
  }
  .x:hover {
    background: var(--hover);
  }
</style>
