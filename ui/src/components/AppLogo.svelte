<script lang="ts">
  // Logo de l'application : « Monogramme N » (même dessin que src-tauri/icons/app-icon.svg).
  // Couleurs fixes, identiques en thème clair et sombre.
  import Monogram from "./Monogram.svelte";
  let { size = 28 }: { size?: number } = $props();
</script>

<Monogram ch="N" {size} />
