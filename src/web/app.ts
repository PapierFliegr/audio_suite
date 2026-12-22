import { Player } from "./audio.js";
import type { Channel, Kind, Scene, Sound, State } from "./types.js";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const element = Object.assign(document.createElement(tag), props);
  element.append(...children);
  return element;
}

let state: State | null = null;
let clientId = "";
let player: Player | null = null;

// --- Talking to the hub ---------------------------------------------------

async function request(method: string, path: string, body?: unknown): Promise<void> {
  const isFile = body instanceof Blob;
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers: { "X-DM-Hub": "1", ...(isFile ? {} : { "Content-Type": "application/json" }) },
      body: isFile ? body : body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error("Couldn't reach the hub. Check that it is still running.");
  }
  if (!res.ok) {
    const answer = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(answer?.error ?? `The hub answered with error ${res.status}.`);
  }
}

let problemTimer: ReturnType<typeof setTimeout> | undefined;
function showProblem(message: string) {
  $("problem").textContent = message;
  $("problem").hidden = false;
  clearTimeout(problemTimer);
  problemTimer = setTimeout(() => ($("problem").hidden = true), 10_000);
}

function command(body: Record<string, unknown>) {
  request("POST", "/api/command", body).catch((error: Error) => showProblem(error.message));
}

/** While a slider moves, send at most one request at a time and always finish with the last value. */
function sliderSender(build: (value: number) => Record<string, unknown>) {
  let next: number | null = null;
  let busy = false;
  return async (value: number) => {
    next = value;
    if (busy) return;
    busy = true;
    while (next !== null) {
      const body = build(next);
      next = null;
      await request("POST", "/api/command", body).catch((error: Error) => showProblem(error.message));
    }
    busy = false;
  };
}

function connect() {
  const events = new EventSource("/api/events");
  events.addEventListener("hello", (event) => {
    clientId = (JSON.parse(event.data) as { clientId: string }).clientId;
    $("offline").hidden = true;
    if (player) reportSpeaker(true);
  });
  events.addEventListener("state", (event) => {
    state = JSON.parse(event.data) as State;
    player?.apply(state);
    render(state);
  });
  events.addEventListener("effect", (event) => {
    const { id } = JSON.parse(event.data) as { id: string };
    void player?.effect(id);
    const key = document.querySelector<HTMLElement>(`#effects [data-id="${CSS.escape(id)}"]`);
    if (key) {
      key.classList.remove("fired");
      void key.offsetWidth; // Restarts the animation when the key is pressed twice.
      key.classList.add("fired");
    }
  });
  events.addEventListener("stop", () => player?.stopEffects());
  events.addEventListener("error", () => {
    $("offline").hidden = false;
    // The browser retries by itself, except after some errors, where it gives up.
    if (events.readyState === EventSource.CLOSED) setTimeout(connect, 3000);
  });
}

// --- Playing the sound on this device -------------------------------------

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
    player = new Player((id) => {
      const name = state?.sounds.find((s) => s.id === id)?.name ?? "a sound";
      showProblem(`Couldn't play ${name}. The file may be damaged or in a format this browser can't play.`);
    });
    await player.unlock();
    if (state) player.apply(state);
    reportSpeaker(true);
  }
  if (state) renderSpeaker(state);
});

function renderSpeaker(s: State) {
  $("speaker").hidden = false;
  $("speaker").classList.toggle("wanted", !player && s.speakers === 0);
  $("speaker-text").textContent = player
    ? "Sound plays on this device. Keep this page open."
    : s.speakers
      ? "Sound plays on another device. This page is a remote control."
      : "No device is playing the sound yet. Choose the one connected to your speakers.";
  $("speaker-toggle").textContent = player ? "Mute here" : "Play sound here";
}

// --- Table page -----------------------------------------------------------

const MIXER: [Channel, string, string][] = [
  ["master", "Everything", "var(--scene)"],
  ["music", "Music", "var(--music)"],
  ["ambience", "Ambience", "var(--ambience)"],
  ["effects", "Effects", "var(--effect)"],
];

const held = new Set<HTMLInputElement>();

function slider(label: string, tint: string, send: (value: number) => void): HTMLInputElement {
  const input = make("input", { type: "range", min: "0", max: "1", step: "0.01", ariaLabel: label });
  input.style.setProperty("--tint", tint);
  // Updates from the hub must not pull the handle away while it is being dragged.
  input.addEventListener("pointerdown", () => held.add(input));
  for (const end of ["pointerup", "pointercancel"]) input.addEventListener(end, () => held.delete(input));
  input.addEventListener("input", () => send(Number(input.value)));
  return input;
}

