// Go builds the fixture in internal/report/pack_test.go. The browser decodes only the requested file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { decodeIndex, inflateRecord, reportBinary } from "../../internal/report/page.js";
import { createFileLoader } from "../ribbon-reader.js";
import { reportGIF } from "../../internal/report/gif.js";
import { reportImages } from "../../internal/report/images.js";
import { mount } from "../viewer.js";
import { fakeDom } from "./fake-dom.js";

const { Index, Records } = JSON.parse(readFileSync(new URL("./packed.json", import.meta.url), "utf8"));
const { files, scope } = decodeIndex(Index);
// internal/report/pack_test.go builds this fixture: two PNG versions, a GIF, a deleted PNG and a summary.
const packed = JSON.parse(readFileSync(new URL("./images.json", import.meta.url), "utf8"));
const imageFiles = decodeIndex(packed.Index).files;
const full = { oldName: "café.txt", newName: "café.txt", original: "a\r\nold", edits: [[1, 1, "new 世界\n"]] };

function setup(t, overrides = {}) {
  const env = fakeDom();
  const c = env.container();
  const loader = createFileLoader(c, { mount, inflate: inflateRecord, binary: reportBinary, read: (i) => Records[i], ...overrides });
  t.after(() => {
    loader.dispose();
    env.restore();
  });
  return { c, env, loader };
}

test("the Go fixture has a small index and two independent gzip records", async () => {
  assert.deepEqual(scope, {
    title: "Commit bbbbbbb", subject: "review </script>", left: "a".repeat(40), right: "b".repeat(40),
  });
  assert.deepEqual(files.map((f) => [f.ordinal, f.kind, f.changes, f.counts]), [
    [0, "full", 1, { additions: 1, removals: 1 }], [1, "summary", 0, null], [2, "excerpt", 1, { additions: 1, removals: 1 }],
  ]);
  assert.deepEqual(await inflateRecord(Records[0]), full);
  assert.deepEqual(await inflateRecord(Records[2]), {
    oldName: "long.txt", newName: "long.txt", reason: "old side has 10,001 lines (limit 10,000)",
    excerpts: [{ oldStart: 700, newStart: 700, oldCount: 1, newCount: 1, original: "was\n", edits: [[0, 1, "now\n"]] }],
  });
  assert.equal(Records[1], undefined);
  for (const bad of [null, "??", btoa("{}"), btoa("null")]) assert.throws(() => decodeIndex(bad), /index/i);
});

test("the index requires summary reasons and consistent counts", () => {
  for (const change of [
    { reason: undefined }, { reason: null }, { reason: 7 }, { reason: "" }, { reason: "  " },
    { changes: 1 }, { kind: "full", changes: -1 }, { kind: "full" }, { kind: "excerpt" },
    { counts: { additions: -1, removals: 1 } }, { counts: { additions: 1, removals: -1 } },
  ]) {
    const file = { ...files[1], ordinal: 0, ...change };
    const encoded = btoa(JSON.stringify({ scope, files: [file] }));
    assert.throws(() => decodeIndex(encoded), /index/i, JSON.stringify(change));
  }
});

test("only selected records inflate across 100 files and switching disposes the viewer", async (t) => {
  const hundred = Array.from({ length: 100 }, (_, ordinal) => ({ ...files[ordinal % 3], ordinal }));
  const read = [];
  let inflated = 0;
  const { c, loader, env } = setup(t, {
    read: (i) => { read.push(i); return Records[i % 3]; },
    inflate: (encoded, signal) => { inflated++; return inflateRecord(encoded, signal); },
  });
  assert.equal(inflated, 0);
  const old = await loader.loadFile(hundred[99], { controls: false });
  assert.equal(old.rangeText("new", 1, 2), "a\r\nnew 世界\n");
  assert.equal(c.byClass("gr-button").length, 0);
  assert.equal(inflated, 1);
  assert.equal(await loader.loadFile(hundred[1]), null);
  assert.equal(c.textContent, "binary content");
  assert.equal(old.changes, 0);
  assert.equal(env.live().length, 0);
  assert.equal(inflated, 1);
  const excerpt = await loader.loadFile(hundred[62]);
  assert.equal(excerpt.rangeText("new", 700, 700), "now\n");
  assert.equal(inflated, 2);
  assert.deepEqual(read, [99, 62]);
  assert.equal(c.byClass("gr-viewer").length, 1);
  loader.dispose();
  assert.equal(c.children.length, 0);
  assert.equal(excerpt.changes, 0);
});

