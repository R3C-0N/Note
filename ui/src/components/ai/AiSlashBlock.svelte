<script lang="ts">
  // Bloc d'aperçu du menu « / », de « Écrire avec l'IA » (fin de note) et de
  // « Faire un graphique » (lots 10, 10b) : monté dans un widget CodeMirror
  // (lib/markdown/aiSlash.ts). Rien n'est écrit dans la note avant « Garder ».
  // Orbe 22 px + état, consigne libre (écrire), réponse en flux sur fond
  // --ai-gen-bg-1/-2, puis Garder / Réessayer / Abandonner ; Stop pendant le
  // flux ; Échap = Abandonner. Réponse annoncée à la fin (aria-live).
  import AiOrb from "./AiOrb.svelte";
  import { type SlashBlockModel, type SlashBlockView, svgSummary } from "../../lib/markdown/aiSlash";

  let { model }: { model: SlashBlockModel } = $props();

  // Le modèle ne change pas pendant la vie du bloc (un modèle par widget).
  // svelte-ignore state_referenced_locally
  let v = $state<SlashBlockView>(model.get());
  $effect(() => model.subscribe((x) => (v = x)));

  // svelte-ignore state_referenced_locally
  let draft = $state(model.get().draft);
  let root = $state<HTMLDivElement | null>(null);
  let input = $state<HTMLInputElement | null>(null);
  let keepBtn = $state<HTMLButtonElement | null>(null);
  let stopBtn = $state<HTMLButtonElement | null>(null);

  const busy = $derived(v.status === "pending" || v.status === "streaming");
  const statusText = $derived(
    v.status === "prompt"
      ? ""
      : v.status === "done"
        ? v.saving
          ? "Enregistrement…"
          : v.canKeep
          ? "Suggestion prête"
          : (v.keepHint ?? "")
        : v.status === "error"
          ? "Erreur"
          : v.status === "streaming" || v.phase === "write"
            ? "Rédaction…"
            : v.phase === "search"
              ? "Lecture…"
              : "Réflexion…",
  );

  /** Le focus est dans le bloc (ou nulle part) : on peut le déplacer sans gêner la frappe ailleurs. */
  function focusFree(): boolean {
    const a = document.activeElement;
    return !a || a === document.body || !!root?.contains(a);
  }

  // Focus : pris à l'ouverture (geste explicite : entrée du menu, orbe) ;
  // ensuite il suit l'état (consigne, Stop, Garder) seulement s'il est resté
  // dans le bloc : une frappe ailleurs dans la note n'est jamais interrompue.
  let first = true;
  $effect(() => {
    const st = v.status;
    const force = first;
    first = false;
    queueMicrotask(() => {
      if (!root?.isConnected || (!force && !focusFree())) return;
      if (st === "prompt") input?.focus();
      else if (st === "done") (keepBtn && !keepBtn.disabled ? keepBtn : root).focus();
      else (stopBtn ?? root).focus();
    });
  });

  function submit(e: SubmitEvent) {
    e.preventDefault();
    model.submit(draft);
  }

  function onKey(e: KeyboardEvent) {
    if (e.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      model.discard();
    }
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
  class="blk"
  class:busy
  class:err={v.status === "error"}
  role="group"
  aria-label="Assistant IA : {v.label}"
  tabindex="-1"
  bind:this={root}
  onkeydown={onKey}
  data-testid="ai-slash-block"
  data-status={v.status}
>
  <div class="head">
    <span class="orb"><AiOrb state={v.phase} size={22} /></span>
    <span class="lab">{v.label}</span>
    <span class="st" role="status" aria-live="polite" data-testid="ai-slash-status">{statusText}</span>
  </div>

  {#if v.status === "prompt"}
    <form class="ask" onsubmit={submit}>
      <input
        type="text"
        bind:this={input}
        bind:value={draft}
        oninput={() => model.setDraft(draft)}
        placeholder="Que voulez-vous écrire ?"
        aria-label="Consigne pour l'assistant"
        maxlength="2000"
        data-testid="ai-slash-input"
      />
      <button type="submit" class="b on" disabled={!draft.trim()} data-testid="ai-slash-submit">Écrire</button>
      <button type="button" class="b" onclick={() => model.discard()} title="Annuler (Échap)" data-testid="ai-slash-cancel">Annuler</button>
    </form>
  {:else}
    {#if v.chart?.form === "svg"}
      <!-- Image SVG pas encore assainie (Rust, au Garder) : jamais rendue, résumé et code en texte. -->
      <div class="out" data-testid="ai-slash-out">
        <span class="svgsum" data-testid="ai-slash-svg">{svgSummary(v.chart.elements)}</span>
        <details class="code"><summary>Voir le code</summary><pre>{v.chart.svg}</pre></details>
      </div>
    {:else if v.text}
      <div class="out" class:gen={busy} aria-busy={busy} data-testid="ai-slash-out">{v.text}{#if busy}<span class="caret" aria-hidden="true"></span>{/if}</div>
    {/if}
    {#if v.error}
      <p class="msg" role="alert" data-testid="ai-slash-error">{v.error}</p>
    {:else if v.saveError}
      <p class="msg" role="alert" data-testid="ai-slash-save-error">{v.saveError}</p>
    {:else if v.status === "done" && !v.canKeep && v.keepHint}
      <p class="msg" data-testid="ai-slash-hint">{v.keepHint}</p>
    {:else if v.status === "done" && v.keepNote}
      <p class="msg note" data-testid="ai-slash-note">{v.keepNote}</p>
    {/if}
    <div class="bar">
      {#if busy}
        <button type="button" class="b" bind:this={stopBtn} onclick={() => model.stop()} title="Arrêter (la réponse reçue reste proposée)" data-testid="ai-slash-stop"
          ><span class="stop" aria-hidden="true"></span>Stop</button
        >
        <button type="button" class="b" onclick={() => model.discard()} title="Annuler (Échap)" data-testid="ai-slash-cancel">Annuler</button>
      {:else}
        <button
          type="button"
          class="b on"
          bind:this={keepBtn}
          disabled={!v.canKeep}
          title={v.keepHint ?? "Insérer dans la note"}
          onclick={() => model.keep()}
          data-testid="ai-slash-keep">{v.saveError ? "Réessayer l'enregistrement" : "Garder"}</button
        >
        <button type="button" class="b" onclick={() => model.retry()} data-testid="ai-slash-retry">Réessayer</button>
        <button type="button" class="b" onclick={() => model.discard()} title="Abandonner (Échap)" data-testid="ai-slash-discard">Abandonner</button>
      {/if}
    </div>
  {/if}
</div>

<style>
  .blk {
    margin: 4px 0;
    padding: 10px 12px;
    border-radius: 10px;
    background: linear-gradient(90deg, var(--ai-gen-bg-1, #eef8f8), var(--ai-gen-bg-2, #f3f0ff));
    box-shadow: 0 0 0 1px var(--ai-rim, rgba(15, 124, 128, 0.25));
    font-family: var(--font-ui, system-ui, sans-serif);
    font-size: 13.5px;
    cursor: default;
    outline: none;
  }
  .blk:focus-visible {
    box-shadow: 0 0 0 2px var(--ai-teal, #2ec4c0);
  }
  .blk.err {
    box-shadow: 0 0 0 1px var(--ai-error, #c2413b);
  }
  .head {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 22px;
  }
  .orb {
    display: inline-flex;
    flex: none;
  }
  .lab {
    font-weight: 600;
    color: var(--text, inherit);
  }
  .st {
    margin-left: auto;
    font-size: 12px;
    color: var(--muted, #777);
  }
  .ask {
    display: flex;
    gap: 6px;
    margin-top: 8px;
  }
  .ask input {
    flex: 1;
    min-width: 0;
    min-height: 30px;
    padding: 0 10px;
    border-radius: 8px;
    border: 1px solid var(--border, rgba(0, 0, 0, 0.12));
    background: var(--surface, #fff);
    color: inherit;
    font: inherit;
  }
  /* Texte proposé à la taille de la note (16 px, .pane-stacked .cm-editor). */
  .out {
    margin-top: 8px;
    white-space: pre-wrap;
    font-family: var(--font-text, inherit);
    font-size: 16px;
    color: var(--body, inherit);
    line-height: 1.55;
    max-height: 360px;
    overflow: auto;
  }
  .svgsum {
    font-weight: 600;
  }
  .code summary {
    margin-top: 4px;
    font-size: 12px;
    color: var(--muted, #777);
    cursor: pointer;
  }
  .code pre {
    margin: 4px 0 0;
    white-space: pre-wrap;
    word-break: break-all;
    font: 12px/1.5 var(--font-mono, ui-monospace, monospace);
  }
  .caret {
    display: inline-block;
    width: 2px;
    height: 1em;
    margin-left: 1px;
    vertical-align: text-bottom;
    background: var(--ai-violet, #7c5cff);
  }
  .msg {
    margin: 8px 0 0;
    font-size: 12.5px;
    color: var(--muted, #777);
  }
  .err .msg {
    color: var(--ai-error, #c2413b);
  }
  .bar {
    display: flex;
    gap: 6px;
    margin-top: 10px;
  }
  .b {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 28px;
    padding: 0 10px;
    border-radius: 7px;
    /* Bordure lisible sur le dégradé du bloc (--border y disparaît). */
    border: 1px solid color-mix(in srgb, var(--muted, #777) 55%, transparent);
    background: var(--surface, #fff);
    color: var(--text, inherit);
    font: inherit;
    font-size: 12.5px;
    cursor: pointer;
  }
  .b:hover:not(:disabled) {
    background: var(--hover, rgba(0, 0, 0, 0.06));
  }
  /* Action principale sur l'accent de l'app : texte --primary-text (4,98:1 en clair, 7,64:1 en sombre). */
  .b.on {
    background: var(--accent, #0f7c80);
    border-color: transparent;
    color: var(--primary-text, #fff);
  }
  .b.on:hover:not(:disabled) {
    /* --accent-hover plutôt que brightness(1.08) : celui-ci tombe à 4,38:1 en clair. */
    background: var(--accent-hover, #0a5a5d);
  }
  .b:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .stop {
    width: 8px;
    height: 8px;
    border-radius: 1.5px;
    background: currentColor;
  }
</style>
