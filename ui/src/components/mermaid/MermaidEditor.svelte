<script lang="ts">
  // Fenêtre ✎ d'un diagramme Mermaid : code à gauche, aperçu en direct à droite.
  // Chaque modification (après une pause de 250 ms) est rendue et réécrit le
  // bloc dans le document (`onChange`).
  import { onMount } from "svelte";
  import { swallowLinkClick, trapTab } from "../../lib/markdown/mermaid/dom";
  import { renderMermaid, watchTheme } from "../../lib/markdown/mermaid/render";
  import { MERMAID_TEMPLATES } from "../../lib/markdown/mermaid/templates";
  import ExportMenu from "./ExportMenu.svelte";

  interface Props {
    code: string;
    readOnly?: boolean;
    /** Réécrit le bloc ; `false` : bloc introuvable, modification non enregistrée. */
    onChange: (code: string) => boolean;
    onClose: () => void;
  }
  let { code: initial, readOnly = false, onChange, onClose }: Props = $props();

  // svelte-ignore state_referenced_locally
  let code = $state(initial);
  let svg = $state<string | null>(null);
  let error = $state("");
  let status = $state("");
  let lost = $state(false);
  let area: HTMLTextAreaElement | undefined = $state();
  let win: HTMLElement | undefined = $state();
  let menuOpen = $state(false);
  let first = true;
  // svelte-ignore state_referenced_locally
  let sent = initial;
  let token = 0;
  let statusTimer: ReturnType<typeof setTimeout> | undefined;

  async function render(c: string) {
    const t = ++token;
    const r = await renderMermaid(c);
    if (t !== token) return;
    if (r.ok) {
      svg = r.svg;
      error = "";
    } else {
      svg = null;
      error = r.error;
    }
  }

  function push(c: string) {
    if (readOnly || lost || c === sent) return;
    if (onChange(c)) sent = c;
    else lost = true;
  }

  // Rendu (et écriture) après une pause de 250 ms ; tout de suite à l'ouverture.
  $effect(() => {
    const c = code;
    if (first) {
      first = false;
      void render(c);
      return;
    }
    const t = setTimeout(() => {
      void render(c);
      push(c);
    }, 250);
    return () => clearTimeout(t);
  });

  onMount(() => {
    area?.focus();
    return watchTheme(() => void render(code));
  });

  /** Frappes pas encore écrites dans le document : écrites maintenant (fermeture, éditeur détruit). */
  export function flush() {
    push(code);
  }

  function close() {
    flush(); // dernière frappe, sans attendre la pause
    onClose();
  }

  function flash(msg: string) {
    status = msg;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => (status = ""), 2200);
  }

  // Phase de capture + stopImmediatePropagation : Échap ne ferme pas en même
  // temps les menus de l'app (ContextMenu, EmojiPicker, WorkspaceMenu).
  function key(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (menuOpen) menuOpen = false;
      else close();
    } else trapTab(e, win);
  }

  /** Tab dans le code : deux espaces (pas de sortie du champ). */
  function areaKey(e: KeyboardEvent) {
    if (e.key !== "Tab" || e.shiftKey || e.ctrlKey || e.altKey || readOnly || !area) return;
    e.preventDefault();
    const { selectionStart: s, selectionEnd: en } = area;
    area.setRangeText("  ", s, en, "end");
    code = area.value;
  }

  function useTemplate(e: Event) {
    const sel = e.currentTarget as HTMLSelectElement;
    const t = MERMAID_TEMPLATES.find((x) => x.id === sel.value);
    sel.value = "";
    if (t) code = t.code;
    area?.focus();
  }
</script>

<svelte:window onkeydowncapture={key} />

