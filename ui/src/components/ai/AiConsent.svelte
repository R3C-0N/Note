<script lang="ts">
  // Avertissement de première utilisation (décision Q15) : ce qui part chez
  // Anthropic. Affiché par App quand `ai.consentPending` (panneau, pilule,
  // slash). Accepter ⇒ `acceptConsent` ; Annuler, Échap ou clic hors du
  // dialogue ⇒ `declineConsent` (les attentes reçoivent `false`).
  import { onMount } from "svelte";
  import { ai } from "../../lib/ai/service.svelte";

  let okBtn = $state<HTMLButtonElement | null>(null);
  let scrim = $state<HTMLElement | null>(null);
  let prev: HTMLElement | null = null;

  // Échap : pris en capture au niveau de la fenêtre, avant tout autre
  // écouteur (dialogues de l'app, éditeur), et n'atteint personne d'autre.
  function key(e: KeyboardEvent) {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopImmediatePropagation();
    ai.declineConsent();
  }

  onMount(() => {
    prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // Dialogue modal : le reste de l'app devient inerte (ni focus ni clic).
    const made: HTMLElement[] = [];
    for (const el of scrim?.parentElement?.children ?? []) {
      if (el === scrim || !(el instanceof HTMLElement) || el.inert) continue;
      el.inert = true;
      made.push(el);
    }
    window.addEventListener("keydown", key, true);
    setTimeout(() => okBtn?.focus(), 0);
    return () => {
      window.removeEventListener("keydown", key, true);
      for (const el of made) el.inert = false;
      if (prev?.isConnected) prev.focus();
    };
  });
</script>

<div bind:this={scrim} class="scrim fadein" role="presentation" onmousedown={(e) => e.target === e.currentTarget && ai.declineConsent()}>
  <div class="dlg" role="dialog" aria-modal="true" aria-labelledby="ai-consent-title" aria-describedby="ai-consent-body" data-testid="ai-consent">
    <h2 id="ai-consent-title">Avant d'utiliser l'assistant</h2>
    <div id="ai-consent-body" class="body">
      <p>L'assistant passe par Claude Code et votre abonnement Claude. Pour répondre, il envoie à <b>Anthropic</b> :</p>
      <ul>
        <li>votre question ou la consigne choisie ;</li>
        <li>les images et fichiers que vous joignez ;</li>
        <li>le titre de la note et son texte, ou la sélection avec le texte autour ;</li>
        <li>les échanges précédents de la conversation ;</li>
        <li>avec « Tout l'espace », le contenu des notes trouvées dans l'espace.</li>
      </ul>
      <p>Les conversations ne sont pas enregistrées sur le disque.</p>
    </div>
    <div class="actions">
      <button type="button" class="u btn" onclick={() => ai.declineConsent()} data-testid="ai-consent-decline">Annuler</button>
      <button type="button" class="u btn primary" bind:this={okBtn} onclick={() => ai.acceptConsent()} data-testid="ai-consent-accept">Accepter et continuer</button>
    </div>
  </div>
</div>

<style>
  .scrim {
    position: fixed;
    inset: 0;
    z-index: 85;
    background: rgba(15, 17, 19, 0.32);
    display: grid;
    place-items: center;
    padding: 16px;
  }
  .dlg {
    width: min(460px, 100%);
    background: var(--surface);
    border-radius: 14px;
    box-shadow: var(--shadow-pop);
    padding: 22px 22px 18px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    color: var(--text);
  }
  h2 {
    margin: 0;
    font-size: 18px;
    font-weight: 700;
  }
  .body {
    font-size: 14px;
    line-height: 1.5;
    color: var(--body);
  }
  .body p {
    margin: 0 0 8px;
  }
  .body ul {
    margin: 0 0 8px;
    padding-left: 20px;
  }
  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 4px;
  }
  .btn {
    min-height: 36px;
    padding: 0 14px;
    border-radius: 9px;
    font-size: 14px;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    background: var(--hover);
    color: var(--text);
  }
  .btn:hover {
    background: var(--tile-hover);
  }
  .btn.primary {
    background: var(--primary);
    color: var(--primary-text);
  }
  .btn.primary:hover {
    background: var(--pill-hover);
  }
</style>
