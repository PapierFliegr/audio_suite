import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DECK, PINS, SCENES } from "./defaults.js";
import {
  extensionOf, type Group, group, isAudio, keyOf, type Kind, KIND_DIRS, KINDS, moveInto, prettyName, safeName, scan, type Scan,
} from "./files.js";
import { extractEntry, listZip, ZipError } from "./zip.js";

export const CHANNELS = ["master", "music", "ambience", "effects"] as const;
export type Channel = (typeof CHANNELS)[number];
export type Mix = Record<Channel, number>;

/** Measured by the page: how much louder a file has to be, and where its sound begins. */
interface Level {
  mtime: number;
  gain: number;
  start: number;
}

/** What we remember about a sound. The files themselves are the source of everything else. */
interface SoundRecord {
  key: string;
  /** Sizes of the files, to recognise a sound that was moved or renamed on disk. */
  print?: string;
  name?: string;
  adjust?: number;
  hidden?: boolean;
  levels?: Record<string, Level>;
}

interface Sound extends Group {
  id: string;
  builtin: boolean;
}

export interface Scatter {
  /** Average number of seconds between two plays. */
  every: number;
  volume: number;
}

export interface Scene {
  id: string;
  name: string;
  musicId: string | null;
  playlist: string | null;
  /** Sound id to layer volume (0 to 1). */
  ambience: Record<string, number>;
  scatter: Record<string, Scatter>;
  mix: { music: number; ambience: number };
  /** Seconds to fade into this scene. */
  fade: number;
}

const TARGET_ACTIONS = ["scene", "effect", "music", "playlist", "ambience"] as const;
const PLAIN_ACTIONS = ["pause", "next", "quiet", "fade", "stop"] as const;
export type DeckAction =
  | { type: (typeof TARGET_ACTIONS)[number]; id: string }
  | { type: (typeof PLAIN_ACTIONS)[number] };
export interface Deck {
  pages: { name: string; keys: (DeckAction | null)[] }[];
}

interface Saved {
  version: 2;
  sounds: Record<string, SoundRecord>;
  /** Favourite effects, in order. */
  pins: string[];
  scenes: Scene[];
  deck: Deck;
  mix: Mix;
  showBuiltin: boolean;
}

export interface Live {
  sceneId: string | null;
  musicId: string | null;
  playlist: string | null;
  /** False when another track follows. */
  loop: boolean;
  paused: boolean;
  ambience: Record<string, number>;
  scatter: Record<string, Scatter>;
  quiet: boolean;
  muted: Channel[];
  /** Seconds for the change that led to this state. */
  fade: number;
}

export interface EffectEvent {
  id: string;
  file: number;
  volume: number;
  pan: number;
}

export type Command =
  | { type: "scene"; id: string }
  | { type: "music"; id: string | null }
  | { type: "playlist"; id: string }
  | { type: "next"; after?: string }
  | { type: "ambience"; id: string; on?: boolean; volume?: number }
  | { type: "scatter"; id: string; on?: boolean; every?: number; volume?: number }
  | { type: "effect"; id: string; volume?: number }
  | { type: "volume"; channel: Channel; value?: number; delta?: number }
  | { type: "mute"; channel: Channel; on?: boolean }
  | { type: "pause"; paused?: boolean }
  | { type: "quiet"; on?: boolean }
  | { type: "stop"; fade?: number };

/** A request that can't be carried out. The message is shown to the DM. */
export class UserError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

const DEFAULT_FADE = 2.5;
const SLOTS = 8;

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const between = (n: number, low: number, high: number) => Math.round(Math.min(high, Math.max(low, n)) * 1000) / 1000;
const clamp = (n: number) => between(n, 0, 1);

const cleanName = (value: unknown): string => {
  const name = typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 60) : "";
  if (!name) throw new UserError("Give it a name first.");
  return name;
};
const cleanKind = (value: unknown): Kind => {
  if (!KINDS.includes(value as Kind)) throw new UserError("Choose music, ambience or effect.");
  return value as Kind;
};
const cleanFolder = (value: unknown): string => (typeof value === "string" ? safeName(value) : "");

