<script lang="ts">
  // Champ « Rechercher » de la barre latérale + résultats (recherche plein texte tolérante).
  import { untrack } from "svelte";
  import { app } from "../lib/app.svelte";
  import { call, commands, type SearchHit } from "../lib/api";
  import { focusSnippet, folderOf, segments } from "../lib/search";
  import { latestOnly } from "../lib/sync";
  import PageIcon from "./PageIcon.svelte";
  import Svg from "./Svg.svelte";

  let q = $state("");
  let hits = $state<SearchHit[]>([]);
  let sel = $state(0);
  let open = $state(false);
  let busy = $state(false);
  let input: HTMLInputElement;
  let root: HTMLDivElement;
  const req = latestOnly();
  let timer: ReturnType<typeof setTimeout> | null = null;

  // Ctrl+K : focus demandé par l'app.
  $effect(() => {
    if (app.searchFocus > 0) {
      untrack(() => {
        input?.focus();
        input?.select();
        if (q.trim()) open = true;
      });
    }
  });

  function run() {
    if (timer) clearTimeout(timer);
    const text = q.trim();
    if (!text) {
      req.next(); // une recherche encore en vol ne doit pas rouvrir les résultats
      busy = false;
      hits = [];
      open = false;
      return;
    }
    open = true;
    timer = setTimeout(async () => {
      const W = app.W;
      if (!W) return;
      const my = req.next();
      busy = true;
      try {
        const r = await call(commands.search(W, text, 20));
        if (req.isCurrent(my)) {
          hits = r;
          sel = 0;
        }
      } catch (e) {
        app.handle(e);
      } finally {
        if (req.isCurrent(my)) busy = false;
      }
    }, 140);
  }

  function choose(h: SearchHit, newTab: boolean) {
    app.openPage(h.id, { newTab: newTab ? true : undefined });
    open = false;
    input.blur();
  }

  function key(e: KeyboardEvent) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      sel = Math.min(hits.length - 1, sel + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      sel = Math.max(0, sel - 1);
    } else if (e.key === "Enter" && hits[sel]) {
      e.preventDefault();
      choose(hits[sel], e.ctrlKey);
    } else if (e.key === "Escape") {
      if (q) q = "";
      open = false;
      hits = [];
      input.blur();
    }
  }

  $effect(() => {
    const down = (e: MouseEvent) => !root?.contains(e.target as Node) && (open = false);
    document.addEventListener("mousedown", down);
    return () => document.removeEventListener("mousedown", down);
  });
</script>

<div class="wrap" bind:this={root}>
  <label class="box">
    <Svg name="search" size={14} color="var(--muted)" />
    <input
      bind:this={input}
      type="search"
      placeholder="Rechercher"
      aria-label="Rechercher dans les notes"
      bind:value={q}
      oninput={run}
      onfocus={() => q.trim() && (open = true)}
      onkeydown={key}
      data-testid="search-input"
    />
    <span class="kbd">Ctrl K</span>
  </label>
  {#if open}
    <div class="results picker" role="listbox" aria-label="Résultats de recherche" data-testid="search-results">
      <div class="head">
        {#if busy && !hits.length}Recherche…{:else}{hits.length} résultat{hits.length > 1 ? "s" : ""} pour « {q.trim()} »{/if}
      </div>
      {#each hits as h, i (h.id)}
        {@const m = app.meta(h.id)}
        <button
          type="button"
          class="u hit"
          role="option"
          aria-selected={i === sel}
          onmouseenter={() => (sel = i)}
          onclick={(e) => choose(h, e.ctrlKey)}
        >
          <span class="hi"><PageIcon icon={m?.icon ?? ""} folder={m?.isFolder} size={16} /></span>
          <span class="body">
            <span class="t">{h.title}{#if folderOf(h.relativePath)}<span class="f">&nbsp;· {folderOf(h.relativePath)}</span>{/if}</span>
            {#if h.snippet}
              {@const fs = focusSnippet(h.snippet, h.highlights)}
              <span class="s">{#each segments(fs.snippet, fs.highlights) as s}{#if s.hit}<mark>{s.text}</mark>{:else}{s.text}{/if}{/each}</span>
            {/if}
          </span>
        </button>
      {/each}
      {#if !busy && !hits.length}<div class="none">Aucune note ne correspond.</div>{/if}
    </div>
  {/if}
</div>

<style>
  .wrap {
    position: relative;
  }
  .box {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 40px;
    padding: 0 12px;
    border-radius: 10px;
    background: var(--surface-2);
  }
  .box:focus-within {
    box-shadow: 0 0 0 2px var(--accent-line);
  }
  input {
    all: unset;
    flex: 1;
    min-width: 0;
  }
  input::placeholder {
    color: var(--muted);
  }
  input::-webkit-search-cancel-button {
    display: none;
  }
  .kbd {
    font-size: 12px;
    color: var(--muted);
    white-space: nowrap;
  }
  .results {
    position: absolute;
    z-index: 50;
    top: 46px;
    left: 0;
    width: 440px;
    max-height: min(520px, calc(100vh - 140px));
    overflow: auto;
    padding: 6px;
    border-radius: 14px;
    background: var(--surface);
    box-shadow: var(--shadow-pop);
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .head {
    font-size: 11px;
    font-weight: 600;
    color: var(--muted);
    padding: 6px 10px 4px;
  }
  .hit {
    display: flex;
    gap: 10px;
    padding: 9px 10px;
    border-radius: 10px;
  }
  .hit[aria-selected="true"] {
    background: var(--hover);
  }
  .hi {
    width: 22px;
    display: grid;
    place-content: center;
    padding-top: 1px;
    align-self: flex-start;
  }
  .body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .t {
    font-weight: 600;
    font-size: 13.5px;
  }
  .f {
    font-weight: 400;
    color: var(--muted);
    font-size: 12px;
  }
  .s {
    font-size: 12.5px;
    line-height: 1.45;
    color: var(--text-2);
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  mark {
    background: var(--accent-soft);
    color: var(--text);
    border-radius: 3px;
    padding: 0 1px;
  }
  .none {
    padding: 10px;
    font-size: 13px;
    color: var(--muted);
  }
</style>
