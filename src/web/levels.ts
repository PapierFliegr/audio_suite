import { fileUrl, type Kind, type Sound } from "./types.js";

/** The same loudness targets, in LUFS, as the built-in sounds. */
const TARGET: Record<Kind, number> = { music: -20, ambience: -26, effect: -17 };
const RATE = 22050;
const BLOCK = 0.4;
/** Measuring ten minutes is enough, and an hour of sound wouldn't fit in memory. */
const MAX_SECONDS = 600;

function lengthOf(url: string): Promise<number> {
  return new Promise((resolve) => {
    const audio = new Audio();
    audio.preload = "metadata";
    audio.onloadedmetadata = () => resolve(audio.duration);
    audio.onerror = () => resolve(0);
    audio.src = url;
  });
}

const toDb = (power: number) => 10 * Math.log10(Math.max(power, 1e-12));

/** Loudness as people hear it, following ITU-R BS.1770: filtered, in overlapping blocks, without the pauses. */
async function measureLoudness(audio: AudioBuffer): Promise<{ overall: number; loudest: number }> {
  const offline = new OfflineAudioContext(audio.numberOfChannels, audio.length, RATE);
  const source = new AudioBufferSourceNode(offline, { buffer: audio });
  const shelf = new BiquadFilterNode(offline, { type: "highshelf", frequency: 1500, gain: 4 });
  const rumble = new BiquadFilterNode(offline, { type: "highpass", frequency: 38, Q: -6 });
  source.connect(shelf).connect(rumble).connect(offline.destination);
  source.start();
  const filtered = await offline.startRendering();

  const hop = Math.round((RATE * BLOCK) / 4);
  const hops = new Float64Array(Math.ceil(filtered.length / hop) + 3);
  for (let c = 0; c < filtered.numberOfChannels; c++) {
    const data = filtered.getChannelData(c);
    // A mono file plays on both speakers.
    const weight = filtered.numberOfChannels === 1 ? 2 : 1;
    for (let i = 0; i < data.length; i++) hops[Math.floor(i / hop)]! += data[i]! ** 2 * weight;
  }
  const blocks: number[] = [];
  for (let i = 0; i + 3 < hops.length; i++) blocks.push((hops[i]! + hops[i + 1]! + hops[i + 2]! + hops[i + 3]!) / (hop * 4));

  const lufs = (power: number) => toDb(power) - 0.691;
  const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / Math.max(1, values.length);
  const audible = blocks.filter((p) => lufs(p) > -70);
  const threshold = lufs(mean(audible)) - 10;
  return { overall: lufs(mean(audible.filter((p) => lufs(p) > threshold))), loudest: lufs(Math.max(0, ...blocks)) };
}

export async function measure(sound: Sound, file: number): Promise<{ gain: number; start: number }> {
  const url = fileUrl(sound, file);
  const seconds = await lengthOf(url);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  let data = await res.blob();
  if (seconds > MAX_SECONDS) data = data.slice(0, Math.floor((data.size * MAX_SECONDS) / seconds));

  let audio: AudioBuffer;
  try {
    audio = await new OfflineAudioContext(2, 1, RATE).decodeAudioData(await data.arrayBuffer());
  } catch {
    return { gain: 0, start: 0 }; // It may still play, only not at a matched volume.
  }
  let peak = 0;
  for (let c = 0; c < audio.numberOfChannels; c++) for (const x of audio.getChannelData(c)) peak = Math.max(peak, Math.abs(x));
  if (peak < 0.0005) return { gain: 0, start: 0 };

  const { overall, loudest } = await measureLoudness(audio);
  const wanted = TARGET[sound.kind] - (sound.kind === "effect" ? loudest : overall);
  const gain = Math.min(wanted, 24, 3 - toDb(peak * peak));

  let start = 0;
  if (sound.kind === "effect") {
    let first = audio.length;
    for (let c = 0; c < audio.numberOfChannels; c++) {
      const at = audio.getChannelData(c).findIndex((x) => Math.abs(x) > peak * 0.02);
      if (at >= 0) first = Math.min(first, at);
    }
    start = Math.max(0, first / RATE - 0.02);
  }
  return { gain: Number.isFinite(gain) ? gain : 0, start: start > 0.04 ? start : 0 };
}
