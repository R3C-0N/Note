<script lang="ts">
  // Colonne « Commentaires » d'une page : fils ancrés sur une citation, réponses,
  // résolution, suppression ; nouveau fil depuis la pilule de mise en forme.
  import { untrack } from "svelte";
  import { app, type CommentNotes } from "../lib/app.svelte";
  import { call, commands, type CommentThread } from "../lib/api";
  import { commentDate } from "../lib/time";
  import { authorInitial, authorLabel } from "../lib/sync";
  import Svg from "./Svg.svelte";

  let { pageId }: { pageId: string } = $props();
  const W = app.W!;
  let threads = $state<CommentThread[]>([]);
  let loaded = $state(false);
  let showResolved = $state(false);
  // Texte en cours (nouveau commentaire, réponses, modification) : repris du
  // registre de l'app au montage et recopié à chaque changement. Le panneau se
  // remonte quand il change de zone (onglet glissé, zone fermée) ou de page ; le
  // nouveau panneau peut se monter AVANT la destruction de l'ancien (même mise à
  // jour) : le registre est donc tenu à jour en continu, pas au démontage.
  const kept = untrack(() => app.commentNotesOf(pageId)); // panneau remonté à chaque page ({#key} dans EditorGroup)
  let draftBody = $state(kept.draftBody);
  let replies = $state<Record<string, string>>(kept.replies);
  let editing = $state<{ thread: string; msg: string; body: string } | null>(kept.editing);
  /** Recopie le texte en cours dans le registre de l'app. */
  const sync = () => app.keepCommentNotes(W, pageId, { draftBody, replies, editing });
  $effect(sync);
  /** Envoi échoué : le texte revient (dans le panneau et dans le registre, si le panneau a été remonté entre-temps). */
  function restore(fix: (n: CommentNotes) => CommentNotes) {
    app.keepCommentNotes(W, pageId, fix(app.commentNotesOf(pageId)));
  }
  let list = $state<HTMLDivElement | null>(null);

  const meta = $derived(app.meta(pageId));
  const draft = $derived(app.commentDraft && app.commentDraft.pageId === pageId ? app.commentDraft : null);
  const visible = $derived(threads.filter((t) => showResolved || !t.resolved));
  const resolvedCount = $derived(threads.filter((t) => t.resolved).length);

  async function load() {
    try {
      threads = await call(commands.listComments(W, pageId));
    } catch (e) {
      app.handle(e);
    }
    loaded = true;
  }

  $effect(() => {
    void pageId;
    loaded = false;
    void load();
  });

  // Fil cliqué dans le texte : le faire défiler et le mettre en évidence.
  $effect(() => {
    const id = app.focusThread;
    if (!id || !loaded) return;
    const t = threads.find((x) => x.id === id);
    if (t?.resolved) showResolved = true;
    setTimeout(() => list?.querySelector(`[data-thread="${id}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }), 30);
  });

  /** Envoie `f` puis recharge les fils ; `false` si l'envoi a échoué (erreur signalée). */
  async function mutate(f: () => Promise<unknown>): Promise<boolean> {
    try {
      await f();
    } catch (e) {
      app.handle(e);
      return false;
    }
    await load();
    app.bumpComments(pageId);
    return true;
  }

  // Envoi : le texte quitte le panneau et le registre AVANT l'envoi (un panneau
  // remonté pendant l'envoi ne le reprend pas) ; il revient si l'envoi échoue.
  async function addThread() {
    const d = draft;
    const text = draftBody;
    if (!d || !text.trim()) return;
    draftBody = "";
    sync();
    const ok = await mutate(async () => {
      await call(commands.addCommentThread(W, pageId, d.anchor, text.trim(), null));
      if (app.commentDraft === d) app.commentDraft = null;
    });
    if (ok) return;
    if (!draftBody) draftBody = text;
    restore((n) => (n.draftBody ? n : { ...n, draftBody: text }));
  }

  async function reply(t: CommentThread) {
    const text = replies[t.id] ?? "";
    if (!text.trim()) return;
    replies = { ...replies, [t.id]: "" };
    sync();
    if (await mutate(() => call(commands.replyComment(W, pageId, t.id, text.trim(), null)))) return;
    if (!replies[t.id]) replies = { ...replies, [t.id]: text };
    restore((n) => (n.replies[t.id] ? n : { ...n, replies: { ...n.replies, [t.id]: text } }));
  }

  async function saveEdit() {
    const e = editing;
    if (!e || !e.body.trim()) return;
    editing = null;
    sync();
    if (await mutate(() => call(commands.editComment(W, pageId, e.thread, e.msg, e.body.trim())))) return;
    if (!editing) editing = e;
    restore((n) => (n.editing ? n : { ...n, editing: e }));
  }

  /** Nouveau commentaire abandonné (« Annuler », croix du panneau) : son texte est oublié. */
  function discardDraft() {
    draftBody = "";
    sync(); // le panneau peut être détruit avant que l'effet ne recopie
    app.commentDraft = null;
  }

  const resolve = (t: CommentThread) => mutate(() => call(commands.setThreadResolved(W, pageId, t.id, !t.resolved)));
  const delMsg = (t: CommentThread, id: string) => mutate(() => call(commands.deleteComment(W, pageId, t.id, id)));
  async function delThread(t: CommentThread) {
    const ok = await app.confirm({ title: "Supprimer ce fil ?", message: `${t.messages.length} message(s) seront supprimés.`, confirmLabel: "Supprimer", danger: true });
    if (ok) await mutate(() => call(commands.deleteThread(W, pageId, t.id)));
  }

  const submitKey = (e: KeyboardEvent, f: () => unknown) => {
    if (e.key === "Enter" && (e.ctrlKey || !e.shiftKey)) {
      e.preventDefault();
      f();
    }
  };
</script>

<section class="panel in" aria-label="Commentaires" data-testid="comments-panel">
  <div class="head">
    <span class="crumb">Commentaires /</span><span class="cur">{meta?.title ?? ""}</span>
    <button type="button" class="u ib" aria-label="Fermer les commentaires" onclick={() => (discardDraft(), (app.commentsPage = null))}>
      <Svg name="close-lg" size={14} color="var(--text-2)" />
    </button>
  </div>
  <div class="body" bind:this={list}>
    {#if draft}
      <div class="thread new">
        <blockquote>{draft.anchor.quote}</blockquote>
        <!-- svelte-ignore a11y_autofocus -->
        <textarea placeholder="Ajouter un commentaire…" bind:value={draftBody} rows="3" autofocus onkeydown={(e) => submitKey(e, addThread)} data-testid="comment-draft"></textarea>
        <div class="row">
          <button type="button" class="u btn ghost" onclick={discardDraft}>Annuler</button>
          <button type="button" class="u btn primary" disabled={!draftBody.trim()} onclick={addThread}>Commenter</button>
        </div>
      </div>
    {/if}

    {#each visible as t (t.id)}
      <article class="thread" class:resolved={t.resolved} class:focus={app.focusThread === t.id} data-thread={t.id}>
        <blockquote>{t.anchor.quote}</blockquote>
        {#each t.messages as m (m.id)}
          <div class="msg">
            <div class="who">
              <span class="av" aria-hidden="true">{authorInitial(m.author)}</span>
              <b>{authorLabel(m.author)}</b>
              <span class="when">{commentDate(m.createdAt)}{m.editedAt ? " · modifié" : ""}</span>
              <span class="acts">
                <button type="button" class="u lk" onclick={() => (editing = { thread: t.id, msg: m.id, body: m.body })}>Modifier</button>
                <button type="button" class="u lk" onclick={() => delMsg(t, m.id)}>Supprimer</button>
              </span>
            </div>
            {#if editing && editing.msg === m.id}
              <textarea bind:value={editing.body} rows="2" onkeydown={(e) => submitKey(e, saveEdit)}></textarea>
              <div class="row">
                <button type="button" class="u btn ghost" onclick={() => (editing = null)}>Annuler</button>
                <button type="button" class="u btn primary" onclick={saveEdit}>Enregistrer</button>
              </div>
            {:else}
              <p>{m.body}</p>
            {/if}
          </div>
        {/each}
        {#if !t.resolved}
          <input class="reply" placeholder="Répondre…" value={replies[t.id] ?? ""} oninput={(e) => (replies = { ...replies, [t.id]: e.currentTarget.value })} onkeydown={(e) => submitKey(e, () => reply(t))} />
        {/if}
        <div class="row foot">
          <button type="button" class="u btn sm" onclick={() => resolve(t)}>
            {#if !t.resolved}<Svg name="check" size={13} color="var(--accent)" /> Résoudre{:else}Rouvrir{/if}
          </button>
          <button type="button" class="u btn sm ghost" onclick={() => delThread(t)}>Supprimer le fil</button>
        </div>
      </article>
    {/each}

    {#if loaded && !threads.length && !draft}
      <div class="empty">
        <Svg name="comment" size={22} color="var(--muted)" />
        <p>Aucun commentaire. Sélectionnez du texte puis choisissez <b>Commenter</b> dans la barre de mise en forme.</p>
      </div>
    {/if}
    {#if resolvedCount}
      <button type="button" class="u toggle" onclick={() => (showResolved = !showResolved)}>
        {showResolved ? "Masquer" : "Afficher"} {resolvedCount} fil{resolvedCount > 1 ? "s" : ""} résolu{resolvedCount > 1 ? "s" : ""}
      </button>
    {/if}
  </div>
</section>

<style>
  .panel {
    flex: 0 1 340px;
    min-width: 280px;
    min-height: 0;
    background: var(--surface);
    border-radius: 14px;
    display: flex;
    flex-direction: column;
    box-shadow: var(--shadow-pane);
  }
  .head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 12px 10px 20px;
    border-bottom: 1px solid var(--border);
    min-height: 57px;
    white-space: nowrap;
  }
  .crumb {
    font-size: 13px;
    color: var(--muted);
  }
  .cur {
    font-size: 13px;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .ib {
    margin-left: auto;
    width: 36px;
    height: 36px;
    border-radius: 8px;
    display: grid;
    place-content: center;
  }
  .ib:hover {
    background: var(--hover);
  }
  .body {
    flex: 1;
    min-height: 0;
    overflow: auto;
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .thread {
    border-radius: 12px;
    background: var(--soft);
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .thread.focus {
    box-shadow: 0 0 0 2px var(--comment-line);
  }
  .thread.resolved {
    opacity: 0.7;
  }
  .thread.new {
    background: var(--surface);
    box-shadow: 0 0 0 1.5px var(--accent-line);
  }
  blockquote {
    margin: 0;
    padding: 2px 0 2px 10px;
    border-left: 3px solid var(--comment-line);
    font-size: 13px;
    color: var(--text-2);
    font-style: italic;
    overflow: hidden;
    display: -webkit-box;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    -webkit-box-orient: vertical;
  }
  .msg {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .who {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12.5px;
  }
  .av {
    width: 22px;
    height: 22px;
    border-radius: 50%;
    background: var(--accent);
    color: #fff;
    font-size: 11px;
    font-weight: 700;
    display: grid;
    place-content: center;
  }
  .when {
    color: var(--muted);
    font-size: 12px;
  }
  .acts {
    margin-left: auto;
    display: none;
    gap: 6px;
  }
  .msg:hover .acts {
    display: flex;
  }
  .lk {
    font-size: 12px;
    color: var(--muted);
  }
  .lk:hover {
    color: var(--text);
  }
  p {
    margin: 0;
    font-size: 14px;
    line-height: 1.5;
    color: var(--body);
    white-space: pre-wrap;
    padding-left: 30px;
  }
  textarea,
  .reply {
    font: inherit;
    font-size: 13.5px;
    width: 100%;
    border: none;
    border-radius: 9px;
    background: var(--surface-2);
    color: var(--text);
    padding: 9px 11px;
    resize: vertical;
  }
  .thread:not(.new) .reply,
  .thread:not(.new) textarea {
    background: var(--surface);
  }
  textarea:focus,
  .reply:focus {
    outline: 2px solid var(--accent-line);
  }
  .row {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
  }
  .foot {
    justify-content: flex-start;
  }
  .btn {
    min-height: 32px;
    padding: 0 12px;
    border-radius: 8px;
    background: var(--surface-2);
    font-weight: 600;
    font-size: 13px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .thread:not(.new) .btn {
    background: var(--surface);
  }
  .btn.sm {
    min-height: 28px;
    font-size: 12px;
    padding: 0 10px;
  }
  .btn.ghost,
  .thread:not(.new) .btn.ghost {
    background: transparent;
    color: var(--muted);
  }
  .btn.primary {
    background: var(--primary);
    color: var(--primary-text);
  }
  .btn:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    text-align: center;
    padding: 30px 12px;
  }
  .empty p {
    padding: 0;
    color: var(--muted);
    font-size: 13px;
  }
  .toggle {
    align-self: center;
    font-size: 12px;
    color: var(--muted);
    padding: 6px 10px;
    border-radius: 8px;
  }
  .toggle:hover {
    background: var(--hover);
  }
</style>
