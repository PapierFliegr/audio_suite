import { mkdir, readdir, rename, stat } from "node:fs/promises";
import path from "node:path";

export const KINDS = ["music", "ambience", "effect"] as const;
export type Kind = (typeof KINDS)[number];

/** Folder inside the sounds folder for each kind. */
export const KIND_DIRS: Record<Kind, string> = { music: "music", ambience: "ambience", effect: "effects" };

export const AUDIO_TYPES: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
};

/** Files people are likely to put in the folders that no browser can play. */
const UNPLAYABLE = new Set([".wma", ".aif", ".aiff", ".mid", ".midi", ".ape", ".wv", ".caf", ".amr"]);

export interface SoundFile {
  /** Path inside the root folder, with forward slashes. */
  rel: string;
  size: number;
  mtime: number;
}

export interface Group {
  key: string;
  kind: Kind;
  /** First subfolder, which is what the page shows. */
  folder: string;
  name: string;
  files: SoundFile[];
}

export const extensionOf = (file: string) => path.extname(file).toLowerCase();
export const isAudio = (file: string) => extensionOf(file) in AUDIO_TYPES;

const withoutNumber = (stem: string) => stem.replace(/[\s_\-.(]*\d+\)?$/, "") || stem;

/** "02_dark-forestLoop" becomes "Dark forest Loop". */
export function prettyName(stem: string, kind: Kind): string {
  const base = kind === "effect" ? withoutNumber(stem) : stem.replace(/^\d{1,3}[\s._-]+(?=\S)/, "");
  const words = base
    .replace(/[_-]+/g, " ")
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
  return words ? (words[0]!.toUpperCase() + words.slice(1)).slice(0, 60) : stem.slice(0, 60);
}

/**
 * Identifies a sound by where its file is. Numbered effects in the same folder
 * ("sword1", "sword2") share a key, which makes them variations of one sound.
 */
export function keyOf(kind: Kind, rel: string): string {
  const { dir, name, base } = path.posix.parse(rel);
  return `${dir}/${kind === "effect" ? withoutNumber(name) : base}`.toLowerCase();
}

export interface Scan {
  files: Map<string, { kind: Kind; file: SoundFile }>;
  problems: string[];
}

export async function scan(root: string): Promise<Scan> {
  const result: Scan = { files: new Map(), problems: [] };

  const walk = async (kind: Kind, dir: string, depth: number) => {
    const entries = await readdir(path.join(root, dir), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const rel = `${dir}/${entry.name}`;
      const info = await stat(path.join(root, rel)).catch(() => null);
      if (info?.isDirectory()) {
        if (depth < 6) await walk(kind, rel, depth + 1);
      } else if (info?.isFile()) {
        const extension = extensionOf(entry.name);
        if (extension in AUDIO_TYPES) {
          if (info.size > 0) result.files.set(rel, { kind, file: { rel, size: info.size, mtime: Math.round(info.mtimeMs) } });
        } else if (UNPLAYABLE.has(extension)) {
          result.problems.push(`${rel}: browsers can't play ${extension} files. Convert it to MP3 first.`);
        } else if (extension === ".zip") {
          result.problems.push(`${rel}: unpack it, or drop it on the Sounds page.`);
        }
      }
    }
  };
  for (const kind of KINDS) await walk(kind, KIND_DIRS[kind], 0);

  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (entry.isFile() && !entry.name.startsWith(".") && (isAudio(entry.name) || extensionOf(entry.name) === ".zip")) {
      result.problems.push(`${entry.name}: move it into music, ambience or effects.`);
    }
  }
  result.problems.sort();
  return result;
}

export function group(files: Scan["files"]): Map<string, Group> {
  const groups = new Map<string, Group>();
  const ordered = [...files.values()].sort((a, b) => a.file.rel.localeCompare(b.file.rel, "en", { numeric: true }));
  for (const { kind, file } of ordered) {
    const key = keyOf(kind, file.rel);
    const known = groups.get(key);
    if (known) {
      known.files.push(file);
      continue;
    }
    const parts = file.rel.split("/");
    groups.set(key, {
      key,
      kind,
      folder: parts.length > 2 ? parts[1]! : "",
      name: prettyName(path.posix.parse(file.rel).name, kind),
      files: [file],
    });
  }
  return groups;
}

/** Makes a name safe to use for a file or folder on any system. */
export function safeName(name: string): string {
  return name
    .normalize("NFC")
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s.]+|[\s.]+$/g, "")
    .slice(0, 80)
    .trim();
}

/** Moves a file into a folder without ever replacing one that is already there. */
export async function moveInto(source: string, dir: string, fileName: string): Promise<string> {
  await mkdir(dir, { recursive: true });
  const { name, ext } = path.parse(fileName);
  for (let n = 1; ; n++) {
    const target = path.join(dir, n === 1 ? `${name}${ext}` : `${name}-${n}${ext}`);
    if (await stat(target).catch(() => null)) continue;
    await rename(source, target);
    return target;
  }
}
