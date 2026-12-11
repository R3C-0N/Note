// Petits utilitaires DOM des diagrammes et de leurs fenêtres.

/**
 * Liens d'un diagramme (`click … href` de Mermaid, gardés par `sanitizeUrl` en
 * `securityLevel: "strict"`) : jamais suivis. Un clic ferait naviguer la webview
 * de l'app vers le site ; l'app n'a pas de mécanisme d'ouverture de lien externe
 * dans le navigateur, le clic est donc ignoré. À poser en phase de capture sur
 * le conteneur du SVG (clic et clic du milieu).
 */
export function swallowLinkClick(e: Event): void {
  const t = e.target as Element | null;
  if (t && typeof t.closest === "function" && t.closest("a")) {
    e.preventDefault();
    e.stopPropagation();
  }
}

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Piège à focus d'une fenêtre modale : Tab / Maj+Tab restent dans `root`
 * (bouclent du dernier au premier élément et inversement ; focus hors de la
 * fenêtre ⇒ ramené dedans). Tab dans une zone de texte qui le gère elle-même
 * (code du diagramme) : laissé passer.
 */
export function trapTab(e: KeyboardEvent, root: HTMLElement | null | undefined): void {
  if (e.key !== "Tab" || !root) return;
  if (!e.shiftKey && (e.target as Element | null)?.tagName === "TEXTAREA") return;
  const els = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.closest("[hidden]"));
  if (!els.length) {
    e.preventDefault();
    return;
  }
  const first = els[0];
  const last = els[els.length - 1];
  const active = document.activeElement as HTMLElement | null;
  if (!active || !root.contains(active)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
  } else if (e.shiftKey && active === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus();
  }
}