function shuffle<T>(items: T[]): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
}

const silence = (fade: number): Omit<Live, "quiet" | "muted"> => ({
  sceneId: null, musicId: null, playlist: null, loop: true, paused: false, ambience: {}, scatter: {}, fade,
});

export class Store {
  private saved: Saved = {
    version: 2,
    sounds: {},
    pins: [...PINS],
    scenes: structuredClone(SCENES),
    deck: structuredClone(DECK),
    mix: { master: 0.8, music: 0.7, ambience: 0.7, effects: 0.8 },
    showBuiltin: true,
  };
  private live: Live = { ...silence(DEFAULT_FADE), quiet: false, muted: [] };
  private builtin: Sound[] = [];
  private sounds = new Map<string, Sound>();
  private lastScan: Scan = { files: new Map(), problems: [] };
  private shown = "";

  private queue: string[] = [];
  private lastVariation = new Map<string, number>();
  private timers = new Map<string, { every: number; timer: NodeJS.Timeout }>();

  private writing: Promise<void> = Promise.resolve();
  private working: Promise<unknown> = Promise.resolve();

  onChange: () => void = () => {};
  onEffect: (event: EffectEvent) => void = () => {};
  onStop: (fade: number) => void = () => {};

  private constructor(readonly soundsDir: string, private readonly starterDir: string) {}

  private get file() {
    return path.join(this.soundsDir, "library.json");
  }
  private get incoming() {
    return path.join(this.soundsDir, ".incoming");
  }

  /** @param oldDataDir Where version 0.1 kept its library. Its sounds are copied over once. */
  static async open(soundsDir: string, starterDir: string, oldDataDir?: string): Promise<Store> {
    const store = new Store(soundsDir, starterDir);
    for (const kind of KINDS) await mkdir(path.join(soundsDir, KIND_DIRS[kind]), { recursive: true });
    await rm(store.incoming, { recursive: true, force: true });

    const starter = JSON.parse(await readFile(path.join(starterDir, "starter.json"), "utf8")) as {
      sounds: { id: string; name: string; kind: Kind; folder: string; files: string[] }[];
    };
    store.builtin = starter.sounds.map((s) => ({
      ...s, key: `builtin/${s.id}`, builtin: true, files: s.files.map((rel) => ({ rel, size: 0, mtime: 0 })),
    }));

    const isNew = !existsSync(store.file);
    if (!isNew) {
      try {
        const data = JSON.parse(await readFile(store.file, "utf8")) as Saved;
        if (data.version !== 2 || !data.sounds || !Array.isArray(data.scenes)) throw new Error("it isn't a sound library");
        store.saved = { ...store.saved, ...data, mix: { ...store.saved.mix, ...data.mix } };
      } catch (error) {
        // Never overwrite a library that can't be read: it may be repairable by hand.
        throw new Error(`Can't read ${store.file}: ${(error as Error).message}. Fix or move the file, then start again.`);
      }
    }
    const old = isNew && oldDataDir ? await store.copyOldSounds(oldDataDir) : null;
    await store.rescan(true);
    if (old) store.adoptOldScenes(old);
    await store.persist();
    return store;
  }

  // --- Saving ---------------------------------------------------------------

  private persist(): Promise<void> {
    const next = this.writing.then(async () => {
      const temp = `${this.file}.tmp`;
      await writeFile(temp, JSON.stringify(this.saved, null, 2));
      await rename(temp, this.file);
    });
    this.writing = next.catch(() => {});
    return next;
  }

  flush() {
    return this.writing;
  }

