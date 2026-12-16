import "./ts/polyfill";
import "katex/dist/katex.min.css";
import "./styles.css";
import "./styles/nodeonly-standard.css";
import "core-js/actual"
import "./ts/log-capture"
import "./ts/storage/database.svelte"
import App from "./App.svelte";
import { loadData } from "./ts/bootstrap";
import { initHotkey } from "./ts/hotkey";
import { preLoadCheck } from "./preload";
import { mount, tick } from "svelte";
import { get } from "svelte/store";
import { accountImportBlocking } from "./ts/stores.svelte";
import { applyEarlyLanguage } from "./lang";
import { installUiSounds } from "./ts/uiSound";

window.addEventListener('vite:preloadError', (event) => {
    console.error("Chunk load error detected:", event);
    alert("The server has been updated or the network connection has been lost. Please refresh the page.");
});

// 1.0.2-ver6 (content-updates appCodeUpdate.ts): the app's own restart after a finished save sets this flag; that unload then
// skips the leave-page listeners added after this one (preLoadCheck below, the session guard). Leaving any other way still asks.
window.addEventListener('beforeunload', (event) => {
    if ((window as { __risubardOwnNavigation?: boolean }).__risubardOwnNavigation === true) event.stopImmediatePropagation()
})
preLoadCheck()
applyEarlyLanguage()
let app = mount(App, {
    target: document.getElementById("app"),
});

async function handoffStartupLogo() {
    const preloader = document.getElementById('preloading')
    const appLogo = document.querySelector<HTMLImageElement>('[data-startup-logo="app"]')
    if (appLogo) {
        try { await appLogo.decode() } catch {}
    }
    preloader?.remove()
}

export const ready = (async () => {
    await tick()
    await handoffStartupLogo()
    await loadData()
    // The account import screen has no database for the shortcuts to act on.
    if (!get(accountImportBlocking)) initHotkey()
    installUiSounds()
})()

export default app;
