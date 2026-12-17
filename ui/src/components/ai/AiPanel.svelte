<script module lang="ts">
  import { MIN_ZONE_PX, ZONE_GAP, zonesNeed } from "../../lib/layout";
  import { SIDEBAR_SPINE } from "../../lib/sidebarResize.svelte";
  import { ai, type AiService, type AiUiPhase } from "../../lib/ai/service.svelte";

  /** Largeur du panneau Assistant (px) : 340, ramenée jusqu'à 300 en fenêtre étroite. */
  export const AI_PANEL_W = 340;
  export const AI_PANEL_MIN = 300;
  /** Largeur minimale du panneau des commentaires (CommentsPanel : min-width). */
  export const COMMENTS_MIN = 280;

  /**
   * Largeur du panneau pour une fenêtre (`.shell`) de `shellWidth` px : 340 si
   * une zone tient à MIN_ZONE_PX à côté (navigation repliée en dos), sinon
   * moins, jamais sous 300 (au-delà, les zones rétrécissent ou défilent).
   */
  export function aiPanelWidth(shellWidth: number): number {
    if (!(shellWidth > 0)) return AI_PANEL_W;
    // marges de la fenêtre + dos + 2 espaces + une zone minimale
    const room = shellWidth - 2 * ZONE_GAP - SIDEBAR_SPINE - 2 * ZONE_GAP - MIN_ZONE_PX;
    return Math.max(AI_PANEL_MIN, Math.min(AI_PANEL_W, room));
  }

  /** Largeur de fenêtre laissée aux zones et à la navigation quand le panneau est ouvert. */
  export const shellWidthBeside = (shellWidth: number, aiWidth: number): number => shellWidth - aiWidth - ZONE_GAP;

  /**
   * Commentaires et Assistant tiennent ensemble (décision Q17) : avec la
   * navigation en dos et le panneau, les `n` zones gardent MIN_ZONE_PX et le
   * panneau des commentaires ses COMMENTS_MIN px.
   */
  export function commentsFit(shellWidth: number, n: number): boolean {
    if (!(shellWidth > 0)) return true;
    const work = shellWidthBeside(shellWidth, aiPanelWidth(shellWidth)) - 2 * ZONE_GAP - SIDEBAR_SPINE - ZONE_GAP;
    return work >= zonesNeed(Math.max(1, n)) + ZONE_GAP + COMMENTS_MIN;
  }

  /** Statut de l'en-tête. */
  export const PHASE_LABELS: Record<AiUiPhase, string> = {
    idle: "Prêt",
    listen: "Réflexion…",
    search: "Lecture de vos notes…",
    write: "Rédaction…",
    done: "Terminé",
    error: "Erreur",
  };

  /** Orbe : la phase du panneau, ou « erreur » au repos si le CLI est indisponible. */
  export function orbStateOf(phase: AiUiPhase, cli: string): AiUiPhase {
    if (phase === "idle" && (cli === "missing" || cli === "notLoggedIn" || cli === "apiKey" || cli === "disabled")) return "error";
    return phase;
  }

  /**
   * Le prochain montage du panneau prend le focus (Ctrl+J, bouton de la barre
   * d'onglets) ; pas quand il s'ouvre par « Expliquer » (la pilule garde la main).
   */
  export const panelFocus = { next: false };

  /**
   * Ctrl+J (décision Q12) : ouvre ou ferme le panneau (le focus va au champ à
   * l'ouverture). `blocked` : un dialogue est ouvert (la touche est seulement
   * neutralisée). Renvoie `true` si la touche est prise.
   */
  export function aiShortcut(e: KeyboardEvent, blocked: boolean, svc: Pick<AiService, "open" | "consentPending" | "togglePanel" | "enabled"> = ai): boolean {
    if (!e.ctrlKey || e.altKey || e.shiftKey || e.metaKey || e.key.toLowerCase() !== "j") return false;
    // Ctrl+J = téléchargements dans WebView2 : toujours neutralisé.
    e.preventDefault();
    // Assistant désactivé (réglages) : touche neutralisée, sans effet.
    if (blocked || svc.consentPending || !svc.enabled) return true;
    svc.togglePanel();
    // Focus demandé seulement si le panneau devient visible.
    panelFocus.next = svc.open;
    return true;
  }

  /** Libellé du bouton de la barre d'onglets : « Assistant — <statut> ». */
  export function toggleLabel(phase: AiUiPhase, cli: string): string {
    const st = cli === "missing" || cli === "disabled" ? "Indisponible" : PHASE_LABELS[orbStateOf(phase, cli)];
    return `Assistant — ${st}`;
  }
</script>

