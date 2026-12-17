import "@fontsource/onest/400.css";
import "@fontsource/onest/500.css";
import "@fontsource/onest/600.css";
import "@fontsource/onest/700.css";
import "./app.css";
import { mount } from "svelte";
import App from "./App.svelte";
import { installDropGuard } from "./lib/dropGuard";

// Dépôts de fichiers / liens externes bloqués partout ; glisser de texte interne intact (voir dropGuard.ts).
installDropGuard();

const target = document.getElementById("app")!;

// Fenêtre « Fichiers » (mode fichier simple, décisions du 16/12/2026 § 2) :
// marquée par Rust avant le chargement de la page (window_theme.rs). Son
// interface est chargée à part ; la fenêtre principale reste inchangée.
const files = (window as { __NOTE_WINDOW__?: string }).__NOTE_WINDOW__ === "files";

const app = files ? void import("./components/files/FilesApp.svelte").then((m) => mount(m.default, { target })) : mount(App, { target });

export default app;