test("a stale success or error cannot replace a newer file, a summary or a disposed page", async (t) => {
  const pending = [];
  const { c, loader } = setup(t, {
    inflate: (_, signal) => new Promise((resolve, reject) => pending.push({ resolve, reject, signal })),
  });
  const a = loader.loadFile(files[0]);
  const b = loader.loadFile(files[2]);
  assert.ok(pending[0].signal.aborted);
  pending[1].resolve(await inflateRecord(Records[2]));
  const current = await b;
  pending[0].resolve(full);
  assert.equal(await a, null);
  assert.equal(current.rangeText("new", 700, 700), "now\n");
  assert.equal(c.byClass("gr-viewer").length, 1);
  const failed = loader.loadFile(files[0]);
  assert.equal(current.changes, 0);
  await loader.loadFile(files[1]);
  pending[2].reject(new Error("old error"));
  assert.equal(await failed, null);
  assert.equal(c.textContent, "binary content");
  const last = loader.loadFile(files[0]);
  loader.dispose();
  pending[3].resolve(full);
  assert.equal(await last, null);
  assert.equal(c.children.length, 0);
});

test("corrupt records report the error locally and leave the next file usable", async (t) => {
  const encoded = (data) => gzipSync(data).toString("base64");
  let bad;
  const { c, loader, env } = setup(t, { read: (i) => i === 0 ? bad : Records[i] });
  for (bad of [
    null, "?", btoa("not gzip"), Records[0].slice(0, -4), Records[2],
    encoded("not JSON"), encoded(Buffer.from([0xff])), encoded("{}"),
    encoded(JSON.stringify({ ...full, edits: [[100, 1, ""]] })),
    encoded(JSON.stringify({ ...full, edits: [] })),
    encoded(JSON.stringify({ ...full, newName: "wrong path" })),
  ]) {
    assert.equal(await loader.loadFile(files[0]), null);
    assert.match(c.textContent, /damaged|corrupt/i);
    assert.equal(env.live().length, 0);
    const good = await loader.loadFile(files[2]);
    assert.equal(good.changes, 1);
    assert.doesNotMatch(c.textContent, /damaged|corrupt/i);
  }
});

test("asynchronous sections settle out of order and can retry a damaged record locally", async (t) => {
  const pending = [];
  const fetchRecord = (info, signal) => new Promise((resolve) => pending.push({ info, signal, resolve }));
  const { c, env, loader: left } = setup(t, { fetchRecord });
  const rightNode = env.container();
  const right = createFileLoader(rightNode, { mount, inflate: inflateRecord, fetchRecord });
  t.after(right.dispose);
  const a = left.loadFile(files[0]);
  const b = right.loadFile(files[2]);
  pending[1].resolve({ info: files[2], encoded: Records[2] });
  assert.ok(await b);
  pending[0].resolve({ info: files[0], encoded: "damaged" });
  assert.equal(await a, null);
  assert.match(c.textContent, /damaged/);
  assert.match(rightNode.textContent, /now/);
  const retry = left.loadFile(files[0]);
  right.dispose();
  assert.equal(pending[2].signal.aborted, false);
  pending[2].resolve({ info: files[0], encoded: Records[0] });
  assert.ok(await retry);
  assert.match(c.textContent, /new 世界/);
  assert.equal(rightNode.children.length, 0);
});

test("releasing an asynchronous image section disposes its late preview without affecting a neighbor", async (t) => {
  const prepared = Promise.withResolvers();
  const mounting = Promise.withResolvers();
  let previewDisposed = 0;
  const { c, env, loader } = setup(t, {
    fetchRecord: async (info) => ({ info, encoded: packed.Records[info.ordinal] }),
    images: {
      inflate: async () => ({}),
      mount: (_, __, signal) => { mounting.resolve(signal); return prepared.promise; },
    },
  });
  const neighborNode = env.container();
  const neighbor = createFileLoader(neighborNode, { mount, inflate: inflateRecord, read: (i) => Records[i] });
  t.after(neighbor.dispose);
  const image = loader.loadFile(imageFiles[0]);
  const signal = await mounting.promise;
  assert.ok(await neighbor.loadFile(files[0]));
  loader.dispose();
  assert.equal(signal.aborted, true);
  prepared.resolve({ changes: 1, attach: () => assert.fail("disposed preview attached"), dispose: () => previewDisposed++ });
  assert.equal(await image, null);
  assert.equal(previewDisposed, 1);
  assert.equal(c.children.length, 0);
  assert.match(neighborNode.textContent, /new 世界/);
});

