import { createWriteStream } from "node:fs";
import { open } from "node:fs/promises";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflateRaw } from "node:zlib";
/** The file is not a ZIP this reader understands. The message is shown to the person. */
export class ZipError extends Error {
}
const END = 0x06054b50;
const ENTRY = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX_ENTRIES = 20_000;
async function readAt(file, position, length) {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, position);
    if (bytesRead < length)
        throw new ZipError("This ZIP file is incomplete. Try downloading it again.");
    return buffer;
}
/** Reads the table of contents, which sits at the end of a ZIP file. */
export async function listZip(file) {
    const { size } = await file.stat();
    const tailLength = Math.min(size, 65_557);
    const tail = await readAt(file, size - tailLength, tailLength);
    let end = tail.length - 22;
    while (end >= 0 && tail.readUInt32LE(end) !== END)
        end--;
    if (end < 0)
        throw new ZipError("This doesn't look like a ZIP file.");
    const count = tail.readUInt16LE(end + 10);
    const length = tail.readUInt32LE(end + 12);
    const start = tail.readUInt32LE(end + 16);
    if (count === 0xffff || start === 0xffffffff) {
        throw new ZipError("This ZIP file is too large to open here. Unpack it into the sounds folder instead.");
    }
    if (count > MAX_ENTRIES || start + length > size)
        throw new ZipError("This ZIP file is damaged.");
    const table = await readAt(file, start, length);
    const entries = [];
    let at = 0;
    for (let i = 0; i < count; i++) {
        if (at + 46 > table.length || table.readUInt32LE(at) !== ENTRY)
            throw new ZipError("This ZIP file is damaged.");
        const nameLength = table.readUInt16LE(at + 28);
        const encrypted = (table.readUInt16LE(at + 8) & 1) !== 0;
        if (encrypted)
            throw new ZipError("This ZIP file has a password. Unpack it into the sounds folder instead.");
        entries.push({
            name: table.toString("utf8", at + 46, at + 46 + nameLength),
            method: table.readUInt16LE(at + 10),
            packedSize: table.readUInt32LE(at + 20),
            size: table.readUInt32LE(at + 24),
            offset: table.readUInt32LE(at + 42),
        });
        at += 46 + nameLength + table.readUInt16LE(at + 30) + table.readUInt16LE(at + 32);
    }
    return entries;
}
export async function extractEntry(zipPath, entry, target) {
    if (entry.method !== 0 && entry.method !== 8)
        throw new ZipError(`${entry.name} is packed in a way this app can't read.`);
    const file = await open(zipPath);
    try {
        const header = await readAt(file, entry.offset, 30);
        if (header.readUInt32LE(0) !== LOCAL)
            throw new ZipError("This ZIP file is damaged.");
        const start = entry.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
        const source = file.createReadStream({ start, end: start + entry.packedSize - 1, autoClose: false });
        // The size in the table can lie, so stop as soon as more than that comes out.
        let written = 0;
        const check = new Transform({
            transform(chunk, _encoding, done) {
                written += chunk.length;
                done(written > entry.size ? new ZipError("This ZIP file is damaged.") : null, chunk);
            },
        });
        const output = createWriteStream(target, { flags: "wx" });
        if (entry.method === 8)
            await pipeline(source, createInflateRaw(), check, output);
        else
            await pipeline(source, check, output);
        if (written !== entry.size)
            throw new ZipError("This ZIP file is damaged.");
    }
    finally {
        await file.close();
    }
}
