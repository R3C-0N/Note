<script lang="ts">
  // Icône d'une page : emoji choisi, ou pictogramme neutre si l'icône est celle
  // par défaut du backend (glyphe Segoe de la zone privée Unicode).
  //
  // Maquette : quand l'icône d'une page change, toutes ses occurrences (onglet, fil
  // d'Ariane, tuiles, arbre…) pulsent (pulse .45 s). Une instance pulse quand son
  // `icon` change après le premier affichage ; si `pageId` est donné, seulement si
  // c'est la même page (pas quand l'instance est réutilisée pour une autre page).
  import { untrack } from "svelte";
  import { isDefaultIcon } from "../lib/api";
  import { motionReduced } from "../lib/app.svelte";
  import Svg from "./Svg.svelte";

  let { icon, folder = false, size = 16, pageId }: { icon: string; folder?: boolean; size?: number; pageId?: string } = $props();

  const PULSE_MS = 480; // pulse (450 ms) + marge ; classe retirée ensuite (pas de reprise au réaffichage)
  let shown = untrack(() => ({ icon, pageId }));
  let pulse = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let raf = 0;

  $effect(() => {
    const now = { icon, pageId };
    untrack(() => {
      const before = shown;
      shown = now;
      if (now.icon === before.icon || now.pageId !== before.pageId || motionReduced()) return;
      // Classe retirée puis remise à l'image suivante : l'animation repart à chaque changement.
      pulse = false;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        pulse = true;
        clearTimeout(timer);
        timer = setTimeout(() => (pulse = false), PULSE_MS);
      });
    });
  });
  $effect(() => () => {
    clearTimeout(timer);
    cancelAnimationFrame(raf);
  });
</script>

{#if isDefaultIcon(icon)}
  <span class="ph" class:pulse style:width="{size}px" style:height="{size}px"><Svg name={folder ? "folder" : "page"} size={Math.round(size * 0.95)} color="var(--muted)" /></span>
{:else}
  <span class="ico" class:pulse style:font-size="{size}px">{icon}</span>
{/if}
