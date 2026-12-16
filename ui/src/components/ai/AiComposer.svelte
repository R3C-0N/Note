<script lang="ts">
  // Pied du panneau Assistant : champ de question, Envoyer qui devient Stop
  // pendant une réponse (décision Q8 ; Échap fait de même, géré par le
  // panneau), segment « Peut lire : Cette note / Tout l'espace » (Q4).
  // Pièces jointes (1.5.0) : cartes au-dessus du champ (miniature, nom,
  // « Retirer »), bouton « Joindre », collage d'images ou de fichiers, long
  // texte collé qui devient une pièce. Le dépôt depuis l'Explorateur est reçu
  // par le panneau entier (AiPanel).
  import type { AiScope } from "$bindings";
  import { tick } from "svelte";
  import { analyzePaste, snapshotClipboard } from "../../lib/editorPaste";
  import { cardLabel, fileSource, isLongPaste, pastedImageName, type AiPendingAttachment, type AttachSource } from "../../lib/ai/attachments";

  let {
    value = $bindable(""),
    busy,
    disabled = false,
    scope,
    onSend,
    onStop,
    onScope,
    input = $bindable(null),
    attachments = [],
    notices = [],
    dropping = false,
    onFiles = () => {},
    onPasteFiles,
    onPasteText = () => false,
    onRemove = () => {},
    onDismissNotice = () => {},
    onPick,
    showScope = true,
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
    /** Pièces jointes en attente. */
    attachments?: AiPendingAttachment[];
    /** Refus de pièces (6e pièce, trop lourd, type refusé…), cumulés. */
    notices?: string[];
    /** Un fichier est glissé au-dessus du panneau. */
    dropping?: boolean;
    /** Fichiers choisis dans la page (sélecteur de repli). */
    onFiles?: (files: AttachSource[]) => void;
    /**
     * Fichiers collés, appelé PENDANT l'événement : `files` à transmettre à
     * Rust par chemin si possible (Explorateur), `fallback` lus dans la page
     * sinon (capture d'écran : nom « Image collée n »). Absent : `onFiles(fallback)`.
     */
    onPasteFiles?: (files: File[], fallback: AttachSource[]) => void;
    /** Long texte collé : `true` s'il devient une pièce (sinon collé dans le champ). */
    onPasteText?: (text: string) => boolean;
    onRemove?: (id: string) => void;
    onDismissNotice?: () => void;
    /**
     * « Joindre » par le sélecteur natif (commande Rust). Absent :
     * `<input type="file">` (fichiers lus dans la page).
     */
    onPick?: () => void;
    /** Choix « Peut lire » affiché (absent en mode fichier simple : la note seule). */
    showScope?: boolean;
  } = $props();

  let picker = $state<HTMLInputElement | null>(null);

  const preparing = $derived(attachments.some((a) => !a.ready));
  /** Annonce polie (lecteurs d'écran) : préparation en cours, puis pièces prêtes. */
  const announce = $derived(
    preparing ? "Préparation des pièces jointes…" : attachments.length ? `${attachments.length} pièce${attachments.length > 1 ? "s" : ""} jointe${attachments.length > 1 ? "s" : ""} prête${attachments.length > 1 ? "s" : ""}` : "",
  );
  let list = $state<HTMLElement | null>(null);

  /** « Retirer » : le focus passe au « Retirer » suivant (ou précédent), sinon au champ. */
  async function remove(id: string) {
    const i = attachments.findIndex((a) => a.id === id);
    onRemove(id);
    await tick();
    const buttons = list ? [...list.querySelectorAll<HTMLButtonElement>("button.rm")] : [];
    const next = buttons[Math.min(Math.max(0, i), buttons.length - 1)];
    (next ?? input)?.focus();
  }
  const ready = $derived(!disabled && !preparing && (value.trim().length > 0 || attachments.length > 0));

  function pick() {
    if (disabled) return;
    if (onPick) return onPick();
    picker?.click();
  }

  function picked(e: Event) {
    const el = e.currentTarget as HTMLInputElement;
    const files = Array.from(el.files ?? []);
    // Même fichier choisi deux fois de suite : l'événement doit repartir.
    el.value = "";
    if (files.length) onFiles(files.map(fileSource));
  }

  // Collage : fichiers et images ⇒ pièces jointes ; long texte ⇒ « Texte collé n ».
  // Instantané pris PENDANT l'événement (le presse-papiers n'est plus lisible après).
  // Word / Excel / Outlook ajoutent une capture de la sélection à côté du texte :
  // même règle que l'éditeur (`analyzePaste`, `officeRender`) ⇒ on colle le texte.
  function paste(e: ClipboardEvent) {
    if (disabled) return;
    const snap = snapshotClipboard(e.clipboardData);
    if (!snap) return;
    const office = snap.files.length > 0 && analyzePaste(snap).ignored.some((i) => i.reason === "officeRender");
    const files = office ? [] : snap.files;
    if (files.length > 0) {
      e.preventDefault();
      const taken: { name: string }[] = [...attachments];
      const fallback = files.map((f) => {
        const src = fileSource(f.file);
        if (f.type.startsWith("image/")) {
          src.name = pastedImageName(f.name, f.type, taken);
          taken.push({ name: src.name });
        }
        return src;
      });
      if (onPasteFiles) onPasteFiles(files.map((f) => f.file), fallback);
      else onFiles(fallback);
      return;
    }
    if (!snap.text || !isLongPaste(snap.text)) return;
    // Long texte : une pièce, ou un refus affiché ; jamais collé quand même.
    e.preventDefault();
    onPasteText(snap.text);
  }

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
  {#if attachments.length > 0}
    <ul class="atts" aria-label="Pièces jointes" data-testid="ai-attachments" bind:this={list}>
      {#each attachments as a (a.id)}
        <li class="att" class:busy={!a.ready} aria-label={cardLabel(a)} aria-busy={!a.ready} data-testid="ai-attachment" data-kind={a.kind}>
          <span class="thumb" aria-hidden="true">
            {#if a.thumb}
              <img src={a.thumb} alt="" draggable="false" />
            {:else if a.kind === "text" && a.preview}
              <span class="pre">{a.preview}</span>
            {:else}
              <span class="glyph">{a.kind === "pdf" ? "PDF" : a.kind === "image" ? "▣" : "{ }"}</span>
            {/if}
          </span>
          <span class="nm" title={a.name}>{a.name}</span>
          <span class="mt">{a.meta}</span>
          <button type="button" class="u rm" aria-label="Retirer {a.name}" title="Retirer" onclick={() => void remove(a.id)} data-testid="ai-attachment-remove">
            <svg width="9" height="9" viewBox="0 0 10 10" aria-hidden="true"><path d="M1.5 1.5l7 7M8.5 1.5l-7 7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"></path></svg>
          </button>
        </li>
      {/each}
    </ul>
  {/if}
  <span class="sr" role="status" aria-live="polite" data-testid="ai-attach-status">{announce}</span>
  {#if notices.length}
    <div class="notice" role="alert" data-testid="ai-attach-notice">
      <ul class="nl">
        {#each notices as n, i (i)}<li>{n}</li>{/each}
      </ul>
      <button type="button" class="u nx" aria-label="Masquer le message" onclick={onDismissNotice}>
        <svg width="9" height="9" viewBox="0 0 10 10" aria-hidden="true"><path d="M1.5 1.5l7 7M8.5 1.5l-7 7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"></path></svg>
      </button>
    </div>
  {/if}
  <div class="ain" class:dropping>
    <button type="button" class="u join" onclick={pick} {disabled} aria-label="Joindre" title="Joindre des images, des PDF ou des fichiers texte" data-testid="ai-attach">
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M13.2 7.6 8.1 12.7a3.3 3.3 0 0 1-4.7-4.7l5.4-5.4a2.2 2.2 0 0 1 3.1 3.1l-5.3 5.3a1.1 1.1 0 0 1-1.6-1.6l4.8-4.8" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"></path></svg>
    </button>
    {#if !onPick}
      <input bind:this={picker} type="file" multiple hidden tabindex="-1" aria-hidden="true" onchange={picked} data-testid="ai-attach-input" />
    {/if}
    <textarea
      bind:this={input}
      bind:value
      rows="1"
      onkeydown={key}
      onpaste={paste}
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
  {#if showScope}
  <div class="canread">
    <span id="ai-canread">Peut lire</span>
    <div class="seg" role="group" aria-labelledby="ai-canread" data-testid="ai-scope">
      <button type="button" class="u segb" class:on={scope === "note"} aria-pressed={scope === "note"} onclick={() => onScope("note")}>Cette note</button>
      <button type="button" class="u segb" class:on={scope === "workspace"} aria-pressed={scope === "workspace"} onclick={() => onScope("workspace")}>Tout l'espace</button>
    </div>
  </div>
  {/if}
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
  .ain.dropping {
    background: var(--surface);
    outline: 1.5px dashed var(--accent);
    outline-offset: 2px;
  }
  .ain:focus-within {
    background: var(--surface);
    box-shadow: 0 0 0 1.5px var(--accent);
  }
  .join {
    flex: 0 0 auto;
    width: 32px;
    height: 32px;
    margin-left: -8px;
    border-radius: 50%;
    display: grid;
    place-content: center;
    color: var(--muted);
  }
  .join:hover:not(:disabled) {
    background: var(--tile-hover);
    color: var(--text);
  }
  .atts {
    list-style: none;
    margin: 0;
    padding: 2px 0;
    display: flex;
    gap: 8px;
    overflow-x: auto;
  }
  .att {
    position: relative;
    flex: 0 0 112px;
    display: flex;
    flex-direction: column;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--hover);
    overflow: hidden;
  }
  .att.busy {
    opacity: 0.6;
  }
  .thumb {
    height: 56px;
    display: grid;
    place-items: center;
    overflow: hidden;
    background: var(--surface);
  }
  .thumb img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .pre {
    align-self: start;
    justify-self: stretch;
    padding: 5px 7px;
    font-size: 8.5px;
    line-height: 1.3;
    white-space: pre;
    overflow: hidden;
    color: var(--muted);
    -webkit-mask-image: linear-gradient(#000 55%, transparent);
    mask-image: linear-gradient(#000 55%, transparent);
  }
  .glyph {
    font-size: 13px;
    font-weight: 700;
    color: var(--muted);
  }
  .nm {
    padding: 5px 8px 0;
    font-size: 12px;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .mt {
    padding: 0 8px 6px;
    font-size: 10.5px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .rm {
    position: absolute;
    top: 4px;
    right: 4px;
    width: 22px;
    height: 22px;
    border-radius: 6px;
    display: grid;
    place-content: center;
    background: var(--surface);
    color: var(--text-2);
    box-shadow: var(--shadow-tab);
  }
  .rm:hover {
    color: var(--text);
  }
  .notice {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    padding: 6px 8px 6px 10px;
    border-radius: 8px;
    background: var(--danger-soft);
    color: var(--ai-error);
    font-size: 12.5px;
    line-height: 1.4;
  }
  .nl {
    flex: 1;
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  .nx {
    flex: 0 0 auto;
    width: 20px;
    height: 20px;
    border-radius: 5px;
    display: grid;
    place-content: center;
    color: inherit;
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