const setSlider = (input: HTMLInputElement, value: number) => {
  if (!held.has(input)) input.value = String(value);
};

const mixer = new Map<Channel, { input: HTMLInputElement; output: HTMLOutputElement }>();
for (const [channel, label, tint] of MIXER) {
  const output = make("output");
  const send = sliderSender((value) => ({ type: "volume", channel, value }));
  const input = slider(`${label} volume`, tint, send);
  mixer.set(channel, { input, output });
  $("mixer").append(make("label", {}, label, output, input));
}

const byKind = (s: State, kind: Kind) => s.sounds.filter((sound) => sound.kind === kind);

/** Keeps existing elements for known ids, so focus and drags survive an update. */
function sync<T extends { id: string }, E extends HTMLElement>(
  parent: HTMLElement,
  items: T[],
  create: (item: T) => E,
  update: (element: E, item: T) => void,
  empty: string,
) {
  const known = new Map<string, E>();
  for (const child of [...parent.children] as E[]) {
    if (child.dataset.row && items.some((i) => i.id === child.dataset.row)) known.set(child.dataset.row, child);
    else child.remove();
  }
  items.forEach((item, index) => {
    let element = known.get(item.id);
    if (!element) {
      element = create(item);
      element.dataset.row = item.id;
    }
    if (parent.children[index] !== element) parent.insertBefore(element, parent.children[index] ?? null);
    update(element, item);
  });
  if (!items.length && empty) parent.append(make("p", { className: "empty", textContent: empty }));
}

const setPressed = (button: Element, on: boolean) => button.setAttribute("aria-pressed", String(on));

function render(s: State) {
  const { live } = s;
  const nameOf = (id: string) => s.sounds.find((sound) => sound.id === id)?.name ?? "";
  const scene = s.scenes.find((item) => item.id === live.sceneId);
  const playing = [live.musicId ?? "", ...Object.keys(live.ambience)].filter(Boolean).map(nameOf);
  const detail = playing.join(", ") + (live.paused && live.musicId ? " (music paused)" : "");
  $("now").textContent = !playing.length ? "Nothing is playing." : scene ? `${scene.name}: ${detail}` : detail;

  const pause = $<HTMLButtonElement>("pause");
  pause.disabled = !live.musicId;
  pause.textContent = live.paused ? "Resume music" : "Pause music";
  renderSpeaker(s);

  sync(
    $("scenes"),
    s.scenes,
    (item) =>
      make(
        "div",
        { className: "slot" },
        make("button", { className: "key", onclick: () => command({ type: "scene", id: item.id }) }),
        make("button", { className: "more", textContent: "⋯", onclick: () => editScene(item.id) }),
      ),
    (slot, item) => {
      const [key, more] = [slot.children[0]!, slot.children[1]!];
      key.textContent = item.name;
      setPressed(key, item.id === live.sceneId);
      more.setAttribute("aria-label", `Edit scene ${item.name}`);
    },
    "",
  );
  const newScene = make("button", { className: "key new", textContent: "Save what is playing as a scene", onclick: addScene });
  newScene.disabled = !playing.length;
  $("scenes").append(newScene);

  sync(
    $("effects"),
    byKind(s, "effect"),
    (item) => {
      const key = make("button", { className: "key", onclick: () => command({ type: "effect", id: item.id }) });
      key.dataset.id = item.id;
      return key;
    },
    (key, item) => (key.textContent = item.name),
    "No effects yet. Add some on the Sounds page.",
  );

  sync(
    $("music"),
    byKind(s, "music"),
    (item) =>
      make("button", {
        onclick: () => command({ type: "music", id: state?.live.musicId === item.id ? null : item.id }),
      }),
    (button, item) => {
      button.textContent = item.name;
      setPressed(button, item.id === live.musicId);
    },
    "No music yet. Add some on the Sounds page.",
  );

  sync(
    $("ambience"),
    byKind(s, "ambience"),
    (item) => {
      const send = sliderSender((volume) => ({ type: "ambience", id: item.id, volume }));
      const toggle = () => command({ type: "ambience", id: item.id, on: !(item.id in (state?.live.ambience ?? {})) });
      return make("div", { className: "row" }, make("button", { onclick: toggle }), slider("", "var(--ambience)", send));
    },
    (row, item) => {
      const [button, input] = [row.children[0]!, row.children[1] as HTMLInputElement];
      const volume = live.ambience[item.id];
      button.textContent = item.name;
      setPressed(button, volume !== undefined);
      input.ariaLabel = `${item.name} volume`;
      input.disabled = volume === undefined;
      setSlider(input, volume ?? 0.7);
    },
    "No ambience yet. Add some on the Sounds page.",
  );

  for (const [channel, { input, output }] of mixer) {
    setSlider(input, s.mix[channel]);
    output.textContent = `${Math.round(s.mix[channel] * 100)}%`;
  }
  renderLibrary(s);
}

