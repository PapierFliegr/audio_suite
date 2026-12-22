import { command, current, request, showProblem } from "./api.js";
import { $, field, make, openDialog, setPressed, setText, sync } from "./dom.js";
import { byKind, FADE_OUT_SECONDS, folderName, MIXER, nameOf } from "./table.js";
const LABELS = {
    pause: "Pause music",
    next: "Next track",
    quiet: "Quiet",
    fade: "Fade out",
    stop: "Stop all",
};
let page = 0;
let editing = false;
export function press(action) {
    const live = current.state?.live;
    switch (action.type) {
        case "fade":
            return void command({ type: "stop", fade: FADE_OUT_SECONDS });
        case "music":
            return void command({ type: "music", id: live?.musicId === action.id && live.playlist === null ? null : action.id });
        default:
            return void command({ ...action });
    }
}
function look(s, action) {
    const { live } = s;
    const gone = "Missing";
    switch (action.type) {
        case "scene":
            return { text: s.scenes.find((x) => x.id === action.id)?.name ?? gone, tint: "var(--scene)", lit: live.sceneId === action.id };
        case "effect":
            return { text: nameOf(s, action.id) || gone, tint: "var(--effect)", lit: false };
        case "music":
            return { text: nameOf(s, action.id) || gone, tint: "var(--music)", lit: live.musicId === action.id };
        case "playlist":
            return { text: `Shuffle ${folderName(action.id)}`, tint: "var(--music)", lit: live.playlist === action.id };
        case "ambience":
            return { text: nameOf(s, action.id) || gone, tint: "var(--ambience)", lit: action.id in live.ambience };
        case "pause":
            return { text: live.paused ? "Resume music" : LABELS.pause, tint: "var(--quiet)", lit: live.paused };
        case "quiet":
            return { text: LABELS.quiet, tint: "var(--quiet)", lit: live.quiet };
        default:
            return { text: LABELS[action.type], tint: "var(--quiet)", lit: false };
    }
}
const saveDeck = (deck) => request("PUT", "/api/deck", deck).then(() => { });
function editKey(index) {
    const s = current.state;
    if (!s)
        return;
    const now = s.deck.pages[page].keys[index];
    const group = (label, actions) => {
        const element = make("optgroup", {}, ...actions.map(([a, text]) => make("option", { value: JSON.stringify(a), textContent: text })));
        element.label = label;
        return element;
    };
    const sounds = (kind) => byKind(s, kind).map((x) => [{ type: kind, id: x.id }, x.name]);
    const folders = [...new Set(byKind(s, "music").map((x) => x.folder))];
    const choice = make("select", {}, make("option", { value: "null", textContent: "Empty" }), group("Scenes", s.scenes.map((x) => [{ type: "scene", id: x.id }, x.name])), group("Controls", Object.entries(LABELS).map(([type, text]) => [{ type }, text])), group("Effects", sounds("effect")), group("Playlists", folders.map((f) => [{ type: "playlist", id: f }, `Shuffle ${folderName(f)}`])), group("Music", sounds("music")), group("Ambience", sounds("ambience")));
    const same = [...choice.options].find((o) => {
        const a = JSON.parse(o.value);
        return a?.type === now?.type && (a && "id" in a ? a.id : "") === (now && "id" in now ? now.id : "");
    });
    choice.value = same?.value ?? "null";
    openDialog({
        title: `Key ${index + 1}`,
        fields: [field("What it does", choice)],
        save: "Save key",
        onSave: () => {
            const deck = structuredClone(current.state.deck);
            deck.pages[page].keys[index] = JSON.parse(choice.value);
            return saveDeck(deck);
        },
    });
}
function editPage() {
    const s = current.state;
    const now = s?.deck.pages[page];
    if (!s || !now)
        return;
    const name = make("input", { maxLength: 60, value: now.name, autocomplete: "off" });
    openDialog({
        title: "Edit page",
        fields: [field("Name", name)],
        save: "Save name",
        onSave: () => {
            const deck = structuredClone(current.state.deck);
            deck.pages[page].name = name.value;
            return saveDeck(deck);
        },
        remove: s.deck.pages.length > 1
            ? {
                label: "Delete page",
                warning: "This page and its 8 keys will be deleted. The scenes and sounds stay.",
                run: () => saveDeck({ pages: current.state.deck.pages.filter((_, i) => i !== page) }),
            }
            : undefined,
    });
}
$("deck-edit").addEventListener("click", () => {
    editing = !editing;
    if (current.state)
        renderDeck(current.state);
});
$("deck-page-edit").addEventListener("click", editPage);
$("deck-page-add").addEventListener("click", async () => {
    if (!current.state)
        return;
    const deck = structuredClone(current.state.deck);
    deck.pages.push({ name: `Page ${deck.pages.length + 1}`, keys: Array(8).fill(null) });
    try {
        await saveDeck(deck);
        page = deck.pages.length - 1;
        if (current.state)
            renderDeck(current.state);
    }
    catch (error) {
        showProblem(error.message);
    }
});
// --- Dials ------------------------------------------------------------------
/** Turning sends small steps, exactly as a real dial does. They are added up while a request is on its way. */
function turner(channel) {
    let waiting = 0;
    let busy = false;
    return async (delta) => {
        waiting += delta;
        if (busy)
            return;
        busy = true;
        while (Math.abs(waiting) > 0.001) {
            const step = waiting;
            waiting = 0;
            await command({ type: "volume", channel, delta: step });
        }
        busy = false;
    };
}
const dials = new Map();
for (const [channel, label, tint] of MIXER) {
    const turn = turner(channel);
    const dial = make("div", { className: "dial", tabIndex: 0 }, make("div", { className: "knob" }), make("span", { textContent: label }), make("output"));
    dial.style.setProperty("--tint", tint);
    dial.setAttribute("role", "slider");
    dial.setAttribute("aria-label", `${label} volume`);
    dial.setAttribute("aria-valuemin", "0");
    dial.setAttribute("aria-valuemax", "100");
    let last = null;
    let travelled = 0;
    dial.addEventListener("pointerdown", (event) => {
        last = { x: event.clientX, y: event.clientY };
        travelled = 0;
        dial.setPointerCapture(event.pointerId);
    });
    dial.addEventListener("pointermove", (event) => {
        if (!last)
            return;
        const distance = event.clientX - last.x + (last.y - event.clientY);
        last = { x: event.clientX, y: event.clientY };
        travelled += Math.abs(distance);
        if (travelled > 6 && distance)
            void turn(distance / 200);
    });
    dial.addEventListener("pointerup", () => {
        if (last && travelled <= 6)
            void command({ type: "mute", channel });
        last = null;
    });
    dial.addEventListener("pointercancel", () => (last = null));
    dial.addEventListener("wheel", (event) => {
        event.preventDefault();
        void turn(event.deltaY < 0 ? 0.03 : -0.03);
    }, { passive: false });
    dial.addEventListener("keydown", (event) => {
        const step = { ArrowUp: 0.05, ArrowRight: 0.05, ArrowDown: -0.05, ArrowLeft: -0.05 }[event.key];
        if (step)
            void turn(step);
        else if (event.key === "Enter")
            void command({ type: "mute", channel });
        else
            return;
        event.preventDefault();
    });
    dials.set(channel, dial);
    $("dials").append(dial);
}
// --- Page -------------------------------------------------------------------
export function renderDeck(s) {
    page = Math.min(page, s.deck.pages.length - 1);
    sync($("deck-pages"), s.deck.pages.map((p, index) => ({ ...p, index })), (p) => String(p.index), (p) => make("button", {
        onclick: () => {
            page = p.index;
            if (current.state)
                renderDeck(current.state);
        },
    }), (button, p) => {
        setText(button, p.name);
        setPressed(button, p.index === page);
    });
    setText($("deck-edit"), editing ? "Done" : "Edit keys");
    setPressed($("deck-edit"), editing);
    $("deck-page-edit").hidden = $("deck-page-add").hidden = $("deck-note").hidden = !editing;
    $("deck-page-add").disabled = s.deck.pages.length >= 10;
    $("deck").classList.toggle("editing", editing);
    sync($("deck-keys"), s.deck.pages[page].keys.map((action, index) => ({ action, index })), (key) => String(key.index), (key) => make("button", {
        className: "key",
        onclick: () => {
            if (editing)
                return editKey(key.index);
            const action = current.state?.deck.pages[page]?.keys[key.index];
            if (action)
                press(action);
        },
    }), (button, { action, index }) => {
        const view = action ? look(s, action) : null;
        setText(button, view?.text ?? (editing ? "Empty" : ""));
        button.style.setProperty("--tint", view?.tint ?? "transparent");
        setPressed(button, view?.lit ?? false);
        button.disabled = !action && !editing;
        button.classList.toggle("empty-key", !action);
        button.setAttribute("aria-label", view?.text ?? `Key ${index + 1}, empty`);
        if (action?.type === "effect")
            button.dataset.effect = action.id;
        else
            delete button.dataset.effect;
    });
    for (const [channel, dial] of dials) {
        const muted = s.live.muted.includes(channel);
        const value = Math.round(s.mix[channel] * 100);
        dial.style.setProperty("--value", String(s.mix[channel]));
        dial.classList.toggle("muted", muted);
        dial.setAttribute("aria-valuenow", String(value));
        dial.setAttribute("aria-valuetext", muted ? "Muted" : `${value}%`);
        setText(dial.querySelector("output"), muted ? "Muted" : `${value}%`);
    }
}