const MiB = 1 << 20;
const b64 = (bytes) => Buffer.from(bytes).toString("base64");
const gz = (data) => gzipSync(data).toString("base64");
const until = async (done) => {
  for (let i = 0; i < 400 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(done(), "timed out");
};
const fixture = await reportImages.inflate(packed.Records[0], imageFiles[0]);
const oldPNG = Buffer.from(fixture.old);
const newPNG = Buffer.from(fixture.new);

// An image entry with its gzip record, built like the Go packer. A patch changes the record only.
function imageEntry(ordinal, name, old, added, patch = {}) {
  const side = (bytes) => bytes ? { size: bytes.length, format: "png", width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) } : null;
  const info = {
    ordinal, kind: "image", status: old ? (added ? "M" : "D") : "A", oldName: name, newName: name,
    oldMode: old ? "100644" : "000000", newMode: added ? "100644" : "000000",
    counts: null, changes: 1, binary: { old: side(old), new: side(added) },
  };
  const record = { ordinal, oldName: name, newName: name, ...(old && { old: b64(old) }), ...(added && { new: b64(added) }), ...patch };
  return { info, encoded: gz(JSON.stringify(record)) };
}

// A stub for the mount that step 5 supplies. The handle is prepared first and attached by the loader.
function stubImages(log = []) {
  return {
    inflate: reportImages.inflate,
    mount: async (record, info) => {
      const handle = {
        changes: 1, record, disposed: false,
        attach(container) {
          const p = container.ownerDocument.createElement("p");
          p.append("preview " + info.newName);
          container.replaceChildren(p);
        },
        dispose() { handle.disposed = true; log.push(info.ordinal); },
      };
      return handle;
    },
  };
}

test("the Go image fixture has image entries and one record for each image", async () => {
  assert.deepEqual(imageFiles.map((f) => [f.ordinal, f.kind, f.changes, f.counts]), [
    [0, "image", 1, null], [1, "image", 1, null], [2, "image", 1, null], [3, "summary", 0, null],
  ]);
  assert.deepEqual(imageFiles[1].binary, { old: null, new: { size: 43, format: "gif", width: 1, height: 1, frames: 1 } });
  assert.deepEqual(imageFiles[3].binary, { old: { size: 0 }, new: { size: 7 } });
  assert.equal(packed.Records[3], undefined);
  assert.deepEqual([fixture.oldName, fixture.newName, oldPNG.length, newPNG.length], ["pic.png", "pic.png", 86, 94]);
  const added = await reportImages.inflate(packed.Records[1], imageFiles[1]);
  assert.equal(added.old, null);
  assert.equal(Buffer.from(added.new).toString("latin1", 0, 6), "GIF89a");
  const deleted = await reportImages.inflate(packed.Records[2], imageFiles[2]);
  assert.deepEqual([deleted.new, deleted.old.length], [null, 86]);
});

