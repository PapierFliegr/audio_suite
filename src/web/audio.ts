import type { State } from "./types.js";

const MUSIC_FADE = 2.5;
const AMBIENCE_FADE = 2;
const LOOP_OVERLAP = 3;

const url = (id: string) => `/sounds/${id}`;

/** Sliders feel even when loudness follows roughly the square of the position. */
const loudness = (position: number) => position * position;

/** One audio element with its own volume, so that it can fade independently. */
class Voice {
  readonly element: HTMLAudioElement;
  private readonly fader: GainNode;
  private closed = false;

  constructor(private readonly ctx: AudioContext, id: string, output: AudioNode, onError: (id: string) => void) {
    this.element = new Audio(url(id));
    this.element.preload = "auto";
    this.fader = new GainNode(ctx, { gain: 0 });
    ctx.createMediaElementSource(this.element).connect(this.fader).connect(output);
    this.element.addEventListener("error", () => {
      if (!this.closed) onError(id);
    });
  }

  play() {
    // A rejected play() means it was stopped again first, or the file is broken (reported above).
    this.element.play().catch(() => {});
  }

  fadeTo(level: number, seconds: number) {
    const now = this.ctx.currentTime;
    this.fader.gain.cancelScheduledValues(now);
    this.fader.gain.setTargetAtTime(level, now, seconds / 4);
  }

  close(fade: number) {
    this.fadeTo(0, fade);
    setTimeout(() => {
      this.closed = true;
      this.element.pause();
      this.element.removeAttribute("src");
      this.element.load();
      this.fader.disconnect();
    }, fade * 1000 + 500);
  }
}

/** An endless ambience. The end of the file overlaps with its next start, so no gap is heard. */
class Layer {
  private readonly level: GainNode;
  private voice: Voice;
  private stopped = false;

  constructor(private readonly ctx: AudioContext, private readonly id: string, volume: number, output: AudioNode, private readonly onError: (id: string) => void) {
    this.level = new GainNode(ctx, { gain: loudness(volume) });
    this.level.connect(output);
    this.voice = this.start(AMBIENCE_FADE);
  }

  private start(fade: number): Voice {
    const voice = new Voice(this.ctx, this.id, this.level, this.onError);
    voice.play();
    voice.fadeTo(1, fade);
    let handedOver = false;
    const handOver = () => {
      if (handedOver || this.stopped) return;
      handedOver = true;
      voice.close(overlap());
      this.voice = this.start(overlap());
    };
    const overlap = () => Math.min(LOOP_OVERLAP, (voice.element.duration || 0) / 4);
    voice.element.addEventListener("timeupdate", () => {
      const { duration, currentTime } = voice.element;
      if (Number.isFinite(duration) && duration - currentTime <= overlap()) handOver();
    });
    voice.element.addEventListener("ended", handOver);
    return voice;
  }

  setVolume(volume: number) {
    this.level.gain.setTargetAtTime(loudness(volume), this.ctx.currentTime, 0.05);
  }

  stop(fade: number) {
    this.stopped = true;
    this.voice.close(fade);
    setTimeout(() => this.level.disconnect(), fade * 1000 + 600);
  }
}

export class Player {
  private readonly ctx = new AudioContext();
  private readonly master = new GainNode(this.ctx, { gain: 0 });
  private readonly buses = {
    music: new GainNode(this.ctx, { gain: 0 }),
    ambience: new GainNode(this.ctx, { gain: 0 }),
    effects: new GainNode(this.ctx, { gain: 0 }),
  };
  private readonly buffers = new Map<string, Promise<AudioBuffer>>();
  private readonly ringing = new Set<AudioBufferSourceNode>();
  private readonly layers = new Map<string, Layer>();
  private music: { id: string; voice: Voice; paused: boolean } | null = null;
  private pauseTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly onError: (id: string) => void) {
    for (const bus of Object.values(this.buses)) bus.connect(this.master);
    this.master.connect(this.ctx.destination);
  }

  /** Must be called from a click: browsers stay silent until the person interacts. */
  async unlock() {
    await this.ctx.resume();
  }

  apply(state: State) {
    const now = this.ctx.currentTime;
    this.master.gain.setTargetAtTime(loudness(state.mix.master), now, 0.05);
    for (const [name, bus] of Object.entries(this.buses)) {
      bus.gain.setTargetAtTime(loudness(state.mix[name as keyof typeof this.buses]), now, 0.05);
    }
    this.applyMusic(state.live.musicId, state.live.paused);

    for (const [id, layer] of this.layers) {
      if (!(id in state.live.ambience)) {
        layer.stop(AMBIENCE_FADE);
        this.layers.delete(id);
      }
    }
    for (const [id, volume] of Object.entries(state.live.ambience)) {
      const layer = this.layers.get(id);
      if (layer) layer.setVolume(volume);
      else this.layers.set(id, new Layer(this.ctx, id, volume, this.buses.ambience, this.onError));
    }

    // Load effects ahead of time so that a button press is heard at once.
    const effects = new Set(state.sounds.filter((s) => s.kind === "effect").map((s) => s.id));
    for (const id of this.buffers.keys()) if (!effects.has(id)) this.buffers.delete(id);
    for (const id of effects) this.buffer(id).catch(() => {});
  }

  private applyMusic(id: string | null, paused: boolean) {
    if (this.music?.id !== id) {
      this.music?.voice.close(MUSIC_FADE);
      this.music = null;
      clearTimeout(this.pauseTimer);
      if (!id) return;
      const voice = new Voice(this.ctx, id, this.buses.music, this.onError);
      voice.element.loop = true;
      this.music = { id, voice, paused: true };
    }
    if (!this.music || this.music.paused === paused) return;
    this.music.paused = paused;
    clearTimeout(this.pauseTimer);
    const { voice } = this.music;
    if (paused) {
      voice.fadeTo(0, 0.4);
      this.pauseTimer = setTimeout(() => voice.element.pause(), 500);
    } else {
      voice.play();
      voice.fadeTo(1, MUSIC_FADE);
    }
  }

  private buffer(id: string): Promise<AudioBuffer> {
    let buffer = this.buffers.get(id);
    if (!buffer) {
      buffer = fetch(url(id)).then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return this.ctx.decodeAudioData(await res.arrayBuffer());
      });
      this.buffers.set(id, buffer);
      buffer.catch(() => this.buffers.delete(id));
    }
    return buffer;
  }

  async effect(id: string) {
    try {
      const source = new AudioBufferSourceNode(this.ctx, { buffer: await this.buffer(id) });
      source.connect(this.buses.effects);
      source.onended = () => this.ringing.delete(source);
      this.ringing.add(source);
      source.start();
    } catch {
      this.onError(id);
    }
  }

  stopEffects() {
    for (const source of this.ringing) source.stop();
  }

  async close() {
    this.music?.voice.close(0);
    for (const layer of this.layers.values()) layer.stop(0);
    await this.ctx.close();
  }
}
