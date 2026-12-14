<script lang="ts">
  // Une colonne : la page de l'onglet (variant « main ») ou un panneau empilé (« stacked »).
  import { mount, onDestroy, unmount, untrack } from "svelte";
  import { app, motionReduced, PASTE_READ_ONLY, type Draft } from "../lib/app.svelte";
  import { ApiError, call, commands, DEFAULT_FOLDER_ICON, DEFAULT_PAGE_ICON, errorText, isDefaultIcon, isKind } from "../lib/api";
  import type { ErrorKind } from "../lib/api";
  import type { Backlink, CommentThread, Page, PageMeta } from "../lib/api";
  import { locateAnchor, makeAnchor } from "../lib/anchors";
  import { attachmentUrl } from "../lib/attachments";
  import { hasFiles } from "../lib/dropGuard";
  import { copyToClipboard, dropOnEditor } from "../lib/editorDrop";
  import { Autosaver, type AutosaveState } from "../lib/autosave";
  import { shouldApplyLive } from "../lib/sync";
  import { needsCheck, shouldKeepDraft } from "../lib/drafts";
  import { MarkdownEditor, type AiSlashHost, type CursorState, type EditorOptions, type SelectionInfo } from "../lib/markdown/editor";
  import { ai } from "../lib/ai/service.svelte";
  import type { AiLangCode } from "../lib/ai/actions";
  import { SvgSaveError, emojiNoteText, parseEmojis } from "../lib/markdown/aiSlash";
  import AiOrb from "./ai/AiOrb.svelte";
  import AiSlashBlock from "./ai/AiSlashBlock.svelte";
  import { editedLabel } from "../lib/time";
  import { fly, saveThenFly } from "../lib/fly";
  import { allTabs } from "../lib/layout";
  import { columnsOf } from "../lib/tabs";
  import { type PaneScroll, ScrollKeeper, shouldRemember, viewKey, viewStates } from "../lib/viewStates";
  import EmojiPicker from "./EmojiPicker.svelte";
  import FormatPill from "./FormatPill.svelte";
  import FormatToolbar from "./FormatToolbar.svelte";
  import PageIcon from "./PageIcon.svelte";
  import Svg from "./Svg.svelte";

  let {
    pageId,
    column,
    tabId,
    groupId,
    variant,
    slide = 0,
  }: {
    pageId: string;
    column: number;
    tabId: string;
    /** Zone (vue scindée) de l'onglet : liens, panneaux et commentaires y restent. */
    groupId: string;
    variant: "main" | "stacked";
    /** Sens du changement d'onglet de la zone (inR / inL), lu une fois au montage. */
    slide?: -1 | 0 | 1;
  } = $props();

  const token = Math.random();
  const W = app.W!;
  let page = $state<Page | null>(null);
  let missing = $state<string | null>(null);
  let crumbs = $state<PageMeta[]>([]);
  let backlinks = $state<Backlink[]>([]);
  let threads = $state<CommentThread[]>([]);
  let conflict = $state(false);
  let saveState = $state<AutosaveState>("idle");
  let saved = $state(false);
  let saveError = $state<string | null>(null);
  let saveErrorKind: ErrorKind | null = null;
  let sel = $state<SelectionInfo | null>(null);
  /** État de mise en forme au curseur (barre d'outils de la page principale). */
  let cursor = $state<CursorState | null>(null);
  let picker = $state(false);
  // Animations d'entrée (maquette) : panneau empilé que l'utilisateur vient d'ouvrir
  // (app.paneEnter ; pas au changement d'onglet ni au chargement de session) qui
  // s'élargit (paneIn, contenu rogné jusqu'à la fin) ; contenu de la page principale
  // qui glisse selon le sens du changement d'onglet (inR / inL, sinon simple fondu).
  let entering = $state(untrack(() => variant === "stacked" && app.paneEnter === pageId) && !motionReduced());
  const enterCls = untrack(() => (variant === "main" && slide ? (slide > 0 ? "inR" : "inL") : "fadein"));
  let host = $state<HTMLDivElement | null>(null);
  let scroller = $state<HTMLDivElement | null>(null);
  let titleEl = $state<HTMLHeadingElement | null>(null);
  let editor: MarkdownEditor | null = null;

  // Dernières métadonnées connues : si la page manque un instant dans l'arbre
  // (fichier supprimé puis recréé), on garde son titre et son icône actuels
  // plutôt que ceux du chargement initial (périmés après un renommage).
  let lastMeta = $state<PageMeta | null>(null);
  $effect(() => {
    const m = app.meta(pageId);
    if (m) lastMeta = m;
  });
  const meta = $derived(app.meta(pageId) ?? lastMeta ?? undefined);
  const title = $derived(meta?.title ?? page?.title ?? "");
  const icon = $derived(meta?.icon ?? page?.icon ?? "");
  const isFolder = $derived(meta?.isFolder ?? page?.isFolder ?? false);
  const isFav = $derived(meta?.isFavorite ?? false);
  const openThreads = $derived(threads.filter((t) => !t.resolved));
  const crumbText = $derived(crumbs.length ? crumbs.map((c) => c.title).join(" / ") : isFav ? "Épinglées" : (app.ws?.name ?? ""));
  const sources = $derived([...new Map(backlinks.map((b) => [b.source.id, b])).values()]);
  const children = $derived(isFolder ? (app.index.get(pageId)?.children ?? []) : []);
  // Aperçu des images en mode « Richtext » : chemins relatifs au `.md` de la page.
  // Nouvelle fonction seulement si le chemin change (page déplacée / renommée) :
  // l'éditeur est alors reconfiguré (`setOptions` compare la référence).
  const relPath = $derived(meta?.relativePath ?? page?.relativePath ?? null);
  const imageUrl = $derived.by(() => {
    const rel = relPath;
    return rel === null ? null : (d: string) => attachmentUrl(W, rel, d);
  });

  const saver = new Autosaver(
    async (text) => {
      const m = await call(commands.updateContent(W, pageId, text));
      saveError = null;
      saveErrorKind = null;
      if (page) page = { ...page, updatedAt: m.updatedAt };
      diskText = text;
      app.publishLive(pageId, text, token);
      liveSeen = app.liveSeq;
    },
    {
      delay: 700,
      onStateChange: (s) => {
        // « Enregistré » seulement après un envoi réussi de ce panneau, jusqu'à la frappe suivante.
        if (s === "idle") saved = saveState === "saving" || saved;
        else saved = false;
        saveState = s;
      },
      onError: (e) => {
        // C3 : l'espace actif a changé avant l'envoi : ne pas faire comme si c'était enregistré.
        if (isKind(e, "workspaceChanged")) {
          saveError = "l'espace de travail a changé avant l'enregistrement de cette page";
          app.toast("warn", `« ${title} » : modification non enregistrée, l'espace de travail a changé pendant l'envoi.`);
          return;
        }
        saveError = errorText(e);
        saveErrorKind = e instanceof ApiError ? e.kind : "internal";
        if (isKind(e, "notFound")) {
          // F1 : le fichier peut n'avoir disparu qu'un instant (git checkout…) :
          // texte gardé, article affiché ; la disparition est vérifiée avant tout retrait.
          saveError = "le fichier de cette page a disparu du disque (vérification en cours ; votre texte est gardé)";
          app.draftKeeper.check(pageId);
        }
      },
    },
  );
  saver.key = untrack(() => pageId); // colonne recréée si la page change (clé id:index)
  app.savers.add(saver);
  app.abandoned.delete(untrack(() => pageId)); // page rouverte : ses brouillons comptent à nouveau
  // B2 : dernière diffusion de `liveText` déjà prise en compte par ce panneau.
  let liveSeen = app.liveSeq;
  /** Dernier contenu connu sur le disque (chargé ou enregistré par ce panneau). */
  let diskText: string | null = null;

  async function loadAll(first: boolean) {
    try {
      if (first) {
        // Onglet passé dans une autre zone : l'ancien panneau de cette page est
        // détruit dans la même mise à jour et envoie sa frappe en attente. Lire
        // le disque APRÈS cet envoi (sinon l'ancien texte serait appliqué
        // par-dessus l'état repris de l'onglet). Rien à attendre d'ordinaire.
        await null; // destructions de la même mise à jour d'abord
        await app.settleLeaving(pageId);
      }
      const seq = app.liveSeq;
      const [p, bc, bl, th] = await Promise.all([
        call(commands.getPage(W, pageId)),
        call(commands.breadcrumb(W, pageId)),
        call(commands.backlinks(W, pageId)),
        call(commands.listComments(W, pageId)),
      ]);
      page = p;
      diskText = p.content;
      liveSeen = Math.max(liveSeen, seq); // le disque fait foi à partir d'ici
      crumbs = bc;
      backlinks = bl;
      threads = th;
      missing = null;
      if (editor && !first) editor.setText(p.content);
      applyComments();
    } catch (e) {
      if (isKind(e, "workspaceChanged")) return;
      if (isKind(e, "notFound")) missing = "Cette page n'existe plus.";
      else app.handle(e);
    }
  }

  async function reloadContent() {
    try {
      const seq = app.liveSeq;
      const p = await call(commands.getPage(W, pageId));
      page = p;
      diskText = p.content;
      liveSeen = Math.max(liveSeen, seq);
      missing = null; // F1 : page de nouveau là
      editor?.setText(p.content);
      conflict = false;
      applyComments();
    } catch (e) {
      if (isKind(e, "notFound")) {
        missing = "Cette page n'existe plus.";
        app.draftKeeper.check(pageId);
      } else app.handle(e);
    }
  }

  async function refreshSide() {
    try {
      const [bc, bl] = await Promise.all([call(commands.breadcrumb(W, pageId)), call(commands.backlinks(W, pageId))]);
      crumbs = bc;
      backlinks = bl;
    } catch (e) {
      if (!isKind(e, "notFound")) app.handle(e);
    }
  }

  async function refreshComments() {
    try {
      threads = await call(commands.listComments(W, pageId));
      applyComments();
    } catch (e) {
      app.handle(e);
    }
  }

  function applyComments() {
    if (!editor) return;
    const text = editor.lfText; // positions CodeMirror (fins de ligne LF)
    const ranges = [];
    for (const t of threads) {
      if (t.resolved) continue;
      const r = locateAnchor(text, t.anchor);
      if (r) ranges.push({ ...r, threadId: t.id });
    }
    editor.setComments(ranges);
  }

  void loadAll(true);

  // Création de l'éditeur une fois la page chargée.
  $effect(() => {
    if (!host || !page || editor) return;
    const p = untrack(() => page!);
    // C-a : un panneau précédent de cette page a été détruit avec du texte non
    // enregistré (conflit / échec) : le reprendre, avec son bandeau.
    const draft = untrack(() => app.takeDraft(pageId));
    // Onglet déjà affiché : curseur, sélection, historique d'annulation et
    // défilement de cette colonne repris (viewStates.ts).
    const saved = viewStates.take(viewKey(tabId, column, pageId));
    editor = new MarkdownEditor(host, {
      restore: saved?.editor ?? null,
      doc: draft ? draft.text : p.content,
      mode: untrack(() => app.mode),
      spellcheck: untrack(() => app.settings.spellcheckEnabled),
      lang: untrack(() => app.settings.spellcheckLanguage),
      readOnly: untrack(() => app.editLocked),
      imageUrl: untrack(() => imageUrl),
      onChange: (text) => saver.schedule(text),
      onOpenLink: (raw, _kind, newTab) => openLink(raw, newTab),
      onSelection: onSel,
      onCursor: onCursor,
      onCommentClick: (id) => app.openComments(pageId, id, groupId),
      ...pasteOptions(),
      ...codeOptions(),
      ai: aiHost,
      noteKey: `${W}|${pageId}`,
    });
    if (draft) adoptDraft(draft, false);
    applyComments();
    registerAi();
    if (saved) {
      // Ancre notée sur le texte de l'instantané : recalée sur l'écart appliqué depuis.
      const a = saved.scroll.anchor;
      const ch = editor.restoredChanges;
      restoreScroll(a && ch ? { top: saved.scroll.top, anchor: { pos: ch.mapPos(a.pos, -1), delta: a.delta } } : saved.scroll);
    }
    // Onglet rejoint au clavier (Ctrl+Tab) : le focus revient dans l'éditeur s'il y était.
    // Demande consommée au premier montage de la page de cet onglet, reprise ou non.
    if (variant === "main" && untrack(() => app.focusTabOnMount) === tabId) {
      app.focusTabOnMount = null;
      if (saved?.editor?.focused) editor.focus();
    }
  });

  // ---------------------------------------------------------- assistant IA (lot 9)
  // Actions de la pilule (`aiInline.ts`) : service partagé, page de ce panneau.
  // Lu au moment de l'action par l'éditeur (options courantes).
  const aiHost: AiSlashHost = {
    get pageId() {
      return pageId;
    },
    ensureConsent: () => ai.ensureConsent(),
    run: (req, handlers) => ai.run(req, handlers),
    onNotice: (kind, message) => app.toast(kind, message),
    enabled: () => aiEnabled(),
    // « / » tapé avant que l'état du CLI soit connu : première ouverture d'une
    // fonction IA ⇒ lecture sans attendre le délai du démarrage ; le menu s'ouvre
    // à la fin si l'assistant est disponible. Une seule tentative (le panneau relit).
    whenAvailable: () => (ai.enabled && ai.cli === "unknown" ? ai.ensureStatus() : null),
    // Graphique en image SVG (lot 10c) : assaini et écrit par Rust à côté de
    // la note ; jeton d'annulation rattaché au lien comme un collage.
    saveChartSvg: async (svg) => {
      try {
        return await call(commands.aiSaveChartSvg(W, pageId, svg));
      } catch (e) {
        // SVG refusé : la réponse est en erreur ; le reste se réessaie sans relancer l'assistant.
        if (isKind(e, "invalidInput")) throw new SvgSaveError(e instanceof Error ? e.message : "Image SVG refusée.", false);
        if (isKind(e, "workspaceChanged")) throw new SvgSaveError("L'espace de travail a changé : image non enregistrée.", true);
        if (isKind(e, "notFound")) throw new SvgSaveError("La note n'existe plus : image non enregistrée.", true);
        throw new SvgSaveError(errorText(e), true);
      }
    },
    releasePastes: (tokens) => app.releasePasteTokens(W, tokens),
    // Bloc d'aperçu du menu « / » (lot 10) : composant monté dans le widget.
    mountSlashBlock: (target, model) => {
      const c = mount(AiSlashBlock, { target, props: { model } });
      return () => void unmount(c);
    },
  };

  /**
   * Outils IA en ligne affichables (état unique du service) : assistant activé
   * ET CLI présent. CLI absent ou pas encore vérifié : ni bouton IA ni
   * suggestion dans la pilule, ni menu « / », ni « Écrire avec l'IA », ni
   * « Suggérer » des emojis (le panneau, lui, explique l'installation).
   */
  function aiEnabled(): boolean {
    return ai.inlineAvailable;
  }
  const aiOn = $derived(aiEnabled());

  /** « Écrire avec l'IA » (petite orbe en fin de note, lot 10). */
  function writeAtEnd() {
    const ed = editor;
    if (!ed || editorReadOnly(ed)) return;
    if (!ed.aiWriteAtEnd()) return;
    ed.view.dispatch({ scrollIntoView: true });
  }

  /**
   * Emojis suggérés pour l'icône (lot 10b, sur demande) : titre (lu par le
   * service) + 2 000 premiers caractères de la note (`emojiNoteText`, rien de
   * plus n'est envoyé) ; 4 à 8 emojis (Rust en demande 6). Annulé à la
   * fermeture du sélecteur.
   */
  function suggestEmojis(signal: AbortSignal): Promise<string[]> {
    return new Promise((resolve, reject) => {
      void ai.ensureConsent().then((ok) => {
        if (signal.aborted) return reject(new Error("Demande annulée."));
        if (!ok) return reject(new Error("Acceptez l'envoi des données à Anthropic pour utiliser l'assistant."));
        const run = ai.run(
          { action: "suggestEmoji", pageId, noteText: emojiNoteText(editor?.lfText ?? page?.content ?? "") },
          {
            onDone: (full) => {
              const list = parseEmojis(full);
              if (list.length) resolve(list);
              else reject(new Error("L'assistant n'a proposé aucun emoji."));
            },
            onError: (e) => reject(new Error(e.message)),
          },
        );
        signal.addEventListener("abort", () => run.cancel(), { once: true });
      });
    });
  }

  // Éditeur enregistré auprès du service : contexte de la note et « Insérer
  // dans la note » (panneau) au curseur, en une étape d'annulation. Plusieurs
  // panneaux empilés d'une même zone partagent son `groupId` : celui qui prend
  // le focus se réenregistre (il devient l'éditeur de la zone et le dernier actif).
  let unregisterAi: (() => void) | null = null;
  function registerAi() {
    const ed = editor;
    if (!ed) return;
    unregisterAi?.();
    unregisterAi = ai.registerEditor(
      groupId,
      pageId,
      {
        getText: () => ed.lfText,
        getCursor: () => ed.selection().to,
        insertAtCursor: (text) => editor === ed && !editorReadOnly(ed) && ed.insertAtCursor(text),
        isReadOnly: () => editorReadOnly(ed),
        focus: () => {
          if (editor === ed) ed.focus();
        },
      },
      W,
    );
  }
  // Focus : réenregistrement (remplace l'entrée de la zone si un panneau voisin
  // l'avait prise, et fait de cet éditeur le dernier actif, comme `touchEditor`).
  function onEditorFocus() {
    if (editor) registerAi();
  }

  function aiAction(action: "rewrite" | "shorten" | "expand" | "translate" | "explain", lang?: AiLangCode) {
    const ed = editor;
    if (!ed || editorReadOnly(ed)) return;
    if (action !== "explain") {
      ed.aiStart(action, lang ?? null);
      return;
    }
    const ctx = ed.aiExplainContext();
    if (!ctx) return;
    void ai.ensureConsent().then((ok) => {
      if (!ok || editor !== ed) return;
      const err = ai.explain({ pageId, ...ctx });
      if (err) app.toast("error", err.message);
    });
  }

  // Collage de fichiers et d'images (Ctrl+V, `app.pasteIntoPage`) et
  // annulation / rétablissement / relâchement de ses fichiers. `W` : celui
  // de ce panneau (capturé à sa création). Les rappels d'historique sont
  // appelés pendant la mise à jour de la vue : traités en microtâche.
  function pasteOptions(): Pick<EditorOptions, "onPasteFiles" | "onPasteRefused" | "onPasteUndo" | "onPasteRedo" | "onReleasePastes"> {
    return {
      onPasteFiles: (plan, at) => {
        const ed = editor;
        if (!ed) return at.release();
        void app.pasteIntoPage(
          {
            W,
            pageId,
            currentPageId: () => (editor === ed && app.W === W ? pageId : null),
            readOnly: () => editorReadOnly(ed),
            insertLinks: (a, links, tokens) => ed.insertLinks(a, links, tokens),
          },
          plan,
          at,
        );
      },
      onPasteRefused: () => app.toast("warn", PASTE_READ_ONLY),
      onPasteUndo: (rec) => queueMicrotask(() => void app.undoPasted(W, rec)),
      onPasteRedo: (rec) => {
        const ed = editor;
        queueMicrotask(() => void app.redoPasted(W, rec, (tokens) => (ed && editor === ed ? ed.dropLinks(tokens) : false)));
      },
      onReleasePastes: (tokens) => app.releasePasteTokens(W, tokens),
    };
  }

  // Barre du bloc de code : messages (copie impossible…) et bouton Exécuter
  // (`app.codeEditorOptions` : `W` de ce panneau, capturé à sa création ;
  // pas d'Exécuter pour une pièce jointe). Lu hors suivi : ne relance pas
  // l'effet des réglages.
  function codeOptions(): Pick<EditorOptions, "onToast" | "onRunCode"> {
    return untrack(() => app.codeEditorOptions(W, pageId));
  }

  // Défilement noté PENDANT la vie du panneau (à chaque défilement, sélection,
  // frappe ou changement de mise en page, au plus une fois par image) : à la
  // destruction, Svelte a déjà retiré le DOM (scrollTop à 0, rectangles vides).
  const scrollKeeper = new ScrollKeeper();
  let scrollRaf = 0;
  function noteScroll() {
    if (scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      scrollKeeper.note(!!scroller?.isConnected, captureScroll);
    });
  }

  /** Défilement de la colonne : position brute et texte en haut de la zone visible. */
  function captureScroll(): PaneScroll {
    const top = scroller?.scrollTop ?? 0;
    if (!scroller || !editor) return { top, anchor: null };
    const r = scroller.getBoundingClientRect();
    const c = editor.view.contentDOM.getBoundingClientRect();
    if (c.bottom <= r.top || c.height <= 0) return { top, anchor: null };
    const y = Math.max(r.top, c.top) + 1;
    const pos = editor.view.posAtCoords({ x: c.left + 1, y }, false);
    const at = editor.view.coordsAtPos(pos);
    return { top, anchor: at ? { pos, delta: at.top - r.top } : null };
  }

  /**
   * Rend le défilement noté : position brute une fois l'éditeur mis en page,
   * puis recalage sur le texte ancré (les hauteurs des lignes pas encore
   * affichées ne sont qu'estimées par CodeMirror).
   */
  function restoreScroll(s: PaneScroll) {
    const ed = editor;
    requestAnimationFrame(() => {
      if (!scroller || editor !== ed) return;
      scroller.scrollTop = s.top;
      if (!s.anchor || !ed) return;
      const anchor = s.anchor;
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (!scroller || editor !== ed || anchor.pos > ed.view.state.doc.length) return;
          const at = ed.view.coordsAtPos(anchor.pos);
          if (!at) return;
          const d = at.top - scroller.getBoundingClientRect().top - anchor.delta;
          if (Math.abs(d) >= 1) scroller.scrollTop += d;
          noteScroll();
        }),
      );
    });
  }

  /** Remet un brouillon gardé dans ce panneau : texte local + même état (conflit ou échec). */
  function adoptDraft(d: Draft, replaceText: boolean) {
    if (!editor) return;
    if (replaceText) editor.setText(d.text);
    if (d.conflict) {
      saver.suspend();
      saver.schedule(d.text); // gardé, pas envoyé
      conflict = true;
    } else {
      saveError = d.error;
      saver.schedule(d.text); // nouvel essai
    }
  }

  // Brouillon arrivé après le montage (le flush de l'ancien panneau a échoué plus tard).
  $effect(() => {
    if (!app.drafts[pageId] || !editor) return;
    untrack(() => {
      if (saver.dirty) return;
      const d = app.takeDraft(pageId);
      if (d) adoptDraft(d, true);
    });
  });

  // Réglages et mode d'édition.
  $effect(() => {
    const mode = app.mode;
    const spell = app.settings.spellcheckEnabled;
    const lang = app.settings.spellcheckLanguage;
    const readOnly = app.editLocked; // C3 / C4 : pas de frappe pendant une bascule de workspace ni une mise à jour
    const img = imageUrl;
    if (!editor) return;
    editor.setOptions({
      doc: "",
      mode,
      spellcheck: spell,
      lang,
      readOnly,
      imageUrl: img,
      onChange: (text) => saver.schedule(text),
      onOpenLink: (raw, _kind, newTab) => openLink(raw, newTab),
      onSelection: onSel,
      onCursor: onCursor,
      onCommentClick: (id) => app.openComments(pageId, id, groupId),
      ...pasteOptions(),
      ...codeOptions(),
      ai: aiHost,
      noteKey: `${W}|${pageId}`,
    });
  });

  // Fichier modifié hors de l'app (ou liens réécrits) : recharger ; si des frappes
  // ne sont pas enregistrées, SUSPENDRE l'autosave (B1) et laisser choisir :
  // « Recharger » (version du disque) ou « Garder ma version » (envoi explicite).
  async function onDiskChange() {
    if (!saver.dirty) return void reloadContent();
    // Suspendre tout de suite, puis vérifier que le contenu a vraiment changé :
    // le watcher signale aussi un changement d'attributs (lecture seule…) ou
    // notre propre écriture. Contenu identique ⇒ pas de conflit.
    const wasSuspended = saver.isSuspended;
    saver.suspend();
    try {
      const p = await call(commands.getPage(W, pageId));
      missing = null; // F1 : le fichier est (de nouveau) là : réafficher l'article et son bandeau
      if (saveErrorKind === "notFound") {
        saveError = null;
        saveErrorKind = null;
      }
      if (!wasSuspended && !conflict && diskText !== null && p.content === diskText) {
        await saver.resume();
        return;
      }
    } catch {
      /* illisible : traiter comme un conflit */
    }
    conflict = true;
  }

  let ext0 = untrack(() => app.extVersion[pageId] ?? 0);
  $effect(() => {
    const v = app.extVersion[pageId] ?? 0;
    if (v === ext0) return;
    ext0 = v;
    untrack(onDiskChange);
  });

  let rw0 = untrack(() => app.rewriteVersion[pageId] ?? 0);
  $effect(() => {
    const v = app.rewriteVersion[pageId] ?? 0;
    if (v === rw0) return;
    rw0 = v;
    untrack(onDiskChange);
  });

  async function reloadFromDisk() {
    saver.discard();
    await saver.settled(); // un envoi en vol se termine avant de relire le disque (C-b)
    void reloadContent();
  }

  async function keepMine() {
    conflict = false;
    if (editor) await saver.resume(editor.text);
  }

  // Même page ouverte dans une autre colonne : suivre ses frappes enregistrées,
  // seulement si elles sont plus récentes que ce que ce panneau a chargé (B2).
  $effect(() => {
    const live = app.liveText[pageId];
    if (!editor || !shouldApplyLive(live, token, liveSeen)) return;
    untrack(() => {
      liveSeen = live.seq;
      if (!saver.dirty) editor!.setText(live.text);
    });
  });

  // Arbre relu (renommage, déplacement, nouvelles pages) : fil d'Ariane et liens entrants.
  let tv0 = untrack(() => app.treeVersion);
  $effect(() => {
    const v = app.treeVersion;
    if (v === tv0) return;
    tv0 = v;
    untrack(() => {
      void refreshSide();
      // F1 : page réapparue après une absence (enregistrement en notFound, ou
      // rechargement impossible) : relire le disque ; avec du texte en attente,
      // c'est un conflit à trancher (bandeau), jamais un écrasement silencieux.
      if ((saveErrorKind === "notFound" || missing) && app.index.has(pageId)) {
        if (saver.dirty) void onDiskChange();
        else void reloadContent();
      }
    });
  });

  let cv0 = untrack(() => app.commentsVersion[pageId] ?? 0);
  $effect(() => {
    const v = app.commentsVersion[pageId] ?? 0;
    if (v === cv0) return;
    cv0 = v;
    untrack(() => void refreshComments());
  });

  // Titre : affiché quand on ne l'édite pas.
  $effect(() => {
    const t = title;
    if (titleEl && document.activeElement !== titleEl) titleEl.textContent = t;
  });

  // « Nouvelle note » : sélectionner le titre pour le renommer.
  $effect(() => {
    if (app.renameFocus === pageId && titleEl && page) {
      app.renameFocus = null;
      titleEl.focus();
      const r = document.createRange();
      r.selectNodeContents(titleEl);
      const s = window.getSelection();
      s?.removeAllRanges();
      s?.addRange(r);
    }
  });

  async function commitTitle() {
    if (!titleEl) return;
    const t = (titleEl.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!t || t === title) {
      titleEl.textContent = title;
      return;
    }
    const m = await app.rename(pageId, t);
    if (titleEl && document.activeElement !== titleEl) titleEl.textContent = m?.title ?? title;
  }

  function titleKey(e: KeyboardEvent) {
    if (e.key === "Enter") {
      e.preventDefault();
      titleEl?.blur();
      editor?.focus();
    } else if (e.key === "Escape") {
      if (titleEl) titleEl.textContent = title;
      titleEl?.blur();
    }
  }

  // Position de la pilule, en coordonnées de la FENÊTRE (elle est en position fixe,
  // hors du découpage de `.scroll`) : `sel.rect` date de la dernière sélection ; le
  // défilement de `.scroll` ET le déplacement du panneau depuis (fenêtre
  // redimensionnée, barre latérale repliée, panneau voisin ajouté ou fermé) sont
  // compensés. Un changement de largeur de l'éditeur fait réémettre la sélection
  // (CodeMirror, geometryChanged). Bornage horizontal : FormatPill.
  /** Hauteur de la pilule (34 + 2×4) + son écart de 10 px avec la sélection. */
  const PILL_ROOM = 52;
  let scrollTop = $state(0);
  let selScrollTop = 0;
  let selOrigin = { left: 0, top: 0 }; // position de `.scroll` lors de la sélection
  let layoutTick = $state(0);
  let following = $state(false);
  let followTimer: ReturnType<typeof setTimeout> | undefined;
  function follow() {
    // Pendant le défilement / la mise en page, la pilule colle à la sélection (pas de rebond).
    following = true;
    clearTimeout(followTimer);
    followTimer = setTimeout(() => (following = false), 150);
  }
  function onCursor(s: CursorState) {
    cursor = s;
  }
  function onSel(info: SelectionInfo | null) {
    selScrollTop = scroller?.scrollTop ?? 0;
    const r = scroller?.getBoundingClientRect();
    selOrigin = { left: r?.left ?? 0, top: r?.top ?? 0 };
    scrollTop = selScrollTop;
    sel = info;
    noteScroll(); // frappe ou mise en page : l'ancre de défilement a pu bouger
  }
  function onScroll() {
    if (!scroller) return;
    scrollTop = scroller.scrollTop;
    follow();
    noteScroll();
  }
  function onLayout() {
    layoutTick++;
    follow();
  }
  $effect(() => {
    if (!scroller) return;
    const ro = new ResizeObserver(onLayout);
    ro.observe(scroller);
    return () => ro.disconnect();
  });
  const pill = $derived.by(() => {
    void layoutTick;
    if (!sel || !scroller) return null;
    const r = scroller.getBoundingClientRect();
    const dx = r.left - selOrigin.left;
    const dy = r.top - selOrigin.top - (scrollTop - selScrollTop);
    const top = sel.rect.top + dy;
    const bottom = sel.rect.bottom + dy;
    const left = sel.rect.left + dx;
    const right = sel.rect.right + dx;
    // Sélection sortie de la zone visible du panneau : pilule masquée.
    if (bottom < r.top || top > r.bottom || right < r.left || left > r.right) return null;
    // Pas la place au-dessus (sous l'en-tête du panneau) : pilule SOUS la sélection.
    const below = top - PILL_ROOM < r.top;
    // `area` : zone visible du panneau, que la liste du sélecteur de bloc ne quitte pas.
    return { x: (left + right) / 2, y: below ? bottom : top, below, area: { top: r.top, bottom: r.bottom } };
  });

  function comment() {
    if (!editor || !sel) return;
    const s = editor.selection();
    app.commentDraft = { pageId, anchor: makeAnchor(editor.lfText, s.from, s.to) };
    app.openComments(pageId, null, groupId);
  }

  // Maquette : l'emoji choisi vole de la grille jusqu'à l'icône de la page (380 ms).
  // L'icône est enregistrée D'ABORD (au clic, dans l'espace du clic : une fermeture
  // de fenêtre pendant le vol ne perd rien) ; la cible reste masquée pendant le vol
  // et réapparaît à jour, puis rebondit. Sans vol (« Retirer », animations coupées),
  // le rebond suit la mise à jour de l'icône.
  let iconBtn = $state<HTMLButtonElement | null>(null);
  function setIcon(e: string, from?: DOMRect) {
    picker = false;
    const reduced = motionReduced();
    const changed = e !== icon;
    const W = app.W;
    const save = () => app.setIcon(pageId, e, W);
    if (!from || reduced) {
      if (!reduced && changed) bounceFor = e;
      // Échec : rebond désarmé (sinon il partirait à un changement ultérieur vers `e`).
      void save().then((ok) => {
        if (!ok && bounceFor === e) bounceFor = null;
      });
      return;
    }
    saveThenFly(save, { text: e, kind: "emoji", from, target: () => iconBtn, anchor: "c", fs0: 19, hideTarget: true, done: (saved) => saved && changed && kickBounce() });
  }

  // Sélecteur d'icône de la page : racine Svelte à part dans `document.body`, flottant
  // (`position: fixed`) et ancré à l'icône, comme celui de l'arbre (TreeItem) :
  // au-dessus de la barre d'outils de mise en forme et des autres calques de la
  // colonne, jamais rogné par la colonne, toujours dans la fenêtre (`placeFloating`).
  // Démonté avec le panneau ; refermé si la page défile (l'icône file).
  $effect(() => {
    if (!picker) return;
    const host = document.createElement("div");
    document.body.appendChild(host);
    const cmp = untrack(() =>
      mount(EmojiPicker, {
        target: host,
        props: {
          anchor: () => iconBtn,
          onPick: setIcon,
          onRemove: () => setIcon(isFolder ? DEFAULT_FOLDER_ICON : DEFAULT_PAGE_ICON),
          onClose: () => (picker = false),
          suggest: aiOn ? suggestEmojis : undefined,
        },
      }),
    );
    return () => {
      void unmount(cmp);
      host.remove();
    };
  });

  // Maquette : le texte d'un lien suivi vole jusqu'au titre du panneau qu'il ouvre
  // (taille et couleur du titre, 380 ms), titre masqué pendant le vol. Seulement si
  // un nouveau panneau s'est ouvert à droite de cette colonne, dans le même onglet.
  let linkSrc: { el: HTMLElement; at: number } | null = null;
  // Clic dans le blanc de la page, hors du texte : sous le texte, entre le texte
  // et les encadrés (écart de l'article), sous les encadrés (marge basse de
  // l'article, fond de `.scroll`), dans les marges. CodeMirror n'écoute la
  // souris que sur `.cm-content`, qui n'a que la hauteur du texte (pas
  // d'étirement : les encadrés restent juste sous le texte) ; sans ce relais le
  // clic n'atteindrait pas l'éditeur et la frappe suivante partirait dans le
  // vide. Curseur posé et éditeur focalisé ; `preventDefault` : sinon le
  // navigateur retire aussitôt le focus (élément visé non focalisable). Ni les
  // boutons, ni le titre, ni les encadrés, ni les poignées de tableau ou les
  // bulles de CodeMirror (cibles exactes seulement), ni ce qui est au-dessus de
  // l'éditeur, ni la barre de défilement de `.scroll` (même cible : `scroller`).
  // Rien en lecture seule (bascule de workspace), ni avec Maj / Ctrl / Alt /
  // Méta (extension de sélection, clics spéciaux : laissés au navigateur).
  // Limite connue : un glisser commencé dans le blanc (marges, sous le texte)
  // place le curseur mais ne sélectionne pas (la sélection à la souris de
  // CodeMirror ne démarre que sur `.cm-content`) ; un glisser commencé dans le
  // texte se prolonge normalement dans le blanc.
  let article = $state<HTMLElement | null>(null);
  /** Clic sur une barre de défilement de `.scroll` (verticale ou horizontale). */
  function onScrollbar(el: HTMLElement, e: MouseEvent): boolean {
    if (!el.clientWidth && !el.clientHeight) return false; // sans mise en page (jsdom)
    const r = el.getBoundingClientRect();
    return e.clientX >= r.left + el.clientLeft + el.clientWidth || e.clientY >= r.top + el.clientTop + el.clientHeight;
  }
  function blankDown(e: MouseEvent) {
    if (!editor || !host || e.button !== 0 || e.defaultPrevented) return;
    if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;
    if (editorReadOnly(editor)) return;
    const t = e.target;
    if (t !== scroller && t !== article && t !== host && !editor.isChrome(t)) return;
    if (scroller && t === scroller && onScrollbar(scroller, e)) return;
    if (e.clientY < host.getBoundingClientRect().top) return;
    e.preventDefault();
    editor.focusAt(e);
  }
  function noteLink(e: Event) {
    const el = (e.target as Element | null)?.closest?.<HTMLElement>(".cm-wl, .cm-link");
    if (el) linkSrc = { el, at: performance.now() };
  }
  /** Onglet actif de la zone de ce panneau (`null` si la zone est partie). */
  const groupTab = () => {
    const g = app.layout.groups.find((x) => x.id === groupId);
    return g && g.active >= 0 ? (g.tabs[g.active] ?? null) : null;
  };
  const nextColumn = () => {
    const t = groupTab();
    return t ? columnsOf(t)[column + 1] : undefined;
  };

  function flyToPane(src: HTMLElement, text: string, before: string | undefined, tabBefore: string | undefined) {
    if (!src.isConnected || !text || groupTab()?.id !== tabBefore) return;
    const after = nextColumn();
    if (!after || after === before) return;
    const cs = getComputedStyle(src);
    fly({
      text,
      kind: "text",
      from: src.getBoundingClientRect(),
      // Panneau d'arrivée cherché dans la zone de ce panneau seulement.
      target: () => scroller?.closest(".cols")?.querySelector<HTMLElement>(`:scope > section[data-col="${column + 1}"] h1`) ?? null,
      anchor: "tl",
      fs0: parseFloat(cs.fontSize) || 17,
      c0: cs.color,
      hideTarget: true,
      reduced: motionReduced(),
      done: () => {},
    });
  }

  async function openLink(raw: string, newTab: boolean) {
    const src = !newTab && linkSrc && performance.now() - linkSrc.at < 1000 ? linkSrc.el : null;
    linkSrc = null;
    const before = nextColumn();
    const tabBefore = groupTab()?.id;
    await app.followLink(pageId, column, raw, newTab, groupId);
    if (src) flyToPane(src, src.textContent?.trim() ?? "", before, tabBefore);
  }

  function openFrom(e: MouseEvent, id: string, text: string) {
    const src = e.currentTarget as HTMLElement;
    const before = nextColumn();
    const tabBefore = groupTab()?.id;
    app.openPane(column, id, groupId);
    flyToPane(src, text, before, tabBefore);
  }

  // Maquette : l'icône choisie rebondit (bounce .42 s) quand elle arrive dans la
  // page (les autres occurrences pulsent, voir PageIcon).
  const BOUNCE_MS = 450;
  let bounceFor: string | null = null;
  let bounce = $state(0);
  let bounceTimer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => {
    const now = icon;
    untrack(() => {
      if (bounceFor === null || now !== bounceFor) return;
      bounceFor = null;
      kickBounce();
    });
  });
  function kickBounce() {
    if (!iconBtn?.isConnected) return; // panneau démonté (fin de vol tardive) : pas de minuteur orphelin
    bounce++;
    clearTimeout(bounceTimer);
    bounceTimer = setTimeout(() => (bounce = 0), BOUNCE_MS);
  }
  $effect(() => () => clearTimeout(bounceTimer));

  // Fichiers de l'Explorateur déposés sur l'éditeur (zone `data-file-drop="editor"`) :
  // copiés à côté du `.md` (`app.attachDropped`, qui transmet les fichiers pendant
  // l'événement), liens insérés à la position du dépôt suivie pendant la copie.
  // En copie, avec leurs jetons : Ctrl+Z / Ctrl+Y passent par les mêmes rappels
  // que le collage (`pasteOptions`) ; jetons relâchés si l'insertion échoue.
  const editorReadOnly = (ed: MarkdownEditor) => app.editLocked || ed.view.state.readOnly;

  function fileDragOver(e: DragEvent) {
    // Après la garde (capture, « copy ») : refus visible si l'éditeur est en lecture seule.
    if (!hasFiles(e.dataTransfer) || !e.dataTransfer) return;
    if (!editor || editorReadOnly(editor)) e.dataTransfer.dropEffect = "none";
  }

  function fileDrop(e: DragEvent) {
    if (!hasFiles(e.dataTransfer)) return; // glisser de texte interne : CodeMirror
    const ed = editor;
    if (!ed) return;
    void dropOnEditor(
      {
        currentPageId: () => (editor === ed && app.W === W ? pageId : null),
        readOnly: () => editorReadOnly(ed),
        dropPos: (ev) => ed.dropPos(ev),
        trackPos: (pos) => ed.trackPos(pos),
        insertLinks: (at, links, tokens) => ed.insertLinks(at, links, tokens),
      },
      { clientX: e.clientX, clientY: e.clientY, shiftKey: e.shiftKey, files: e.dataTransfer?.files },
      {
        attach: (id, files, mode) => app.attachDropped(id, files, mode),
        release: (tokens) => app.releasePasteTokens(W, tokens),
        toast: (kind, text) => app.toast(kind, text),
        copy: copyToClipboard,
      },
    );
  }

  // Panneau détruit (onglet changé, panneau remplacé ou replié…) : le texte non
  // enregistré n'est jamais abandonné en silence (C-a). En conflit ou en échec,
  // il est gardé dans le store (brouillon) et repris au remontage de la page ;
  // sinon il est envoyé, et gardé de même si l'envoi échoue.
  onDestroy(() => {
    clearTimeout(followTimer);
    cancelAnimationFrame(scrollRaf);
    // Changement de page, panneau fermé : la demande IA de la pilule est annulée
    // (rien n'a été écrit dans le document), l'éditeur quitte le service.
    try {
      editor?.aiAbort();
    } catch (e) {
      console.error(e);
    }
    unregisterAi?.();
    unregisterAi = null;
    // Fenêtres Mermaid fermées d'abord : leurs frappes en attente entrent dans
    // le document avant l'instantané et la lecture du texte à enregistrer.
    try {
      editor?.closeWindows();
    } catch (e) {
      console.error(e);
    }
    // Mémoire de l'onglet (viewStates.shouldRemember). Valeurs notées pendant la
    // vie du panneau (défilement) ou par l'éditeur (focus) : le DOM est déjà
    // retiré ici. Jamais bloquant : la suite protège le texte.
    try {
      if (editor && shouldRemember({ tabs: allTabs(app.layout), tabId, column, pageId, sameWorkspace: app.W === W, abandoned: app.abandoned.has(pageId) })) {
        viewStates.save(viewKey(tabId, column, pageId), { editor: editor.snapshot(), scroll: scrollKeeper.value, W });
      }
    } catch (e) {
      console.error(e);
    }
    const local = editor?.text ?? null;
    const sameWs = app.W === W;
    const keep = (error: string | null) => {
      if (local !== null && !app.abandoned.has(pageId) && !sameWs) {
        app.toast("warn", `« ${title} » : modification non enregistrée, l'espace de travail a changé.`);
      }
      // R1 : pas de brouillon pour une page introuvable (il échouerait à l'infini).
      const ok = shouldKeepDraft({ hasText: local !== null, abandoned: app.abandoned.has(pageId), sameWorkspace: sameWs, errorKind: saveErrorKind });
      if (!ok) return;
      app.stashDraft(pageId, { text: local!, conflict: conflict || saver.isSuspended, error, W });
      // F1 : page introuvable ou absente de l'arbre : brouillon gardé, purgé
      // seulement si la disparition est confirmée.
      if (needsCheck(saveErrorKind) || !app.index.has(pageId)) app.draftKeeper.check(pageId);
    };
    if (saver.isSuspended || saver.state === "error") {
      app.savers.delete(saver); // le brouillon prend le relais
      keep(saveError);
    } else if (saver.dirty) {
      // Reste dans app.savers jusqu'à la fin de l'envoi : une fermeture de
      // fenêtre pendant ce délai l'attend (flushAll).
      app.leavingSavers.add(saver);
      void saver
        .flush()
        .then((ok) => {
          if (!ok) keep(saveError);
        })
        .finally(() => {
          app.savers.delete(saver);
          app.leavingSavers.delete(saver);
        });
    } else {
      app.savers.delete(saver);
    }
    editor?.destroy();
    editor = null;
  });