test("the index validates image and binary metadata", () => {
  const side = { size: 10, format: "png", width: 2, height: 2 };
  const decode = (file) => decodeIndex(btoa(JSON.stringify({ scope, files: [{ ...file, ordinal: 0 }] })));
  decode(imageFiles[0]);
  decode(imageFiles[3]);
  decode({ ...imageFiles[3], binary: { old: null, new: { size: 0 } }, status: "A", oldMode: "000000" });
  // An addition, so that a change to a side is the only thing wrong with an entry.
  const added = (patch) => ({ status: "A", oldMode: "000000", binary: { old: null, new: { ...side, ...patch } } });
  decode({ ...imageFiles[0], ...added({}) });
  decode({ ...imageFiles[0], ...added({ size: 5 * MiB }) });
  for (const change of [
    { changes: 0 }, { changes: 2 }, { counts: { additions: 1, removals: 0 } }, { binary: undefined },
    { binary: null }, { binary: { old: null, new: null } }, { binary: { new: side } }, { binary: { old: side } },
    added({ size: undefined }), added({ size: -1 }), added({ size: 0 }), added({ size: 2 ** 53 }), added({ size: "1" }),
    added({ size: 5 * MiB + 1 }),
    added({ format: "bmp" }), added({ format: undefined }), added({ width: 0 }), added({ width: 1.5 }), added({ height: -1 }),
    added({ width: 4000, height: 4001 }), added({ width: 2 ** 40, height: 2 ** 40 }), added({ frames: 1 }),
    added({ format: "gif" }), added({ format: "gif", frames: 0 }), added({ format: "gif", frames: 1.5 }),
    { binary: { old: [], new: side } },
    // The status and the modes must agree with the sides, as the Go packer requires.
    { status: "A" }, { status: "D" }, { status: "T" }, { status: "constructor" }, { oldMode: "120000" }, { newMode: "100755x" },
    { newMode: "000000" }, { ...added({}), oldMode: "100644" }, { ...added({}), newMode: "000000" }, { ...added({}), status: "M" },
    { ...added({}), newMode: "160000" },
  ]) {
    assert.throws(() => decode({ ...imageFiles[0], ...change }), /index/i, JSON.stringify(change));
  }
  // Binary summaries need no line counts and at least one side, but may know less about a side.
  for (const change of [
    { counts: { additions: 0, removals: 0 } }, { binary: { old: null, new: null } }, { status: "A" }, { newMode: "120000" },
    { binary: { old: null, new: { format: "png" } } }, { binary: { old: null, new: { size: 1, width: 2 } } },
  ]) {
    assert.throws(() => decode({ ...imageFiles[3], ...change }), /index/i, JSON.stringify(change));
  }
  assert.throws(() => decode({ ...files[0], binary: { old: null, new: { size: 1 } } }), /index/i);
});

test("GIF frame tables preserve ordinary image loading and file navigation", async (t) => {
  const gif = JSON.parse(readFileSync(new URL("./gif.json", import.meta.url), "utf8"));
  const [info] = decodeIndex(gif.Index).files;
  assert.deepEqual([info.binary.old.frames, info.binary.new.frames], [2, 3]);
  const { c, loader } = setup(t, { images: stubImages(), read: () => gif.Records[0] });
  const pair = await loader.loadFile(info);
  assert.equal(c.textContent, "preview anim.gif");
  assert.deepEqual([pair.record.old.length, pair.record.new.length], [info.binary.old.size, info.binary.new.size]);
  await loader.loadFile(imageFiles[3]);
  assert.ok(pair.disposed);
  assert.match(c.textContent, /binary content/);
  const images = { ...stubImages(), gif: reportGIF };
  const withTables = createFileLoader(c, { images, read: () => gif.Records[0] });
  const animated = await withTables.loadFile(info);
  assert.deepEqual(animated.record.newGIF.frames.map((f) => f.delay), [15, 10, 20]);
  withTables.dispose();
});

test("only the selected image record is read and no text viewer mounts for it", async (t) => {
  const reads = [];
  const disposed = [];
  const { c, loader } = setup(t, {
    mount: () => assert.fail("a text mount ran"),
    read: (i) => { reads.push(i); return packed.Records[i]; },
    images: stubImages(disposed),
  });
  const pair = await loader.loadFile(imageFiles[0]);
  assert.deepEqual([pair.changes, c.textContent, pair.record.old.length, pair.record.new.length], [1, "preview pic.png", 86, 94]);
  assert.equal(await loader.loadFile(imageFiles[3]), null);
  assert.deepEqual([pair.disposed, c.textContent, reads], [true, "binary contentOld: 0 bytesNew: 7 bytes", [0]]);
  assert.equal((await loader.loadFile(imageFiles[2])).record.new, null);
  assert.equal((await loader.loadFile(imageFiles[1])).record.old, null);
  assert.deepEqual([reads, disposed], [[0, 2, 1], [0, 2]]);
});

test("a hundred mixed files inflate only the selected record", async (t) => {
  const entries = Array.from({ length: 100 }, (_, i) => i % 2 ? imageEntry(i, `p${i}.png`, oldPNG, i % 3 ? newPNG : null) : null);
  const hundred = entries.map((entry, i) => entry?.info ?? { ...files[0], ordinal: i });
  const read = [];
  let text = 0;
  let images = 0;
  const { c, loader } = setup(t, {
    read: (i) => { read.push(i); return entries[i]?.encoded ?? Records[0]; },
    inflate: (encoded, signal) => { text++; return inflateRecord(encoded, signal); },
    images: { ...stubImages(), inflate: (...args) => { images++; return reportImages.inflate(...args); } },
  });
  assert.equal((await loader.loadFile(hundred[99])).changes, 1);
  assert.equal((await loader.loadFile(hundred[98])).changes, 1);
  assert.deepEqual([read, text, images, c.byClass("gr-viewer").length], [[99, 98], 1, 1, 1]);
});

