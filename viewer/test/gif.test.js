import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { reportGIF } from "../../internal/report/gif.js";
import { reportImages } from "../../internal/report/images.js";
import { decodeIndex } from "../../internal/report/page.js";
import { fakeDom } from "./fake-dom.js";

const packed = JSON.parse(readFileSync(new URL("./gif.json", import.meta.url), "utf8"));
const [info] = decodeIndex(packed.Index).files;
const raw = JSON.parse(gunzipSync(Buffer.from(packed.Records[0], "base64")));
const record = await reportImages.inflate(packed.Records[0], info, undefined, reportGIF);

test("the Go GIF table references the exact descriptor, palette and terminated sub-blocks", () => {
  const { oldGIF, newGIF } = record;
  assert.deepEqual([oldGIF.width, oldGIF.height, oldGIF.palette], [3, 2, 6]);
  assert.deepEqual(oldGIF.frames.map((f) => [f.start, f.end, f.delay, f.restart]), [[27, 45, 10, true], [53, 68, 20, false]]);
  assert.deepEqual(newGIF.frames[1], {
    start: 53, end: 74, x: 0, y: 1, width: 2, height: 1, flags: 192, delay: 10, disposal: 3, transparent: 0, restart: false,
  });
  for (const { start, end } of newGIF.frames) {
    assert.deepEqual([record.new[start], record.new[end - 1]], [0x2c, 0]);
  }
});

test("a missing control uses defaults and a comment keeps the following frame's control", () => {
  const { old } = record;
  const bytes = Uint8Array.of(...old.slice(0, 19), ...old.slice(27, 53), 0x21, 0xfe, 1, 0x2c, 0, ...old.slice(53));
  const frames = [[19, 37, 0, 0, 3, 2, 0, 0, 0, -1, 1], [50, 65, 1, 0, 1, 1, 0, 20, 2, 0, 0]];
  const table = reportGIF.validate({ ...raw.oldGIF, frames }, bytes, { ...info.binary.old, size: bytes.length });
  assert.deepEqual(table.frames.map((f) => [f.delay, f.disposal, f.transparent]), [[0, 0, -1], [20, 2, 0]]);
});

test("invalid optional metadata leaves the image bytes available for native playback", async () => {
  const encoded = (data) => gzipSync(JSON.stringify(data)).toString("base64");
  for (const oldGIF of [undefined, null, [], "bad", { ...raw.oldGIF, frames: [[1], [2]] }]) {
    const result = await reportImages.inflate(encoded({ ...raw, oldGIF }), info, undefined, reportGIF);
    assert.equal(result.oldGIF, null);
    assert.deepEqual(result.old, record.old);
    assert.deepEqual(result.newGIF, record.newGIF);
  }
  const validate = (table, bytes = record.new, side = info.binary.new) => reportGIF.validate(table, bytes, side);
  for (const patch of [{ width: 1 }, { height: 3 }, { palette: 7 }, { frames: Array(4097).fill([]) }]) {
    assert.equal(validate({ ...raw.newGIF, ...patch }), null);
  }
  for (let i = 0; i < 11; i++) {
    const table = structuredClone(raw.newGIF);
    table.frames[1][i]++;
    assert.equal(validate(table), null, "changed field " + i);
    table.frames[1][i] = String(raw.newGIF.frames[1][i]);
    assert.equal(validate(table), null, "wrong type at " + i);
  }
  for (const [at, value] of [[11, 2], [48, 16], [49, 6], [51, 2], [53, 0], [62, 0], [69, 1], [70, 255], [73, 1], [97, 0]]) {
    const bytes = record.new.slice();
    bytes[at] = value;
    assert.equal(validate(raw.newGIF, bytes), null, "damaged byte " + at);
  }
});

test("one timeline follows distinct starts, holds shorter sides and supports reverse seeks", () => {
  const timeline = reportGIF.timeline(record.oldGIF, record.newGIF);
  assert.deepEqual(timeline.old, { starts: [0, 100], duration: 300 });
  assert.deepEqual(timeline.new, { starts: [0, 150, 250], duration: 450 });
  assert.deepEqual(timeline.starts, [0, 100, 150, 250]);
  assert.equal(timeline.duration, 450);
  let now = 0;
  const advance = (ms) => timeline.at(now += ms);
  assert.deepEqual(advance(99), { time: 99, old: 0, new: 0 });
  assert.deepEqual(advance(1), { time: 100, old: 1, new: 0 });
  assert.deepEqual(advance(50), { time: 150, old: 1, new: 1 });
  assert.deepEqual(advance(100), { time: 250, old: 1, new: 2 });
  assert.deepEqual(advance(50), { time: 300, old: 1, new: 2 });
  assert.deepEqual(advance(200), { time: 450, old: 1, new: 2 });
  assert.deepEqual(timeline.at(149), { time: 149, old: 1, new: 0 });
  assert.deepEqual(timeline.at(-1), { time: 0, old: 0, new: 0 });
  for (const [time, previous, next] of [[0, 0, 100], [100, 0, 150], [149, 100, 150], [150, 100, 250],
    [249, 150, 250], [250, 150, 250], [450, 250, 250]]) {
    assert.deepEqual([timeline.previous(time), timeline.next(time)], [previous, next]);
  }
});