<script lang="ts">
  // Panneau Assistant (lot 8) : global, à droite de toutes les zones ; la
  // navigation se replie en dos pendant qu'il est ouvert (App.svelte).
  // État et demandes : `ai` (lib/ai/service.svelte.ts) ; ici, l'affichage.
  import { onMount, tick } from "svelte";
  import { PANEL_SUGGESTIONS, type AiSuggestion } from "../../lib/ai/actions";
  import type { AiScope } from "$bindings";
  import AiOrb from "./AiOrb.svelte";
  import AiMessage from "./AiMessage.svelte";
  import AiComposer from "./AiComposer.svelte";
  import AiSetupCard, { setupCardKind } from "./AiSetupCard.svelte";
  import { hasFiles } from "../../lib/dropGuard";

  let {
    width = AI_PANEL_W,
    onOpenPage,
    modalOpen = () => false,
    pageTitle = () => undefined,
    noteOnly = false,
  }: {
    width?: number;
    /** Clic sur une source : ouvrir la page. */
    onOpenPage: (pageId: string) => void;
    /** Titre d'une page (cible d'insertion nommée). */
    pageTitle?: (pageId: string) => string | undefined;
    /** Un dialogue de l'app est ouvert : Échap lui revient. */
    modalOpen?: () => boolean;
    /**
     * Mode fichier simple (décisions du 16/12/2026 § 10) : l'assistant ne lit
     * que le fichier ouvert, sans choix de portée ni suggestion sur l'espace.
     */
    noteOnly?: boolean;
  } = $props();

  const suggestions = $derived(noteOnly ? PANEL_SUGGESTIONS.filter((s) => s.scope === "note") : PANEL_SUGGESTIONS);

  const CLI_FALLBACK: Record<string, string> = {
    disabled: "L'assistant est désactivé dans les réglages.",
  };

  let draft = $state("");
  let input = $state<HTMLTextAreaElement | null>(null);
  let scroller = $state<HTMLElement | null>(null);
  let section = $state<HTMLElement | null>(null);
  /** Refus local de la dernière question (aucune note ouverte…), affiché sous la liste. */
  let localError = $state<string | null>(null);
  /** Des fichiers sont glissés au-dessus du panneau (cadre du champ en pointillés). */
  let dropping = $state(false);
  let dragDepth = 0;

  // Dépôt de fichiers de l'Explorateur sur tout le panneau (`data-file-drop="ai"` :
  // la garde globale, dropGuard.ts, autorise la copie ici et empêche la navigation).
  // Assistant indisponible : pas de zone de dépôt (curseur « interdit »).
  function dragEnter(e: DragEvent) {
    if (!hasFiles(e.dataTransfer) || blocked) return;
    dragDepth++;
    dropping = true;
  }
  function dragLeave(e: DragEvent) {
    if (!hasFiles(e.dataTransfer)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropping = false;
  }
  function drop(e: DragEvent) {
    dragDepth = 0;
    dropping = false;
    if (!hasFiles(e.dataTransfer) || blocked) return;
    e.preventDefault();
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length) void ai.attachDropped(files);
    input?.focus();
  }

  /** Question gardée pendant la demande de consentement : renvoyée si l'utilisateur accepte. */
  let waiting: { text: string; scope: AiScope } | null = null;

  const messages = $derived(ai.messages);
  const empty = $derived(messages.length === 0);
  const orbState = $derived(orbStateOf(ai.phase, ai.cli));
  const status = $derived(ai.cli === "missing" || ai.cli === "disabled" ? "Indisponible" : PHASE_LABELS[ai.phase]);
  /** Claude Code à installer ou à connecter : carte du panneau (un clic). */
  const setupKind = $derived(setupCardKind(ai.cli));
  const blocked = $derived(ai.cli === "disabled" || setupKind !== null);
  const cliProblem = $derived(ai.cli === "disabled" ? (ai.cliMessage ?? CLI_FALLBACK.disabled) : null);

  // Connexion réussie (`ai.focusTick`) : la carte a disparu, le champ est
  // réactivé et prend le focus.
  let seenFocusTick = ai.focusTick;
  $effect(() => {
    const t = ai.focusTick;
    if (t === seenFocusTick) return;
    seenFocusTick = t;
    void tick().then(() => input?.focus());
  });

  function send(text: string, scope: AiScope = ai.scope) {
    localError = null;
    const err = ai.ask(text, { scope });
    if (!err) {
      draft = "";
      waiting = null;
      return;
    }
    if (err.code === "consentRequired") waiting = { text, scope };
    else localError = err.message;
  }

  function suggest(s: AiSuggestion) {
    ai.scope = s.scope;
    send(s.question, s.scope);
    // Le bouton de suggestion disparaît (état vide quitté) : le focus revient au champ.
    input?.focus();
  }

  // Consentement accepté : la question en attente part ; refusé : elle reste dans le champ.
  $effect(() => {
    if (ai.consentPending || !waiting) return;
    const w = waiting;
    waiting = null;
    if (ai.consented) send(w.text, w.scope);
  });

  /** Dernier élément d'éditeur (hors panneau) qui a eu le focus : l'éditeur actif. */
  let lastEditorEl: HTMLElement | null = null;
  function trackFocus(e: FocusEvent) {
    const t = e.target;
    if (!(t instanceof HTMLElement) || section?.contains(t)) return;
    if (t.closest(".cm-editor")) lastEditorEl = t;
  }

  function insert(text: string): boolean {
    const ok = ai.insertAtCursor(text);
    if (ok) {
      // Le focus revient à l'éditeur (après l'insertion, au curseur déplacé).
      const ed = ai.activeEditor()?.api as { focus?: () => void } | undefined;
      if (ed?.focus) ed.focus();
      else if (lastEditorEl?.isConnected) lastEditorEl.focus();
    }
    return ok;
  }

  // Échap : arrête la réponse en cours (décision Q8), où que soit le focus,
  // sauf si un dialogue est ouvert ou si un autre composant a déjà pris la touche.
  function key(e: KeyboardEvent) {
    if (e.key !== "Escape" || !ai.busy || e.defaultPrevented) return;
    if (ai.consentPending || modalOpen()) return;
    e.preventDefault();
    ai.stop();
  }

  function newConversation() {
    ai.newConversation();
    localError = null;
    input?.focus();
  }

  // Défilement collé en bas pendant le flux, sauf si l'utilisateur est remonté.
  let pinned = true;
  function onScroll() {
    const el = scroller;
    if (el) pinned = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  }
  $effect(() => {
    const last = messages[messages.length - 1];
    void messages.length;
    void last?.text;
    void last?.state;
    const el = scroller;
    if (!el || !pinned) return;
    void tick().then(() => (el.scrollTop = el.scrollHeight));
  });
  // Nouvelle question : on revient en bas.
  $effect(() => {
    void messages.length;
    pinned = true;
  });

  onMount(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (panelFocus.next) setTimeout(() => input?.focus(), 0);
    panelFocus.next = false;
    return () => {
      // Le focus était dans le panneau : il revient où il était avant l'ouverture.
      const a = document.activeElement;
      if ((!a || a === document.body || section?.contains(a)) && prev?.isConnected) prev.focus();
    };
  });
