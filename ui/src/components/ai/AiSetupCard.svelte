<script module lang="ts">
  import type { AiCliState } from "../../lib/ai/service.svelte";

  /** Carte à montrer dans le panneau selon l'état de Claude Code (null : aucune). */
  export function setupCardKind(cli: AiCliState): "install" | "login" | null {
    if (cli === "missing") return "install";
    if (cli === "notLoggedIn" || cli === "apiKey") return "login";
    return null;
  }
</script>

<script lang="ts">
  // Carte « Installer Claude Code » / « Se connecter à Claude » du panneau
  // Assistant : un bouton, un clic, une action (la carte dit ce qui va se
  // passer ; aucune confirmation de plus). La suite s'enchaîne seule :
  // installation finie ⇒ carte de connexion ; connexion finie ⇒ la carte
  // disparaît et le champ de question prend le focus (AiPanel).
  import { onMount, tick } from "svelte";
  import { ai, SETUP_PROGRESS } from "../../lib/ai/service.svelte";

  let { kind }: { kind: "install" | "login" } = $props();

  let card = $state<HTMLElement | null>(null);
  let primary = $state<HTMLButtonElement | null>(null);

  const busy = $derived(ai.setupBusy);
  const running = $derived(kind === "install" ? busy === "install" : busy === "login" || busy === "loginSso");
  const error = $derived(ai.setupError && (kind === "install" ? ai.setupError.action === "install" : ai.setupError.action === "login" || ai.setupError.action === "loginSso") ? ai.setupError.message : null);
  const helpLink = $derived(kind === "install" && error !== null);

  /**
   * Le bouton principal prend le focus si le focus n'est nulle part ailleurs
   * (corps de la page, panneau, champ désactivé) : ouverture du panneau,
   * passage de la carte d'installation à celle de connexion.
   */
  async function focusPrimary() {
    await tick();
    const a = document.activeElement;
    const panel = card?.closest("[data-testid='ai-panel']");
    if (!a || a === document.body || (panel && panel.contains(a))) primary?.focus();
  }

  onMount(() => {
    void focusPrimary();
  });

  // Fin d'une opération (bouton réactivé) : le focus revient au bouton.
  $effect(() => {
    if (!running && primary && document.activeElement === document.body) void focusPrimary();
  });
</script>

<section class="card fadein" bind:this={card} aria-labelledby="ai-setup-title" data-testid="ai-setup" data-kind={kind}>
  {#if kind === "install"}
    <h3 id="ai-setup-title">Installer Claude Code</h3>
    <p>L'assistant passe par Claude Code, le programme officiel d'Anthropic, et votre abonnement Claude.</p>
    <p class="how">« Installer » le télécharge depuis claude.ai dans une fenêtre PowerShell que vous verrez s'ouvrir, sans droits d'administrateur. Note le détecte tout seul, puis vous propose de vous connecter.</p>
  {:else}
    <h3 id="ai-setup-title">Se connecter à Claude</h3>
    {#if ai.cli === "apiKey"}
      <p class="warn" data-testid="ai-setup-apikey">{ai.cliMessage}</p>
    {:else}
      <p>Claude Code est installé. Connectez-le à votre compte Claude pour utiliser l'assistant.</p>
    {/if}
    <p class="how">« Se connecter » ouvre votre navigateur pour vous connecter avec votre abonnement Claude (Pro, Max, Team ou Enterprise). Une petite fenêtre de Claude Code reste ouverte pendant la connexion.</p>
  {/if}

  <div class="actions">
    <button
      type="button"
      class="u btn primary"
      bind:this={primary}
      disabled={busy !== null}
      aria-describedby="ai-setup-title"
      onclick={() => void ai.runSetup(kind === "install" ? "install" : "login")}
      data-testid="ai-setup-primary"
    >
      {#if running}<span class="spin" aria-hidden="true"></span>{/if}
      {kind === "install" ? (error ? "Réessayer l'installation" : "Installer") : error ? "Réessayer" : "Se connecter"}
    </button>
    {#if kind === "login"}
      <button type="button" class="u link" disabled={busy !== null} onclick={() => void ai.runSetup("loginSso")} data-testid="ai-setup-sso">Connexion d'entreprise (SSO)</button>
    {/if}
  </div>

  <p class="progress" role="status" aria-live="polite" data-testid="ai-setup-progress">{running && busy ? SETUP_PROGRESS[busy] : ""}</p>
  {#if error}
    <div class="err" role="alert" data-testid="ai-setup-error">
      <span>{error}</span>
      {#if helpLink}
        <button type="button" class="u link" onclick={() => void ai.runSetup("openHelp")} data-testid="ai-setup-help">Ouvrir la page d'installation officielle</button>
      {/if}
    </div>
  {/if}
</section>

<style>
  .card {
    align-self: stretch;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 16px;
    border-radius: 12px;
    background: var(--soft);
    color: var(--body);
    font-size: 13px;
    line-height: 1.45;
  }
  h3 {
    margin: 0;
    font-size: 15px;
    font-weight: 700;
    color: var(--text);
  }
  p {
    margin: 0;
  }
  .how {
    color: var(--muted);
  }
  .warn {
    color: var(--ai-error);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 12px;
    margin-top: 4px;
  }
  .btn {
    min-height: 36px;
    padding: 0 16px;
    border-radius: 9px;
    font-size: 14px;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .btn.primary {
    background: var(--primary);
    color: var(--primary-text);
  }
  .btn.primary:hover:not(:disabled) {
    background: var(--pill-hover);
  }
  .btn:disabled {
    opacity: 0.75;
    cursor: default;
  }
  .link {
    min-height: 28px;
    padding: 0 2px;
    font-size: 12.5px;
    color: var(--muted);
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .link:hover:not(:disabled) {
    color: var(--text);
  }
  .progress {
    color: var(--text-2);
  }
  .err {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
    padding: 8px 10px;
    border-radius: 8px;
    background: var(--danger-soft);
    color: var(--ai-error);
  }
  .err .link {
    color: var(--ai-error);
  }
  .spin {
    width: 12px;
    height: 12px;
    border-radius: 50%;
    border: 2px solid currentColor;
    border-right-color: transparent;
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .spin {
      animation: none;
    }
  }
</style>
