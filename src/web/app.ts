import { command, current, request, showProblem } from "./api.js";
import { Player } from "./audio.js";
import { renderDeck } from "./deck.js";
import { $, setPressed, setText } from "./dom.js";
import { choose, droppedFiles, levelNewSounds, renderLibrary } from "./library.js";
import { EFFECT_KEYS, FADE_OUT_SECONDS, flash, nameOf, renderTable } from "./table.js";
import type { EffectEvent, State } from "./types.js";

let clientId = "";
let player: Player | null = null;

function connect() {
  const events = new EventSource("/api/events");
  events.addEventListener("hello", (event) => {
    clientId = (JSON.parse(event.data) as { clientId: string }).clientId;
    $("offline").hidden = true;
    if (player) reportSpeaker(true);
  });
  events.addEventListener("state", (event) => {
    const state = JSON.parse(event.data) as State;
    current.state = state;
    player?.apply(state);
    renderTable(state);
    renderDeck(state);
    renderLibrary(state);
    renderSpeaker(state);
    void levelNewSounds();
  });
  events.addEventListener("effect", (event) => {
    const effect = JSON.parse(event.data) as EffectEvent;
    void player?.effect(effect);
    flash(effect.id);
  });
  events.addEventListener("stop", (event) => player?.stopEffects((JSON.parse(event.data) as { fade: number }).fade));
  events.addEventListener("error", () => {
    $("offline").hidden = false;
    // The browser retries by itself, except after some errors, where it gives up.
    if (events.readyState === EventSource.CLOSED) setTimeout(connect, 3000);
  });
}

// --- Playing the sound on this device ---------------------------------------

function reportSpeaker(on: boolean) {
  request("POST", "/api/speaker", { clientId, on }).catch((error: Error) => showProblem(error.message));
}

$("speaker-toggle").addEventListener("click", async () => {
  if (player) {
    const old = player;
    player = null;
    void old.close();
    reportSpeaker(false);
  } else {
    player = new Player({
      onError: (id, blocked) => {
        if (blocked) return showProblem("The browser blocked the sound. Press “Mute here” and then “Play sound here”.");
        const name = (current.state && nameOf(current.state, id)) || "a sound";
        showProblem(`Couldn't play ${name}. The file may be damaged or in a format this browser can't play.`);
      },
      onNext: (after) => void command({ type: "next", after }),
    });
    await player.unlock();
    if (current.state) player.apply(current.state);
    reportSpeaker(true);
  }
  if (current.state) renderSpeaker(current.state);
});

function renderSpeaker(s: State) {
  $("speaker").hidden = false;
  $("speaker").classList.toggle("wanted", !player && s.speakers === 0);
  const text = player
    ? s.speakers > 1
      ? "Sound plays here and on another device."
      : "Sound plays on this device. Keep this page open."
    : s.speakers
      ? "Sound plays on another device. This page is a remote control."
      : "No device is playing the sound yet. Choose the one connected to your speakers.";
  setText($("speaker-text"), text);
  setText($("speaker-toggle"), player ? "Mute here" : "Play sound here");
}

// --- Buttons and keyboard ---------------------------------------------------

const fadeOut = () => command({ type: "stop", fade: FADE_OUT_SECONDS });
$("pause").addEventListener("click", () => command({ type: "pause" }));
$("next").addEventListener("click", () => command({ type: "next" }));
$("quiet").addEventListener("click", () => command({ type: "quiet" }));
$("fade").addEventListener("click", fadeOut);
$("stop").addEventListener("click", () => command({ type: "stop" }));

document.addEventListener("keydown", (event) => {
  const target = event.target as HTMLElement;
  if (event.ctrlKey || event.metaKey || event.altKey || event.repeat || $<HTMLDialogElement>("dialog").open) return;
  if (target.matches("select, textarea, input:not([type=range])")) return;
  const s = current.state;
  const key = event.key.toLowerCase();
  if (!s) return;
  if (/^[1-9]$/.test(key)) {
    const scene = s.scenes[Number(key) - 1];
    if (scene) void command({ type: "scene", id: scene.id });
  } else if (EFFECT_KEYS.includes(key)) {
    const id = s.pins[EFFECT_KEYS.indexOf(key)];
    if (id) void command({ type: "effect", id });
  } else if (key === "p" && s.live.musicId) void command({ type: "pause" });
  else if (key === "n") void command({ type: "next" });
  else if (key === "m") void command({ type: "quiet" });
  else if (key === "x") void fadeOut();
  else if (key === "0") void command({ type: "stop" });
});

// --- Pages ------------------------------------------------------------------

const PAGES = ["table", "deck", "sounds"] as const;
type Page = (typeof PAGES)[number];

function showPage(page: Page) {
  for (const name of PAGES) {
    $(`page-${name}`).hidden = name !== page;
    setPressed($(`tab-${name}`), name === page);
  }
  history.replaceState(null, "", page === "table" ? "/" : `/#${page}`);
}
for (const page of PAGES) $(`tab-${page}`).addEventListener("click", () => showPage(page));
showPage(PAGES.find((page) => `#${page}` === location.hash) ?? "table");

// Files can be dropped anywhere, so a near miss doesn't make the browser leave the page.
document.addEventListener("dragover", (event) => {
  event.preventDefault();
  $("drop").classList.add("over");
});
document.addEventListener("dragleave", (event) => {
  if (!event.relatedTarget) $("drop").classList.remove("over");
});
document.addEventListener("drop", async (event) => {
  event.preventDefault();
  $("drop").classList.remove("over");
  if (!event.dataTransfer) return;
  const files = await droppedFiles(event.dataTransfer);
  if (!files.length) return;
  showPage("sounds");
  void choose(files);
});

connect();