test("image records stay within the encoded and expanded limits", async () => {
  // Two maximum bodies that do not compress behind a valid PNG header, and names whose every character needs a six-byte escape.
  const body = () => Buffer.concat([oldPNG.subarray(0, 33), randomBytes(5 * MiB - 33)]);
  const name = "\u0001".repeat(65536);
  const [old, added] = [body(), body()];
  const { info, encoded } = imageEntry(0, name, old, added);
  const json = JSON.stringify({ ordinal: 0, oldName: name, newName: name, old: b64(old), new: b64(added) });
  assert.ok(json.length < 16 * MiB && encoded.length < 24 * MiB, `${json.length} bytes expanded, ${encoded.length} encoded`);
  const record = await reportImages.inflate(encoded, info);
  assert.deepEqual([record.old.length, record.new.length, record.oldName.length], [5 * MiB, 5 * MiB, 65536]);
  // The caps apply before the large allocations.
  await assert.rejects(reportImages.inflate("A".repeat(24 * MiB + 1), info), /limit/i);
  await assert.rejects(reportImages.inflate(gz(Buffer.alloc(16 * MiB + 1, 0x20)), info), /limit/i);
});

test("damaged image records are rejected before presentation", async () => {
  const entry = (...args) => imageEntry(0, "a.png", oldPNG, newPNG, ...args);
  const flipped = Buffer.from(oldPNG);
  flipped[0] = 0;
  const cases = [
    entry({ ordinal: 5 }), entry({ oldName: "b.png" }), entry({ newName: "b.png" }),
    entry({ old: undefined }), entry({ new: undefined }), entry({ old: 5 }), entry({ old: "!".repeat(b64(oldPNG).length) }),
    entry({ old: b64(oldPNG.subarray(0, 50)) }), entry({ new: b64(Buffer.concat([newPNG, Buffer.from("x")])) }), entry({ old: b64(flipped) }),
    imageEntry(0, "a.png", null, newPNG, { old: b64(oldPNG) }),
    { ...entry(), info: { ...entry().info, binary: { old: { ...entry().info.binary.old, format: "gif", frames: 1 }, new: entry().info.binary.new } } },
    // The header must agree with the index: the new PNG is 3 x 2.
    ...[{ width: 2000 }, { height: 3 }, { width: 2, height: 2 }].map((patch) => {
      const { info, encoded } = entry();
      return { info: { ...info, binary: { ...info.binary, new: { ...info.binary.new, ...patch } } }, encoded };
    }),
    ...["null", "7", "[]", "{}", "not JSON"].map((text) => ({ ...entry(), encoded: gz(text) })),
    { ...entry(), encoded: gz(Buffer.from([0xff])) },
    ...[null, "", "?", btoa("not gzip"), entry().encoded.slice(0, -8)].map((encoded) => ({ ...entry(), encoded })),
  ];
  for (const [i, { info, encoded }] of cases.entries()) {
    await assert.rejects(reportImages.inflate(encoded, info), undefined, `case ${i}`);
  }
});

