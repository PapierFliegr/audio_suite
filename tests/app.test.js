import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { createApp } from "../dist/server.js";
import { Store } from "../dist/store.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const starter = path.join(root, "starter");
let dir, store, server, base, mp3;
const events = [];

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "audio-suite-"));
  mp3 = await readFile(path.join(starter, "effects", "coins.mp3"));
  store = await Store.open(dir, starter);
  server = createApp(store, path.join(root, "public"));
  const send = store.onEffect;
  store.onEffect = (event) => (events.push(event), send(event));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.closeAllConnections?.();
  server.close();
  await store.close();
  await rm(dir, { recursive: true });
});

const call = (method, route, body, headers = { "X-Audio-Suite": "1" }) =>
  fetch(base + route, { method, headers, body: body === undefined || body instanceof Uint8Array ? body : JSON.stringify(body) });
const ok = async (method, route, body) => {
  const res = await call(method, route, body);
  const answer = await res.json();
  assert.ok(res.ok, `${method} ${route}: ${res.status} ${answer.error}`);
  return answer;
};
const command = (body) => ok("POST", "/api/command", body);
const state = async () => (await fetch(`${base}/api/state`)).json();
const find = async (name) => (await state()).sounds.find((s) => s.name === name && !s.builtin);

/** Different sizes, because sizes are how a moved file is recognised. */
let extra = 0;
const put = async (rel) => {
  const file = path.join(dir, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, Buffer.concat([mp3, Buffer.alloc(++extra)]));
};
const settle = async () => {
  await store.check();
  await store.check();
};

test("every built-in scene, favourite and deck key points to a sound that exists", async () => {
  const s = await state();
  const ids = new Set(s.sounds.map((x) => x.id));
  for (const scene of s.scenes) {
    for (const id of [scene.musicId, ...Object.keys(scene.ambience), ...Object.keys(scene.scatter)]) assert.ok(id === null || ids.has(id), `${scene.name}: ${id}`);
  }
  assert.equal(s.pins.length, 10);
  const targets = new Set([...ids, ...s.scenes.map((x) => x.id)]);
  for (const page of s.deck.pages) for (const key of page.keys) assert.ok(!key?.id || targets.has(key.id), key?.id);
  for (const sound of s.sounds) for (const i of sound.files.keys()) assert.equal((await fetch(`${base}/sounds/${sound.id}/${i}`)).status, 200);
});

test("a scene sets music, ambience, occasional sounds and volumes together", async () => {
  await command({ type: "scene", id: "boss-fight" });
  const { live, mix } = await state();
  assert.equal(live.musicId, "boss-approaches");
  assert.deepEqual(live.ambience, { wind: 0.6 });
  assert.deepEqual(live.scatter, { thunder: { every: 60, volume: 0.6 } });
  assert.equal(mix.music, 0.85);
});

test("playing with a scene does not change the saved scene", async () => {
  await command({ type: "scene", id: "tavern" });
  await command({ type: "ambience", id: "campfire", volume: 0.1 });
  await command({ type: "scatter", id: "coins", every: 10 });
  const s = await state();
  assert.equal(s.live.sceneId, null);
  const scene = s.scenes.find((x) => x.id === "tavern");
  assert.equal(scene.ambience.campfire, 0.6);
  assert.deepEqual(scene.scatter, {});
});

test("volume accepts steps, as a dial sends them, and stays between 0 and 1", async () => {
  await command({ type: "mute", channel: "master" });
  assert.deepEqual((await state()).live.muted, ["master"]);
  await command({ type: "volume", channel: "master", value: 0.95 });
  await command({ type: "volume", channel: "master", delta: 0.2 });
  assert.equal((await state()).mix.master, 1);
  assert.deepEqual((await state()).live.muted, []);
  await command({ type: "volume", channel: "master", delta: -5 });
  assert.equal((await state()).mix.master, 0);
  assert.equal((await call("POST", "/api/command", { type: "volume", channel: "master", value: "loud" })).status, 400);
  assert.equal((await call("POST", "/api/command", { type: "volume", channel: "__proto__", value: 1 })).status, 400);
});

