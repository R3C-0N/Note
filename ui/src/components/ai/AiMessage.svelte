<script lang="ts">
  // Un message du panneau Assistant : bulle de l'utilisateur, ou réponse de
  // l'assistant rendue EN FLUX par `AnswerView` (render.ts : aucun HTML
  // interprété). Réponse : puces « Lecture… / Sources lues : » des notes lues (portée
  // « Tout l'espace »), texte, sources citées cliquables, puis « Insérer dans
  // la note » (au curseur du dernier éditeur actif, une étape d'annulation) et
  // « Copier ».
  import type { AiChatMessage } from "../../lib/ai/service.svelte";
  import { AnswerView, answerForInsert, citedSources } from "../../lib/ai/render";
  import type { AiSource } from "$bindings";
  import AiSources from "./AiSources.svelte";
  import { mentionText } from "../../lib/ai/attachments";

  let {
    message,
    onOpenPage,
    onInsert,
    insertTarget = () => null,
    insertOrigin = () => "",
    pageTitle = () => undefined,
  }: {
    message: AiChatMessage;
    onOpenPage: (pageId: string) => void;
    /** Insère le texte au curseur ; `false` si aucune note ne peut le recevoir. */
    onInsert: (text: string) => boolean;
    /** Page de l'éditeur qui recevra l'insertion (dernier éditeur actif de l'espace courant), ou null. */
    insertTarget?: () => string | null;
    /** Texte actuel de la note qui recevra l'insertion : ses images distantes déjà présentes restent des images. */
    insertOrigin?: () => string;
    /** Titre d'une page (confirmation d'insertion). */
    pageTitle?: (pageId: string) => string | undefined;
  } = $props();

  let body = $state<HTMLElement | null>(null);
  let view: AnswerView | null = null;
  let viewSources: readonly AiSource[] | null = null;

  // Rendu en flux : un `AnswerView` par jeu de sources (les `[n]` deviennent des
  // puces seulement si la source est connue) ; seul le dernier bloc est refait.
  $effect(() => {
    const el = body;
    const text = message.text;
    const sources = message.sources;
    if (!el) return;
    if (!view || viewSources !== sources) {
      view = new AnswerView(el, { sources, onSource: (s) => onOpenPage(s.pageId) });
      view.reset();
      viewSources = sources;
    }
    view.update(text);
  });

  const streaming = $derived(message.state === "streaming");
  const done = $derived(message.state === "done");
  const showReads = $derived(message.role === "assistant" && message.scope === "workspace" && (message.sources.length > 0 || (streaming && !message.text)));
  const cited = $derived(done ? citedSources(message.text, message.sources) : []);

  /** Retour bref après « Insérer » / « Copier ». */
  let feedback = $state<{ kind: "ok" | "err"; text: string } | null>(null);
  let copied = $state(false);
  let fbTimer: ReturnType<typeof setTimeout> | null = null;
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  function flash(f: { kind: "ok" | "err"; text: string }, ms = 2400) {
    feedback = f;
    if (fbTimer) clearTimeout(fbTimer);
    fbTimer = setTimeout(() => (feedback = null), ms);
  }
  $effect(() => () => {
    if (fbTimer) clearTimeout(fbTimer);
    if (copyTimer) clearTimeout(copyTimer);
  });

  // Lecteurs d'écran : la réponse est annoncée une fois terminée (texte rendu,
  // sans les marqueurs Markdown), pas morceau par morceau.
  let announce = $state("");
  $effect(() => {
    if (message.role !== "assistant") return;
    const el = body;
    void message.text;
    announce = message.state === "done" && el ? (el.textContent ?? "") : "";
  });

  /** Insertion dans une autre note que celle de la question : cible nommée, confirmation demandée. */
  let confirmTarget = $state<string | null>(null);

  function insert() {
    const target = insertTarget();
    if (target && message.pageId && target !== message.pageId) {
      confirmTarget = pageTitle(target) ?? "une autre note";
      return;
    }
    doInsert();
  }

  function doInsert() {
    confirmTarget = null;
    const ok = onInsert(answerForInsert(message.text, message.sources, insertOrigin()));
    flash(ok ? { kind: "ok", text: "Inséré dans la note." } : { kind: "err", text: "Aucune note modifiable ouverte : placez le curseur dans une note." }, ok ? 2000 : 4000);
  }

  async function copy() {
    const text = answerForInsert(message.text, message.sources);
    try {
      const c = globalThis.navigator?.clipboard;
      if (!c?.writeText) throw new Error("presse-papiers indisponible");
      await c.writeText(text);
      copied = true;
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => (copied = false), 1600);
    } catch {
      flash({ kind: "err", text: "Copie impossible." });
    }
  }
