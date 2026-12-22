export type Kind = "music" | "ambience" | "effect";
export type Channel = "master" | "music" | "ambience" | "effects";

export interface SoundFile {
  /** Changes whenever the file does. */
  v: number;
  /** Decibels that bring it to the same loudness as the others. Null until it is measured. */
  gain: number | null;
  /** Seconds of silence to skip. */
  start: number;
}

export interface Sound {
  id: string;
  name: string;
  kind: Kind;
  folder: string;
  builtin: boolean;
  /** Decibels chosen by hand, on top of the measured ones. */
  adjust: number;
  /** More than one for effects with variations. */
  files: SoundFile[];
}

export interface Scatter {
  every: number;
  volume: number;
}

export interface Scene {
  id: string;
  name: string;
  musicId: string | null;
  playlist: string | null;
  ambience: Record<string, number>;
  scatter: Record<string, Scatter>;
  fade: number;
}

export type DeckAction =
  | { type: "scene" | "effect" | "music" | "playlist" | "ambience"; id: string }
  | { type: "pause" | "next" | "quiet" | "fade" | "stop" };

export interface Deck {
  pages: { name: string; keys: (DeckAction | null)[] }[];
}

export interface State {
  sounds: Sound[];
  scenes: Scene[];
  pins: string[];
  deck: Deck;
  mix: Record<Channel, number>;
  showBuiltin: boolean;
  live: {
    sceneId: string | null;
    musicId: string | null;
    playlist: string | null;
    loop: boolean;
    paused: boolean;
    ambience: Record<string, number>;
    scatter: Record<string, Scatter>;
    quiet: boolean;
    muted: Channel[];
    fade: number;
  };
  problems: string[];
  soundsDir: string;
  /** How many open pages are playing the sound out loud. */
  speakers: number;
}

export interface EffectEvent {
  id: string;
  file: number;
  volume: number;
  pan: number;
}

export const fileUrl = (sound: Sound, file: number) => `/sounds/${sound.id}/${file}?v=${sound.files[file]?.v ?? 0}`;

/** Factor for the measured and the chosen gain together. */
export const gainOf = (sound: Sound, file: number) => 10 ** (((sound.files[file]?.gain ?? 0) + sound.adjust) / 20);
