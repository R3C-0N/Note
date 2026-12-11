<script lang="ts">
  // Séparateur redimensionnable entre deux zones de la vue scindée (décisions du
  // 27/11, § 6) : glisser à la souris, flèches au clavier (Maj : grand pas),
  // Début / Fin : zone de gauche / de droite à sa largeur minimale, double-clic :
  // parts égales. Chaque zone garde au moins MIN_ZONE_PX.
  import { app } from "../lib/app.svelte";
  import { minGroupShare } from "../lib/layout";

  let {
    sep,
    total,
  }: {
    /** Index de la zone à gauche du séparateur. */
    sep: number;
    /** Largeur (px) partagée entre les zones (séparateurs exclus). */
    total: () => number;
  } = $props();

  const STEP = 0.02;
  const BIG_STEP = 0.1;

  let start: { x: number; share: number; total: number; id: number } | null = $state(null);

  const left = $derived(app.layout.groups[sep]);
  const right = $derived(app.layout.groups[sep + 1]);
  /** Part de la zone de gauche dans la paire (en %), pour les lecteurs d'écran. */
  const value = $derived(left && right ? Math.round((left.size / (left.size + right.size)) * 100) : 50);

  function down(e: PointerEvent) {
    if (e.button !== 0 || !left) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    start = { x: e.clientX, share: left.size, total: Math.max(1, total()), id: e.pointerId };
  }

  function move(e: PointerEvent) {
    if (!start || e.pointerId !== start.id || !left) return;
    const want = start.share + (e.clientX - start.x) / start.total;
    app.resizeGroups(sep, want - left.size, minGroupShare(start.total));
  }

  function up(e: PointerEvent) {
    if (!start || e.pointerId !== start.id) return;
    start = null;
  }

  function key(e: KeyboardEvent) {
    const step = e.shiftKey ? BIG_STEP : STEP;
    // Début / Fin : jusqu'à la borne (resize ramène à la part minimale).
    const d = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : e.key === "Home" ? -1 : e.key === "End" ? 1 : 0;
    if (!d) return;
    e.preventDefault();
    app.resizeGroups(sep, d, minGroupShare(total()));
  }
</script>

<!-- Séparateur focalisable (rôle ARIA « separator » avec valeur : un widget) :
     glisser, flèches, double-clic. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<div
  class="splitter"
  class:on={start !== null}
  role="separator"
  aria-orientation="vertical"
  aria-label="Largeur des colonnes"
  aria-valuemin={0}
  aria-valuemax={100}
  aria-valuenow={value}
  tabindex="0"
  title="Glisser pour redimensionner, double-clic pour égaliser"
  onpointerdown={down}
  onpointermove={move}
  onpointerup={up}
  onpointercancel={up}
  onlostpointercapture={up}
  ondblclick={() => app.equalizeGroups()}
  onkeydown={key}
  data-testid="splitter"
></div>

<style>
  .splitter {
    position: relative;
    flex: 0 0 8px;
    align-self: stretch;
    cursor: col-resize;
    touch-action: none;
    outline: none;
  }
  .splitter::after {
    content: "";
    position: absolute;
    top: 14px;
    bottom: 14px;
    left: 3px;
    width: 2px;
    border-radius: 1px;
    background: var(--accent-line);
    opacity: 0;
    transition: opacity 0.15s;
  }
  .splitter:hover::after,
  .splitter:focus-visible::after {
    opacity: 1;
    transition-delay: 0.15s;
  }
  .splitter.on::after {
    opacity: 1;
    background: var(--accent);
    transition-delay: 0s;
  }
</style>