$("pause").addEventListener("click", () => command({ type: "pause" }));
$("stop").addEventListener("click", () => command({ type: "stop" }));

// --- Dialog for scenes and sounds -----------------------------------------

interface DialogOptions {
  title: string;
  name: string;
  note: string;
  save: string;
  onSave: (name: string) => Promise<void>;
  onCurrent?: () => Promise<void>;
  remove?: { label: string; warning: string; run: () => Promise<void> };
}

function openDialog(options: DialogOptions) {
  const dialog = $<HTMLDialogElement>("dialog");
  const name = $<HTMLInputElement>("dialog-name");
  const remove = $<HTMLButtonElement>("dialog-delete");
  const current = $<HTMLButtonElement>("dialog-current");
  $("dialog-title").textContent = options.title;
  $("dialog-note").textContent = options.note;
  $("dialog-error").hidden = true;
  $("dialog-save").textContent = options.save;
  name.value = options.name;
  current.hidden = !options.onCurrent;
  remove.hidden = !options.remove;
  remove.textContent = options.remove?.label ?? "";

  const attempt = async (action: () => Promise<void>) => {
    try {
      await action();
      dialog.close();
    } catch (error) {
      $("dialog-error").textContent = (error as Error).message;
      $("dialog-error").hidden = false;
    }
  };
  dialog.querySelector("form")!.onsubmit = (event) => {
    if ((event.submitter as HTMLButtonElement | null)?.value === "cancel") return;
    event.preventDefault();
    void attempt(() => options.onSave(name.value));
  };
  current.onclick = () => void attempt(options.onCurrent!);
  let sure = false;
  remove.onclick = () => {
    if (sure) return void attempt(options.remove!.run);
    sure = true;
    $("dialog-note").textContent = options.remove!.warning;
    remove.textContent = "Yes, delete it";
  };
  dialog.showModal();
  name.select();
}

function addScene() {
  openDialog({
    title: "Save as a scene",
    name: "",
    note: "Saves the music, the ambience and their volumes as they are now.",
    save: "Save scene",
    onSave: (name) => request("POST", "/api/scenes", { name }),
  });
}

function editScene(id: string) {
  const scene = state?.scenes.find((s) => s.id === id);
  if (!scene) return;
  const parts = [scene.musicId, ...Object.keys(scene.ambience)]
    .map((soundId) => state?.sounds.find((s) => s.id === soundId)?.name)
    .filter(Boolean);
  openDialog({
    title: "Edit scene",
    name: scene.name,
    note: parts.length ? `Plays ${parts.join(", ")}.` : "This scene is silent because its sounds were deleted.",
    save: "Save name",
    onSave: (name) => request("PATCH", `/api/scenes/${id}`, { name }),
    onCurrent: () => request("PATCH", `/api/scenes/${id}`, { useCurrent: true }),
    remove: {
      label: "Delete scene",
      warning: "The scene will be deleted. Its sounds stay in your library.",
      run: () => request("DELETE", `/api/scenes/${id}`),
    },
  });
}

function editSound(id: string) {
  const sound = state?.sounds.find((s) => s.id === id);
  if (!sound) return;
  const usedIn = (state?.scenes ?? []).filter((s: Scene) => s.musicId === id || id in s.ambience).map((s) => s.name);
  openDialog({
    title: "Edit sound",
    name: sound.name,
    note: usedIn.length ? `Used in ${usedIn.join(", ")}.` : "Not used in a scene.",
    save: "Save name",
    onSave: (name) => request("PATCH", `/api/sounds/${id}`, { name }),
    remove: {
      label: "Delete sound",
      warning: `The hub's copy will be deleted${usedIn.length ? ` and removed from ${usedIn.join(", ")}` : ""}. Your original file is not touched.`,
      run: () => request("DELETE", `/api/sounds/${id}`),
    },
  });
}

// --- Sounds page ----------------------------------------------------------

const KIND_LABELS: [Kind, string][] = [
  ["music", "Music"],
  ["ambience", "Ambience"],
  ["effect", "Effect"],
];

