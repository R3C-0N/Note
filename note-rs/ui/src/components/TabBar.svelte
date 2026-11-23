<script lang="ts">
  // Barre de titre de la maquette (la barre native est retirée : `decorations: false`) :
  // onglets (actif blanc avec ombre, inactifs transparents, « + »), zone vide de
  // déplacement de la fenêtre, puis boutons de fenêtre.
  // `data-tauri-drag-region="deep"` : tout clic dans l'en-tête déplace la fenêtre
  // (double-clic : agrandir / restaurer), sauf sur les boutons et onglets.
  import { app } from "../lib/app.svelte";
  import PageIcon from "./PageIcon.svelte";
  import Svg from "./Svg.svelte";
  import WindowControls from "./WindowControls.svelte";
</script>

<header class="titlebar" data-tauri-drag-region="deep">
  <div role="tablist" aria-label="Pages ouvertes" class="bar" data-testid="tabbar">
    {#each app.tabs.tabs as t, i (t.pageId + ":" + i)}
      {@const m = app.shownMeta(t.pageId)}
      {@const active = i === app.tabs.active}
      <div class="tab" class:active role="presentation" data-tauri-drag-region="false" onauxclick={(e) => e.button === 1 && app.closeTab(i)}>
        <button type="button" role="tab" aria-selected={active} class="u lbl" title={m?.title} onclick={() => app.activateTab(i)}>
          <span class="ti"><PageIcon icon={m?.icon ?? ""} folder={m?.isFolder} size={15} /></span>
          <span class="ell">{m?.title ?? "…"}</span>
        </button>
        <button type="button" class="u x" aria-label="Fermer {m?.title ?? 'l’onglet'}" title="Fermer (Ctrl+W)" onclick={() => app.closeTab(i)}>
          <Svg name="tab-close" size={16} color="var(--muted)" />
        </button>
      </div>
    {/each}
    <button type="button" aria-label="Nouvel onglet (nouvelle note)" title="Nouvelle note (Ctrl+N)" class="u plus" onclick={() => app.newNote(null)}>+</button>
  </div>
  <div class="drag" aria-hidden="true"></div>
  <div class="caps"><WindowControls /></div>
</header>

<style>
  .titlebar {
    display: flex;
    align-items: center;
    min-width: 0;
    margin-top: -4px;
    flex: 0 0 auto;
  }
  .bar {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    padding: 0 4px;
  }
  /* Zone de déplacement : au moins 24 px entre les onglets et les boutons. */
  .drag {
    flex: 1;
    align-self: stretch;
    min-width: 24px;
  }
  /* Boutons de fenêtre collés au coin haut-droit (marge de la fenêtre : 8 px). */
  .caps {
    align-self: flex-start;
    margin: -4px -8px 0 0;
  }
  .tab {
    display: flex;
    align-items: center;
    min-height: 36px;
    min-width: 0;
    padding-right: 6px;
    border-radius: 10px;
    max-width: 240px;
  }
  .tab:not(.active):hover {
    background: rgba(255, 255, 255, 0.55);
  }
  :global(:root[data-theme="dark"]) .tab:not(.active):hover {
    background: rgba(255, 255, 255, 0.06);
  }
  .tab.active {
    background: var(--surface);
    box-shadow: var(--shadow-tab);
  }
  .lbl {
    min-height: 36px;
    padding: 0 6px 0 12px;
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--text-2);
    min-width: 0;
    white-space: nowrap;
  }
  .active .lbl {
    color: var(--text);
    font-weight: 600;
  }
  .ti {
    display: grid;
    opacity: 0.85;
  }
  .active .ti {
    opacity: 1;
  }
  .ell {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* Croix toujours visible ; 20×20 avec un glyphe de 16 px ⇒ décalage entier (2 px). */
  .x {
    width: 20px;
    height: 20px;
    border-radius: 6px;
    display: grid;
    place-content: center;
    flex: 0 0 auto;
  }
  .x:hover {
    background: var(--tabx-hover);
  }
  .plus {
    width: 36px;
    height: 36px;
    border-radius: 10px;
    display: grid;
    place-content: center;
    color: var(--muted);
    font-size: 18px;
    flex: 0 0 auto;
  }
  .plus:hover {
    background: rgba(255, 255, 255, 0.55);
  }
  :global(:root[data-theme="dark"]) .plus:hover {
    background: rgba(255, 255, 255, 0.06);
  }
</style>