test("files copied into the folder appear once they have stopped changing", async () => {
  await put("music/Tense/01_dark-hall.mp3");
  await store.check();
  assert.equal(await find("Dark hall"), undefined);
  await store.check();
  const sound = await find("Dark hall");
  assert.equal(sound.folder, "Tense");
  assert.equal(sound.kind, "music");

  await rm(path.join(dir, "music/Tense/01_dark-hall.mp3"));
  await store.check();
  assert.equal(await find("Dark hall"), undefined);
});

test("numbered effects become one sound that never repeats a variation", async () => {
  for (const n of ["01", "02", "03"]) await put(`effects/knifeSlice${n}.mp3`);
  await settle();
  const sound = await find("Knife Slice");
  assert.equal(sound.files.length, 3);
  events.length = 0;
  for (let i = 0; i < 30; i++) await command({ type: "effect", id: sound.id });
  for (let i = 1; i < 30; i++) assert.notEqual(events[i].file, events[i - 1].file);
  assert.equal(new Set(events.map((e) => e.file)).size, 3);
});

test("a sound keeps its settings and scenes when its file is moved or renamed on disk", async () => {
  await put("ambience/swamp.mp3");
  await settle();
  const { id } = await find("Swamp");
  await ok("PATCH", `/api/sounds/${id}`, { adjust: -6 });
  await command({ type: "stop" });
  await command({ type: "ambience", id, on: true });
  await ok("POST", "/api/scenes", { name: "Bog" });
  await mkdir(path.join(dir, "ambience/Wet"));
  await rename(path.join(dir, "ambience/swamp.mp3"), path.join(dir, "ambience/Wet/old swamp.mp3"));
  await settle();
  const moved = (await state()).sounds.find((s) => s.id === id);
  assert.equal(moved.name, "Old swamp");
  assert.equal(moved.folder, "Wet");
  assert.equal(moved.adjust, -6);
});

test("files in the wrong place or format are explained", async () => {
  await put("lost.mp3");
  await put("music/old.wma");
  await put("effects/pack.zip");
  await store.check();
  const { problems } = await state();
  assert.equal(problems.length, 3);
  for (const rel of ["lost.mp3", "music/old.wma", "effects/pack.zip"]) await rm(path.join(dir, rel));
  await store.check();
  assert.equal((await state()).problems.length, 0);
});

test("a playlist plays every track before one repeats", async () => {
  for (const name of ["a", "b", "c", "d"]) await put(`music/Battle/${name}.mp3`);
  await settle();
  await command({ type: "playlist", id: "Battle" });
  const heard = [];
  for (let i = 0; i < 4; i++) {
    const { live } = await state();
    assert.equal(live.loop, false);
    heard.push(live.musicId);
    await command({ type: "next", after: live.musicId });
    // A second page asking for the same change must not skip a track.
    await command({ type: "next", after: live.musicId });
  }
  assert.equal(new Set(heard).size, 4);
  assert.notEqual((await state()).live.musicId, heard[3]);

  await ok("POST", "/api/scenes", { name: "Big battle" });
  const now = (await state()).live.musicId;
  await command({ type: "scene", id: (await state()).scenes.at(-1).id });
  assert.equal((await state()).live.musicId, now, "the running playlist goes on");
});

test("occasional sounds play by themselves and stop with everything else", async () => {
  await command({ type: "stop" });
  events.length = 0;
  await command({ type: "scatter", id: "coins", every: 3, volume: 0.5 });
  await new Promise((done) => setTimeout(done, 4800));
  assert.ok(events.length >= 1 && events.length <= 3, `${events.length} plays`);
  assert.ok(events[0].volume <= 0.5 && Math.abs(events[0].pan) <= 0.7);
  await command({ type: "stop" });
  const count = events.length;
  await new Promise((done) => setTimeout(done, 4600));
  assert.equal(events.length, count);
});

test("a sound can be uploaded, renamed, moved to another type and removed without losing the file", async () => {
  const { id } = await ok("POST", "/api/sounds?file=x.MP3&name=My%20Song%2F..&kind=music&folder=..%2FInn", mp3);
  let sound = (await state()).sounds.find((s) => s.id === id);
  assert.equal(sound.folder, "Inn");
  assert.deepEqual(await readdir(path.join(dir, "music/Inn")), ["My Song.mp3"]);
  await ok("PUT", `/api/sounds/${id}/level`, { file: 0, v: sound.files[0].v, gain: -4, start: 0 });
  await ok("PATCH", `/api/sounds/${id}`, { name: "Renamed", kind: "ambience", folder: "" });
  sound = (await state()).sounds.find((s) => s.id === id);
  assert.deepEqual([sound.name, sound.kind, sound.folder, sound.files[0].gain], ["Renamed", "ambience", "", null]);
  await ok("DELETE", `/api/sounds/${id}`);
  assert.deepEqual(await readdir(path.join(dir, "removed/ambience")), ["My Song.mp3"]);
  assert.equal((await fetch(`${base}/sounds/${id}/0`)).status, 404);
});

