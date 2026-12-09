<script lang="ts">
  // Avertissement de première utilisation (décision Q15) : ce qui part chez
  // Anthropic. Affiché par App quand `ai.consentPending` (panneau, pilule,
  // slash). Accepter ⇒ `acceptConsent` ; Annuler, Échap ou clic hors du
  // dialogue ⇒ `declineConsent` (les attentes reçoivent `false`).
  import { onMount } from "svelte";
  import { ai } from "../../lib/ai/service.svelte";

  let okBtn = $state<HTMLButtonElement | null>(null);
  let prev: HTMLElement | null = null;

  onMount(() => {
    prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setTimeout(() => okBtn?.focus(), 0);
    return () => {
      if (prev?.isConnected) prev.focus();
    };
  });

  function key(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      ai.declineConsent();
    }
  }
</script>

<svelte:window onkeydown={key} />

<div class="scrim fadein" role="presentation" onmousedown={(e) => e.target === e.currentTarget && ai.declineConsent()}>
  <div class="dlg" role="dialog" aria-modal="true" aria-labelledby="ai-consent-title" aria-describedby="ai-consent-body" data-testid="ai-consent">
    <h2 id="ai-consent-title">Avant d'utiliser l'assistant</h2>
    <div id="ai-consent-body" class="body">
      <p>L'assistant passe par Claude Code et votre abonnement Claude. Pour répondre, il envoie à <b>Anthropic</b> :</p>
      <ul>
        <li>votre question ou la consigne choisie ;</li>
        <li>le texte de la note ouverte (ou de la sélection) ;</li>
        <li>avec « Tout l'espace », des extraits d'autres notes de l'espace.</li>
      </ul>
      <p>Rien d'autre n'est envoyé, et les conversations ne sont pas enregistrées sur le disque.</p>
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
