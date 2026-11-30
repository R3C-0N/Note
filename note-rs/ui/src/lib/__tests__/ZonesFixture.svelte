<script lang="ts">
  // Montage de test (zone-move.test.ts) : les zones comme EditorGroup les rend
  // (mêmes clés et mêmes conditions), sans barre d'onglets ni mesure de largeur
  // (ResizeObserver absent de jsdom) : page principale de l'onglet actif de
  // chaque zone, et panneau des commentaires dans la zone qui l'accueille.
  import { app } from "../app.svelte";
  import { columnsOf } from "../tabs";
  import CommentsPanel from "../../components/CommentsPanel.svelte";
  import PagePane from "../../components/PagePane.svelte";
</script>

{#each app.layout.groups as g (g.id)}
  {@const tab = g.active >= 0 ? (g.tabs[g.active] ?? null) : null}
  <div class="zone" data-group={g.id}>
    {#each tab ? columnsOf(tab).slice(0, 1) : [] as id, i ((tab?.id ?? "") + ":" + id + ":" + i)}
      <PagePane pageId={id} column={i} tabId={tab?.id ?? ""} groupId={g.id} variant="main" slide={0} />
    {/each}
    {#if app.commentsPage && app.commentsHost === g.id}
      {#key app.commentsPage}<CommentsPanel pageId={app.commentsPage} />{/key}
    {/if}
  </div>
{/each}