</script>

{#if message.role === "user"}
  {#if message.attachments?.length}
    <!-- Pièces jointes à la question : miniature et nom seulement (le contenu est parti une fois). -->
    <ul class="uatts inR" aria-label="Pièces jointes à la question" data-testid="ai-user-attachments">
      {#each message.attachments as a, i (i)}
        <li class="uatt" data-kind={a.kind} aria-label={mentionText(a)} title={a.name}>
          {#if a.thumb}
            <img src={a.thumb} alt="" draggable="false" />
          {:else}
            <span class="ug" aria-hidden="true">{a.kind === "pdf" ? "PDF" : "{ }"}</span>
            <span class="un" aria-hidden="true">{a.name}</span>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
  {#if message.text}
    <div class="ubub inR" data-testid="ai-user-msg">{message.text}</div>
  {/if}
{:else}
  <div class="aimsg" class:streaming aria-busy={streaming} data-testid="ai-answer" data-state={message.state}>
    {#if showReads}
      <div class="reads" data-testid="ai-reads">
        <span class="rl">{streaming && !message.text ? "Lecture…" : "Sources lues :"}</span>
        {#each message.sources as s (s.n)}<span class="rchip" title={s.title}>{s.title}</span>{/each}
      </div>
    {/if}
    <div class="answer" bind:this={body}></div>
    {#if streaming}
      <span class="caret" aria-hidden="true"></span>
    {/if}
    {#if message.state === "error" && message.error}
      <p class="err" role="alert" data-testid="ai-error" data-code={message.error.code}>{message.error.message}</p>
    {:else if message.state === "cancelled"}
      <p class="note" data-testid="ai-cancelled">Réponse interrompue.</p>
    {/if}
    {#if done && message.text.trim()}
      <AiSources sources={cited} onOpen={onOpenPage} />
      <div class="acts fadein">
        <button type="button" class="u act" onclick={insert} data-testid="ai-insert">Insérer dans la note</button>
        <button type="button" class="u act" onclick={copy} data-testid="ai-copy">{copied ? "Copié" : "Copier"}</button>
      </div>
    {/if}
    <div class="sr" aria-live="polite" data-testid="ai-announce">{announce}</div>
    {#if confirmTarget !== null}
      <div class="confirm" role="group" aria-label="Confirmer l'insertion" data-testid="ai-insert-confirm">
        <span>La réponse portait sur une autre note. Insérer dans « {confirmTarget} » ?</span>
        <button type="button" class="u act strong" onclick={doInsert} data-testid="ai-insert-ok">Insérer dans « {confirmTarget} »</button>
        <button type="button" class="u act" onclick={() => (confirmTarget = null)} data-testid="ai-insert-cancel">Annuler</button>
      </div>
    {/if}
    {#if feedback}
      <p class="fb" class:bad={feedback.kind === "err"} role="status">{feedback.text}</p>
    {/if}
  </div>
{/if}

<style>
  .sr {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  .uatts {
    align-self: flex-end;
    list-style: none;
    margin: 0 0 -10px;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 6px;
    max-width: 85%;
  }
  .uatt {
    height: 48px;
    min-width: 48px;
    max-width: 150px;
    border-radius: 10px;
    overflow: hidden;
    background: var(--hover);
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: var(--text-2);
  }
  .uatt img {
    width: 48px;
    height: 48px;
    object-fit: cover;
  }
  .ug {
    flex: 0 0 auto;
    padding-left: 10px;
    font-weight: 700;
    font-size: 11px;
    color: var(--muted);
  }
  .un {
    padding-right: 10px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .ubub {
    align-self: flex-end;
    max-width: 85%;
    padding: 9px 13px;
    border-radius: 14px 14px 4px 14px;
    background: var(--hover);
    font-size: 14px;
    line-height: 1.45;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  @keyframes inR {
    from {
      opacity: 0;
      transform: translateX(8px);
    }
  }
  .inR {
    animation: inR 0.22s cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  .aimsg {
    display: flex;
    flex-direction: column;
    gap: 8px;
    font-size: 14px;
    line-height: 1.55;
    color: var(--body);
    min-width: 0;
  }
  .reads {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    font-size: 12px;
    color: var(--muted);
  }
  .rl {
    margin-right: 2px;
  }
  .rchip {
    max-width: 180px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding: 2px 8px;
    border-radius: 999px;
    background: var(--hover);
    color: var(--text-2);
  }
  .answer {
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .answer :global(p),
  .answer :global(ul),
  .answer :global(ol),
  .answer :global(pre) {
    margin: 0 0 8px;
  }
  .answer :global(:last-child) {
    margin-bottom: 0;
  }
  .answer :global(ul),
  .answer :global(ol) {
    padding-left: 20px;
  }
  .answer :global(h4),
  .answer :global(h5),
  .answer :global(h6) {
    margin: 4px 0 6px;
    font-size: 14px;
    font-weight: 700;
  }
  .answer :global(code) {
    font-family: var(--mono);
    font-size: 12.5px;
    background: var(--hover);
    border-radius: 4px;
    padding: 0 3px;
  }
  .answer :global(pre) {
    background: var(--soft);
    border-radius: 8px;
    padding: 8px 10px;
    overflow-x: auto;
  }
  .answer :global(pre code) {
    background: none;
    padding: 0;
  }
  .answer :global(.ai-cite) {
    all: unset;
    cursor: pointer;
    display: inline-grid;
    place-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 4px;
    box-sizing: border-box;
    margin: 0 1px;
    border-radius: 5px;
    background: var(--accent-soft);
    color: var(--text);
    font-size: 11.5px;
    font-weight: 700;
    vertical-align: 1px;
  }
  .answer :global(.ai-cite:focus-visible) {
    outline: 2px solid var(--accent);
  }
  @keyframes blink {
    50% {
      opacity: 0;
    }
  }
  .caret {
    display: inline-block;
    width: 7px;
    height: 15px;
    margin-top: -6px;
    border-radius: 2px;
    background: var(--ai-teal);
    animation: blink 1s steps(1) infinite;
  }
  .err {
    margin: 0;
    color: var(--ai-error);
    font-size: 13px;
  }
  .note,
  .fb {
    margin: 0;
    color: var(--muted);
    font-size: 12px;
  }
  .fb.bad {
    color: var(--ai-error);
  }
  .acts {
    display: flex;
    gap: 2px;
    margin-left: -8px;
  }
  .act {
    min-height: 30px;
    padding: 0 8px;
    border-radius: 7px;
    font-size: 12px;
    color: var(--muted);
    display: inline-flex;
    align-items: center;
    transition:
      background 0.12s,
      color 0.12s;
  }
  .confirm {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 6px;
    padding: 8px 10px;
    border-radius: 8px;
    background: var(--soft);
    font-size: 12.5px;
    color: var(--body);
  }
  .confirm span {
    flex: 1 1 100%;
  }
  .act.strong {
    color: var(--text);
    font-weight: 600;
  }
  .act:hover {
    background: var(--hover);
    color: var(--text);
  }
</style>