test("an upload never replaces a file that is already there", async () => {
  await ok("POST", "/api/sounds?file=x.mp3&name=Same&kind=music", mp3);
  await ok("POST", "/api/sounds?file=x.mp3&name=Same&kind=music", mp3);
  assert.deepEqual((await readdir(path.join(dir, "music"))).filter((f) => f.startsWith("Same")).sort(), ["Same-2.mp3", "Same.mp3"]);
});

/** A small ZIP, packed the way common tools do it. */
function zip(files) {
  const parts = [], table = [];
  let offset = 0;
  for (const [name, data, method = 8, size = data.length] of files) {
    const packed = method === 8 ? deflateRawSync(data) : data;
    const label = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(label.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(size, 24);
    entry.writeUInt16LE(label.length, 28);
    entry.writeUInt32LE(offset, 42);
    parts.push(local, label, packed);
    table.push(entry, label);
    offset += 30 + label.length + packed.length;
  }
  const directory = Buffer.concat(table);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

test("a ZIP is unpacked into its own folder, without anything that isn't a sound", async () => {
  const data = zip([
    ["Audio/step00.mp3", mp3], ["Audio/step01.mp3", mp3, 0], ["../../escape.mp3", mp3],
    ["License.txt", Buffer.from("CC0")], ["__MACOSX/Audio/._step00.mp3", mp3],
  ]);
  const answer = await ok("POST", "/api/sounds?file=kenney_rpg-audio.zip&kind=effect", data);
  assert.deepEqual(answer, { files: 3, folder: "Kenney rpg audio" });
  assert.deepEqual((await readdir(path.join(dir, "effects/Kenney rpg audio"))).sort(), ["escape.mp3", "step00.mp3", "step01.mp3"]);
  assert.equal((await find("Step")).files.length, 2);
});

test("bad uploads are refused and leave nothing behind", async () => {
  const some = new Uint8Array(10);
  const status = async (query, body) => (await call("POST", `/api/sounds?${query}`, body)).status;
  assert.equal(await status("file=a.exe&name=a&kind=music", some), 415);
  assert.equal(await status("file=a.mp3&name=a&kind=other", some), 400);
  assert.equal(await status("file=a.mp3&name=a&kind=music", new Uint8Array(0)), 400);
  assert.equal(await status("file=a.zip&kind=effect", some), 400);
  assert.equal(await status("file=a.zip&kind=effect", zip([["readme.txt", Buffer.from("hi")]])), 400);
  assert.equal(await status("file=lies.zip&kind=effect", zip([["a.mp3", mp3, 8, 100]])), 400);
  const cut = zip([["a.mp3", mp3]]);
  assert.equal(await status("file=cut.zip&kind=effect", cut.subarray(0, cut.length - 60)), 400);
  assert.deepEqual(await readdir(path.join(dir, ".incoming")), []);
  assert.ok(!(await readdir(path.join(dir, "effects"))).some((f) => /lies|cut/i.test(f)));
});

test("built-in sounds can be hidden and brought back", async () => {
  await ok("DELETE", "/api/sounds/gong");
  assert.ok(!(await state()).sounds.some((s) => s.id === "gong"));
  await ok("PATCH", "/api/settings", { showBuiltin: false });
  assert.ok(!(await state()).sounds.some((s) => s.builtin));
  await command({ type: "scene", id: "tavern" });
  assert.equal((await state()).live.musicId, null);
  await ok("PATCH", "/api/settings", { showBuiltin: true });
  assert.ok((await state()).sounds.some((s) => s.id === "gong"));
});

test("the deck layout is checked, and deleting a scene clears its key", async () => {
  const keys = [{ type: "scene", id: "camp", extra: 1 }, { type: "quiet" }, null, null, null, null, null, null];
  await ok("PUT", "/api/deck", { pages: [{ name: "One", keys }] });
  assert.deepEqual((await state()).deck.pages[0].keys[0], { type: "scene", id: "camp" });
  for (const pages of [[], [{ name: "x", keys: [] }], [{ name: "x", keys: Array(8).fill({ type: "format" }) }], [null]]) {
    assert.equal((await call("PUT", "/api/deck", { pages })).status, 400);
  }
  await ok("DELETE", "/api/scenes/camp");
  assert.equal((await state()).deck.pages[0].keys[0], null);
});

test("scenes and favourites can be put in another order", async () => {
  const before = await state();
  await ok("POST", `/api/scenes/${before.scenes[1].id}/move`, { by: -1 });
  await ok("POST", `/api/pins/${before.pins[0]}/move`, { by: 1 });
  const now = await state();
  assert.equal(now.scenes[0].id, before.scenes[1].id);
  assert.equal(now.pins[1], before.pins[0]);
});

test("parts of a file can be requested, which browsers need for looping", async () => {
  const res = await fetch(`${base}/sounds/coins/0`, { headers: { Range: "bytes=10-19" } });
  assert.equal(res.status, 206);
  assert.equal((await res.arrayBuffer()).byteLength, 10);
  assert.equal((await fetch(`${base}/sounds/coins/0`, { headers: { Range: "bytes=99999999-" } })).status, 416);
});

const raw = (options) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: server.address().port, ...options }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.end();
  });

