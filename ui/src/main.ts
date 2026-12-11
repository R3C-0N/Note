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

const app = mount(App, { target: document.getElementById("app")! });

export default app;
