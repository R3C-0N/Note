<script module lang="ts">
  // « Changer l'icône… » du menu contextuel (Sidebar) : la ligne visée ouvre son sélecteur.
  let iconRequest = $state<string | null>(null);
  /** Ouvre le sélecteur d'icône de la ligne `id` (page ou dossier visible dans l'arbre). */
  export function openIconPicker(id: string) {
    iconRequest = id;
  }
</script>

<script lang="ts">
  // Ligne de l'arbre : dossier (icône modifiable + nom + compteur + chevron, maquette), page
  // (icône modifiable + nom) ou pièce jointe (icône selon l'extension, nom complet ; ni
  // icône modifiable ni chevron). Clic sur l'icône : sélecteur ; clic sur le nom : ouvrir.
  // Nom tronqué : infobulle maison de la barre latérale (`data-tip-host` / `data-trunc`,
  // voir `lib/tooltip.svelte.ts`), pas de `title` natif.
  // Glisser-déposer : `drag` (contrôleur partagé, transmis récursivement) ; dépliage animé.
  import { mount, onMount, unmount, untrack } from "svelte";
  import { app, motionReduced } from "../lib/app.svelte";
  import { saveThenFly } from "../lib/fly";
  import { call, commands, DEFAULT_FOLDER_ICON, DEFAULT_PAGE_ICON, type TreeNode } from "../lib/api";
  import { ai } from "../lib/ai/service.svelte";
  import { emojiNoteText, parseEmojis } from "../lib/markdown/aiSlash";
  import { fileIcon } from "../lib/fileIcon";
  import { dismissTips } from "../lib/tooltip.svelte";
  import type { TreeDrag } from "../lib/treeDrag.svelte";
  import EmojiPicker from "./EmojiPicker.svelte";
  import PageIcon from "./PageIcon.svelte";
  import Svg from "./Svg.svelte";
  import Self from "./TreeItem.svelte";

  let {
    node,
    depth,
    activeId,
    onMenu,
    drag,
  }: { node: TreeNode; depth: number; activeId: string | null; onMenu: (e: MouseEvent, n: TreeNode) => void; drag: TreeDrag } = $props();

  let picker = $state(false);
  const expanded = $derived(app.expanded.includes(node.id));
  const containsActive = $derived(!!activeId && activeId !== node.id && isAncestor(node, activeId));
  const hint = $derived(drag.hintFor(node.id));
  const indent = $derived(node.isFolder ? 4 + depth * 22 : depth === 0 ? 4 : 36 + (depth - 1) * 22);
  // Trait d'insertion « après » un dossier déplié non vide : au niveau de ses enfants.
  const dropIndent = $derived(node.isFolder && hint === "after" && expanded && node.children.length ? 36 + depth * 22 : indent);

  // Enfants montés au premier dépliage seulement ; débordement visible une fois
  // l'animation finie (sélecteur d'icône d'un sous-dossier).
  let mounted = $state(false);
  let settled = $state(false);
  $effect(() => {
    if (expanded) mounted = true;
    else settled = false;
  });
  onMount(() => {
    if (expanded) settled = true;
  });
  // Secours si `transitionend` n'arrive pas (transition interrompue, onglet masqué…).
  $effect(() => {
    if (!expanded) return;
    const t = setTimeout(() => (settled = true), 300);
    return () => clearTimeout(t);
  });
  function kidsEnd(e: TransitionEvent) {
    if (e.target === e.currentTarget && e.propertyName === "grid-template-rows" && expanded) settled = true;
  }

  function isAncestor(n: TreeNode, id: string): boolean {
    return n.children.some((c) => c.id === id || isAncestor(c, id));
  }

  function openClick(e: MouseEvent) {
    app.openPage(node.id, { newTab: e.ctrlKey ? true : undefined });
  }

  // Maquette : l'emoji choisi vole de la grille jusqu'à l'icône du dossier, qui
  // rebondit à l'arrivée (les autres occurrences pulsent, voir PageIcon). L'icône
  // est enregistrée D'ABORD (au clic, dans l'espace du clic) ; la cible reste
  // masquée pendant le vol et réapparaît à jour. Animations coupées : pas de vol.
  let emoBtn = $state<HTMLButtonElement | null>(null);
  let bouncing = $state(false);
  let bounceTimer: ReturnType<typeof setTimeout> | undefined;
  $effect(() => () => clearTimeout(bounceTimer));

  function kickBounce() {
    if (!emoBtn?.isConnected) return; // ligne démontée : pas de minuteur orphelin
    bouncing = false;
    requestAnimationFrame(() => {
      if (!emoBtn?.isConnected) return;
      bouncing = true;
      clearTimeout(bounceTimer);
      bounceTimer = setTimeout(() => (bouncing = false), 450);
    });
  }

  function pickIcon(e: string, from?: DOMRect) {
    picker = false;
    const id = node.id;
    const W = app.W;
    const reduced = motionReduced();
    // Rebond seulement si l'icône change vraiment et que l'enregistrement a réussi.
    const changed = e !== node.icon;
    const save = () => app.setIcon(id, e, W);
    if (!from || reduced) {
      void save().then((ok) => ok && changed && !reduced && kickBounce());
      return;
    }
    saveThenFly(save, { text: e, kind: "emoji", from, target: () => emoBtn, anchor: "c", fs0: 19, fs1: 16, hideTarget: true, done: (saved) => saved && changed && kickBounce() });
  }

  // Emojis suggérés pour une page de l'arbre (sans l'ouvrir) : même demande que depuis
  // l'en-tête de la page (PagePane), sur le texte enregistré de la note (2 000 premiers
  // caractères, `emojiNoteText`). Annulé à la fermeture du sélecteur.
  function suggestEmojis(signal: AbortSignal): Promise<string[]> {
    const id = node.id;
    const W = app.W;
    return new Promise((resolve, reject) => {
      const stop = () => reject(new Error("Demande annulée."));
      void ai.ensureConsent().then(async (ok) => {
        if (signal.aborted) return stop();
        if (!ok) return reject(new Error("Acceptez l'envoi des données à Anthropic pour utiliser l'assistant."));
        let text = "";
        try {
          text = W ? ((await call(commands.getPage(W, id))).content ?? "") : "";
        } catch {
          // note illisible : suggestion d'après le titre seul
        }
        if (signal.aborted) return stop();
        const run = ai.run(
          { action: "suggestEmoji", pageId: id, noteText: emojiNoteText(text) },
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

  // Menu contextuel « Changer l'icône… » (Sidebar → `openIconPicker`).
  $effect(() => {
    if (iconRequest !== node.id || node.attachment) return;
    iconRequest = null;
    picker = true;
  });

  // Sélecteur d'icône (dossier ou page) : racine Svelte à part dans `document.body`
  // (`mount`, qui pose sa propre délégation d'événements, contrairement à un simple
  // déplacement du nœud), flottant et ancré à l'icône : ni rogné par le défilement
  // de l'arbre, ni par une barre latérale étroite. Démonté avec la ligne (repli du
  // panneau, dossier supprimé).
  $effect(() => {
    if (!picker) return;
    dismissTips(); // pas d'infobulle de nom par-dessus le sélecteur
    const host = document.createElement("div");
    document.body.appendChild(host);
    const cmp = untrack(() =>
      mount(EmojiPicker, {
        target: host,
        props: {
          anchor: () => emoBtn,
          onPick: pickIcon,
          onRemove: () => ((picker = false), app.setIcon(node.id, node.isFolder ? DEFAULT_FOLDER_ICON : DEFAULT_PAGE_ICON)),
          onClose: () => (picker = false),
          // Pages seulement, assistant disponible (activé ET Claude Code installé).
          suggest: !node.isFolder && ai.inlineAvailable ? suggestEmojis : undefined,
        },
      }),
    );
    return () => {
      void unmount(cmp);
      host.remove();
    };
  });
</script>

{#if node.attachment}
  <!-- Pièce jointe : data-id et onpointerdown gardés pour le glisser interne (réordonner, déplacer). -->
  <div
    class="row page attach"
    data-tip-anchor
    class:drag-src={drag.dragId === node.id}
    style:padding-left="{indent}px"
    style:--drop-indent="{dropIndent}px"
    oncontextmenu={(e) => (e.preventDefault(), onMenu(e, node))}
    onpointerdown={(e) => drag.down(e, node.id)}
    role="presentation"
    data-node={node.title}
    data-id={node.id}
    data-attachment=""
    data-drop={hint}
  >
    <!-- Clic / Entrée (detail 0) : ouvrir ou afficher (décision 29). Le 2e clic d'un
         double-clic (detail 2) est ignoré : une seule ouverture. Le clic qui suit un
         glisser interne est avalé par le piège de TreeDrag. -->
    <button type="button" class="u name pagebtn" class:root={depth === 0} data-tip-host onclick={(e) => e.detail <= 1 && void app.activateAttachment(node.id)}>
      <span class="pic" class:wide={depth === 0}><PageIcon icon={fileIcon(node.title)} size={depth === 0 ? 15 : 14} /></span>
      <span class="ell" data-trunc>{node.title}</span>
    </button>
    <button type="button" class="u more" aria-label="Actions pour {node.title}" onclick={(e) => onMenu(e, node)}>⋯</button>
  </div>
{:else if node.isFolder}
  <!-- Ligne + enfants dans un seul bloc : le gap des listes ne compte qu'une fois par nœud, replié ou non. -->
  <div class="fnode">
    <div class="relative">
      <div
        class="row folder"
        data-tip-anchor
        class:active={activeId === node.id}
        class:drag-src={drag.dragId === node.id}
        style:padding-left="{indent}px"
        style:--drop-indent="{dropIndent}px"
        oncontextmenu={(e) => (e.preventDefault(), onMenu(e, node))}
        onpointerdown={(e) => drag.down(e, node.id)}
        role="presentation"
        data-node={node.title}
        data-id={node.id}
        data-drop={hint}
      >
        <button type="button" class="u emobtn" class:bounce={bouncing} bind:this={emoBtn} onclick={() => (picker = !picker)} aria-label="Changer l'icône de {node.title}" aria-haspopup="dialog" aria-expanded={picker}>
          <PageIcon icon={node.icon} folder size={16} />
        </button>
        <button
          type="button"
          class="u name"
          class:strong={expanded || containsActive}
          aria-expanded={expanded}
          data-tip-host
          onclick={() => app.toggleExpanded(node.id)}
          ondblclick={openClick}
        >
          <span class="ell" data-trunc>{node.title}</span>
          <span class="tail">
            <span class="count">{node.childCount}</span>
            <span class="chev" class:open={expanded}><Svg name="chevron" size={12} color="var(--muted)" /></span>
          </span>
        </button>
        <button type="button" class="u more" aria-label="Actions pour {node.title}" onclick={(e) => onMenu(e, node)}>⋯</button>
      </div>
    </div>
    <div class="kids" class:open={expanded} class:settled inert={!expanded} ontransitionend={kidsEnd}>
      <div class="kids-in">
        {#if mounted || expanded}
          {#each node.children as c, i (c.id)}
            <div class="kid" style:--i={Math.min(i, 12)}>
              <Self node={c} depth={depth + 1} {activeId} {onMenu} {drag} />
            </div>
          {/each}
        {/if}
      </div>
    </div>
  </div>
{:else}
  <div
    class="row page"
    data-tip-anchor
    class:active={activeId === node.id}
    class:drag-src={drag.dragId === node.id}
    style:padding-left="{indent}px"
    style:--drop-indent="{dropIndent}px"
    oncontextmenu={(e) => (e.preventDefault(), onMenu(e, node))}
    onpointerdown={(e) => drag.down(e, node.id)}
    role="presentation"
    data-node={node.title}
    data-id={node.id}
    data-drop={hint}
  >
    <button
      type="button"
      class="u pic picbtn"
      class:wide={depth === 0}
      class:bounce={bouncing}
      bind:this={emoBtn}
      onclick={() => (picker = !picker)}
      aria-label="Changer l'icône de {node.title}"
      aria-haspopup="dialog"
      aria-expanded={picker}><PageIcon icon={node.icon} size={depth === 0 ? 16 : 15} /></button
    >
    <button type="button" class="u name pagebtn" class:root={depth === 0} data-tip-host onclick={openClick}>
      <span class="ell" data-trunc>{node.title}</span>
    </button>
    <button type="button" class="u more" aria-label="Actions pour {node.title}" onclick={(e) => onMenu(e, node)}>⋯</button>
  </div>
{/if}

<style>
  .relative {
    position: relative;
  }
  /* Fond de survol : la surbrillance unique `.hl` de la barre latérale glisse d'une ligne à l'autre. */
  .row {
    position: relative;
    z-index: 1;
    display: flex;
    align-items: center;
    gap: 4px;
    border-radius: 8px;
    padding-right: 4px;
    transition:
      background-color 0.12s cubic-bezier(0.2, 0.8, 0.2, 1),
      box-shadow 0.12s cubic-bezier(0.2, 0.8, 0.2, 1),
      opacity 0.12s cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  .row.active {
    background: var(--hover);
  }
  /* Ligne visée au-dessus des voisines : le trait « après » déborde sur la ligne suivante. */
  .row[data-drop] {
    z-index: 2;
  }

  /* ---- glisser-déposer : indicateurs « accent affirmé » */
  .row.drag-src {
    opacity: 0.45;
  }
  .row[data-drop="before"]::before,
  .row[data-drop="after"]::after {
    content: "";
    position: absolute;
    left: calc(var(--drop-indent, 4px) - 3px);
    right: 4px;
    height: 6px;
    pointer-events: none;
    /* pastille ronde de 6 px à gauche + trait de 2 px (rayon 1 px) */
    background:
      radial-gradient(circle at 3px 50%, var(--accent) 2.6px, transparent 3.1px) left center / 6px 6px no-repeat,
      linear-gradient(var(--accent), var(--accent)) left 3px center / calc(100% - 3px) 2px no-repeat;
    border-radius: 1px;
  }
  .row[data-drop="before"]::before {
    top: -3.5px;
  }
  .row[data-drop="after"]::after {
    bottom: -3.5px;
  }
  .row[data-drop="inside"] {
    background: var(--accent-soft);
    box-shadow: inset 0 0 0 1.5px var(--accent-line);
  }
  .row[data-drop="refuse"] {
    background: var(--danger-soft);
    cursor: not-allowed;
    animation: refuse-shake 0.18s cubic-bezier(0.2, 0.8, 0.2, 1) 1;
  }
  @keyframes refuse-shake {
    0%,
    100% {
      transform: none;
    }
    25% {
      transform: translateX(-3px);
    }
    75% {
      transform: translateX(3px);
    }
  }

  /* ---- dépliage animé (maquette) : hauteur 0fr ↔ 1fr, enfants en cascade */
  .kids {
    display: grid;
    grid-template-rows: 0fr;
    transition: grid-template-rows 0.26s cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  .kids.open {
    grid-template-rows: 1fr;
  }
  .kids-in {
    overflow: hidden;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .kids.open.settled > .kids-in {
    overflow: visible;
  }
  .kid {
    opacity: 0;
    transform: translateY(-4px);
    transition:
      opacity 0.2s ease-out 0ms,
      transform 0.24s cubic-bezier(0.2, 0.8, 0.2, 1) 0ms;
  }
  .kids.open > .kids-in > .kid {
    opacity: 1;
    transform: none;
    transition-delay: calc(40ms + var(--i, 0) * 25ms);
  }
  @starting-style {
    .kids.open > .kids-in > .kid {
      opacity: 0;
      transform: translateY(-4px);
    }
  }
  .folder {
    min-height: 36px;
  }
  .page {
    min-height: 34px;
    color: var(--text-2);
  }
  .page.active {
    color: var(--text);
    font-weight: 600;
  }
  /* Pièce jointe : discrète (texte atténué, un peu plus petit), comme un fichier joint. */
  .attach {
    color: var(--muted);
    font-size: 13px;
  }
  .attach .root {
    color: var(--muted);
  }
  .attach:hover,
  .attach:hover .root {
    color: var(--text-2);
  }
  .emobtn {
    width: 28px;
    height: 28px;
    border-radius: 6px;
    display: grid;
    place-content: center;
    flex: 0 0 auto;
  }
  .emobtn:hover {
    background: var(--tile-hover);
  }
  .name {
    flex: 1;
    min-width: 0;
    min-height: 34px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-right: 6px;
  }
  .pagebtn {
    justify-content: flex-start;
  }
  .ell {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .strong {
    font-weight: 600;
  }
  .count {
    font-size: 12px;
    color: var(--muted);
    font-weight: 400;
  }
  .pic {
    width: 18px;
    display: grid;
    place-content: center;
    flex: 0 0 auto;
  }
  .pic.wide {
    width: 28px;
  }
  /* Icône d'une page, bouton à part : même place qu'avant (écart icône-nom de 8 px,
     4 px à la racine = écart de la ligne), survol comme l'icône d'un dossier. */
  .picbtn {
    height: 26px;
    margin-right: 4px;
    border-radius: 6px;
  }
  .picbtn.wide {
    margin-right: 0;
  }
  .picbtn:hover {
    background: var(--tile-hover);
  }
  .root {
    gap: 4px;
    color: var(--text);
  }
  .more {
    width: 24px;
    height: 24px;
    border-radius: 6px;
    display: none;
    place-content: center;
    color: var(--muted);
    font-size: 16px;
    flex: 0 0 auto;
  }
  .row:hover .more,
  .more:focus-visible {
    display: grid;
  }
  .row:hover .count {
    display: none;
  }
  .more:hover {
    background: var(--tile-hover);
  }
  .tail {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: 0 0 auto;
  }
  .chev {
    display: grid;
    transform: rotate(-90deg);
    transition: transform 0.22s cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  .chev.open {
    transform: rotate(0deg);
  }
</style>
