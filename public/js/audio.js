import { fileUrl, gainOf } from "./types.js";
const LOOP_OVERLAP = 3;
const QUIET_LEVEL = 0.3;
/** Sliders feel even when loudness follows roughly the square of the position. */
const loudness = (position) => position * position;
/** A tenth of a second of silence. */
function silentClip() {
    const samples = 800;
    const view = new DataView(new ArrayBuffer(44 + samples));
    const text = (at, value) => [...value].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
    text(0, "RIFF");
    view.setUint32(4, 36 + samples, true);
    text(8, "WAVEfmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // One channel
    view.setUint32(24, 8000, true);
    view.setUint32(28, 8000, true);
    view.setUint16(32, 1, true);
    view.setUint16(34, 8, true); // Bits per sample, where 128 is silence
    text(36, "data");
    view.setUint32(40, samples, true);
    new Uint8Array(view.buffer, 44).fill(128);
    return URL.createObjectURL(new Blob([view], { type: "audio/wav" }));
}
const SILENCE = silentClip();
/**
 * Strict browsers, such as Safari, only let an audio element play later on if it
 * played once during a click. So a set of them is started in advance and reused.
 */
class Slots {
    ctx;
    free = [];
    constructor(ctx) {
        this.ctx = ctx;
        for (let i = 0; i < 16; i++) {
            const slot = this.create();
            slot.element.src = SILENCE;
            slot.element.play().catch(() => { });
            this.free.push(slot);
        }
    }
    create() {
        const element = new Audio();
        element.preload = "auto";
        return { element, source: this.ctx.createMediaElementSource(element) };
    }
    take = () => this.free.shift() ?? this.create();
    give(slot) {
        slot.source.disconnect();
        slot.element.pause();
        slot.element.loop = false;
        slot.element.src = SILENCE; // Also stops loading the old file.
        this.free.push(slot);
    }
}
/** One playing file with its own volume, so that it can fade independently. */
class Voice {
    ctx;
    slots;
    sound;
    onError;
    element;
    slot;
    fader;
    trim;
    listeners = new AbortController();
    constructor(ctx, slots, sound, output, onError) {
        this.ctx = ctx;
        this.slots = slots;
        this.sound = sound;
        this.onError = onError;
        this.slot = slots.take();
        this.element = this.slot.element;
        this.element.src = fileUrl(sound, 0);
        this.fader = new GainNode(ctx, { gain: 0 });
        this.trim = new GainNode(ctx, { gain: gainOf(sound, 0) });
        this.slot.source.connect(this.trim).connect(this.fader).connect(output);
        this.on("error", () => onError(sound.id, false));
    }
    on(event, listener) {
        this.element.addEventListener(event, listener, { signal: this.listeners.signal });
    }
    play() {
        this.element.play().catch((error) => {
            // Other reasons are that it was stopped again first, or that the file is broken, which is reported above.
            if (error.name === "NotAllowedError")
                this.onError(this.sound.id, true);
        });
    }
    get remaining() {
        const { duration, currentTime } = this.element;
        return Number.isFinite(duration) ? duration - currentTime : Infinity;
    }
    setTrim(gain) {
        this.trim.gain.setTargetAtTime(gain, this.ctx.currentTime, 0.3);
    }
    fadeTo(level, seconds) {
        const now = this.ctx.currentTime;
        this.fader.gain.cancelScheduledValues(now);
        this.fader.gain.setTargetAtTime(level, now, seconds / 4);
    }
    close(fade) {
        this.fadeTo(0, fade);
        setTimeout(() => {
            this.listeners.abort();
            this.fader.disconnect();
            this.slots.give(this.slot);
        }, fade * 1500 + 200);
    }
}
/** An endless ambience. The end of the file overlaps with its next start, so no gap is heard. */
class Layer {
    ctx;
    slots;
    sound;
    onError;
    level;
    voice;
    stopped = false;
    constructor(ctx, slots, sound, volume, fade, output, onError) {
        this.ctx = ctx;
        this.slots = slots;
        this.sound = sound;
        this.onError = onError;
        this.level = new GainNode(ctx, { gain: loudness(volume) });
        this.level.connect(output);
        this.voice = this.start(fade);
    }
    start(fade) {
        const voice = new Voice(this.ctx, this.slots, this.sound, this.level, this.onError);
        voice.play();
        voice.fadeTo(1, fade);
        let handedOver = false;
        const overlap = () => Math.min(LOOP_OVERLAP, (voice.element.duration || 0) / 4);
        const handOver = () => {
            if (handedOver || this.stopped)
                return;
            handedOver = true;
            voice.close(overlap());
            this.voice = this.start(overlap());
        };
        voice.on("timeupdate", () => {
            if (voice.remaining <= overlap())
                handOver();
        });
        voice.on("ended", handOver);
        return voice;
    }
    update(sound, volume) {
        this.sound = sound;
        this.voice.setTrim(gainOf(sound, 0));
        this.level.gain.setTargetAtTime(loudness(volume), this.ctx.currentTime, 0.05);
    }
    stop(fade) {
        this.stopped = true;
        this.voice.close(fade);
        setTimeout(() => this.level.disconnect(), fade * 1500 + 300);
    }
}
export class Player {
    events;
    ctx = new AudioContext();
    slots = new Slots(this.ctx);
    master = new GainNode(this.ctx, { gain: 0 });
    effectsGroup = new GainNode(this.ctx);
    buses = {
        music: new GainNode(this.ctx, { gain: 0 }),
        ambience: new GainNode(this.ctx, { gain: 0 }),
        effects: new GainNode(this.ctx, { gain: 0 }),
    };
    buffers = new Map();
    ringing = new Set();
    layers = new Map();
    sounds = new Map();
    music = null;
    pauseTimer;
    constructor(events) {
        this.events = events;
        this.effectsGroup.connect(this.buses.effects);
        for (const bus of Object.values(this.buses))
            bus.connect(this.master);
        // Many sounds at once can add up to more than the speakers take. This turns such peaks down.
        const limiter = new DynamicsCompressorNode(this.ctx, { threshold: -4, knee: 3, ratio: 20, attack: 0.002, release: 0.15 });
        this.master.connect(limiter).connect(this.ctx.destination);
    }
    /** The player must be created and unlocked in a click: browsers stay silent until the person interacts. */
    async unlock() {
        await this.ctx.resume();
    }
    apply(state) {
        const { live, mix } = state;
        const now = this.ctx.currentTime;
        this.sounds = new Map(state.sounds.map((s) => [s.id, s]));
        const level = (channel) => (live.muted.includes(channel) ? 0 : loudness(mix[channel]));
        this.master.gain.setTargetAtTime(level("master") * (live.quiet ? QUIET_LEVEL : 1), now, live.quiet ? 0.25 : 0.08);
        for (const [name, bus] of Object.entries(this.buses)) {
            bus.gain.setTargetAtTime(level(name), now, 0.05);
        }
        this.applyMusic(state);
        for (const [id, layer] of this.layers) {
            if (!(id in live.ambience)) {
                layer.stop(live.fade);
                this.layers.delete(id);
            }
        }
        for (const [id, volume] of Object.entries(live.ambience)) {
            const sound = this.sounds.get(id);
            if (!sound)
                continue;
            const layer = this.layers.get(id);
            if (layer)
                layer.update(sound, volume);
            else
                this.layers.set(id, new Layer(this.ctx, this.slots, sound, volume, live.fade, this.buses.ambience, this.events.onError));
        }
        // Load the effects that are likely to be used next, so that a button press is heard at once.
        const likely = new Set([...state.pins, ...Object.keys(live.scatter)]);
        for (const page of state.deck.pages)
            for (const key of page.keys)
                if (key?.type === "effect")
                    likely.add(key.id);
        for (const id of likely) {
            const sound = this.sounds.get(id);
            sound?.files.forEach((_, file) => this.buffer(sound, file).catch(() => { }));
        }
    }
    applyMusic({ live }) {
        const { musicId: id, paused, fade, loop } = live;
        const sound = id ? this.sounds.get(id) : undefined;
        if (this.music?.id !== id) {
            this.music?.voice.close(fade);
            this.music = null;
            clearTimeout(this.pauseTimer);
            if (!sound)
                return;
            const voice = new Voice(this.ctx, this.slots, sound, this.buses.music, this.events.onError);
            const music = { id: sound.id, voice, paused: true, asked: false };
            const ask = () => {
                if (music.asked || voice.element.loop || this.music !== music)
                    return;
                music.asked = true;
                this.events.onNext(music.id);
            };
            voice.on("timeupdate", () => {
                if (voice.remaining <= 2.5)
                    ask();
            });
            voice.on("ended", ask);
            this.music = music;
        }
        if (!this.music || !sound)
            return;
        const { voice } = this.music;
        voice.element.loop = loop;
        voice.setTrim(gainOf(sound, 0));
        if (this.music.paused === paused)
            return;
        this.music.paused = paused;
        clearTimeout(this.pauseTimer);
        if (paused) {
            voice.fadeTo(0, 0.4);
            this.pauseTimer = setTimeout(() => voice.element.pause(), 600);
        }
        else {
            voice.play();
            voice.fadeTo(1, fade);
        }
    }
    buffer(sound, file) {
        const url = fileUrl(sound, file);
        let buffer = this.buffers.get(url);
        if (!buffer) {
            buffer = fetch(url).then(async (res) => {
                if (!res.ok)
                    throw new Error(`HTTP ${res.status}`);
                return this.ctx.decodeAudioData(await res.arrayBuffer());
            });
            this.buffers.set(url, buffer);
            buffer.catch(() => this.buffers.delete(url));
            // Forget the oldest ones, or a long evening would fill the memory.
            if (this.buffers.size > 150)
                this.buffers.delete(this.buffers.keys().next().value);
        }
        return buffer;
    }
    async effect({ id, file, volume, pan }) {
        const sound = this.sounds.get(id);
        if (!sound)
            return;
        try {
            const source = new AudioBufferSourceNode(this.ctx, { buffer: await this.buffer(sound, file) });
            const level = new GainNode(this.ctx, { gain: loudness(volume) * gainOf(sound, file) });
            const place = new StereoPannerNode(this.ctx, { pan });
            source.connect(level).connect(place).connect(this.effectsGroup);
            source.onended = () => {
                this.ringing.delete(source);
                place.disconnect();
            };
            this.ringing.add(source);
            source.start(0, sound.files[file]?.start ?? 0);
        }
        catch {
            this.events.onError(id, false);
        }
    }
    stopEffects(fade) {
        const now = this.ctx.currentTime;
        for (const source of this.ringing)
            source.stop(now + fade);
        // Effects started from now on belong to a new group, which this fade doesn't touch.
        this.effectsGroup.gain.setValueAtTime(1, now);
        this.effectsGroup.gain.linearRampToValueAtTime(0, now + fade);
        this.effectsGroup = new GainNode(this.ctx);
        this.effectsGroup.connect(this.buses.effects);
    }
    async close() {
        this.music?.voice.close(0);
        for (const layer of this.layers.values())
            layer.stop(0);
        await this.ctx.close();
    }
}