  close() {
    for (const { timer } of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    return this.flush();
  }

  /** File operations run one after another, so that a scan never sees a half-finished move. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.working.then(work);
    this.working = next.catch(() => {});
    return next;
  }

  private async changed() {
    this.onChange();
    await this.persist();
  }

  // --- Version 0.1 ----------------------------------------------------------

  private async copyOldSounds(dir: string) {
    const file = path.join(dir, "library.json");
    if (!existsSync(file)) return null;
    try {
      const data = JSON.parse(await readFile(file, "utf8")) as {
        sounds: { id: string; name: string; kind: Kind; file: string; placeholder?: boolean }[];
        scenes: { id: string; name: string; musicId: string | null; ambience: Record<string, number>; mix: Scene["mix"] }[];
      };
      const keys = new Map<string, string>();
      await mkdir(this.incoming, { recursive: true });
      for (const sound of data.sounds.filter((s) => !s.placeholder)) {
        const copy = path.join(this.incoming, randomUUID());
        await copyFile(path.join(dir, "sounds", sound.file), copy);
        const target = await moveInto(copy, path.join(this.soundsDir, KIND_DIRS[sound.kind]), `${safeName(sound.name) || sound.id}${extensionOf(sound.file)}`);
        keys.set(sound.id, keyOf(sound.kind, this.relative(target)));
      }
      return { scenes: data.scenes, keys };
    } catch (error) {
      console.error(`Your sounds from the first version in ${dir} couldn't be copied: ${(error as Error).message}`);
      return null;
    }
  }

  private adoptOldScenes(old: NonNullable<Awaited<ReturnType<Store["copyOldSounds"]>>>) {
    const idByKey = new Map([...this.sounds.values()].map((s) => [s.key, s.id]));
    const translate = (id: string) => {
      const key = old.keys.get(id);
      return key ? idByKey.get(key) : this.sounds.has(id) ? id : undefined;
    };
    for (const scene of old.scenes) {
      if (["tavern", "on-the-road", "boss-fight"].includes(scene.id)) continue;
      const ambience: Record<string, number> = {};
      for (const [id, volume] of Object.entries(scene.ambience)) {
        const now = translate(id);
        if (now) ambience[now] = volume;
      }
      this.saved.scenes.push({
        id: scene.id, name: scene.name, musicId: (scene.musicId && translate(scene.musicId)) || null, playlist: null,
        ambience, scatter: {}, mix: scene.mix, fade: DEFAULT_FADE,
      });
    }
  }

  // --- Library --------------------------------------------------------------

  private relative(file: string) {
    return path.relative(this.soundsDir, file).split(path.sep).join("/");
  }

  /** Looks for files that were added, changed or removed in the sounds folder. */
  check() {
    return this.exclusive(() => this.rescan(false));
  }

  private async rescan(trustAll: boolean) {
    const found = await scan(this.soundsDir);
    // A file that is still being copied keeps changing. Wait until it has been the same twice.
    const settled: Scan["files"] = new Map();
    for (const [rel, item] of found.files) {
      const before = this.lastScan.files.get(rel)?.file;
      if (trustAll || (before && before.size === item.file.size && before.mtime === item.file.mtime)) settled.set(rel, item);
    }
    this.lastScan = found;

    const groups = group(settled);
    const records = this.saved.sounds;
    const idByKey = new Map(Object.entries(records).map(([id, record]) => [record.key, id]));
    const missing = Object.entries(records).filter(([, r]) => !groups.has(r.key) && !r.key.startsWith("builtin/"));
    const sounds = new Map<string, Sound>();
    let save = false;

    for (const item of groups.values()) {
      const print = item.files.map((f) => f.size).join(",");
      let id = idByKey.get(item.key);
      if (!id) {
        const moved = missing.findIndex(([, r]) => r.print === print);
        id = moved >= 0 ? missing.splice(moved, 1)[0]![0] : randomUUID();
      }
      const record = records[id];
      if (record?.key !== item.key || record.print !== print) {
        records[id] = { ...record, key: item.key, print };
        save = true;
      }
      sounds.set(id, { ...item, id, builtin: false });
    }
    if (this.saved.showBuiltin) {
      for (const sound of this.builtin) if (!records[sound.id]?.hidden) sounds.set(sound.id, sound);
    }
    this.sounds = sounds;
    this.dropMissing();
    if (save) await this.persist();

    const shown = JSON.stringify([[...groups.values()], [...sounds.keys()], found.problems]);
    if (shown !== this.shown) {
      this.shown = shown;
      this.onChange();
    }
  }

  /** Stops what is playing when its file is gone. Scenes keep the sound, in case it comes back. */
  private dropMissing() {
    const { live, sounds } = this;
    if (live.musicId && !sounds.has(live.musicId)) {
      live.musicId = null;
      live.playlist = null;
    }
    for (const list of [live.ambience, live.scatter]) {
      for (const id of Object.keys(list)) if (!sounds.has(id)) delete list[id];
    }
    this.syncScatter();
  }

  private displayName(sound: Sound) {
    return this.saved.sounds[sound.id]?.name ?? sound.name;
  }

  private list(kind: Kind, folder?: string): Sound[] {
    return [...this.sounds.values()]
      .filter((s) => s.kind === kind && (folder === undefined || s.folder === folder))
      .sort((a, b) => a.folder.localeCompare(b.folder) || this.displayName(a).localeCompare(this.displayName(b), "en", { numeric: true }));
  }

  state() {
    const { scenes, deck, mix, pins, showBuiltin } = this.saved;
    const sounds = KINDS.flatMap((kind) => this.list(kind)).map((sound) => {
      const record = this.saved.sounds[sound.id];
      return {
        id: sound.id,
        name: this.displayName(sound),
        kind: sound.kind,
        folder: sound.folder,
        builtin: sound.builtin,
        adjust: record?.adjust ?? 0,
        files: sound.files.map((file) => {
          const level = record?.levels?.[file.rel];
          if (sound.builtin) return { v: file.mtime, gain: 0, start: 0 };
          return level?.mtime === file.mtime
            ? { v: file.mtime, gain: level.gain, start: level.start }
            : { v: file.mtime, gain: null, start: 0 };
        }),
      };
    });
    return {
      sounds, scenes, deck, mix, showBuiltin,
      pins: pins.filter((id) => this.sounds.get(id)?.kind === "effect"),
      live: this.live,
      problems: this.lastScan.problems,
      soundsDir: this.soundsDir,
    };
  }

  private sound(id: unknown, kind?: Kind): Sound {
    const sound = typeof id === "string" ? this.sounds.get(id) : undefined;
    if (!sound || (kind && sound.kind !== kind)) throw new UserError("That sound isn't in the library any more.", 404);
    return sound;
  }

  private scene(id: unknown): Scene {
    const scene = this.saved.scenes.find((s) => s.id === id);
    if (!scene) throw new UserError("That scene doesn't exist any more.", 404);
    return scene;
  }

  filePath(id: string, index: number): string {
    const sound = this.sound(id);
    const file = sound.files[index];
    if (!file) throw new UserError("Not found.", 404);
    return path.join(sound.builtin ? this.starterDir : this.soundsDir, file.rel);
  }

  /** A new empty place for a file that is on its way in. */
  async incomingFile(): Promise<string> {
    await mkdir(this.incoming, { recursive: true });
    return path.join(this.incoming, randomUUID());
  }

  addSound(input: { tempFile: string; fileName: string; name: unknown; kind: unknown; folder: unknown }) {
    const kind = cleanKind(input.kind);
    const extension = extensionOf(input.fileName);
    const name = safeName(cleanName(input.name));
    if (!name) throw new UserError("Use at least one letter or number in the name.");
    return this.exclusive(async () => {
      const dir = path.join(this.soundsDir, KIND_DIRS[kind], cleanFolder(input.folder));
      const target = await moveInto(input.tempFile, dir, `${name}${extension}`);
      await this.rescan(true);
      const key = keyOf(kind, this.relative(target));
      return { id: [...this.sounds.values()].find((s) => s.key === key)?.id };
    });
  }

  /** Adds the playable files of a ZIP. Its folders are ignored, so everything ends up in one folder. */
  async addZip(input: { tempFile: string; fileName: string; kind: unknown; folder: unknown }) {
    const kind = cleanKind(input.kind);
    const folder = cleanFolder(input.folder) || safeName(prettyName(path.parse(input.fileName).name, "music")) || "Imported";
    try {
      const zip = await open(input.tempFile);
      const entries = await listZip(zip).finally(() => zip.close());
      const wanted = entries.filter((e) => isAudio(e.name) && e.size > 0 && !/(^|\/)(\.[^/]*$|__MACOSX\/)/.test(e.name));
      if (!wanted.length) throw new UserError("There are no sound files in this ZIP that a browser can play.");
      if (wanted.reduce((sum, e) => sum + e.size, 0) > 4 * 1024 ** 3) {
        throw new UserError("This ZIP holds more than 4 GB of sounds. Unpack it into the sounds folder instead.", 413);
      }
      const ready: { temp: string; name: string }[] = [];
      try {
        for (const entry of wanted) {
          const temp = await this.incomingFile();
          ready.push({ temp, name: entry.name.split(/[/\\]/).pop()! });
          await extractEntry(input.tempFile, entry, temp);
        }
        return await this.exclusive(async () => {
          const dir = path.join(this.soundsDir, KIND_DIRS[kind], folder);
          for (const { temp, name } of ready) {
            const extension = extensionOf(name);
            await moveInto(temp, dir, `${safeName(path.parse(name).name) || "sound"}${extension}`);
          }
          await this.rescan(true);
          return { files: ready.length, folder };
        });
      } finally {
        for (const { temp } of ready) await rm(temp, { force: true });
      }
    } catch (error) {
      if (error instanceof ZipError) throw new UserError(error.message);
      if ((error as NodeJS.ErrnoException).code?.startsWith("Z_")) throw new UserError("This ZIP file is damaged.");
      throw error;
    }
  }

  async updateSound(id: string, change: Record<string, unknown>) {
    const sound = this.sound(id);
    const name = change.name === undefined ? undefined : cleanName(change.name);
    const record: SoundRecord = (this.saved.sounds[id] ??= { key: sound.key });
    if (name !== undefined) {
      if (name === sound.name) delete record.name;
      else record.name = name;
    }
    if (isNumber(change.adjust)) record.adjust = between(change.adjust, -20, 12);
    if (typeof change.pinned === "boolean") {
      const pins = this.saved.pins.filter((p) => p !== id);
      if (change.pinned) {
        // Keep its place when it was a favourite already.
        const at = this.saved.pins.indexOf(id);
        pins.splice(at < 0 ? pins.length : at, 0, sound.id);
      }
      this.saved.pins = pins;
    }
    const kind = change.kind === undefined ? sound.kind : cleanKind(change.kind);
    const folder = change.folder === undefined ? sound.folder : cleanFolder(change.folder);
    if (kind !== sound.kind || folder !== sound.folder) {
      if (sound.builtin) throw new UserError("Built-in sounds can't be moved.");
      await this.exclusive(async () => {
        const dir = path.join(this.soundsDir, KIND_DIRS[kind], folder);
        for (const file of sound.files) {
          const target = await moveInto(path.join(this.soundsDir, file.rel), dir, path.posix.basename(file.rel));
          const rel = this.relative(target);
          if (record.levels?.[file.rel]) {
            // Loudness targets differ between kinds, so measure again after a change of kind.
            if (kind === sound.kind) record.levels[rel] = record.levels[file.rel]!;
            delete record.levels[file.rel];
          }
          const key = keyOf(kind, rel);
          if (!Object.values(this.saved.sounds).some((r) => r !== record && r.key === key)) record.key = key;
        }
        await this.rescan(true);
      });
    }
    await this.changed();
  }

  async setLevel(id: string, body: Record<string, unknown>) {
    const sound = this.sound(id);
    const file = sound.files[Number(body.file)];
    if (!file || sound.builtin || file.mtime !== body.v || !isNumber(body.gain) || !isNumber(body.start)) {
      throw new UserError("That file has changed.", 409);
    }
    const record = this.saved.sounds[id]!;
    record.levels = Object.fromEntries(Object.entries(record.levels ?? {}).filter(([rel]) => sound.files.some((f) => f.rel === rel)));
    record.levels[file.rel] = { mtime: file.mtime, gain: between(body.gain, -40, 24), start: between(body.start, 0, 3600) };
    await this.changed();
  }

  /** Moves the files to sounds/removed, so that nothing is lost by a wrong click. */
  async removeSound(id: string) {
    const sound = this.sound(id);
    if (sound.builtin) {
      this.saved.sounds[id] = { ...this.saved.sounds[id], key: sound.key, hidden: true };
    } else {
      delete this.saved.sounds[id];
    }
    this.saved.pins = this.saved.pins.filter((p) => p !== id);
    for (const scene of this.saved.scenes) {
      if (scene.musicId === id) scene.musicId = null;
      delete scene.ambience[id];
      delete scene.scatter[id];
    }
    for (const page of this.saved.deck.pages) {
      page.keys = page.keys.map((key) => (key && "id" in key && key.type !== "scene" && key.type !== "playlist" && key.id === id ? null : key));
    }
    await this.exclusive(async () => {
      if (!sound.builtin) {
        for (const file of sound.files) {
          const dir = path.join(this.soundsDir, "removed", path.posix.dirname(file.rel));
          await moveInto(path.join(this.soundsDir, file.rel), dir, path.posix.basename(file.rel));
        }
      }
      await this.rescan(true);
    });
    await this.changed();
  }

  async updateSettings(change: Record<string, unknown>) {
    if (typeof change.showBuiltin === "boolean") {
      this.saved.showBuiltin = change.showBuiltin;
      // Turning them on again also brings back the ones that were deleted one by one.
      if (change.showBuiltin) for (const sound of this.builtin) delete this.saved.sounds[sound.id]?.hidden;
      await this.exclusive(() => this.rescan(false));
    }
    await this.changed();
  }

  // --- Playing --------------------------------------------------------------

  async run(command: Command): Promise<void> {
    const { live, saved } = this;
    let save = false;
    switch (command.type) {
      case "scene": {
        const scene = this.scene(command.id);
        const known = <T>(list: Record<string, T>) => Object.fromEntries(Object.entries(list).filter(([id]) => this.sounds.has(id)));
        const same = scene.playlist !== null && live.playlist === scene.playlist && live.musicId;
        const keep = same ? { musicId: live.musicId, playlist: live.playlist, loop: live.loop } : null;
        Object.assign(live, silence(scene.fade), { sceneId: scene.id, ambience: known(scene.ambience), scatter: structuredClone(known(scene.scatter)) });
        if (keep) Object.assign(live, keep);
        else if (scene.playlist !== null && this.list("music", scene.playlist).length) this.startPlaylist(scene.playlist);
        else if (scene.musicId && this.sounds.has(scene.musicId)) live.musicId = scene.musicId;
        Object.assign(saved.mix, scene.mix);
        save = true;
        break;
      }
      case "music":
        Object.assign(live, {
          musicId: command.id === null ? null : this.sound(command.id, "music").id,
          playlist: null, loop: true, paused: false, sceneId: null, fade: DEFAULT_FADE,
        });
        break;
      case "playlist":
        if (typeof command.id !== "string" || !this.list("music", command.id).length) throw new UserError("That playlist is empty.", 404);
        this.startPlaylist(command.id);
        Object.assign(live, { paused: false, sceneId: null, fade: DEFAULT_FADE });
        break;
      case "next":
        // Every page that plays sound asks for the next track. Only the first one counts.
        if (!live.musicId || (command.after !== undefined && command.after !== live.musicId)) return;
        this.nextTrack();
        Object.assign(live, { paused: false, fade: DEFAULT_FADE });
        break;
      case "ambience": {
        const { id } = this.sound(command.id, "ambience");
        const on = command.on ?? (command.volume !== undefined || !(id in live.ambience));
        if (on) live.ambience[id] = clamp(isNumber(command.volume) ? command.volume : (live.ambience[id] ?? 0.7));
        else delete live.ambience[id];
        Object.assign(live, { sceneId: null, fade: DEFAULT_FADE });
        break;
      }
      case "scatter": {
        const { id } = this.sound(command.id, "effect");
        if (command.on === false) delete live.scatter[id];
        else {
          const now = live.scatter[id] ?? { every: 45, volume: 0.5 };
          live.scatter[id] = {
            every: isNumber(command.every) ? between(command.every, 3, 3600) : now.every,
            volume: isNumber(command.volume) ? clamp(command.volume) : now.volume,
          };
        }
        live.sceneId = null;
        break;
      }
      case "effect":
        this.playEffect(this.sound(command.id, "effect"), isNumber(command.volume) ? clamp(command.volume) : 1, 0);
        return;
      case "volume": {
        if (!CHANNELS.includes(command.channel)) throw new UserError("Unknown volume control.");
        const value = isNumber(command.value)
          ? command.value
          : isNumber(command.delta)
            ? saved.mix[command.channel] + command.delta
            : NaN;
        if (Number.isNaN(value)) throw new UserError("Send a value or a delta for the volume.");
        saved.mix[command.channel] = clamp(value);
        live.muted = live.muted.filter((c) => c !== command.channel);
        save = true;
        break;
      }
      case "mute": {
        if (!CHANNELS.includes(command.channel)) throw new UserError("Unknown volume control.");
        const on = command.on ?? !live.muted.includes(command.channel);
        live.muted = live.muted.filter((c) => c !== command.channel);
        if (on) live.muted.push(command.channel);
        break;
      }
      case "pause":
        live.paused = typeof command.paused === "boolean" ? command.paused : !live.paused;
        break;
      case "quiet":
        live.quiet = typeof command.on === "boolean" ? command.on : !live.quiet;
        break;
      case "stop": {
        const fade = isNumber(command.fade) ? between(command.fade, 0.1, 60) : 0.4;
        Object.assign(live, silence(fade));
        this.onStop(fade);
        break;
      }
      default:
        throw new UserError("Unknown command.");
    }
    this.syncScatter();
    this.onChange();
    if (save) await this.persist();
  }

  private startPlaylist(folder: string) {
    const ids = this.list("music", folder).map((s) => s.id);
    this.queue = shuffle(ids);
    Object.assign(this.live, { playlist: folder, musicId: this.queue.shift()!, loop: ids.length === 1 });
  }

  private nextTrack() {
    const { live } = this;
    const current = this.sounds.get(live.musicId!)!;
    const ids = this.list("music", live.playlist ?? current.folder).map((s) => s.id);
    if (live.playlist === null) {
      live.musicId = ids[(ids.indexOf(current.id) + 1) % ids.length]!;
      return;
    }
    this.queue = this.queue.filter((id) => ids.includes(id) && id !== current.id);
    if (!this.queue.length) this.queue = shuffle(ids.filter((id) => id !== current.id));
    live.musicId = this.queue.shift() ?? current.id;
    live.loop = ids.length === 1;
  }

  private playEffect(sound: Sound, volume: number, pan: number) {
    const count = sound.files.length;
    let file = Math.floor(Math.random() * count);
    if (count > 1 && file === this.lastVariation.get(sound.id)) file = (file + 1) % count;
    this.lastVariation.set(sound.id, file);
    this.onEffect({ id: sound.id, file, volume, pan });
  }

  /** Keeps one timer for each occasional sound. */
  private syncScatter() {
    const { scatter } = this.live;
    for (const [id, { every, timer }] of this.timers) {
      if (scatter[id]?.every !== every) {
        clearTimeout(timer);
        this.timers.delete(id);
      }
    }
    for (const [id, { every }] of Object.entries(scatter)) if (!this.timers.has(id)) this.schedule(id, every);
  }

  private schedule(id: string, every: number) {
    const timer = setTimeout(() => {
      const sound = this.sounds.get(id);
      const now = this.live.scatter[id];
      if (!sound || !now) return void this.timers.delete(id);
      this.playEffect(sound, now.volume * (0.7 + Math.random() * 0.3), Math.random() * 1.4 - 0.7);
      this.schedule(id, every);
    }, every * (0.5 + Math.random()) * 1000);
    timer.unref();
    this.timers.set(id, { every, timer });
  }

  // --- Scenes ---------------------------------------------------------------

  /** Scenes are saved from what is playing, so there is nothing to configure by hand. */
  private snapshot() {
    const { live, saved } = this;
    if (!live.musicId && !Object.keys(live.ambience).length && !Object.keys(live.scatter).length) {
      throw new UserError("Play some music or ambience first. The scene saves what is playing.");
    }
    return {
      musicId: live.playlist === null ? live.musicId : null,
      playlist: live.playlist,
      ambience: { ...live.ambience },
      scatter: structuredClone(live.scatter),
      mix: { music: saved.mix.music, ambience: saved.mix.ambience },
    };
  }

  async addScene(body: Record<string, unknown>) {
    const scene: Scene = {
      id: randomUUID(), name: cleanName(body.name), ...this.snapshot(),
      fade: isNumber(body.fade) ? between(body.fade, 0.1, 60) : DEFAULT_FADE,
    };
    this.saved.scenes.push(scene);
    this.live.sceneId = scene.id;
    await this.changed();
  }

  async updateScene(id: string, change: Record<string, unknown>) {
    const scene = this.scene(id);
    const name = change.name === undefined ? scene.name : cleanName(change.name);
    const fade = isNumber(change.fade) ? between(change.fade, 0.1, 60) : scene.fade;
    const sound = change.useCurrent === true ? this.snapshot() : {};
    Object.assign(scene, { name, fade }, sound);
    if (change.useCurrent === true) this.live.sceneId = id;
    await this.changed();
  }

  async removeScene(id: string) {
    const scene = this.scene(id);
    this.saved.scenes = this.saved.scenes.filter((s) => s !== scene);
    if (this.live.sceneId === id) this.live.sceneId = null;
    for (const page of this.saved.deck.pages) {
      page.keys = page.keys.map((key) => (key?.type === "scene" && key.id === id ? null : key));
    }
    await this.changed();
  }

  /** Moves a scene or a favourite effect one place earlier (-1) or later (1). */
  async move(list: "scenes" | "pins", id: string, by: number) {
    const items: (Scene | string)[] = this.saved[list];
    const from = items.findIndex((item) => (typeof item === "string" ? item : item.id) === id);
    const to = from + Math.sign(by);
    if (from < 0 || to < 0 || to >= items.length) return;
    [items[from], items[to]] = [items[to]!, items[from]!];
    await this.changed();
  }

  // --- Deck -----------------------------------------------------------------

  async setDeck(body: Record<string, unknown>) {
    const wrong = () => new UserError("That deck layout isn't valid.");
    if (!Array.isArray(body.pages) || body.pages.length < 1 || body.pages.length > 10) throw wrong();
    const pages = body.pages.map((page: { name?: unknown; keys?: unknown } | null) => {
      if (!page || !Array.isArray(page.keys) || page.keys.length !== SLOTS) throw wrong();
      const keys = page.keys.map((key: { type?: unknown; id?: unknown } | null): DeckAction | null => {
        if (key === null) return null;
        const plain = PLAIN_ACTIONS.find((type) => type === key.type);
        if (plain) return { type: plain };
        const target = TARGET_ACTIONS.find((type) => type === key.type);
        if (!target || typeof key.id !== "string") throw wrong();
        return { type: target, id: key.id.slice(0, 200) };
      });
      return { name: cleanName(page.name), keys };
    });
    this.saved.deck = { pages };
    await this.changed();
  }
}
