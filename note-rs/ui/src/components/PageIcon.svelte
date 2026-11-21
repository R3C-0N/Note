<script lang="ts">
  // Icône d'une page : emoji choisi, ou pictogramme neutre si l'icône est celle
  // par défaut du backend (glyphe Segoe de la zone privée Unicode).
  import { isDefaultIcon } from "../lib/api";
  import Svg from "./Svg.svelte";

  let { icon, folder = false, size = 16 }: { icon: string; folder?: boolean; size?: number } = $props();
</script>

{#if isDefaultIcon(icon)}
  <span class="ph" style:width="{size}px" style:height="{size}px"><Svg name={folder ? "folder" : "page"} size={Math.round(size * 0.95)} color="var(--muted)" /></span>
{:else}
  <span class="ico" style:font-size="{size}px">{icon}</span>
{/if}

<style>
  .ph {
    display: inline-grid;
    place-content: center;
    flex: 0 0 auto;
  }
</style>