function renderLibrary(s: State) {
  const groups = KIND_LABELS.map(([kind, label]) => {
    const rows = byKind(s, kind).map((sound: Sound) =>
      make(
        "li",
        {},
        make("span", {}, sound.name, " ", make("small", { textContent: sound.placeholder ? "placeholder" : "" })),
        make("button", { textContent: "Edit", ariaLabel: `Edit ${sound.name}`, onclick: () => editSound(sound.id) }),
      ),
    );
    const list = rows.length ? make("ul", {}, ...rows) : make("p", { className: "empty", textContent: "None yet." });
    return make("div", {}, make("h3", { textContent: kind === "effect" ? "Effects" : label }), list);
  });
  $("library").replaceChildren(...groups);
}

interface Pending {
  file: File;
  row: HTMLElement;
  name: HTMLInputElement;
  kind: HTMLSelectElement;
  note: HTMLElement;
}
let pending: Pending[] = [];
let uploading = false;

/** Length in seconds, or null when this browser can't play the file. */
function measure(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const audio = new Audio();
    const address = URL.createObjectURL(file);
    const finish = (seconds: number | null) => {
      URL.revokeObjectURL(address);
      resolve(seconds);
    };
    audio.preload = "metadata";
    audio.onloadedmetadata = () => finish(audio.duration);
    audio.onerror = () => finish(null);
    audio.src = address;
  });
}

function guessKind(name: string, seconds: number): Kind {
  if (seconds < 20) return "effect";
  return /ambien|atmos|rain|wind|forest|cave|crowd|fire|ocean|river|storm|loop/i.test(name) ? "ambience" : "music";
}

function renderPending() {
  $("pending").hidden = !pending.length;
  const button = $("pending").querySelector("button[type=submit]") as HTMLButtonElement;
  button.disabled = uploading;
  button.textContent = uploading ? "Adding…" : pending.length === 1 ? "Add 1 sound" : `Add ${pending.length} sounds`;
}

async function choose(files: Iterable<File>) {
  for (const file of files) {
    const seconds = await measure(file);
    if (seconds === null) {
      showProblem(`${file.name} isn't a sound file this browser can play.`);
      continue;
    }
    const words = file.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim().slice(0, 60);
    const title = words.charAt(0).toUpperCase() + words.slice(1);
    const name = make("input", { value: title, maxLength: 60, required: true, ariaLabel: `Name for ${file.name}` });
    const options = KIND_LABELS.map(([value, label]) => make("option", { value, textContent: label }));
    const kind = make("select", { ariaLabel: `Type of ${file.name}` }, ...options);
    kind.value = guessKind(title, seconds);
    const note = make("p", { className: "bad", hidden: true });
    const drop = make("button", { type: "button", textContent: "×", ariaLabel: `Don't add ${file.name}` });
    const row = make("div", { className: "pending-row" }, name, kind, drop, note);
    const item: Pending = { file, row, name, kind, note };
    drop.onclick = () => {
      if (uploading) return;
      pending = pending.filter((p) => p !== item);
      row.remove();
      renderPending();
    };
    pending.push(item);
    $("pending-rows").append(row);
    renderPending();
  }
}

$("pending").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (uploading) return;
  uploading = true;
  renderPending();
  for (const item of [...pending]) {
    const query = new URLSearchParams({ file: item.file.name, name: item.name.value, kind: item.kind.value });
    try {
      await request("POST", `/api/sounds?${query}`, item.file);
      pending = pending.filter((p) => p !== item);
      item.row.remove();
    } catch (error) {
      item.note.textContent = (error as Error).message;
      item.note.hidden = false;
    }
  }
  uploading = false;
  renderPending();
});

const picker = $<HTMLInputElement>("files");
picker.addEventListener("change", () => {
  const files = [...(picker.files ?? [])];
  picker.value = "";
  void choose(files);
});

// Files can be dropped anywhere, so a near miss doesn't make the browser leave the page.
document.addEventListener("dragover", (event) => {
  event.preventDefault();
  $("drop").classList.add("over");
});
document.addEventListener("dragleave", (event) => {
  if (!event.relatedTarget) $("drop").classList.remove("over");
});
document.addEventListener("drop", (event) => {
  event.preventDefault();
  $("drop").classList.remove("over");
  const files = [...(event.dataTransfer?.files ?? [])];
  if (!files.length) return;
  showPage("sounds");
  void choose(files);
});

function showPage(page: "table" | "sounds") {
  for (const name of ["table", "sounds"] as const) {
    $(`page-${name}`).hidden = name !== page;
    setPressed($(`tab-${name}`), name === page);
  }
}
$("tab-table").addEventListener("click", () => showPage("table"));
$("tab-sounds").addEventListener("click", () => showPage("sounds"));

connect();
