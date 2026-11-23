<script lang="ts">
  // Sélecteur d'icône de la maquette : recherche, « Retirer », fermer, grille 8 colonnes.
  import { filterEmojis } from "../lib/emoji";
  import Svg from "./Svg.svelte";

  let {
    onPick,
    onRemove,
    onClose,
    style = "",
  }: { onPick: (e: string, from?: DOMRect) => void; onRemove: () => void; onClose: () => void; style?: string } = $props();

  let q = $state("");
  let list = $derived(filterEmojis(q));
  let root: HTMLDivElement;

  $effect(() => {
    const onDown = (e: MouseEvent) => {
      if (root && !root.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    setTimeout(() => document.addEventListener("mousedown", onDown), 0);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  });
</script>

<div class="pickIn pop" role="dialog" aria-label="Choisir une icône" bind:this={root} {style} data-testid="emoji-picker">
  <div class="row">
    <label class="search">
      <Svg name="search" size={13} color="var(--muted)" />
      <!-- svelte-ignore a11y_autofocus -->
      <input type="search" placeholder="Chercher un emoji" aria-label="Chercher un emoji" bind:value={q} autofocus />
    </label>
    <button type="button" class="u txt" onclick={onRemove}>Retirer</button>
    <button type="button" class="u x" onclick={onClose} aria-label="Fermer"><Svg name="close" size={10} color="var(--muted)" /></button>
  </div>
  <div class="label">Suggestions</div>
  <div class="grid">
    {#each list as em (em.e)}
      <button type="button" class="u emo ico" onclick={(ev) => onPick(em.e, ev.currentTarget.getBoundingClientRect())} aria-label={em.e}>{em.e}</button>
    {/each}
    {#if list.length === 0}<span class="none">Aucun résultat</span>{/if}
  </div>
</div>

<style>
  .pop {
    position: absolute;
    z-index: 30;
    width: 300px;
    padding: 10px;
    border-radius: 14px;
    background: var(--surface);
    box-shadow: var(--shadow-pop);
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .row {
    display: flex;
    gap: 6px;
    align-items: center;
  }
  .search {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 34px;
    padding: 0 10px;
    border-radius: 8px;
    background: var(--surface-2);
  }
  .search input {
    all: unset;
    flex: 1;
    min-width: 0;
    width: 100%;
    font-size: 13px;
  }
  .txt {
    min-height: 34px;
    padding: 0 10px;
    border-radius: 8px;
    font-size: 13px;
    color: var(--muted);
  }
  .txt:hover,
  .x:hover {
    background: var(--hover);
  }
  .x {
    width: 34px;
    height: 34px;
    border-radius: 8px;
    display: grid;
    place-content: center;
  }
  .label {
    font-size: 11px;
    font-weight: 600;
    color: var(--muted);
    padding: 0 2px;
  }
  .grid {
    display: grid;
    grid-template-columns: repeat(8, minmax(0, 1fr));
    gap: 2px;
  }
  .emo {
    transition:
      background 0.12s,
      transform 0.12s;
    height: 34px;
    border-radius: 8px;
    display: grid;
    place-content: center;
    font-size: 19px;
  }
  .emo:hover,
  .emo:focus-visible {
    background: var(--hover);
  }
  .emo:active {
    transform: scale(0.88);
  }
  .none {
    grid-column: 1 / -1;
    font-size: 12px;
    color: var(--muted);
    padding: 6px 2px;
  }
</style>
