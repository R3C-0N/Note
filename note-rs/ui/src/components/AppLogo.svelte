<script lang="ts">
  // Logo de l'application : « Monogramme N » (même dessin que src-tauri/icons/app-icon.svg).
  // Couleurs fixes, identiques en thème clair et sombre.
  let { size = 28 }: { size?: number } = $props();
</script>

<svg class="app-logo" width={size} height={size} viewBox="0 0 1024 1024" aria-hidden="true" focusable="false">
  <rect width="1024" height="1024" rx="230" fill="#0A4F52" />
  <rect x="296" y="262" width="116" height="500" rx="58" fill="#FFFFFF" />
  <rect x="612" y="262" width="116" height="500" rx="58" fill="#FFFFFF" />
  <rect x="454" y="232" width="116" height="560" rx="58" fill="#7FD3D6" transform="rotate(-31 512 512)" />
</svg>

<style>
  .app-logo {
    flex: 0 0 auto;
    display: block;
  }
</style>
