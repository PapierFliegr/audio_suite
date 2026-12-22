import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
export const KINDS = ["music", "ambience", "effect"];
export const CHANNELS = ["master", "music", "ambience", "effects"];
/** A request that can't be carried out. The message is shown to the DM. */
export class UserError extends Error {
    status;
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}
const clamp = (n) => Math.round(Math.min(1, Math.max(0, n)) * 1000) / 1000;
const isNumber = (v) => typeof v === "number" && Number.isFinite(v);
const cleanName = (value) => {
    const name = typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 60) : "";
    if (!name)
        throw new UserError("Give it a name first.");
    return name;
};
export class Store {
    dataDir;
    saved = {
        sounds: [],
        scenes: [],
        mix: { master: 0.8, music: 0.7, ambience: 0.7, effects: 0.9 },
    };
    live = { sceneId: null, musicId: null, paused: false, ambience: {} };
    writing = Promise.resolve();
    onChange = () => { };
    onEffect = () => { };
    onStop = () => { };
    constructor(dataDir) {
        this.dataDir = dataDir;
    }
    get soundsDir() {
        return path.join(this.dataDir, "sounds");
    }
    get file() {
        return path.join(this.dataDir, "library.json");
    }
    static async open(dataDir, starterDir) {
        const store = new Store(dataDir);
        await mkdir(store.soundsDir, { recursive: true });
        if (existsSync(store.file)) {
            const text = await readFile(store.file, "utf8");
            try {
                const data = JSON.parse(text);
                if (!Array.isArray(data.sounds) || !Array.isArray(data.scenes))
                    throw new Error("not a library");
                store.saved = { ...data, mix: { ...store.saved.mix, ...data.mix } };
            }
            catch (error) {
                // Never overwrite a library that can't be read: it may be repairable by hand.
                throw new Error(`Can't read ${store.file}: ${error.message}. Fix or move the file, then start again.`);
            }
        }
        else {
            await store.addStarterSounds(starterDir);
        }
        return store;
    }
    async addStarterSounds(starterDir) {
        const starter = JSON.parse(await readFile(path.join(starterDir, "starter.json"), "utf8"));
        for (const sound of starter.sounds) {
            await copyFile(path.join(starterDir, sound.file), path.join(this.soundsDir, sound.file));
        }
        this.saved.sounds = starter.sounds.map((s) => ({ ...s, placeholder: true }));
        this.saved.scenes = starter.scenes;
        await this.persist();
    }
    persist() {
        const write = async () => {
            const temp = `${this.file}.tmp`;
            await writeFile(temp, JSON.stringify(this.saved, null, 2));
            await rename(temp, this.file);
        };
        const next = this.writing.then(write);
        this.writing = next.catch(() => { });
        return next;
    }
    state() {
        return { ...this.saved, live: this.live };
    }
    flush() {
        return this.writing;
    }
    sound(id, kind) {
        const sound = this.saved.sounds.find((s) => s.id === id);
        if (!sound || (kind && sound.kind !== kind)) {
            throw new UserError("That sound isn't in the library any more.", 404);
        }
        return sound;
    }
    scene(id) {
        const scene = this.saved.scenes.find((s) => s.id === id);
        if (!scene)
            throw new UserError("That scene doesn't exist any more.", 404);
        return scene;
    }
    async run(command) {
        const { live, saved } = this;
        switch (command.type) {
            case "scene": {
                const scene = this.scene(command.id);
                this.live = { sceneId: scene.id, musicId: scene.musicId, paused: false, ambience: { ...scene.ambience } };
                Object.assign(saved.mix, scene.mix);
                break;
            }
            case "music":
                live.musicId = command.id === null ? null : this.sound(command.id, "music").id;
                live.paused = false;
                live.sceneId = null;
                break;
            case "ambience": {
                const { id } = this.sound(command.id, "ambience");
                const on = command.on ?? (command.volume !== undefined || !(id in live.ambience));
                if (on)
                    live.ambience[id] = clamp(isNumber(command.volume) ? command.volume : (live.ambience[id] ?? 0.7));
                else
                    delete live.ambience[id];
                live.sceneId = null;
                break;
            }
            case "effect":
                this.onEffect(this.sound(command.id, "effect").id);
                return;
            case "volume": {
                if (!CHANNELS.includes(command.channel))
                    throw new UserError("Unknown volume control.");
                const value = isNumber(command.value)
                    ? command.value
                    : isNumber(command.delta)
                        ? saved.mix[command.channel] + command.delta
                        : NaN;
                if (Number.isNaN(value))
                    throw new UserError("Send a value or a delta for the volume.");
                saved.mix[command.channel] = clamp(value);
                break;
            }
            case "pause":
                live.paused = typeof command.paused === "boolean" ? command.paused : !live.paused;
                break;
            case "stop":
                this.live = { sceneId: null, musicId: null, paused: false, ambience: {} };
                this.onStop();
                break;
            default:
                throw new UserError("Unknown command.");
        }
        this.onChange();
        if (command.type === "volume" || command.type === "scene")
            await this.persist();
    }
    async addSound(input) {
        const name = cleanName(input.name);
        if (!KINDS.includes(input.kind))
            throw new UserError("Choose music, ambience or effect.");
        const id = randomUUID();
        const sound = { id, name, kind: input.kind, file: `${id}${input.extension}` };
        await rename(input.tempFile, path.join(this.soundsDir, sound.file));
        this.saved.sounds.push(sound);
        this.onChange();
        await this.persist();
        return sound;
    }
    async renameSound(id, name) {
        this.sound(id).name = cleanName(name);
        this.onChange();
        await this.persist();
    }
    async removeSound(id) {
        const sound = this.sound(id);
        this.saved.sounds = this.saved.sounds.filter((s) => s !== sound);
        for (const scene of this.saved.scenes) {
            if (scene.musicId === id)
                scene.musicId = null;
            delete scene.ambience[id];
        }
        if (this.live.musicId === id)
            this.live.musicId = null;
        delete this.live.ambience[id];
        this.onChange();
        await this.persist();
        await rm(path.join(this.soundsDir, sound.file), { force: true });
    }
    /** Scenes are saved from what is playing, so there is nothing to configure by hand. */
    snapshot() {
        const { live, saved } = this;
        if (!live.musicId && !Object.keys(live.ambience).length) {
            throw new UserError("Play some music or ambience first. The scene saves what is playing.");
        }
        return {
            musicId: live.musicId,
            ambience: { ...live.ambience },
            mix: { music: saved.mix.music, ambience: saved.mix.ambience },
        };
    }
    async addScene(name) {
        const scene = { id: randomUUID(), name: cleanName(name), ...this.snapshot() };
        this.saved.scenes.push(scene);
        this.live.sceneId = scene.id;
        this.onChange();
        await this.persist();
    }
    async updateScene(id, change) {
        const scene = this.scene(id);
        const name = change.name === undefined ? scene.name : cleanName(change.name);
        const sound = change.useCurrent === true ? this.snapshot() : {};
        Object.assign(scene, { name }, sound);
        if (change.useCurrent === true)
            this.live.sceneId = id;
        this.onChange();
        await this.persist();
    }
    async removeScene(id) {
        const scene = this.scene(id);
        this.saved.scenes = this.saved.scenes.filter((s) => s !== scene);
        if (this.live.sceneId === id)
            this.live.sceneId = null;
        this.onChange();
        await this.persist();
    }
    filePath(id) {
        return path.join(this.soundsDir, this.sound(id).file);
    }
}