test("other websites can't control the app, and files outside the page folder stay private", async () => {
  assert.equal((await call("POST", "/api/command", { type: "stop" }, {})).status, 403);
  assert.equal(await raw({ path: "/", headers: { Host: "evil.example" } }), 403);
  assert.equal(await raw({ path: "/%2e%2e/package.json" }), 404);
  assert.equal(await raw({ path: "/..%2f..%2fpublic-other/x.js" }), 404);
  assert.equal(await raw({ path: "/%zz" }), 400);
});

test("the library survives a restart, and a damaged one is not overwritten", async () => {
  await store.flush();
  const again = await Store.open(dir, starter);
  const plain = ({ sounds, scenes, pins, deck, mix }) => JSON.stringify({ sounds, scenes, pins, deck, mix });
  await store.check();
  assert.equal(plain(again.state()), plain(store.state()));
  await again.close();

  const broken = await mkdtemp(path.join(os.tmpdir(), "audio-suite-"));
  await writeFile(path.join(broken, "library.json"), "{oops");
  await assert.rejects(Store.open(broken, starter), /Can't read/);
  assert.equal(await readFile(path.join(broken, "library.json"), "utf8"), "{oops");
  await rm(broken, { recursive: true });
});

test("sounds and scenes from version 0.1 are copied over", async () => {
  const old = await mkdtemp(path.join(os.tmpdir(), "audio-suite-"));
  const fresh = await mkdtemp(path.join(os.tmpdir(), "audio-suite-"));
  await mkdir(path.join(old, "sounds"));
  await cp(path.join(starter, "effects/coins.mp3"), path.join(old, "sounds/1234.mp3"));
  await writeFile(path.join(old, "library.json"), JSON.stringify({
    sounds: [{ id: "1234", name: "Swamp", kind: "ambience", file: "1234.mp3" }, { id: "rain", name: "Rain", kind: "ambience", file: "rain.mp3", placeholder: true }],
    scenes: [{ id: "tavern", name: "Tavern", musicId: "tavern-tune", ambience: {}, mix: { music: 1, ambience: 1 } },
      { id: "mine", name: "Mine", musicId: "tavern-tune", ambience: { 1234: 0.5, rain: 0.3 }, mix: { music: 0.4, ambience: 0.6 } }],
  }));
  const next = await Store.open(fresh, starter, old);
  const s = next.state();
  const swamp = s.sounds.find((x) => x.name === "Swamp");
  const mine = s.scenes.at(-1);
  assert.deepEqual(mine.ambience, { [swamp.id]: 0.5, rain: 0.3 });
  assert.equal(mine.musicId, "tavern-tune");
  assert.equal(s.scenes.filter((x) => x.name === "Tavern").length, 1);
  assert.ok((await readdir(path.join(old, "sounds"))).includes("1234.mp3"));
  await next.close();
  await rm(old, { recursive: true });
  await rm(fresh, { recursive: true });
});
