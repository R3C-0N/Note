<script lang="ts">
  // Pastille du workspace (maquette : carré turquoise avec l'initiale).
  import { isDefaultIcon } from "../lib/api";
  let { name, icon = "", size = 28 }: { name: string; icon?: string; size?: number } = $props();
  const letter = $derived((name.trim()[0] ?? "?").toUpperCase());
</script>

<span class="av" aria-hidden="true" style:width="{size}px" style:height="{size}px" style:font-size="{Math.round(size * 0.46)}px">
  {#if !isDefaultIcon(icon)}<span class="ico">{icon}</span>{:else}{letter}{/if}
</span>

<style>
  .av {
    flex: 0 0 auto;
    border-radius: 8px;
    background: var(--accent);
    color: #fff;
    display: grid;
    place-content: center;
    font-weight: 700;
  }
</style>
