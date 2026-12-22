import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { createHub } from "../dist/server.js";
import { Store } from "../dist/store.js";

const root = path.resolve(import.meta.dirname ?? path.dirname(new URL(import.meta.url).pathname), "..");
let dir, store, server, base;

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "dm-hub-"));
  store = await Store.open(dir, path.join(root, "starter"));
  server = createHub(store, path.join(root, "public"));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.closeAllConnections?.();
  server.close();
  await store.flush();
  await rm(dir, { recursive: true });
});

const call = (method, route, body, headers = { "X-DM-Hub": "1" }) =>
  fetch(base + route, { method, headers, body: body === undefined || body instanceof Uint8Array ? body : JSON.stringify(body) });
const command = (body) => call("POST", "/api/command", body);
const state = async () => (await fetch(`${base}/api/state`)).json();

test("a scene sets music, ambience and volumes together", async () => {
  assert.equal((await command({ type: "scene", id: "boss-fight" })).status, 200);
  const s = await state();
  assert.equal(s.live.musicId, "battle-drums");
  assert.deepEqual(s.live.ambience, { rain: 0.6, wind: 0.4 });
  assert.equal(s.mix.music, 0.85);
});

test("playing with a scene does not change the saved scene", async () => {
  await command({ type: "scene", id: "tavern" });
  await command({ type: "ambience", id: "campfire", volume: 0.1 });
  const s = await state();
  assert.equal(s.live.ambience.campfire, 0.1);
  assert.equal(s.live.sceneId, null);
  assert.equal(s.scenes.find((x) => x.id === "tavern").ambience.campfire, 0.6);
});

test("volume accepts steps, as a dial sends them, and stays between 0 and 1", async () => {
  await command({ type: "volume", channel: "master", value: 0.95 });
  await command({ type: "volume", channel: "master", delta: 0.2 });
  assert.equal((await state()).mix.master, 1);
  await command({ type: "volume", channel: "master", delta: -5 });
  assert.equal((await state()).mix.master, 0);
  assert.equal((await command({ type: "volume", channel: "master", value: "loud" })).status, 400);
  assert.equal((await command({ type: "volume", channel: "__proto__", value: 1 })).status, 400);
});

test("a sound can be added, played, put in a scene, renamed and deleted", async () => {
  const bytes = await readFile(path.join(root, "starter", "coins.mp3"));
  const res = await call("POST", "/api/sounds?file=My%20Song.MP3&name=My%20Song&kind=music", bytes);
  assert.equal(res.status, 201);
  const { id } = await res.json();
  const file = await fetch(`${base}/sounds/${id}`);
  assert.equal(file.headers.get("content-type"), "audio/mpeg");
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);

  await command({ type: "stop" });
  assert.equal((await call("POST", "/api/scenes", { name: "Empty" })).status, 400);
  await command({ type: "music", id });
  assert.equal((await call("POST", "/api/scenes", { name: "Mine" })).status, 201);
  await call("PATCH", `/api/sounds/${id}`, { name: "Renamed" });
  assert.equal((await state()).sounds.at(-1).name, "Renamed");

  assert.equal((await call("DELETE", `/api/sounds/${id}`)).status, 200);
  const s = await state();
  assert.equal(s.live.musicId, null);
  assert.equal(s.scenes.at(-1).musicId, null);
  assert.equal((await fetch(`${base}/sounds/${id}`)).status, 404);
  assert.ok(!(await readdir(store.soundsDir)).some((f) => f.startsWith(id)));
});

test("bad uploads are refused and leave nothing behind", async () => {
  const some = new Uint8Array(10);
  assert.equal((await call("POST", "/api/sounds?file=a.exe&name=a&kind=music", some)).status, 415);
  assert.equal((await call("POST", "/api/sounds?file=a.mp3&name=a&kind=other", some)).status, 400);
  assert.equal((await call("POST", "/api/sounds?file=a.mp3&name=a&kind=music", new Uint8Array(0))).status, 400);
  assert.ok(!(await readdir(dir)).some((f) => f.startsWith("upload-")));
});

test("parts of a file can be requested, which browsers need for looping", async () => {
  const res = await fetch(`${base}/sounds/coins`, { headers: { Range: "bytes=10-19" } });
  assert.equal(res.status, 206);
  assert.equal((await res.arrayBuffer()).byteLength, 10);
  assert.equal((await fetch(`${base}/sounds/coins`, { headers: { Range: "bytes=99999999-" } })).status, 416);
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

test("other websites can't control the hub, and files outside the page folder stay private", async () => {
  assert.equal((await call("POST", "/api/command", { type: "stop" }, {})).status, 403);
  assert.equal(await raw({ path: "/", headers: { Host: "evil.example" } }), 403);
  assert.equal(await raw({ path: "/%2e%2e/package.json" }), 404);
  assert.equal(await raw({ path: "/..%2f..%2fpublic-other/x.js" }), 404);
  assert.equal(await raw({ path: "/%zz" }), 400);
});

test("the library survives a restart, and a damaged one is not overwritten", async () => {
  await store.flush();
  const again = await Store.open(dir, path.join(root, "starter"));
  assert.equal(again.state().scenes.length, store.state().scenes.length);

  const broken = await mkdtemp(path.join(os.tmpdir(), "dm-hub-"));
  await writeFile(path.join(broken, "library.json"), "{oops");
  await assert.rejects(Store.open(broken, path.join(root, "starter")), /Can't read/);
  assert.equal(await readFile(path.join(broken, "library.json"), "utf8"), "{oops");
  await rm(broken, { recursive: true });
});
