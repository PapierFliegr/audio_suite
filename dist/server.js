import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { rm, stat } from "node:fs/promises";
import http from "node:http";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { AUDIO_TYPES, extensionOf } from "./files.js";
import { UserError } from "./store.js";
const PAGE_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
};
const MAX_UPLOAD = 2 * 1024 ** 3;
const MAX_JSON = 64 * 1024;
/**
 * Other websites open in the DM's browser must not be able to reach the app.
 * Names we don't know are refused (DNS rebinding), and changes need a header
 * that a browser won't send across sites without asking us first.
 */
function isKnownHost(host) {
    if (!host)
        return false;
    const name = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
    const own = os.hostname().toLowerCase();
    return isIP(name) !== 0 || name === "localhost" || name === own || name === `${own}.local`;
}
async function readJson(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_JSON)
            throw new UserError("That request is too large.", 413);
        chunks.push(chunk);
    }
    try {
        const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (value && typeof value === "object" && !Array.isArray(value))
            return value;
    }
    catch {
        // Reported below.
    }
    throw new UserError("Expected a JSON object.");
}
async function sendFile(req, res, file, type, cache) {
    let size;
    try {
        const info = await stat(file);
        if (!info.isFile())
            throw new Error("not a file");
        size = info.size;
    }
    catch {
        throw new UserError("Not found.", 404);
    }
    const headers = {
        "Content-Type": type,
        "Cache-Control": cache,
        "Accept-Ranges": "bytes",
        "X-Content-Type-Options": "nosniff",
    };
    let start = 0;
    let end = size - 1;
    let status = 200;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    if (range && (range[1] || range[2])) {
        if (range[1]) {
            start = Number(range[1]);
            if (range[2])
                end = Math.min(end, Number(range[2]));
        }
        else {
            start = Math.max(0, size - Number(range[2]));
        }
        if (start > end || start >= size) {
            res.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
            return;
        }
        status = 206;
        headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    }
    headers["Content-Length"] = size === 0 ? 0 : end - start + 1;
    res.writeHead(status, headers);
    if (req.method === "HEAD" || size === 0) {
        res.end();
        return;
    }
    // The browser drops audio requests all the time when it seeks or stops.
    await pipeline(createReadStream(file, { start, end }), res).catch(() => { });
}
export function createApp(store, publicDir) {
    const clients = new Map();
    const send = (client, event, data) => client.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const broadcast = (event, data) => {
        for (const client of clients.values())
            send(client, event, data);
    };
    const fullState = () => ({
        ...store.state(),
        speakers: [...clients.values()].filter((c) => c.speaker).length,
    });
    store.onChange = () => broadcast("state", fullState());
    store.onEffect = (event) => broadcast("effect", event);
    store.onStop = (fade) => broadcast("stop", { fade });
    const keepAlive = setInterval(() => {
        for (const client of clients.values())
            client.res.write(": still here\n\n");
    }, 20_000);
    keepAlive.unref();
    function openEvents(req, res) {
        res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-store",
            Connection: "keep-alive",
        });
        const client = { id: randomUUID(), res, speaker: false };
        clients.set(client.id, client);
        send(client, "hello", { clientId: client.id });
        send(client, "state", fullState());
        req.on("close", () => {
            clients.delete(client.id);
            if (client.speaker)
                store.onChange();
        });
    }
    /** Takes one sound file or a ZIP with many. The body of the request is the file itself. */
    async function upload(req, url) {
        const fileName = url.searchParams.get("file") ?? "";
        const extension = extensionOf(fileName);
        if (extension !== ".zip" && !(extension in AUDIO_TYPES)) {
            throw new UserError("Use an MP3, OGG, OPUS, WAV, FLAC, M4A or AAC file, or a ZIP with such files.", 415);
        }
        const tempFile = await store.incomingFile();
        let size = 0;
        const limit = new Transform({
            transform(chunk, _encoding, done) {
                size += chunk.length;
                done(size > MAX_UPLOAD ? new UserError("That file is larger than 2 GB. Copy it into the sounds folder instead.", 413) : null, chunk);
            },
        });
        try {
            await pipeline(req, limit, createWriteStream(tempFile, { flags: "wx" }));
            if (size === 0)
                throw new UserError("That file is empty.");
            const kind = url.searchParams.get("kind");
            const folder = url.searchParams.get("folder");
            if (extension === ".zip")
                return await store.addZip({ tempFile, fileName, kind, folder });
            return await store.addSound({ tempFile, fileName, name: url.searchParams.get("name"), kind, folder });
        }
        finally {
            await rm(tempFile, { force: true });
        }
    }
    async function handle(req, res) {
        if (!isKnownHost(req.headers.host))
            throw new UserError("Open the app by its IP address or as localhost.", 403);
        const url = new URL(req.url ?? "/", "http://suite");
        const route = url.pathname;
        const method = req.method ?? "GET";
        if (method === "GET" || method === "HEAD") {
            if (route === "/api/events")
                return openEvents(req, res);
            if (route === "/api/state")
                return json(res, 200, fullState());
            const sound = /^\/sounds\/([\w-]+)\/(\d+)$/.exec(route);
            if (sound) {
                const file = store.filePath(sound[1], Number(sound[2]));
                const type = AUDIO_TYPES[extensionOf(file)] ?? "application/octet-stream";
                return sendFile(req, res, file, type, "private, max-age=86400");
            }
            const page = path.normalize(route === "/" ? "/index.html" : decodeURIComponent(route));
            const file = path.join(publicDir, page);
            const type = PAGE_TYPES[path.extname(file)];
            if (!file.startsWith(publicDir + path.sep) || !type)
                throw new UserError("Not found.", 404);
            return sendFile(req, res, file, type, "no-cache");
        }
        if (req.headers["x-audio-suite"] !== "1")
            throw new UserError("Missing the X-Audio-Suite: 1 header.", 403);
        if (route === "/api/command" && method === "POST") {
            await store.run((await readJson(req)));
            return json(res, 200, { ok: true });
        }
        if (route === "/api/speaker" && method === "POST") {
            const body = await readJson(req);
            const client = clients.get(String(body.clientId));
            if (!client)
                throw new UserError("The connection was lost. Reload the page.", 409);
            client.speaker = body.on === true;
            store.onChange();
            return json(res, 200, { ok: true });
        }
        if (route === "/api/sounds" && method === "POST")
            return json(res, 201, await upload(req, url));
        if (route === "/api/scenes" && method === "POST") {
            await store.addScene(await readJson(req));
            return json(res, 201, { ok: true });
        }
        if (route === "/api/deck" && method === "PUT") {
            await store.setDeck(await readJson(req));
            return json(res, 200, { ok: true });
        }
        if (route === "/api/settings" && method === "PATCH") {
            await store.updateSettings(await readJson(req));
            return json(res, 200, { ok: true });
        }
        const move = /^\/api\/(scenes|pins)\/([\w-]+)\/move$/.exec(route);
        if (move && method === "POST") {
            await store.move(move[1], move[2], Number((await readJson(req)).by) || 0);
            return json(res, 200, { ok: true });
        }
        const level = /^\/api\/sounds\/([\w-]+)\/level$/.exec(route);
        if (level && method === "PUT") {
            await store.setLevel(level[1], await readJson(req));
            return json(res, 200, { ok: true });
        }
        const item = /^\/api\/(sounds|scenes)\/([\w-]+)$/.exec(route);
        if (item && method === "PATCH") {
            const body = await readJson(req);
            if (item[1] === "sounds")
                await store.updateSound(item[2], body);
            else
                await store.updateScene(item[2], body);
            return json(res, 200, { ok: true });
        }
        if (item && method === "DELETE") {
            if (item[1] === "sounds")
                await store.removeSound(item[2]);
            else
                await store.removeScene(item[2]);
            return json(res, 200, { ok: true });
        }
        throw new UserError("Not found.", 404);
    }
    const server = http.createServer((req, res) => {
        handle(req, res).catch((error) => {
            const known = error instanceof UserError;
            if (!known && !(error instanceof URIError))
                console.error(error);
            if (res.headersSent)
                return void res.destroy();
            let message = "Something went wrong in the app. Its terminal window has the details.";
            let status = 500;
            if (known)
                ({ message, status } = error);
            else if (error instanceof URIError)
                [status, message] = [400, "That address isn't valid."];
            json(res, status, { error: message });
        });
    });
    // Large uploads over slow Wi-Fi can take longer than the default five minutes.
    server.requestTimeout = 0;
    server.on("close", () => clearInterval(keepAlive));
    return server;
}
function json(res, status, body) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
}
