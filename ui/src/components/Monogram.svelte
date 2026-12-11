<script lang="ts">
  // Carré « Monogramme » (style de l'icône de l'application) : glyphe géométrique de `ch`
  // si le module en a un, sinon le caractère en texte dans le même carré.
  import { glyphFor, MONO_ACCENT, MONO_BG, MONO_INK, MONO_RADIUS, MONO_STROKE } from "../lib/monogram";
  let { ch, size = 28 }: { ch: string; size?: number } = $props();
  const glyph = $derived(glyphFor(ch));
  // Les traits blancs d'abord, l'accent par-dessus (comme la diagonale du N).
  const shapes = $derived(glyph ? [...glyph.filter((g) => !g.accent), ...glyph.filter((g) => g.accent)] : []);
</script>

<svg class="mono" width={size} height={size} viewBox="0 0 1024 1024" aria-hidden="true" focusable="false">
  <rect width="1024" height="1024" rx={MONO_RADIUS} fill={MONO_BG} />
  {#if glyph}
    {#each shapes as g, i (i)}
      {#if g.kind === "rect"}
        <rect x={g.x} y={g.y} width={g.w} height={g.h} rx={g.rx} transform={g.transform} fill={g.accent ? MONO_ACCENT : MONO_INK} />
      {:else}
        <path d={g.d} fill="none" stroke={g.accent ? MONO_ACCENT : MONO_INK} stroke-width={MONO_STROKE} stroke-linecap="round" stroke-linejoin="round" />
      {/if}
    {/each}
  {:else}
    <text x="512" y="512" dy="0.35em" text-anchor="middle" font-size="560" font-weight="700" fill={MONO_INK}>{ch}</text>
  {/if}
</svg>

<style>
  .mono {
    flex: 0 0 auto;
    display: block;
  }
</style>