</script>

<!-- Titre éditable : à droite de l'icône (variante « main »), sous l'icône (panneau empilé). -->
<svelte:window onresize={onLayout} />

{#snippet titleH1()}
  <h1
    bind:this={titleEl}
    contenteditable="plaintext-only"
    spellcheck="false"
    aria-label="Titre de la page"
    onblur={commitTitle}
    onkeydown={titleKey}
  ></h1>
{/snippet}

<section
  class="pane"
  class:main={variant === "main"}
  class:pane-stacked={variant === "stacked"}
  class:paneIn={entering}
  onanimationend={(e) => e.target === e.currentTarget && (entering = false)}
  data-col={column}
  aria-label={title}
  data-page={title}
  data-save-state={saveState}
>
  <div class="head">
    <span class="crumb">{crumbText} /</span><span class="cur"><PageIcon icon={icon} folder={isFolder} size={13} /> {title}</span>
    <div class="tools">
      <!-- Indicateur d'enregistrement. Page principale : testid, et seul « Enregistré »
           est annoncé (zone role="status" toujours présente) ; « Enregistrement… »
           reviendrait à chaque rafale de frappe. Panneau empilé : visuel seulement
           (aria-hidden), pour ne pas doubler les annonces de la page principale. -->
      <span class="save" data-testid={variant === "main" ? "save-indicator" : undefined} aria-hidden={variant === "main" ? undefined : "true"}>
        {#if saveState === "pending" || saveState === "saving"}
          <span class="sv" aria-hidden="true"><span class="dotp"></span>Enregistrement…</span>
        {/if}
        <span role={variant === "main" ? "status" : undefined} class="svs">
          {#if saved && saveState === "idle"}
            <span class="sv fadein"
              ><svg class="savedchk" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6.2l2.3 2.3 4.7-5"></path></svg>Enregistré</span
            >
          {/if}
        </span>
      </span>
      {#if variant === "main"}
        <div role="group" aria-label="Mode de l'éditeur" class="seg">
          <button type="button" class="u" aria-pressed={app.mode === "rich"} onclick={() => app.setMode("rich")}>Richtext</button>
          <button type="button" class="u" aria-pressed={app.mode === "markdown"} onclick={() => app.setMode("markdown")}>Markdown</button>
        </div>
      {/if}
      <button
        type="button"
        class="u ib"
        class:on={app.commentsPage === pageId}
        aria-label="Commentaires ({openThreads.length})"
        title="Commentaires"
        onclick={() => (app.commentsPage === pageId ? (app.commentsPage = null) : app.openComments(pageId, null, groupId))}
        data-testid="comments-button"
      >
        <Svg name="comment" size={16} color={openThreads.length ? "var(--accent)" : "var(--text-2)"} />
        {#if openThreads.length}<span class="badge">{openThreads.length}</span>{/if}
      </button>
      {#if variant === "main"}
        <button type="button" class="u ib" aria-label={isFav ? "Retirer des épinglées" : "Épingler"} aria-pressed={isFav} title={isFav ? "Épinglée" : "Épingler"} onclick={() => app.toggleFavorite(pageId)} data-testid="pin-button">
          <Svg name={isFav ? "star" : "star-outline"} size={16} color={isFav ? "var(--accent)" : "var(--text-2)"} />
        </button>
      {:else}
        <button type="button" class="u ib" aria-label="Fermer le panneau" onclick={() => app.closePane(column, groupId)} data-testid="close-pane">
          <Svg name="close-lg" size={14} color="var(--text-2)" />
        </button>
      {/if}
    </div>
  </div>

  {#if variant === "main" && !missing}
    <FormatToolbar
      {cursor}
      disabled={app.editLocked}
      onFormat={(f) => editor?.format(f)}
      onLine={(f) => editor?.line(f)}
      onBlock={(k) => editor?.block(k)}
      onDiagram={() => editor?.diagramGallery()}
      onTable={() => editor?.tablePicker()}
      readOnly={app.editLocked}
      onColor={(c) => editor?.color(c)}
      onLink={() => editor?.link()}
      onRule={() => editor?.rule()}
    />
  {/if}
  <div class="scroll" role="presentation" bind:this={scroller} onscroll={onScroll} onmousedowncapture={noteLink} onmousedown={blankDown} onclickcapture={noteLink} onkeydowncapture={() => (linkSrc = null)}>
    {#if missing}
      <div class="missing">
        <p>{missing}</p>
        {#if variant === "stacked"}<button type="button" class="u btn" onclick={() => app.closePane(column, groupId)}>Fermer le panneau</button>{/if}
      </div>
    {:else}
      {#if variant === "main"}
        <div class="iconrow {enterCls}">
          <button type="button" class="u bigicon" bind:this={iconBtn} class:empty={isDefaultIcon(icon)} onclick={() => (picker = !picker)} aria-label="Changer l'icône de la note" aria-haspopup="dialog" aria-expanded={picker} title="Changer l'icône">
            {#key bounce}{#if isDefaultIcon(icon)}<span class:bounce={bounce > 0}>＋</span>{:else}<span class="ico" class:bounce={bounce > 0}>{icon}</span>{/if}{/key}
          </button>
          {@render titleH1()}
        </div>
      {/if}
      <article class={enterCls} bind:this={article}>
        <div class="edited">
          {page ? editedLabel(page.updatedAt) : ""}
        </div>
        {#if variant === "stacked"}
          <div class="relative">
            <button type="button" class="u midicon" bind:this={iconBtn} onclick={() => (picker = !picker)} aria-label="Changer l'icône de la note" aria-haspopup="dialog" aria-expanded={picker}>
              {#key bounce}{#if isDefaultIcon(icon)}<span class="plus" class:bounce={bounce > 0}>＋</span>{:else}<span class="ico" class:bounce={bounce > 0}>{icon}</span>{/if}{/key}
            </button>
          </div>
          {@render titleH1()}
        {/if}

        {#if conflict}
          <div class="banner" role="alert" data-testid="conflict-banner">
            <span>Cette page a été modifiée hors de l'app pendant que vous écriviez.</span>
            <button type="button" class="u btn sm" onclick={reloadFromDisk} data-testid="conflict-reload">Recharger</button>
            <button type="button" class="u btn sm ghost" onclick={keepMine} data-testid="conflict-keep">Garder ma version</button>
          </div>
        {/if}
        {#if saveError}
          <div class="banner err" role="alert" data-testid="save-error">
            <span>Non enregistré — {saveError}</span>
            <button type="button" class="u btn sm" onclick={() => void saver.flush()} data-testid="save-retry">Réessayer</button>
          </div>
        {/if}

        <div
          class="editor"
          bind:this={host}
          data-testid="editor"
          data-file-drop="editor"
          role="presentation"
          onfocusin={onEditorFocus}
          ondragover={fileDragOver}
          ondrop={fileDrop}
        ></div>
        {#if aiOn && app.mode === "rich" && !app.editLocked && page}
          <button type="button" class="u aiend" onclick={writeAtEnd} title="Écrire avec l'IA à la fin de la note" data-testid="ai-write-end"
            ><AiOrb state="idle" size={18} label="Assistant" /><span>Écrire avec l'IA</span></button
          >
        {/if}

        {#if isFolder && children.length}
          <div class="box">
            <div class="bh">Dans ce dossier</div>
            {#each children as c (c.id)}
              <button type="button" class="u bl" onclick={(e) => openFrom(e, c.id, c.title)}><PageIcon icon={c.icon} folder={c.isFolder} size={13} /> {c.title}</button>
            {/each}
          </div>
        {/if}
        {#if sources.length}
          <div class="box" data-testid="backlinks">
            <div class="bh">Lié depuis</div>
            {#each sources as b (b.source.id)}
              <button type="button" class="u bl" title={b.context} onclick={(e) => openFrom(e, b.source.id, b.source.title)}>{b.source.title}</button>
            {/each}
          </div>
        {/if}
      </article>
      {#if pill && sel}
        <FormatPill
          x={pill.x}
          y={pill.y}
          below={pill.below}
          area={pill.area}
          follow={following}
          active={sel.active}
          block={cursor?.block ?? "paragraph"}
          onInline={(f) => editor?.format(f)}
          onLine={(f) => editor?.line(f)}
          onBlock={(k) => editor?.block(k)}
          onDiagram={() => editor?.diagramGallery()}
          onTable={() => editor?.tablePicker()}
          readOnly={app.editLocked}
          insertBlocked={!!cursor?.insertBlocked}
          onComment={comment}
          onAi={aiOn ? aiAction : undefined}
          ai={sel.ai}
          aiBlocked={sel.aiBlocked}
          aiSuggestion={aiOn && sel.aiChart ? { label: "Faire un graphique", run: () => editor?.aiChart() } : null}
          onAiStop={() => editor?.aiStop()}
          onAiKeep={() => editor?.aiKeep()}
          onAiDiscard={() => editor?.aiDiscard()}
        />
      {/if}
    {/if}
  </div>
</section>

<style>
  .pane {
    flex: 999 1 420px;
    min-width: 0;
    min-height: 0;
    background: var(--surface);
    border-radius: 14px;
    display: flex;
    flex-direction: column;
  }
  .pane-stacked {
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
    overflow: hidden;
    text-overflow: ellipsis;
    flex: 0 1 auto;
    min-width: 0;
  }
  .cur {
    font-size: 13px;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
  }
  .tools {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 4px;
  }
  /* Indicateur d'enregistrement de la maquette (pastille qui pulse, coche qui se dessine). */
  .save {
    display: flex;
    align-items: center;
    min-width: 64px;
    margin-right: 6px;
    font-size: 12px;
    color: var(--muted);
  }
  .svs,
  .sv {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  @keyframes pulseDot {
    0%,
    100% {
      transform: scale(0.7);
      opacity: 0.5;
    }
    50% {
      transform: scale(1.15);
      opacity: 1;
    }
  }
  @keyframes draw {
    to {
      stroke-dashoffset: 0;
    }
  }
  .dotp {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--accent);
    animation: pulseDot 1s ease-in-out infinite;
  }
  /* Animations coupées : pastille fixe plutôt qu'un clignotement à 0,01 ms. */
  :global(html[data-motion="off"]) .dotp {
    animation: none;
  }
  @media (prefers-reduced-motion: reduce) {
    :global(html[data-motion="system"]) .dotp {
      animation: none;
    }
  }
  .savedchk path {
    fill: none;
    stroke: var(--accent);
    stroke-width: 1.8;
    stroke-linecap: round;
    stroke-linejoin: round;
    stroke-dasharray: 12;
    stroke-dashoffset: 12;
    animation: draw 0.3s cubic-bezier(0.2, 0.8, 0.2, 1) 0.05s forwards;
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
    padding: 0 10px;
    color: var(--muted);
    display: flex;
    align-items: center;
    border-radius: 7px;
  }
  .seg button[aria-pressed="true"] {
    background: var(--surface);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
    font-weight: 600;
    color: var(--text);
  }
  .ib {
    position: relative;
    width: 36px;
    height: 36px;
    border-radius: 8px;
    display: grid;
    place-content: center;
  }
  .ib:hover,
  .ib.on {
    background: var(--hover);
  }
  .badge {
    position: absolute;
    top: 3px;
    right: 2px;
    min-width: 15px;
    height: 15px;
    padding: 0 4px;
    border-radius: 999px;
    background: var(--accent);
    color: #fff;
    font-size: 10px;
    font-weight: 700;
    display: grid;
    place-content: center;
  }
  .scroll {
    position: relative;
    flex: 1;
    min-height: 0;
    overflow: auto;
    /* Colonne : l'article descend au moins jusqu'au bas de la fenêtre (voir `article::after`). */
    display: flex;
    flex-direction: column;
  }
  /* Pleine largeur du panneau (plus de colonne de 640 px héritée de la maquette) :
     seules les marges intérieures, les mêmes pour l'icône, le titre, « Modifié »,
     le texte et les encadrés (40 px ; 36 px en panneau empilé), bornent le texte. */
  .iconrow {
    position: relative;
    box-sizing: border-box;
    padding: 32px 40px 0;
    display: flex;
    align-items: center;
    gap: 14px;
  }
  .iconrow h1 {
    min-width: 0;
  }
  .bigicon {
    flex: 0 0 auto;
    width: 64px;
    height: 64px;
    border-radius: 14px;
    display: grid;
    place-content: center;
    font-size: 44px;
    line-height: 1;
  }
  .bigicon.empty {
    font-size: 30px;
    color: var(--muted);
  }
  .bigicon:hover,
  .midicon:hover {
    background: var(--hover);
  }
  /* La page occupe au moins la hauteur visible : l'article s'étire (flex 1) mais
     SES éléments restent en haut (texte, puis encadrés « Dans ce dossier » / « Lié
     depuis » juste sous le texte) ; le reste est un bouche-trou (`::after`), qui
     remplace la marge basse (48 px avec l'écart). Un clic dessus vise l'article :
     relais `blankDown`, curseur en fin de document ; curseur de texte au survol.
     `.cm-editor` n'est pas étiré. */
  article {
    flex: 1 0 auto;
    padding: 12px 40px 0;
    display: flex;
    flex-direction: column;
    gap: 20px;
  }
  article::after {
    content: "";
    flex: 1 0 auto;
    min-height: 28px;
    cursor: text;
  }
  .pane-stacked article {
    padding: 40px 36px 0;
    gap: 18px;
  }
  .pane-stacked article::after {
    min-height: 30px;
  }
  .edited {
    font-size: 13px;
    color: var(--muted);
    min-height: 18px;
  }
  .relative {
    position: relative;
  }
  .midicon {
    font-size: 36px;
    line-height: 1;
    border-radius: 10px;
    padding: 2px;
    margin-left: -2px;
  }
  .plus {
    font-size: 24px;
    color: var(--muted);
  }
  h1 {
    margin: 0;
    font-size: 40px;
    line-height: 1.05;
    font-weight: 700;
    letter-spacing: -0.025em;
    outline: none;
    color: var(--text);
    word-break: break-word;
  }
  .pane-stacked h1 {
    font-size: 34px;
    letter-spacing: -0.02em;
  }
  h1:focus {
    box-shadow: 0 2px 0 var(--accent-line);
  }
  .main .editor {
    margin-top: 22px;
  }
  /* « Écrire avec l'IA » : discret sous la note, plus visible au survol. */
  .aiend {
    /* Largeur du libellé seulement : étiré (élément flex de l'article), le bouton
       couvrait toute la ligne sous le texte et un clic à côté lançait l'IA au lieu
       de placer le curseur. */
    align-self: flex-start;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-top: 10px;
    padding: 3px 8px 3px 4px;
    border-radius: 999px;
    font-size: 12.5px;
    color: var(--muted);
    opacity: 0.55;
    transition:
      opacity 0.15s,
      background 0.15s;
  }
  .aiend:hover,
  .aiend:focus-visible {
    opacity: 1;
    background: var(--hover);
  }
  .box {
    margin-top: 12px;
    padding: 14px 16px;
    border-radius: 10px;
    background: var(--soft);
    font-size: 13px;
    color: var(--text-2);
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
  }
  .bh {
    font-weight: 600;
    margin-bottom: 2px;
  }
  .bl {
    color: var(--accent);
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .bl:hover {
    text-decoration: underline;
  }
  .banner {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    padding: 10px 12px;
    border-radius: 10px;
    background: var(--accent-soft);
    color: var(--text);
    font-size: 13px;
  }
  .banner span {
    flex: 1 1 200px;
  }
  .banner.err {
    background: var(--surface-2);
    border-left: 3px solid var(--danger);
  }
  .btn {
    min-height: 32px;
    padding: 0 12px;
    border-radius: 8px;
    background: var(--surface);
    font-weight: 600;
    font-size: 13px;
  }
  .btn.ghost {
    background: transparent;
  }
  .missing {
    padding: 40px;
    color: var(--muted);
  }
</style>
