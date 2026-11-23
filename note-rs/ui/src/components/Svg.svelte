<script lang="ts">
  // Icônes vectorielles de la maquette (traits 1.5–1.7, couleur héritée).
  let { name, size = 16, color = "currentColor" }: { name: string; size?: number; color?: string } = $props();
</script>

{#if name === "search"}
  <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5" fill="none" stroke={color} stroke-width="1.7"></circle><path d="M10.5 10.5L14 14" stroke={color} stroke-width="1.7" stroke-linecap="round"></path></svg>
{:else if name === "chevron"}
  <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5l3 3 3-3" fill="none" stroke={color} stroke-width="1.6" stroke-linecap="round"></path></svg>
{:else if name === "close"}
  <svg width={size} height={size} viewBox="0 0 10 10" aria-hidden="true"><path d="M2 2l6 6M8 2l-6 6" stroke={color} stroke-width="1.5" stroke-linecap="round"></path></svg>
{:else if name === "tab-close"}
  <!-- Croix d'onglet : à 16 px, 1 unité = 1,6 px ⇒ glyphe de 8 px à (4, 4) et trait de 2 px, sur des pixels entiers. -->
  <svg width={size} height={size} viewBox="0 0 10 10" aria-hidden="true" style="display: block"><path d="M2.5 2.5l5 5M7.5 2.5l-5 5" stroke={color} stroke-width="1.25" stroke-linecap="round"></path></svg>
{:else if name === "close-lg"}
  <svg width={size} height={size} viewBox="0 0 14 14" aria-hidden="true"><path d="M3 3l8 8M11 3l-8 8" stroke={color} stroke-width="1.6" stroke-linecap="round"></path></svg>
{:else if name === "gear"}
  <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="2.2" fill="none" stroke={color} stroke-width="1.5"></circle><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4" stroke={color} stroke-width="1.5" stroke-linecap="round"></path></svg>
{:else if name === "star"}
  <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.8l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6z" fill={color} stroke={color} stroke-width="1.2" stroke-linejoin="round"></path></svg>
{:else if name === "star-outline"}
  <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.8l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6z" fill="none" stroke={color} stroke-width="1.3" stroke-linejoin="round"></path></svg>
{:else if name === "comment"}
  <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" fill="none" stroke={color} stroke-width="1.4" stroke-linejoin="round"></path></svg>
{:else if name === "link"}
  <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true"><path d="M6.5 9.5l3-3M7 4.5l1.2-1.2a2.6 2.6 0 013.6 3.6L10.6 8.1M9 11.5l-1.2 1.2a2.6 2.6 0 01-3.6-3.6l1.2-1.2" fill="none" stroke={color} stroke-width="1.6" stroke-linecap="round"></path></svg>
{:else if name === "bullets"}
  <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true"><circle cx="3" cy="4" r="1.2" fill={color}></circle><circle cx="3" cy="8" r="1.2" fill={color}></circle><circle cx="3" cy="12" r="1.2" fill={color}></circle><path d="M6.5 4h7M6.5 8h7M6.5 12h7" stroke={color} stroke-width="1.5" stroke-linecap="round"></path></svg>
{:else if name === "checklist"}
  <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true"><rect x="1.75" y="2.75" width="4" height="4" rx="1" fill="none" stroke={color} stroke-width="1.3"></rect><path d="M2.6 11.2l1 1 1.8-2" fill="none" stroke={color} stroke-width="1.3" stroke-linecap="round"></path><path d="M8 4.75h6M8 11.25h6" stroke={color} stroke-width="1.5" stroke-linecap="round"></path></svg>
{:else if name === "dots"}
  <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r="1.4" fill={color}></circle><circle cx="8" cy="8" r="1.4" fill={color}></circle><circle cx="12.5" cy="8" r="1.4" fill={color}></circle></svg>
{:else if name === "page"}
  <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true"><path d="M4 1.75h5.2L12.5 5v9.25h-8.5z" fill="none" stroke={color} stroke-width="1.3" stroke-linejoin="round"></path><path d="M9 1.9V5.3h3.3M6 8.5h4.5M6 11h4.5" fill="none" stroke={color} stroke-width="1.2" stroke-linecap="round"></path></svg>
{:else if name === "folder"}
  <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true"><path d="M1.75 4.25a1 1 0 011-1h3.4l1.5 1.6h5.6a1 1 0 011 1v6.9a1 1 0 01-1 1H2.75a1 1 0 01-1-1z" fill="none" stroke={color} stroke-width="1.3" stroke-linejoin="round"></path></svg>
{:else if name === "plus"}
  <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" stroke={color} stroke-width="1.6" stroke-linecap="round"></path></svg>
{:else if name === "check"}
  <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3 3 7-7" fill="none" stroke={color} stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"></path></svg>
{:else if name === "trash"}
  <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4.5h11M6.5 4.5V2.75h3V4.5M4 4.5l.7 9h6.6l.7-9" fill="none" stroke={color} stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"></path></svg>
{:else if name === "warn"}
  <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2l6.5 11.5h-13z" fill="none" stroke={color} stroke-width="1.4" stroke-linejoin="round"></path><path d="M8 6.5v3.2M8 11.6v.1" stroke={color} stroke-width="1.6" stroke-linecap="round"></path></svg>
{/if}