test("coincident starts, short delays, stills and missing sides add no extra stops", () => {
  const delayed = { frames: [{ delay: 0 }, { delay: 1 }, { delay: 2 }, {}] };
  const same = reportGIF.timeline(delayed, delayed);
  assert.deepEqual(same.starts, [0, 100, 200, 220]);
  assert.equal(same.duration, 320);
  for (const other of [null, { frames: [{ delay: 200 }] }]) {
    const timeline = reportGIF.timeline(other, delayed);
    assert.deepEqual(timeline.starts, same.starts);
    assert.deepEqual(timeline.at(221), { time: 221, old: null, new: 3 });
    assert.deepEqual(reportGIF.timeline(delayed, other).at(200), { time: 200, old: 2, new: null });
  }
  const empty = reportGIF.timeline(null, null);
  assert.deepEqual([empty.duration, empty.previous(0), empty.next(0)], [0, 0, 0]);
});

const old = { bytes: record.old, table: record.oldGIF };
const next = { bytes: record.new, table: record.newGIF };

test("one playback clock skips missed paints without restarting a slow decode", async (t) => {
  const env = fakeDom();
  t.after(() => env.restore());
  let now = 1000;
  env.win.performance = { now: () => now };
  const seeks = [], painted = [];
  const controller = {
    timeline: reportGIF.timeline(old.table, next.table),
    seek(time) { return new Promise((resolve) => seeks.push({ time, resolve })); },
    cancel() {}, dispose() {},
  };
  const clock = reportGIF.playback(controller, env.win, (pair) => {
    if (pair) painted.push(clock.shown.time);
  }, assert.fail);
  const tick = (ms) => { now += ms; env.flush(); };
  clock.play();
  clock.play();
  assert.equal(env.frames.size, 1);
  tick(50);
  assert.deepEqual([clock.shown.time, seeks.length], [50, 0]);
  tick(55);
  tick(65);
  tick(128);
  assert.deepEqual([clock.shown.time, seeks.map((s) => s.time)], [50, [105]]);
  seeks[0].resolve({ time: 105 });
  await Promise.resolve();
  tick(2);
  assert.deepEqual(seeks.map((s) => s.time), [105, 300]);
  clock.pause();
  seeks[1].resolve({ time: 300 });
  await Promise.resolve();
  assert.deepEqual([clock.playing, clock.shown.time, painted, env.frames.size], [false, 105, [105], 0]);
  tick(2000);
  clock.play();
  tick(400);
  assert.equal(seeks[2].time, 450);
  seeks[2].resolve({ time: 450 });
  await Promise.resolve();
  assert.deepEqual([clock.playing, clock.shown.time, env.frames.size], [false, 450, 0]);
  clock.play();
  assert.deepEqual([clock.playing, clock.shown.time, seeks.length], [true, 0, 3]);
  clock.seek(160);
  clock.play();
  assert.equal(seeks.length, 4, "continue a pending seek without decoding it twice");
  seeks[3].resolve({ time: 160 });
  await Promise.resolve();
  tick(20);
  assert.deepEqual([clock.playing, clock.shown.time], [true, 180]);
  clock.dispose();
  assert.equal(env.frames.size, 0);
});

test("isolated patches keep palettes, interlace, transparency and compressed sub-blocks", async () => {
  const original = record.new.slice();
  for (const [i, frame] of next.table.frames.entries()) {
    const blob = reportGIF.patch(next.bytes, next.table, i);
    const patch = new Uint8Array(await blob.arrayBuffer());
    assert.equal(blob.type, "image/gif");
    assert.deepEqual([...patch.slice(6, 10)], [frame.width, 0, frame.height, 0]);
    assert.deepEqual(patch.slice(10, 19), original.slice(10, 19));
    assert.deepEqual([...patch.slice(19, 27)], [33, 249, 4, frame.transparent < 0 ? 4 : 5, 0, 0, 0, 0]);
    assert.deepEqual([...patch.slice(27, 32)], [44, 0, 0, 0, 0]);
    assert.deepEqual(patch.slice(32, -1), original.slice(frame.start + 5, frame.end));
    assert.equal(patch.at(-1), 0x3b);
  }
  assert.deepEqual(record.new, original);
  const table = structuredClone(next.table);
  table.frames[1].transparent = 1;
  assert.equal(new Uint8Array(await reportGIF.patch(next.bytes, table, 1).arrayBuffer())[25], 1);
});

