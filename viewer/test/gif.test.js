import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { reportGIF } from "../../internal/report/gif.js";
import { reportImages } from "../../internal/report/images.js";
import { decodeIndex } from "../../internal/report/page.js";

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
