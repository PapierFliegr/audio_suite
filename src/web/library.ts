import { current, request, showProblem } from "./api.js";
import { $, field, make, openDialog, select, setPressed, setText, sync } from "./dom.js";
import { measure } from "./levels.js";
import { byFolder, byKind, folderName } from "./table.js";
import { fileUrl, gainOf, type Kind, type Sound, type State } from "./types.js";

const KINDS: [Kind, string][] = [["music", "Music"], ["ambience", "Ambience"], ["effect", "Effect"]];
const PLAYABLE = /\.(mp3|ogg|oga|opus|wav|flac|m4a|aac)$/i;

// --- Listening on this device only ------------------------------------------

const preview = new Audio();
let previewId: string | null = null;
const stopPreview = () => {
  preview.pause();
  previewId = null;
  if (current.state) renderLibrary(current.state);
};
preview.addEventListener("ended", stopPreview);

function listen(sound: Sound) {
  if (previewId === sound.id) return stopPreview();
  previewId = sound.id;
  const file = Math.floor(Math.random() * sound.files.length);
  preview.src = fileUrl(sound, file);
  preview.volume = Math.min(1, gainOf(sound, file));
  preview.play().catch((error: Error) => {
    if (error.name === "AbortError") return;
    showProblem(`Couldn't play ${sound.name}. The file may be damaged or in a format this browser can't play.`);
    stopPreview();
  });
  if (current.state) renderLibrary(current.state);
}

// --- Library ----------------------------------------------------------------

function folderField(value: string, kind: () => Kind): HTMLElement {
  const input = make("input", { maxLength: 60, value, autocomplete: "off", placeholder: "None", ariaLabel: "Folder" });
  const names = make("datalist", { id: `folders-${Math.random().toString(36).slice(2)}` });
  input.setAttribute("list", names.id);
  input.addEventListener("focus", () => {
    const used = current.state ? byKind(current.state, kind()).filter((x) => !x.builtin).map((x) => x.folder) : [];
    names.replaceChildren(...[...new Set(used)].filter(Boolean).map((v) => make("option", { value: v })));
  });
  const label = field("Folder", input);
  label.append(names);
  return label;
}

function editSound(id: string) {
  const s = current.state;
  const sound = s?.sounds.find((x) => x.id === id);
  if (!s || !sound) return;
  const url = `/api/sounds/${id}`;
  const usedIn = s.scenes.filter((x) => x.musicId === id || id in x.ambience || id in x.scatter).map((x) => x.name);
  const name = make("input", { maxLength: 60, value: sound.name, autocomplete: "off" });
  const kind = select("Type", KINDS, sound.kind);
  const folder = folderField(sound.folder, () => kind.value as Kind);
  const adjust = make("input", { type: "range", min: "-20", max: "12", step: "1", value: String(sound.adjust), ariaLabel: "Louder or quieter" });
  const shown = make("output");
  const show = () => (shown.textContent = adjust.value === "0" ? "Normal" : `${Number(adjust.value) > 0 ? "+" : "−"}${Math.abs(Number(adjust.value))} dB`);
  adjust.oninput = show;
  show();
  const adjustField = make("label", { className: "with-value" }, make("span", { textContent: "Louder or quieter" }), shown, adjust);
  const move = (by: number) => async () => {
    await request("POST", `/api/pins/${id}/move`, { by });
    return "stay" as const;
  };
  const variations = sound.files.length > 1 ? ` It has ${sound.files.length} variations.` : "";
  openDialog({
    title: "Edit sound",
    note: (usedIn.length ? `Used in ${usedIn.join(", ")}.` : "Not used in a scene.") + variations,
    fields: [field("Name", name), ...(sound.builtin ? [] : [field("Type", kind), folder]), adjustField],
    save: "Save",
    onSave: () =>
      request("PATCH", url, {
        name: name.value,
        adjust: Number(adjust.value),
        ...(sound.builtin ? {} : { kind: kind.value, folder: folder.querySelector("input")!.value }),
      }).then(() => {}),
    actions: s.pins.includes(id)
      ? [{ label: "Move earlier in the favourites", run: move(-1) }, { label: "Move later in the favourites", run: move(1) }]
      : [],
    remove: {
      label: "Delete sound",
      warning: sound.builtin
        ? "This hides the built-in sound. To get it back, turn the built-in sounds off and on again."
        : `This moves ${sound.files.length > 1 ? "its files" : "the file"} to the “removed” folder inside your sounds folder${usedIn.length ? ` and takes the sound out of ${usedIn.join(", ")}` : ""}.`,
      run: () => request("DELETE", url).then(() => {}),
    },
  });
}

