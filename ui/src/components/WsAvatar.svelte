<script lang="ts">
  // Pastille du workspace : initiale dessinée en « Monogramme » (style de l'icône de l'app),
  // ou l'emoji choisi pour l'espace dans le même carré.
  import { isDefaultIcon } from "../lib/api";
  import { MONO_BG, monogramInitial } from "../lib/monogram";
  import Monogram from "./Monogram.svelte";
  let { name, icon = "", size = 28 }: { name: string; icon?: string; size?: number } = $props();
  const letter = $derived(monogramInitial(name));
</script>

{#if !isDefaultIcon(icon)}
  <span class="av" aria-hidden="true" style:width="{size}px" style:height="{size}px" style:font-size="{Math.round(size * 0.6)}px" style:background={MONO_BG}>
    <span class="ico">{icon}</span>
  </span>
{:else}
  <Monogram ch={letter} {size} />
{/if}

<style>
  .av {
    flex: 0 0 auto;
    /* Même rayon relatif que le carré du monogramme (230/1024). */
    border-radius: 22.5%;
    display: grid;
    place-content: center;
    line-height: 1;
  }
</style>
