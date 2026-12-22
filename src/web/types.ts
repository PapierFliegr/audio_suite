export type Kind = "music" | "ambience" | "effect";
export type Channel = "master" | "music" | "ambience" | "effects";

export interface Sound {
  id: string;
  name: string;
  kind: Kind;
  placeholder?: boolean;
}

export interface Scene {
  id: string;
  name: string;
  musicId: string | null;
  ambience: Record<string, number>;
}

export interface State {
  sounds: Sound[];
  scenes: Scene[];
  mix: Record<Channel, number>;
  live: { sceneId: string | null; musicId: string | null; paused: boolean; ambience: Record<string, number> };
  /** How many open pages are playing the sound out loud. */
  speakers: number;
}