</script>

<svelte:window onkeydown={key} onfocusin={trackFocus} />

<section
  class="aipane fadein"
  aria-label="Assistant"
  style:flex-basis="{width}px"
  style:width="{width}px"
  bind:this={section}
  data-testid="ai-panel"
  data-file-drop={blocked ? undefined : "ai"}
  ondragenter={dragEnter}
  ondragleave={dragLeave}
  ondrop={drop}
>
  <header class="head" data-tauri-drag-region="deep">
    <div class="ttl">
      <span class="name">Assistant</span>
      <span class="status" role="status" data-testid="ai-status">{status}</span>
    </div>
    <button type="button" class="u hb" onclick={newConversation} aria-label="Nouvelle conversation" title="Nouvelle conversation" data-testid="ai-new">
      <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"></path></svg>
    </button>
    <button type="button" class="u hb" onclick={() => ai.closePanel()} aria-label="Fermer l'assistant" title="Fermer (Ctrl+J)" data-testid="ai-close">
      <!-- « Replier le panneau » (panneau latéral + flèche vers la droite) : une croix ici se
           confondrait avec la croix de fermeture de la fenêtre, juste à côté. -->
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"
        ><rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2"></rect><path d="M10 2.75v10.5"></path><path d="M4.5 8h3.2M6.2 6.3 7.9 8 6.2 9.7"></path></svg
      >
    </button>
    <!-- Place des boutons de fenêtre (posés par App au coin de la fenêtre). -->
    <div class="capspace" aria-hidden="true"></div>
  </header>

  <div class="scroll" bind:this={scroller} onscroll={onScroll}>
    <div class="hero" class:small={!empty}>
      <AiOrb state={orbState} size={empty ? 148 : 64} />
      {#if setupKind}
        <AiSetupCard kind={setupKind} />
      {:else if empty}
        <div class="intro fadein">
          <div class="it">Interrogez vos notes</div>
          <div class="is">Ou demandez-lui d'écrire pour vous. Il ne lit que ce que vous autorisez ci-dessous.</div>
          {#if !blocked}
            <div class="chips">
              {#each suggestions as s (s.label)}
                <button type="button" class="u chip" onclick={() => suggest(s)}>{s.label}</button>
              {/each}
            </div>
          {/if}
        </div>
      {/if}
    </div>

    {#if ai.quotaMessage}
      <div class="banner" role="status" data-testid="ai-quota">
        <span>{ai.quotaMessage}</span>
        <button type="button" class="u x" aria-label="Masquer l'alerte" onclick={() => ai.dismissQuota()}>
          <svg width="10" height="10" viewBox="0 0 14 14" aria-hidden="true"><path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"></path></svg>
        </button>
      </div>
    {/if}

    {#each messages as m (m.id)}
      <AiMessage message={m} {onOpenPage} onInsert={insert} insertTarget={() => ai.activeEditor()?.pageId ?? null}
        insertOrigin={() => ai.activeEditor()?.api.getText() ?? ""}
        {pageTitle}
      />
    {/each}

    {#if localError}
      <p class="local" role="alert" data-testid="ai-local-error">{localError}</p>
    {/if}
  </div>

  <!-- Hors de la zone qui défile : l'alerte reste visible au-dessus du composeur. -->
  {#if cliProblem}
    <div class="banner bad pinned" role="alert" data-testid="ai-cli" data-cli={ai.cli}>{cliProblem}</div>
  {/if}

  <AiComposer
    bind:value={draft}
    bind:input
    busy={ai.busy}
    disabled={blocked}
    scope={ai.scope}
    showScope={!noteOnly}
    onSend={(t) => send(t)}
    onStop={() => ai.stop()}
    onScope={(s) => (ai.scope = s)}
    attachments={ai.attachments}
    notices={ai.attachNotices}
    {dropping}
    onFiles={(files) => void ai.addAttachments(files)}
    onPasteFiles={(files, fallback) => void ai.attachDropped(files, fallback)}
    onPasteText={(text) => ai.addPastedText(text)}
    onRemove={(id) => ai.removeAttachment(id)}
    onDismissNotice={() => ai.dismissAttachNotices()}
    onPick={() => void ai.pickAttachments()}
  />
</section>

<style>
  .aipane {
    flex: 0 0 auto;
    min-width: 0;
    min-height: 0;
    overflow: hidden;
    box-sizing: border-box;
    background: var(--surface);
    border-radius: 14px;
    display: flex;
    flex-direction: column;
    box-shadow: var(--shadow-pane);
  }
  .head {
    display: flex;
    align-items: center;
    gap: 4px;
    min-height: 44px;
    padding: 0 0 0 18px;
    border-bottom: 1px solid var(--border);
    white-space: nowrap;
  }
  .ttl {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    line-height: 1.25;
  }
  .name {
    font-size: 13px;
    font-weight: 600;
  }
  .status {
    font-size: 11.5px;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .hb {
    flex: 0 0 auto;
    width: 32px;
    height: 32px;
    border-radius: 8px;
    display: grid;
    place-content: center;
    color: var(--text-2);
  }
  .hb:hover {
    background: var(--hover);
  }
  .capspace {
    flex: 0 0 130px;
    align-self: stretch;
  }
  .scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 20px 18px 16px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .hero {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 14px;
    padding-top: 28px;
    transition: padding 0.45s cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  .hero.small {
    padding-top: 0;
  }
  .intro {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 14px;
    text-align: center;
  }
  .it {
    font-weight: 700;
    font-size: 17px;
  }
  .is {
    font-size: 13px;
    line-height: 1.45;
    color: var(--muted);
    max-width: 250px;
    margin-top: -10px;
  }
  .chips {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
  }
  .chip {
    min-height: 36px;
    padding: 0 14px;
    border-radius: 999px;
    background: var(--hover);
    font-size: 13px;
    color: var(--body);
    display: flex;
    align-items: center;
    transition:
      background 0.15s,
      transform 0.1s;
  }
  .chip:hover {
    background: var(--tile-hover);
  }
  .chip:active {
    transform: scale(0.97);
  }
  .banner {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 10px 12px;
    border-radius: 10px;
    background: var(--soft);
    font-size: 13px;
    line-height: 1.45;
    color: var(--body);
  }
  .banner span {
    flex: 1;
  }
  .banner.bad {
    background: var(--danger-soft);
    color: var(--ai-error);
  }
  .banner.pinned {
    flex: 0 0 auto;
    margin: 0 18px 8px;
  }
  .x {
    flex: 0 0 auto;
    width: 22px;
    height: 22px;
    border-radius: 6px;
    display: grid;
    place-content: center;
    color: var(--muted);
  }
  .x:hover {
    background: var(--hover);
  }
  .local {
    margin: 0;
    font-size: 13px;
    color: var(--ai-error);
  }
</style>