test("image headers are read for each format and must match the index", async () => {
  const be = (n) => [n >> 8, n & 255];
  const le = (n) => [n & 255, n >> 8];
  const le24 = (n) => [n & 255, (n >> 8) & 255, n >> 16];
  const riff = (id, payload) => [..."RIFF", 0, 0, 0, 0, ..."WEBP", ...id, payload.length, 0, 0, 0, ...payload].map((c) => typeof c === "string" ? c.charCodeAt(0) : c);
  const jpeg = (w, h, before = [0xff, 0xe0, 0, 16, ...Array(14).fill(0)]) => [0xff, 0xd8, ...before, 0xff, 0xc0, 0, 17, 8, ...be(h), ...be(w), 3, ...Array(9).fill(0)];
  const lossless = (w, h) => [0x2f, ...[(w - 1) | ((h - 1) << 14)].flatMap((n) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, n >>> 24])];
  const formats = {
    jpeg: jpeg(5, 4),
    "jpeg after fill bytes": jpeg(5, 4, [0xff, 0xff, 0xff, 0xe0, 0, 4, 0, 0]),
    gif: [..."GIF89a", ...le(5), ...le(4), 0, 0, 0],
    "webp lossy": riff([..."VP8 "], [0x10, 0, 0, 0x9d, 1, 0x2a, ...le(5), ...le(4)]),
    "webp lossless": riff([..."VP8L"], lossless(5, 4)),
    "webp extended": riff([..."VP8X"], [0, 0, 0, 0, ...le24(4), ...le24(3)]),
  };
  // The record carries the bytes under test, and the index describes them.
  const rawEntry = (bytes, format, width, height) => {
    const { info, encoded } = imageEntry(0, "x", null, oldPNG, { new: b64(bytes) });
    info.binary.new = { size: bytes.length, format, width, height, ...(format === "gif" && { frames: 1 }) };
    return { info, encoded };
  };
  for (const [name, list] of Object.entries(formats)) {
    const bytes = Buffer.from(list.map((c) => typeof c === "string" ? c.charCodeAt(0) : c));
    const format = name.split(" ")[0];
    const entry = (w, h) => rawEntry(bytes, format, w, h);
    const ok = entry(5, 4);
    assert.equal((await reportImages.inflate(ok.encoded, ok.info)).new.length, bytes.length, name);
    for (const [w, h] of [[4, 4], [5, 5], [4, 5]]) {
      const bad = entry(w, h);
      await assert.rejects(reportImages.inflate(bad.encoded, bad.info), /invalid image/i, `${name} ${w} x ${h}`);
    }
  }
  // Headers that are cut short, out of place or of another kind never match.
  const png = Buffer.from(oldPNG);
  const scrambled = [
    ["png without IHDR", Buffer.from(png).fill(0x58, 12, 16)],
    ["jpeg without a frame header", Buffer.from(jpeg(5, 4).slice(0, 20))],
    ["jpeg that ends in a segment", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff])],
    ["gif cut short", Buffer.from("GIF89a\x05")],
    ["webp cut short", Buffer.from(riff([..."VP8 "], [0x10, 0, 0]))],
    ["webp lossy without a start code", Buffer.from(riff([..."VP8 "], [0x10, 0, 0, 1, 2, 3, ...le(5), ...le(4)]))],
    ["webp lossless signature", Buffer.from(riff([..."VP8L"], [0x2e, 0, 0, 0, 0]))],
    ["webp unknown first chunk", Buffer.from(riff([..."EXIF"], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))],
  ];
  for (const [name, bytes] of scrambled) {
    const e = rawEntry(bytes, name.split(" ")[0], 5, 4);
    await assert.rejects(reportImages.inflate(e.encoded, e.info), /invalid image/i, name);
  }
});

test("a damaged image shows an alert and the known formats and sizes", async (t) => {
  const bad = imageEntry(0, "a.png", oldPNG, newPNG, { ordinal: 9 });
  const { c, loader } = setup(t, { read: (i) => i === 0 ? bad.encoded : packed.Records[i], images: stubImages() });
  assert.equal(await loader.loadFile(bad.info), null);
  assert.match(c.textContent, /damaged/);
  assert.deepEqual(c.children.map((p) => p.getAttribute("role")), ["alert", "status", "status"]);
  assert.deepEqual(c.children.slice(1).map((p) => p.textContent), ["Old: PNG, 2 × 2 px, 86 bytes", "New: PNG, 3 × 2 px, 94 bytes"]);
  const gone = { ...imageFiles[1], binary: { old: null, new: { size: 1, format: "gif", width: 1, height: 1, frames: 1 } } };
  assert.equal(await loader.loadFile(gone), null);
  assert.deepEqual(c.children.slice(1).map((p) => p.textContent), ["New: GIF, 1 × 1 px, 1 byte"]);
  assert.equal(await loader.loadFile({ ...imageFiles[2], binary: { old: { size: 0 }, new: null } }), null);
  assert.deepEqual(c.children.slice(1).map((p) => p.textContent), ["Old: 0 bytes"]);
  const summary = { kind: "summary", reason: "binary content", binary: { old: { size: 2 }, new: { size: 1234567 } } };
  assert.equal(await loader.loadFile(summary), null);
  assert.deepEqual(c.children.map((p) => p.textContent), ["binary content", "Old: 2 bytes", "New: 1,234,567 bytes"]);
  assert.equal((await loader.loadFile(imageFiles[2])).changes, 1);
  assert.doesNotMatch(c.textContent, /damaged/);
  const wrong = { ...stubImages(), mount: async () => ({ changes: 2, attach() {}, dispose() { wrong.disposed = true; } }) };
  const again = setup(t, { read: (i) => packed.Records[i], images: wrong });
  assert.equal(await again.loader.loadFile(imageFiles[0]), null);
  assert.deepEqual([wrong.disposed, /damaged/.test(again.c.textContent), again.env.live().length], [true, true, 0]);
});

