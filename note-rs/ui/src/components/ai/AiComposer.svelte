<script lang="ts">
  // Pied du panneau Assistant : champ de question, Envoyer qui devient Stop
  // pendant une réponse (décision Q8 ; Échap fait de même, géré par le
  // panneau), segment « Peut lire : Cette note / Tout l'espace » (Q4).
  import type { AiScope } from "$bindings";

  let {
    value = $bindable(""),
    busy,
    disabled = false,
    scope,
    onSend,
    onStop,
    onScope,
    input = $bindable(null),
  }: {
    value?: string;
    /** Une réponse arrive : le bouton devient Stop. */
    busy: boolean;
    /** Envoi impossible (CLI absent, assistant désactivé). */
    disabled?: boolean;
    scope: AiScope;
    onSend: (text: string) => void;
    onStop: () => void;
    onScope: (s: AiScope) => void;
    input?: HTMLTextAreaElement | null;
  } = $props();

  const ready = $derived(!disabled && value.trim().length > 0);

  function send() {
    if (busy) return onStop();
    if (!ready) return;
    onSend(value);
  }

  function key(e: KeyboardEvent) {
    // Entrée envoie, Maj+Entrée va à la ligne ; rien pendant une composition (IME).
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!busy) send();
    }
  }

  // Hauteur ajustée au contenu (1 à 6 lignes).
  $effect(() => {
    void value;
    const el = input;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
  });
</script>

<div class="foot">
  <div class="ain">
    <textarea
      bind:this={input}
      bind:value
      rows="1"
      onkeydown={key}
      {disabled}
      placeholder={disabled ? "Assistant indisponible…" : "Posez une question sur vos notes…"}
      aria-label="Question à l'assistant"
      data-testid="ai-input"
    ></textarea>
    {#if busy}
      <button type="button" class="u send stop" onclick={onStop} aria-label="Arrêter" title="Arrêter (Échap)" data-testid="ai-stop">
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="2" y="2" width="8" height="8" rx="1.5" fill="currentColor"></rect></svg>
      </button>
    {:else}
      <button type="button" class="u send" class:ready onclick={send} aria-label="Envoyer" title="Envoyer (Entrée)" aria-disabled={!ready} data-testid="ai-send">
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><path d="M7 11.5V3M3.5 6.5L7 3l3.5 3.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"></path></svg>
      </button>
    {/if}
  </div>
  <div class="canread">
    <span id="ai-canread">Peut lire</span>
    <div class="seg" role="group" aria-labelledby="ai-canread" data-testid="ai-scope">
      <button type="button" class="u segb" class:on={scope === "note"} aria-pressed={scope === "note"} onclick={() => onScope("note")}>Cette note</button>
      <button type="button" class="u segb" class:on={scope === "workspace"} aria-pressed={scope === "workspace"} onclick={() => onScope("workspace")}>Tout l'espace</button>
    </div>
  </div>
</div>

<style>
  .foot {
    padding: 10px 12px 12px;
    border-top: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .ain {
    display: flex;
    align-items: flex-end;
    gap: 6px;
    min-height: 44px;
    padding: 6px 6px 6px 14px;
    border-radius: 12px;
    background: var(--hover);
    transition:
      box-shadow 0.2s,
      background 0.2s;
  }
  .ain:focus-within {
    background: var(--surface);
    box-shadow: 0 0 0 1.5px var(--accent);
  }
  textarea {
    all: unset;
    flex: 1;
    min-width: 0;
    align-self: center;
    font-size: 14px;
    line-height: 1.45;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    overflow-y: auto;
    color: var(--text);
  }
  textarea:disabled {
    cursor: default;
  }
  textarea::placeholder {
    color: var(--muted);
  }
  .send {
    flex: 0 0 auto;
    width: 32px;
    height: 32px;
    border-radius: 50%;
    display: grid;
    place-content: center;
    /* Inactif : gris neutre (--accent-line paraissait actif en sombre). */
    color: var(--muted);
    background: var(--hover);
    cursor: default;
    transition:
      background 0.15s,
      transform 0.1s;
  }
  .send.ready,
  .send.stop {
    background: var(--accent);
    color: var(--primary-text);
    cursor: pointer;
  }
  .send.ready:active,
  .send.stop:active {
    transform: scale(0.9);
  }
  .canread {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    color: var(--muted);
    padding: 0 2px;
  }
  .seg {
    display: flex;
    padding: 2px;
    border-radius: 8px;
    background: var(--hover);
  }
  .segb {
    min-height: 24px;
    padding: 0 8px;
    border-radius: 6px;
    font-size: 12px;
    color: var(--muted);
    display: flex;
    align-items: center;
    transition:
      background 0.15s,
      color 0.15s;
  }
  .segb.on {
    background: var(--surface);
    color: var(--text);
    font-weight: 600;
    box-shadow: var(--shadow-tab);
  }
</style>
