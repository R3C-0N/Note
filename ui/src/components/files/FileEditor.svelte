<script lang="ts">
  // Éditeur d'un onglet de la fenêtre « Fichiers » (mode fichier simple,
  // décisions du 16/12/2026) : `.md` dans l'éditeur Markdown habituel (§ 4),
  // frontmatter affiché tel quel (§ 12) ; `.txt` dans un CodeMirror sans
  // décoration. Aucun bloc de code exécutable (§ 8), aucun lien entre pages.
  import { onMount, untrack } from "svelte";
  import { MarkdownEditor, type EditorMode, type EditorOptions, type TrackedPos } from "../../lib/markdown/editor";
  import { PlainEditor } from "../../lib/files/plainEditor";
  import { filePasteImage } from "../../lib/files/transport";
  import type { FilesStore, FileTab } from "../../lib/files/store.svelte";
  import { attachmentUrl } from "../../lib/attachments";
  import { confirmLargeText, type PastePlan } from "../../lib/editorPaste";
  import { errorText } from "../../lib/api";
  import { ai, type AiEditorApi } from "../../lib/ai/service.svelte";

  let {
    store,
    tab,
    mode,
    spellcheck,
    lang,
    active,
  }: {
    store: FilesStore;
    tab: FileTab;
    mode: EditorMode;
    spellcheck: boolean;
    lang: string;
    /** Onglet affiché (les autres restent montés : historique d'annulation gardé). */
    active: boolean;
  } = $props();

  let host: HTMLElement;
  let md: MarkdownEditor | null = null;
  let plain: PlainEditor | null = null;
  let opts: EditorOptions | null = null;

  const id = untrack(() => tab.id);
  const readOnly = $derived(!!tab.view.readOnly);

  /** Aperçu des images : `noteatt` avec l'id du fichier, dossier du fichier pour racine (§ 8). */
  function imageUrl(dest: string): string | null {
    return attachmentUrl(id, tab.view.name, dest);
  }

  onMount(() => {
    const t = untrack(() => tab);
    if (t.view.kind === "markdown") {
      opts = {
        doc: t.text,
        mode: untrack(() => mode),
        spellcheck: untrack(() => spellcheck),
        lang: untrack(() => lang),
        readOnly: !!t.view.readOnly,
        // Rust envoie le texte en LF et rétablit les fins de ligne du fichier (§ 6).
        defaultEol: "\n",
        frontmatter: true,
        imageUrl,
        onChange: (text) => store.edit(id, text),
        onOpenLink: () => store.toast("info", "Les liens entre pages ne fonctionnent que dans un espace (« Ajouter à un espace »)."),
        onSelection: () => {},
        onCommentClick: () => {},
        onPasteFiles: (plan, at) => void paste(plan, at),
        onPasteRefused: () => store.toast("warn", "Fichier en lecture seule : rien n'a été collé."),
      };
      md = new MarkdownEditor(host, opts);
    } else {
      plain = new PlainEditor(host, {
        doc: t.text,
        readOnly: !!t.view.readOnly,
        spellcheck: untrack(() => spellcheck),
        lang: untrack(() => lang),
        onChange: (text) => store.edit(id, text),
      });
    }
    const api: AiEditorApi = {
      getText: () => md?.lfText ?? plain?.lfText ?? "",
      insertAtCursor: (text) => (md ? md.insertAtCursor(text) : (plain?.insertAtCursor(text) ?? false)),
      isReadOnly: () => !!tab.view.readOnly,
      focus: () => (md ?? plain)?.focus(),
    };
    const unregister = ai.registerEditor(`files:${id}`, id, api, store.aiWorkspaceId);
    return () => {
      unregister();
      md?.destroy();
      plain?.destroy();
      md = plain = null;
    };
  });

  // Texte relu sur le disque (« Recharger », modification externe) : remplace
  // celui de l'éditeur hors historique, sans relancer d'enregistrement.
  let seenSeq = untrack(() => tab.reloadSeq);
  $effect(() => {
    const seq = tab.reloadSeq;
    if (seq === seenSeq) return;
    seenSeq = seq;
    untrack(() => {
      md?.setText(tab.text);
      plain?.setText(tab.text);
    });
  });

  // Mode, orthographe et lecture seule suivent l'en-tête et les réglages.
  $effect(() => {
    const next = { mode, spellcheck, lang, readOnly };
    untrack(() => {
      if (md && opts) {
        opts = { ...opts, ...next };
        md.setOptions(opts);
      }
      plain?.setReadOnly(next.readOnly);
    });
  });

  // Onglet activé : focus dans l'éditeur, qui devient la cible de l'assistant.
  $effect(() => {
    if (!active) return;
    untrack(() => {
      ai.touchEditor(`files:${id}`);
      queueMicrotask(() => (md ?? plain)?.focus());
    });
  });

  /**
   * Images collées (§ 9) : octets envoyés à `file_paste_image`, qui les écrit
   * dans `<nom>.assets/` ; liens insérés en une fois à la position du collage.
   * Fichiers autres qu'images et images web : non pris en charge hors espace.
   */
  async function paste(plan: PastePlan, at: TrackedPos) {
    const ed = md;
    try {
      if (!ed) return;
      const notes: string[] = [];
      const others = plan.files.filter((f) => !plan.images.includes(f));
      if (others.length) notes.push(`${others.length > 1 ? "Fichiers non collés" : "Fichier non collé"} : seules les images se collent dans un fichier ouvert hors espace.`);
      if (plan.remoteImages.length) notes.push("Images web non collées : elles ne sont pas téléchargées dans un fichier ouvert hors espace.");
      const sends = [
        ...plan.images.map((f) => ({ name: f.name, bytes: async () => new Uint8Array(await f.arrayBuffer()) })),
        ...plan.dataImages.map((d) => ({ name: "image", bytes: async () => d.decode() })),
      ];
      let go = sends.length > 0;
      if (go && plan.needsConfirmLarge) {
        const c = confirmLargeText(sends.length, plan.totalUnpathedBytes);
        go = window.confirm(`${c.title}\n\n${c.message}`);
        if (!go) notes.push("Collage des images annulé.");
      }
      const links: string[] = [];
      const failed: string[] = [];
      if (go) {
        for (const s of sends) {
          try {
            const r = await filePasteImage(id, await s.bytes(), plan.needsConfirmLarge);
            if (r.status === "ok") links.push(r.data.link);
            else failed.push(`${s.name} (${r.error.message})`);
          } catch (e) {
            failed.push(`${s.name} (${errorText(e)})`);
          }
        }
      }
      if (failed.length) notes.push(`${failed.length > 1 ? "Images non collées" : "Image non collée"} : ${failed.slice(0, 3).join(", ")}.`);
      if (links.length && (md !== ed || !ed.insertLinks(at, links))) {
        notes.push("Images enregistrées à côté du fichier, mais le texte a changé entre-temps : liens non insérés.");
      }
      notes.forEach((n) => store.toast("warn", n));
    } finally {
      at.release();
    }
  }
</script>

<div class="file-editor" class:plain={tab.view.kind === "text"} hidden={!active} data-testid="file-editor" data-file-id={id}>
  <div class="editor" bind:this={host} data-testid="editor" data-file-drop="editor" role="presentation" onfocusin={() => ai.touchEditor(`files:${id}`)}></div>
</div>

<style>
  .file-editor {
    max-width: 860px;
    margin: 0 auto;
    padding: 28px 48px 120px;
  }
  .file-editor[hidden] {
    display: none;
  }
  .plain .editor :global(.cm-content) {
    font-family: var(--mono);
    font-size: 13.5px;
  }
</style>
