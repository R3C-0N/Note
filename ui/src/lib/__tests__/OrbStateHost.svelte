<script lang="ts">
  // Hôte d'AiOrb pour ai-orb.test.ts : l'état change après le montage (setState).
  import AiOrb, { type OrbGlLoader, type OrbState } from "../../components/ai/AiOrb.svelte";
  let { loadGl, size = 24 }: { loadGl: OrbGlLoader; size?: number } = $props();
  let orbState = $state<OrbState>("idle");
  export function setState(s: OrbState) {
    orbState = s;
  }
</script>

<AiOrb state={orbState} {size} {loadGl} />