<div class="scrim" role="presentation" onmousedown={(e) => e.target === e.currentTarget && close()}>
  <div class="win" bind:this={win} role="dialog" aria-modal="true" aria-labelledby="mmd-ed-title" data-testid="mermaid-editor">
    <header>
      <h2 id="mmd-ed-title">Diagramme Mermaid</h2>
      {#if !readOnly}
        <select class="tpl" aria-label="Partir d'un modèle" onchange={useTemplate}>
          <option value="">Modèle…</option>
          {#each MERMAID_TEMPLATES as t (t.id)}
            <option value={t.id}>{t.name}</option>
          {/each}
        </select>
      {/if}
      <ExportMenu {svg} onStatus={flash} bind:open={menuOpen} />
      <button type="button" class="u btn primary" onclick={close}>Fermer</button>
    </header>
    {#if lost}
      <p class="warn" role="alert">Le bloc n'est plus dans la page (supprimé ou modifié ailleurs) : les modifications ne sont plus enregistrées.</p>
    {:else if readOnly}
      <p class="warn">Lecture seule : le diagramme ne peut pas être modifié.</p>
    {/if}
    <div class="panes">
      <textarea
        bind:this={area}
        bind:value={code}
        onkeydown={areaKey}
        readonly={readOnly}
        spellcheck="false"
        aria-label="Code Mermaid"
        placeholder={"flowchart TD\n    A --> B"}
      ></textarea>
      <div class="preview" aria-live="polite" onclickcapture={swallowLinkClick} onauxclickcapture={swallowLinkClick}>
        {#if error}
          <div class={code.trim() ? "err" : "empty"}>
            {#if code.trim()}<strong>Erreur de syntaxe Mermaid</strong><pre>{error}</pre>{:else}Écrivez le code à gauche, ou partez d'un modèle.{/if}
          </div>
        {:else if svg}
          <div class="svg">{@html svg}</div>
        {/if}
      </div>
    </div>
    <div class="status" role="status">{status}</div>
  </div>
</div>

<style>
  .scrim {
    position: fixed;
    inset: 0;
    z-index: 85;
    background: rgba(15, 17, 19, 0.32);
    display: grid;
    place-items: center;
    padding: 24px;
  }
  .win {
    width: min(1200px, 100%);
    height: min(760px, 100%);
    background: var(--surface);
    border-radius: 14px;
    box-shadow: var(--shadow-pop);
    padding: 16px 18px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-height: 0;
  }
  header {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  h2 {
    margin: 0 auto 0 0;
    font-size: 16px;
    font-weight: 700;
  }
  .tpl {
    min-height: 32px;
    padding: 0 8px;
    border-radius: 8px;
    border: none;
    background: var(--surface-2);
    color: var(--text);
    font: inherit;
    font-size: 13px;
  }
  .btn {
    min-height: 32px;
    padding: 0 14px;
    border-radius: 8px;
    background: var(--surface-2);
    font-weight: 600;
    font-size: 13px;
    display: inline-flex;
    align-items: center;
  }
  .btn.primary {
    background: var(--primary);
    color: var(--primary-text);
  }
  .warn {
    margin: 0;
    padding: 8px 12px;
    border-radius: 8px;
    background: var(--danger-soft);
    color: var(--text-2);
    font-size: 13px;
  }
  .panes {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.3fr);
    gap: 12px;
  }
  textarea {
    resize: none;
    border: none;
    outline: none;
    border-radius: 10px;
    padding: 12px 14px;
    background: var(--soft);
    color: var(--text);
    font-family: var(--mono);
    font-size: 13.5px;
    line-height: 1.55;
    tab-size: 2;
    white-space: pre;
    overflow: auto;
  }
  textarea:focus {
    box-shadow: 0 0 0 2px var(--accent);
  }
  .preview {
    border-radius: 10px;
    border: 1px solid var(--border);
    overflow: auto;
    padding: 16px;
    display: flex;
  }
  .svg {
    margin: auto;
    max-width: 100%;
  }
  .svg :global(svg) {
    max-width: 100%;
    height: auto;
  }
  .err,
  .empty {
    margin: auto;
    max-width: 100%;
    color: var(--muted);
    font-size: 13px;
  }
  .err {
    align-self: flex-start;
    margin: 0;
    width: 100%;
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--danger);
    background: var(--danger-soft);
    color: var(--text-2);
  }
  .err strong {
    color: var(--danger);
  }
  .err pre {
    margin: 6px 0 0;
    font-family: var(--mono);
    font-size: 12px;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .status {
    min-height: 16px;
    font-size: 12px;
    color: var(--muted);
  }
</style>