const rgba = { r: [255, 0, 0, 255], g: [0, 255, 0, 255], b: [0, 0, 255, 255], ".": [0, 0, 0, 0] };
const pixels = (labels) => new Uint8ClampedArray([...labels].flatMap((key) => rgba[key]));

// Each fixture patch has a distinct width. Supply its decoded samples and
// implement just the unscaled copies and binary alpha that composition uses.
function canvasDecoder(t) {
  const log = { canvases: [], decoded: [], closed: 0, peak: 0, failure: "", wait: null };
  function canvas() {
    const node = Object.assign(new EventTarget(), { width: 0, height: 0, getContext: () => ctx });
    log.canvases.push(node);
    const ctx = {
      canvas: node,
      isContextLost: () => log.failure === "lost",
      getImageData() { return { data: node.data.slice(0, 4) }; },
      fillRect() {
        node.data = new Uint8ClampedArray(node.width * node.height * 4);
        if (log.failure === "silent" || log.canvases.length === log.failAt) return;
        const hex = this.fillStyle.slice(1);
        node.data.set([...Buffer.from(hex, "hex"), 255]);
      },
      clearRect(x, y, width, height) {
        for (let j = y; j < y + height; j++) node.data.fill(0, 4 * (j * node.width + x), 4 * (j * node.width + x + width));
      },
      drawImage(source, ...args) {
        const [sx, sy, w, h, dx, dy] = args.length === 2 ? [0, 0, source.width, source.height, ...args] : args;
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const at = ((sy + y) * source.width + sx + x) * 4;
            if (source.data[at + 3]) node.data.set(source.data.subarray(at, at + 4), ((dy + y) * node.width + dx + x) * 4);
          }
        }
      },
    };
    return node;
  }
  async function decode(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const [width, height] = [bytes[6], bytes[8]];
    log.decoded.push(width);
    log.peak = Math.max(log.peak, log.decoded.length - log.closed);
    await log.wait?.(width);
    return {
      width: log.failure === "size" ? width + 1 : width, height,
      data: pixels(["", "b", "g.", "rrrrrr"][width]),
      close() { log.closed++; },
    };
  }
  for (const [key, value] of [["document", { createElement: canvas }], ["createImageBitmap", decode]]) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => saved ? Object.defineProperty(globalThis, key, saved) : delete globalThis[key]);
  }
  return log;
}

function released(log) {
  assert.equal(log.closed, log.decoded.length);
  assert.ok(log.canvases.every((c) => c.width === 0 && c.height === 0));
}

test("both sides compose transparent patches and hold their final frames through reverse seeks", async (t) => {
  const log = canvasDecoder(t);
  const controller = reportGIF.controller({ old, new: next });
  for (const [time, before, after] of [[0, "rrrrrr", "rrrrrr"], [100, "rbrrrr", "rrrrrr"],
    [150, "rbrrrr", "rrrgrr"], [250, "rbrrrr", "rrrrrb"], [450, "rbrrrr", "rrrrrb"],
    [150, "rbrrrr", "rrrgrr"], [0, "rrrrrr", "rrrrrr"]]) {
    const pair = await controller.seek(time);
    assert.equal(pair.time, time);
    assert.deepEqual(pair.old.data, pixels(before));
    assert.deepEqual(pair.new.data, pixels(after));
  }
  assert.ok(log.peak <= 2 && log.canvases.length <= 8);
  controller.dispose();
  released(log);
});

test("disposal affects only the preceding patch before the following draw", async (t) => {
  const log = canvasDecoder(t);
  for (const [disposal, expected] of [[0, "rrrgrb"], [1, "rrrgrb"], [2, "rrr..b"], [3, "rrrrrb"]]) {
    const table = structuredClone(next.table);
    table.frames[1].disposal = disposal;
    const controller = reportGIF.controller({ new: { bytes: next.bytes, table } });
    assert.deepEqual((await controller.seek(250)).new.data, pixels(expected));
    controller.dispose();
  }
  released(log);
});

test("reverse seeks use checkpoints after disposal, ignore future checkpoints and prefer later restarts", async (t) => {
  const log = canvasDecoder(t);
  const [red, green, blue] = next.table.frames;
  const frames = Array.from({ length: 20 }, (_, i) => ({
    ...(i === 0 || i === 12 ? red : i === 7 ? { ...green, disposal: 2 } : blue), delay: 10,
  }));
  const controller = reportGIF.controller({ new: { ...next, table: { ...next.table, frames } } });
  for (const [index, patches, expected] of [[10, 11, "rrr..b"], [9, 2, "rrr..b"], [6, 7, "rrrrrb"],
    [15, 4, "rrrrrb"], [13, 2, "rrrrrb"], [19, 6, "rrrrrb"], [17, 2, "rrrrrb"]]) {
    const start = log.decoded.length;
    assert.deepEqual((await controller.seek(index * 100)).new.data, pixels(expected));
    assert.equal(log.decoded.length - start, patches, "seek to " + index);
  }
  assert.ok(log.canvases.length <= 4 && log.peak === 1);
  controller.dispose();
  released(log);
});