function soundRow(sound: Sound): HTMLElement {
  const star = sound.kind === "effect"
    ? [make("button", {
        className: "icon star",
        onclick: () => {
          const pinned = !current.state?.pins.includes(sound.id);
          request("PATCH", `/api/sounds/${sound.id}`, { pinned }).catch((error: Error) => showProblem(error.message));
        },
      })]
    : [];
  return make(
    "li",
    {},
    make("span", {}, make("b"), " ", make("small")),
    ...star,
    make("button", { className: "listen", onclick: () => { const now = current.state?.sounds.find((x) => x.id === sound.id); if (now) listen(now); } }),
    make("button", { textContent: "Edit", onclick: () => editSound(sound.id) }),
  );
}

export function renderLibrary(s: State) {
  const search = $<HTMLInputElement>("library-search").value.trim().toLowerCase();
  for (const [kind, label] of KINDS) {
    const all = byKind(s, kind);
    const matching = all.filter((x) => `${x.name} ${x.folder}`.toLowerCase().includes(search));
    const section = $(`library-${kind}`);
    setText(section.querySelector("h3")!, `${kind === "effect" ? "Effects" : label} (${all.length})`);
    sync(
      section.querySelector<HTMLElement>(".groups")!,
      byFolder(matching),
      (g) => g.folder,
      () => make("div", {}, make("h4"), make("ul")),
      (element, g) => {
        setText(element.children[0]!, g.folder);
        (element.children[0] as HTMLElement).hidden = !g.folder;
        sync(element.children[1] as HTMLElement, g.sounds, (x) => x.id, soundRow, (row, sound) => {
          setText(row.querySelector("b")!, sound.name);
          const notes = [
            sound.files.length > 1 ? `${sound.files.length} variations` : "",
            sound.adjust ? `${sound.adjust > 0 ? "+" : "−"}${Math.abs(sound.adjust)} dB` : "",
            sound.builtin ? "built-in" : "",
          ];
          setText(row.querySelector("small")!, notes.filter(Boolean).join(", "));
          const star = row.querySelector(".star");
          if (star) {
            const pinned = s.pins.includes(sound.id);
            setText(star, pinned ? "★" : "☆");
            setPressed(star, pinned);
            star.setAttribute("aria-label", `${sound.name} is a favourite`);
          }
          const button = row.querySelector(".listen")!;
          setText(button, previewId === sound.id ? "Stop" : "Listen");
          button.setAttribute("aria-label", `${previewId === sound.id ? "Stop" : "Listen to"} ${sound.name}`);
          row.lastElementChild!.setAttribute("aria-label", `Edit ${sound.name}`);
        });
      },
      search ? "Nothing matches." : "None yet.",
    );
  }
  setText($("sounds-dir"), s.soundsDir);
  $<HTMLInputElement>("show-builtin").checked = s.showBuiltin;
  $("folder-problems").hidden = !s.problems.length;
  sync($("folder-problems"), s.problems, (p) => p, (p) => make("li", { textContent: p }), () => {});
}

$("library-search").addEventListener("input", () => current.state && renderLibrary(current.state));
$("show-builtin").addEventListener("change", (event) => {
  const showBuiltin = (event.target as HTMLInputElement).checked;
  request("PATCH", "/api/settings", { showBuiltin }).catch((error: Error) => showProblem(error.message));
});

// --- Adding files -----------------------------------------------------------

interface Pending {
  file: File;
  row: HTMLElement;
  /** A ZIP keeps the names of the files inside it. */
  name: HTMLInputElement | null;
  kind: HTMLSelectElement;
  folder: string;
  note: HTMLElement;
}
let pending: Pending[] = [];
let uploading = "";

const folderInput = folderField("", () => (pending[0]?.kind.value as Kind | undefined) ?? "effect");
$("pending-folder").append(folderInput);

/** Length in seconds, or null when this browser can't play the file. */
function lengthOf(file: File): Promise<number | null> {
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
  const button = $("pending").querySelector<HTMLButtonElement>("button[type=submit]")!;
  button.disabled = uploading !== "";
  button.textContent = uploading || (pending.length === 1 ? "Add 1 file" : `Add ${pending.length} files`);
  $("pending-all").hidden = pending.length < 2;
}

