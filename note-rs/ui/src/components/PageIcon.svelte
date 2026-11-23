<script lang="ts">
  // Icône d'une page : emoji choisi, ou pictogramme neutre si l'icône est celle
  // par défaut du backend (glyphe Segoe de la zone privée Unicode).
  //
  // Maquette : quand l'icône d'une page change, toutes ses occurrences (onglet, fil
  // d'Ariane, tuiles, arbre…) pulsent (pulse .45 s). Chaque occurrence est une
  // instance de ce composant liée à sa page (listes à clé) : un changement de
  // `icon` après le premier affichage est donc un changement d'icône de la page.
  import { untrack } from "svelte";
  import { isDefaultIcon } from "../lib/api";
  import { motionReduced } from "../lib/app.svelte";
  import Svg from "./Svg.svelte";

  let { icon, folder = false, size = 16 }: { icon: string; folder?: boolean; size?: number } = $props();

  const PULSE_MS = 480; // pulse (450 ms) + marge ; classe retirée ensuite (pas de reprise au réaffichage)
  let shown = untrack(() => icon);
  let pulse = $state(0);
  let timer: ReturnType<typeof setTimeout> | undefined;

  $effect(() => {
    const now = icon;
    untrack(() => {
      if (now === shown) return;
      shown = now;
      if (motionReduced()) return;
      pulse++;
      clearTimeout(timer);
      timer = setTimeout(() => (pulse = 0), PULSE_MS);
    });
  });
  $effect(() => () => clearTimeout(timer));
</script>

{#key pulse}
  {#if isDefaultIcon(icon)}
    <span class="ph" class:pulse={pulse > 0} style:width="{size}px" style:height="{size}px"><Svg name={folder ? "folder" : "page"} size={Math.round(size * 0.95)} color="var(--muted)" /></span>
  {:else}
    <span class="ico" class:pulse={pulse > 0} style:font-size="{size}px">{icon}</span>
  {/if}
{/key}

<style>
  .ph {
    display: inline-grid;
    place-content: center;
    flex: 0 0 auto;
  }
</style>