test("images without a mount or without gzip show an alert and keep summaries", async (t) => {
  const { c, loader } = setup(t, { read: (i) => packed.Records[i], images: reportImages });
  assert.equal(await loader.loadFile(imageFiles[0]), null);
  assert.match(c.textContent, /damaged/);
  const none = setup(t, { read: (i) => packed.Records[i] });
  assert.equal(await none.loader.loadFile(imageFiles[0]), null);
  assert.match(none.c.textContent, /damaged/);
  const gzip = setup(t, { read: (i) => packed.Records[i], images: stubImages() });
  const saved = Object.getOwnPropertyDescriptor(globalThis, "DecompressionStream");
  Object.defineProperty(globalThis, "DecompressionStream", { value: undefined, configurable: true });
  try {
    assert.equal(await gzip.loader.loadFile(imageFiles[0]), null);
    assert.match(gzip.c.textContent, /browser.*gzip/i);
    assert.equal(await gzip.loader.loadFile(imageFiles[3]), null);
    assert.equal(gzip.c.textContent, "binary contentOld: 0 bytesNew: 7 bytes");
  } finally {
    Object.defineProperty(globalThis, "DecompressionStream", saved);
  }
});

test("a late image mount cannot replace a newer file, a summary or a disposed page", async (t) => {
  const mounts = [];
  const handle = () => ({ changes: 1, attached: false, disposed: false, attach() { this.attached = true; }, dispose() { this.disposed = true; } });
  const images = {
    inflate: reportImages.inflate,
    mount: (record, info, signal) => new Promise((resolve, reject) => mounts.push({ resolve, reject, signal })),
  };
  const { c, loader } = setup(t, { read: (i) => i === 100 ? Records[0] : packed.Records[i], images });
  const a = loader.loadFile(imageFiles[0]);
  await until(() => mounts.length === 1);
  const b = loader.loadFile({ ...files[0], ordinal: 100 });
  assert.ok(mounts[0].signal.aborted);
  const current = await b;
  const late = handle();
  mounts[0].resolve(late);
  assert.equal(await a, null);
  assert.deepEqual([late.attached, late.disposed, c.byClass("gr-viewer").length, current.changes], [false, true, 1, 1]);

  const failed = loader.loadFile(imageFiles[1]);
  await until(() => mounts.length === 2);
  assert.equal(await loader.loadFile(imageFiles[3]), null);
  mounts[1].reject(new Error("old error"));
  assert.equal(await failed, null);
  assert.equal(c.textContent, "binary contentOld: 0 bytesNew: 7 bytes");

  const last = loader.loadFile(imageFiles[2]);
  await until(() => mounts.length === 3);
  loader.dispose();
  const orphan = handle();
  mounts[2].resolve(orphan);
  assert.equal(await last, null);
  assert.deepEqual([orphan.attached, orphan.disposed, c.children.length], [false, true, 0]);
});

test("a browser without gzip can still display summaries", async (t) => {
  const { c, loader } = setup(t);
  const saved = Object.getOwnPropertyDescriptor(globalThis, "DecompressionStream");
  Object.defineProperty(globalThis, "DecompressionStream", { value: undefined, configurable: true });
  try {
    assert.equal(await loader.loadFile(files[0]), null);
    assert.match(c.textContent, /browser.*gzip/i);
    assert.equal(await loader.loadFile({ ...files[1], reason: "<script>binary</script>" }), null);
    assert.equal(c.byTag("script").length, 0);
    assert.equal(c.textContent, "<script>binary</script>");
  } finally {
    Object.defineProperty(globalThis, "DecompressionStream", saved);
  }
});
