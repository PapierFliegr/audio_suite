import { command, current, request, sliderSender } from "./api.js";
import { $, field, make, openDialog, select, setPressed, setSlider, setText, slider, sync } from "./dom.js";
export const FADE_OUT_SECONDS = 8;
export const EFFECT_KEYS = "qwertasdfg";
const FADES = [["1", "Quickly (1 second)"], ["2.5", "Normally (2.5 seconds)"], ["4", "Slowly (4 seconds)"], ["8", "Very slowly (8 seconds)"]];
const OFTEN = [["10", "Very often"], ["30", "Often"], ["60", "Sometimes"], ["120", "Rarely"]];
export const MIXER = [
    ["master", "Everything", "var(--scene)"],
    ["music", "Music", "var(--music)"],
    ["ambience", "Ambience", "var(--ambience)"],
    ["effects", "Effects", "var(--effect)"],
];
/** The option closest to a number that may have been set by another program. */
const nearest = (options, value) => options.reduce((best, [v]) => (Math.abs(Number(v) - value) < Math.abs(Number(best) - value) ? v : best), options[0][0]);
export const byKind = (s, kind) => s.sounds.filter((sound) => sound.kind === kind);
export const nameOf = (s, id) => s.sounds.find((sound) => sound.id === id)?.name ?? "";
export const folderName = (folder) => folder || "Other";
/** Sounds arrive sorted by folder, so equal folders are next to each other. */
export function byFolder(sounds) {
    const groups = [];
    for (const sound of sounds) {
        const last = groups.at(-1);
        if (last?.folder === sound.folder)
            last.sounds.push(sound);
        else
            groups.push({ folder: sound.folder, sounds: [sound] });
    }
    return groups;
}
const mixer = new Map();
for (const [channel, label, tint] of MIXER) {
    const output = make("output");
    const input = slider(`${label} volume`, tint, sliderSender((value) => ({ type: "volume", channel, value })));
    mixer.set(channel, { input, output });
    $("mixer").append(make("label", {}, label, output, input));
}
// --- What a scene consists of ----------------------------------------------
function describe(s, scene) {
    const music = scene.playlist !== null ? `${folderName(scene.playlist)} playlist` : scene.musicId ? nameOf(s, scene.musicId) : "";
    const occasional = Object.keys(scene.scatter).map((id) => nameOf(s, id)).filter(Boolean).map((n) => `${n} now and then`);
    return [music, ...Object.keys(scene.ambience).map((id) => nameOf(s, id)), ...occasional].filter(Boolean).join(", ");
}
function addScene() {
    const name = make("input", { maxLength: 60, autocomplete: "off" });
    const fade = select("Fade in", FADES, "2.5");
    openDialog({
        title: "Save as a scene",
        note: "Saves the music, the ambience, the occasional sounds and their volumes as they are now.",
        fields: [field("Name", name), field("Fade in", fade)],
        save: "Save scene",
        onSave: () => request("POST", "/api/scenes", { name: name.value, fade: Number(fade.value) }).then(() => { }),
    });
}
function editScene(id) {
    const s = current.state;
    const scene = s?.scenes.find((item) => item.id === id);
    if (!s || !scene)
        return;
    const url = `/api/scenes/${id}`;
    const name = make("input", { maxLength: 60, autocomplete: "off", value: scene.name });
    const fade = select("Fade in", FADES, nearest(FADES, scene.fade));
    const move = (by) => async () => {
        await request("POST", `${url}/move`, { by });
        return "stay";
    };
    const contents = describe(s, scene);
    openDialog({
        title: "Edit scene",
        note: contents ? `Plays ${contents}.` : "This scene is silent because its sounds are gone.",
        fields: [field("Name", name), field("Fade in", fade)],
        save: "Save",
        onSave: () => request("PATCH", url, { name: name.value, fade: Number(fade.value) }).then(() => { }),
        actions: [
            { label: "Replace with what is playing now", run: () => request("PATCH", url, { useCurrent: true }).then(() => { }) },
            { label: "Move earlier", run: move(-1) },
            { label: "Move later", run: move(1) },
        ],
        remove: {
            label: "Delete scene",
            warning: "The scene will be deleted. Its sounds stay in your library.",
            run: () => request("DELETE", url).then(() => { }),
        },
    });
}
// --- Page -------------------------------------------------------------------
const hint = (text) => make("kbd", { textContent: text });
function renderScenes(s) {
    sync($("scenes"), s.scenes, (item) => item.id, (item) => make("div", { className: "slot" }, make("button", { className: "key", onclick: () => command({ type: "scene", id: item.id }) }, make("span"), hint("")), make("button", { className: "more", textContent: "⋯", onclick: () => editScene(item.id) })), (slot, item, index) => {
        const key = slot.children[0];
        setText(key.children[0], item.name);
        setText(key.children[1], index < 9 ? String(index + 1) : "");
        setPressed(key, item.id === s.live.sceneId);
        slot.children[1].setAttribute("aria-label", `Edit scene ${item.name}`);
    });
    const add = make("button", { className: "key new", textContent: "Save what is playing as a scene", onclick: addScene });
    add.disabled = !describe(s, s.live);
    $("scenes").append(add);
}
const effectKey = (id) => {
    const key = make("button", { className: "key", onclick: () => command({ type: "effect", id }) }, make("span"), hint(""));
    key.dataset.effect = id;
    return key;
};
function renderEffects(s) {
    const effects = byKind(s, "effect");
    const pins = s.pins.map((id) => effects.find((e) => e.id === id)).filter((e) => e !== undefined);
    sync($("effects"), pins, (item) => item.id, (item) => effectKey(item.id), (key, item, index) => {
        setText(key.children[0], item.name);
        setText(key.children[1], EFFECT_KEYS[index]?.toUpperCase() ?? "");
    }, "No favourites yet. Choose some on the Sounds page.");
    const search = $("effect-search").value.trim().toLowerCase();
    const matching = effects.filter((e) => `${e.name} ${e.folder}`.toLowerCase().includes(search));
    sync($("all-effects"), byFolder(matching), (g) => g.folder, () => make("div", { className: "group" }, make("h3"), make("div", { className: "chips" })), (element, g) => {
        setText(element.children[0], folderName(g.folder));
        sync(element.children[1], g.sounds, (item) => item.id, (item) => {
            const chip = make("button", { onclick: () => command({ type: "effect", id: item.id }) });
            chip.dataset.effect = item.id;
            return chip;
        }, (chip, item) => setText(chip, item.name));
    }, search ? `No effect matches “${search}”.` : "No effects yet. Add some on the Sounds page.");
}
function renderMusic(s) {
    sync($("music"), byFolder(byKind(s, "music")), (g) => g.folder, (g) => make("div", { className: "group" }, make("div", { className: "group-head" }, make("h3"), make("button", { onclick: () => command({ type: "playlist", id: g.folder }) })), make("div", { className: "list" })), (element, g) => {
        const [title, shuffle] = [...element.children[0].children];
        setText(title, folderName(g.folder));
        setText(shuffle, s.live.playlist === g.folder ? "Shuffling" : "Shuffle");
        shuffle.setAttribute("aria-label", `Shuffle ${folderName(g.folder)}`);
        setPressed(shuffle, s.live.playlist === g.folder);
        sync(element.children[1], g.sounds, (item) => item.id, (item) => make("button", {
            onclick: () => {
                const live = current.state?.live;
                const stop = live?.musicId === item.id && live.playlist === null;
                void command({ type: "music", id: stop ? null : item.id });
            },
        }), (button, item) => {
            setText(button, item.name);
            setPressed(button, item.id === s.live.musicId);
        });
    }, "No music yet. Add some on the Sounds page.");
}
function renderAmbience(s) {
    sync($("ambience"), byKind(s, "ambience"), (item) => item.id, (item) => {
        const toggle = () => command({ type: "ambience", id: item.id, on: !(item.id in (current.state?.live.ambience ?? {})) });
        const volume = slider("", "var(--ambience)", sliderSender((v) => ({ type: "ambience", id: item.id, volume: v })));
        return make("div", { className: "row" }, make("button", { onclick: toggle }), volume);
    }, (row, item) => {
        const [button, input] = [row.children[0], row.children[1]];
        const volume = s.live.ambience[item.id];
        setText(button, item.name);
        setPressed(button, volume !== undefined);
        input.ariaLabel = `${item.name} volume`;
        input.disabled = volume === undefined;
        setSlider(input, volume ?? 0.7);
    }, "No ambience yet. Add some on the Sounds page.");
}
function renderScatter(s) {
    const active = byKind(s, "effect").filter((e) => e.id in s.live.scatter);
    sync($("scatter"), active, (item) => item.id, (item) => {
        const often = select("", OFTEN, "30");
        often.onchange = () => command({ type: "scatter", id: item.id, every: Number(often.value) });
        const volume = slider("", "var(--effect)", sliderSender((v) => ({ type: "scatter", id: item.id, volume: v })));
        const remove = make("button", { className: "icon", textContent: "×", onclick: () => command({ type: "scatter", id: item.id, on: false }) });
        return make("div", { className: "scatter-row" }, make("span"), often, volume, remove);
    }, (row, item) => {
        const [label, often, volume, remove] = [...row.children];
        const { every, volume: level } = s.live.scatter[item.id];
        setText(label, item.name);
        often.ariaLabel = `How often ${item.name} plays`;
        if (document.activeElement !== often)
            often.value = nearest(OFTEN, every);
        volume.ariaLabel = `${item.name} volume`;
        setSlider(volume, level);
        remove.setAttribute("aria-label", `Stop playing ${item.name} now and then`);
    });
    const add = $("scatter-add");
    const options = byKind(s, "effect").filter((e) => !(e.id in s.live.scatter));
    const signature = options.map((e) => e.id + e.name).join();
    if (add.dataset.signature !== signature && document.activeElement !== add) {
        add.dataset.signature = signature;
        add.replaceChildren(make("option", { value: "", textContent: "Add an effect…" }), ...options.map((e) => make("option", { value: e.id, textContent: e.name })));
    }
}
$("scatter-add").addEventListener("change", (event) => {
    const add = event.target;
    if (add.value)
        void command({ type: "scatter", id: add.value });
    add.value = "";
    add.blur();
});
$("effect-search").addEventListener("input", () => current.state && renderEffects(current.state));
export function renderTable(s) {
    const { live } = s;
    const scene = s.scenes.find((item) => item.id === live.sceneId);
    const track = live.playlist !== null && live.musicId ? `${nameOf(s, live.musicId)} (${folderName(live.playlist)})` : null;
    const detail = describe(s, { ...live, ...(track ? { playlist: null, musicId: null } : {}) });
    const playing = [track, detail].filter(Boolean).join(", ");
    const notes = [live.paused && live.musicId ? "music paused" : "", live.quiet ? "quiet" : ""].filter(Boolean).join(", ");
    const text = !playing ? "Nothing is playing." : scene ? `${scene.name}: ${playing}` : playing;
    setText($("now"), notes && playing ? `${text} (${notes})` : text);
    const [pause, next] = [$("pause"), $("next")];
    pause.disabled = next.disabled = !live.musicId;
    setText(pause, live.paused ? "Resume" : "Pause");
    setPressed($("quiet"), live.quiet);
    renderScenes(s);
    renderEffects(s);
    renderMusic(s);
    renderAmbience(s);
    renderScatter(s);
    for (const [channel, { input, output }] of mixer) {
        setSlider(input, s.mix[channel]);
        setText(output, live.muted.includes(channel) ? "Muted" : `${Math.round(s.mix[channel] * 100)}%`);
    }
}
/** Lights up every button of an effect for a moment. */
export function flash(id) {
    for (const key of document.querySelectorAll(`[data-effect="${CSS.escape(id)}"]`)) {
        key.classList.remove("fired");
        void key.offsetWidth; // Restarts the animation when the effect plays twice.
        key.classList.add("fired");
    }
}