test("a missing checkpoint falls back to replay", async (t) => {
  const log = canvasDecoder(t);
  log.failAt = 2;
  const frames = [next.table.frames[0], ...Array(10).fill(next.table.frames[2])];
  const controller = reportGIF.controller({ new: { ...next, table: { ...next.table, frames } } });
  const { starts } = controller.timeline;
  await controller.seek(starts[10]);
  const before = log.decoded.length;
  assert.deepEqual((await controller.seek(starts[9])).new.data, pixels("rrrrrb"));
  assert.equal(log.decoded.length - before, 10);
  controller.dispose();
  released(log);
});

test("an obsolete seek cannot publish one side or race a replacement", async (t) => {
  const log = canvasDecoder(t);
  const controller = reportGIF.controller({ old, new: next });
  const shown = await controller.seek(0);
  const started = Promise.withResolvers(), held = Promise.withResolvers();
  log.wait = (width) => {
    if (width === 2) {
      started.resolve();
      return held.promise;
    }
  };
  const first = controller.seek(150);
  await started.promise;
  assert.deepEqual(shown.old.data, pixels("rrrrrr"));
  const skipped = Array.from({ length: 20 }, () => controller.seek(250));
  const latest = controller.seek(100);
  held.resolve();
  assert.equal(await first, null);
  assert.ok((await Promise.all(skipped)).every((result) => result === null));
  const pair = await latest;
  assert.deepEqual(pair.old.data, pixels("rbrrrr"));
  assert.deepEqual(pair.new.data, pixels("rrrrrr"));
  assert.ok(log.peak <= 2);
  controller.dispose();
  released(log);
});

test("queued seek progress includes time spent waiting for an obsolete decode", async (t) => {
  const log = canvasDecoder(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const progress = [];
  const controller = reportGIF.controller({ old }, { progress: (ms) => progress.push(ms) });
  for (const wait of [80, 160]) {
    const first = Promise.withResolvers(), last = Promise.withResolvers();
    const started = Promise.withResolvers(), resumed = Promise.withResolvers();
    log.wait = () => { started.resolve(); return first.promise; };
    const stale = controller.seek(100);
    await started.promise;
    log.wait = () => { resumed.resolve(); return last.promise; };
    const latest = controller.seek(0);
    t.mock.timers.tick(wait);
    if (wait > 150) assert.deepEqual(progress, [0]);
    first.resolve();
    await resumed.promise;
    t.mock.timers.tick(160 - wait);
    assert.deepEqual(progress, [0]);
    last.resolve();
    assert.equal(await stale, null);
    assert.equal((await latest).time, 0);
    t.mock.timers.tick(200);
    assert.deepEqual(progress.splice(0), [0]);
  }
  controller.dispose();
  released(log);
});

test("a slow seek reports progress, cancels and closes a late bitmap", async (t) => {
  const log = canvasDecoder(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers(), held = Promise.withResolvers();
  log.wait = () => { started.resolve(); return held.promise; };
  const progress = [];
  const controller = reportGIF.controller({ old }, { progress: (ms) => progress.push(ms) });
  const request = controller.seek(100);
  await started.promise;
  t.mock.timers.tick(149);
  assert.deepEqual(progress, []);
  t.mock.timers.tick(2);
  assert.deepEqual(progress, [100]);
  controller.cancel();
  controller.dispose();
  held.resolve();
  assert.equal(await request, null);
  assert.equal(await controller.seek(0), null);
  released(log);
});

test("a restored GIF canvas cannot supply erased pixels to a partial update", async (t) => {
  const log = canvasDecoder(t);
  const controller = reportGIF.controller({ old });
  await controller.seek(0);
  const [work] = log.canvases;
  work.dispatchEvent(new Event("contextlost"));
  work.data.fill(0);
  work.dispatchEvent(new Event("contextrestored"));
  assert.equal(work.getContext().isContextLost(), false);
  await assert.rejects(controller.seek(100), /canvas/i);
  released(log);
});

test("silent allocation failure and wrong patch dimensions release all advanced surfaces", async (t) => {
  const log = canvasDecoder(t);
  for (const failure of ["silent", "size"]) {
    log.failure = failure;
    const controller = reportGIF.controller({ old, new: next });
    await assert.rejects(controller.seek(0), /canvas|dimensions/i);
    released(log);
  }
  log.failure = "";
  const controller = reportGIF.controller({ old });
  await controller.seek(0);
  log.failure = "lost";
  await assert.rejects(controller.seek(50), /canvas/i);
  released(log);
});
