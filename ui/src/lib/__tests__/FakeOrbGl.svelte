<script lang="ts">
  // Faux OrbGl pour ai-orb.test.ts : expose les props reçues et deux boutons
  // qui déclenchent onready / onerror.
  import type { OrbGlProps } from "../../components/ai/AiOrb.svelte";
  let { state, size, onready, onerror }: OrbGlProps = $props();
</script>

<span class="fake-gl" data-state={state} data-size={size}>
  <button data-ready onclick={() => onready()}>prêt</button>
  <button data-error onclick={() => onerror(new Error("context lost"))}>perte</button>
</span>