export async function choose(files: { file: File; folder: string }[]) {
  const skipped: string[] = [];
  for (const { file, folder } of files) {
    const isZip = /\.zip$/i.test(file.name);
    const seconds = isZip ? 0 : PLAYABLE.test(file.name) ? await lengthOf(file) : null;
    if (seconds === null) {
      skipped.push(file.name);
      continue;
    }
    const words = file.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim().slice(0, 60);
    const title = words.charAt(0).toUpperCase() + words.slice(1);
    const kind = select(`Type of ${file.name}`, KINDS, guessKind(`${folder} ${title}`, seconds));
    const name = isZip ? null : make("input", { value: title, maxLength: 60, required: true, ariaLabel: `Name for ${file.name}` });
    const note = make("p", { className: "bad", hidden: true });
    const drop = make("button", { type: "button", className: "icon", textContent: "×", ariaLabel: `Don't add ${file.name}` });
    const row = make("div", { className: "pending-row" }, name ?? make("span", {}, file.name, " ", make("small", { textContent: "all sounds inside" })), kind, drop, note);
    const item: Pending = { file, row, name, kind, folder, note };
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
  if (skipped.length) {
    const names = skipped.slice(0, 3).join(", ") + (skipped.length > 3 ? ` and ${skipped.length - 3} more` : "");
    showProblem(`Not added, because this browser can't play ${skipped.length === 1 ? "it" : "them"}: ${names}.`);
  }
}

$("pending-all").querySelector("select")!.addEventListener("change", (event) => {
  const value = (event.target as HTMLSelectElement).value;
  if (value) for (const item of pending) item.kind.value = value;
});

$("pending").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (uploading) return;
  const chosen = folderInput.querySelector("input")!;
  const total = pending.length;
  let done = 0;
  for (const item of [...pending]) {
    uploading = `Adding ${++done} of ${total}…`;
    renderPending();
    const query = new URLSearchParams({
      file: item.file.name, kind: item.kind.value, folder: chosen.value.trim() || item.folder, name: item.name?.value ?? "",
    });
    try {
      await request("POST", `/api/sounds?${query}`, item.file);
      pending = pending.filter((p) => p !== item);
      item.row.remove();
    } catch (error) {
      item.note.textContent = (error as Error).message;
      item.note.hidden = false;
    }
  }
  uploading = "";
  if (!pending.length) chosen.value = "";
  renderPending();
});

const picker = $<HTMLInputElement>("files");
picker.addEventListener("change", () => {
  const files = [...(picker.files ?? [])].map((file) => ({ file, folder: "" }));
  picker.value = "";
  void choose(files);
});

/** Files from a drop. A dropped folder becomes the folder of the sounds in it. */
export async function droppedFiles(data: DataTransfer): Promise<{ file: File; folder: string }[]> {
  const entries = [...data.items].map((item) => item.webkitGetAsEntry()).filter((entry) => entry !== null);
  const result: { file: File; folder: string }[] = [];
  const visit = async (entry: FileSystemEntry, folder: string): Promise<void> => {
    if (entry.name.startsWith(".")) return;
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      if (!folder || PLAYABLE.test(file.name)) result.push({ file, folder });
      return;
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    for (;;) {
      // Each call returns only some of the files, and an empty list at the end.
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) return;
      for (const child of batch) await visit(child, entry.name);
    }
  };
  for (const entry of entries) await visit(entry, "");
  return result;
}

// --- Even volume ------------------------------------------------------------

let measuring = false;
const failed = new Set<string>();

/** Measures new files one by one, on a computer rather than on a phone, because it takes memory. */
export async function levelNewSounds() {
  if (measuring || !matchMedia("(pointer: fine)").matches) return;
  measuring = true;
  for (;;) {
    const waiting = (current.state?.sounds ?? []).flatMap((sound) =>
      sound.files.flatMap((f, file) => (f.gain === null && !failed.has(fileUrl(sound, file)) ? [{ sound, file, v: f.v }] : [])),
    );
    $("levelling").hidden = !waiting.length;
    const next = waiting[0];
    if (!next) break;
    $("levelling").textContent = `Matching the volume of new sounds, ${waiting.length} to go. You can already use them.`;
    const { sound, file, v } = next;
    try {
      const level = await measure(sound, file);
      await request("PUT", `/api/sounds/${sound.id}/level`, { file, v, ...level });
      // The new state arrives a moment later. Until then, don't measure the same file again.
      failed.add(fileUrl(sound, file));
    } catch {
      failed.add(fileUrl(sound, file));
    }
  }
  measuring = false;
}
