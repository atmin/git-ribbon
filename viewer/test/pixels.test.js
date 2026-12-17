import { test } from "node:test";
import assert from "node:assert/strict";
import { imageDifference, imagePixel, imagePixelTile } from "../../internal/report/images.js";

const { outside, unchanged, removed, added, changed } = imagePixel;
const samples = (width, ...pixels) => ({
  width, height: pixels.length / width, data: new Uint8ClampedArray(pixels.flat()),
});
const clear = [0, 0, 0, 0];
const ink = [14, 17, 26, 255];

test("rendered samples distinguish one color unit or alpha, ignoring hidden colors", () => {
  const old = samples(4, ink, ink, ink, clear);
  const same = samples(4, ink, ink, ink, clear);
  assert.notEqual(old.data, same.data);
  assert.deepEqual(imagePixelTile(4, 1, old, same), {
    mask: Uint8Array.of(unchanged, unchanged, unchanged, unchanged),
    counts: { added: 0, removed: 0, changed: 0, unchanged: 4, total: 4 },
  });
  const next = samples(4, [14, 17, 27, 255], [14, 17, 26, 254], clear, [20, 33, 75, 0]);
  assert.deepEqual(imagePixelTile(4, 1, old, next), {
    mask: Uint8Array.of(changed, changed, changed, unchanged),
    counts: { added: 0, removed: 0, changed: 3, unchanged: 1, total: 4 },
  });
});

test("a one-pixel shift changes both occupied positions", () => {
  const old = samples(3, ink, clear, clear);
  const next = samples(3, clear, ink, clear);
  assert.deepEqual(imagePixelTile(3, 1, old, next), {
    mask: Uint8Array.of(changed, changed, unchanged),
    counts: { added: 0, removed: 0, changed: 2, unchanged: 1, total: 3 },
  });
});

test("crossed sizes count transparent borders and exclude the empty corner in any tile layout", () => {
  const old = samples(3, ink, clear, clear,
                         clear, ink, ink);
  const next = samples(2, ink, clear,
                          ink, ink,
                          clear, ink);
  const whole = imagePixelTile(3, 3, old, next);
  assert.deepEqual(whole, {
    mask: Uint8Array.of(unchanged, unchanged, removed,
                        changed, unchanged, removed,
                        added, added, outside),
    counts: { added: 2, removed: 2, changed: 1, unchanged: 3, total: 8 },
  });

  const mask = new Uint8Array(9);
  const counts = { added: 0, removed: 0, changed: 0, unchanged: 0, total: 0 };
  function tile(x, y, width, height, before, after) {
    const part = imagePixelTile(width, height, before, after);
    for (let row = 0; row < height; row++) {
      mask.set(part.mask.subarray(row * width, (row + 1) * width), (y + row) * 3 + x);
    }
    for (const key of Object.keys(counts)) counts[key] += part.counts[key];
  }
  tile(0, 0, 2, 2, samples(2, ink, clear, clear, ink), samples(2, ink, clear, ink, ink));
  tile(2, 0, 1, 2, samples(1, clear, ink), null);
  tile(0, 2, 2, 1, null, samples(2, clear, ink));
  tile(2, 2, 1, 1, null, null);
  assert.deepEqual({ mask, counts }, whole);
});

test("Difference reads only occupied intersections and yields after four bounded tiles", () => {
  const reads = [], writes = [];
  function source(width, height) {
    const context = {
      getImageData(x, y, w, h, options) {
        assert.deepEqual(options, { colorSpace: "srgb" });
        assert.ok(x >= 0 && y >= 0 && x + w <= width && y + h <= height);
        assert.ok(w * h > 0 && w * h <= 65536);
        reads.push([width, x, y, w, h]);
        return output.createImageData(w, h);
      },
    };
    return { width, height, getContext: () => context };
  }
  const output = {
    createImageData: (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
    putImageData(data, x, y) {
      if (data.width === 1 && data.height === 1) this.probe = data;
      else writes.push([x, y, data.width, data.height]);
    },
    getImageData() { return this.probe; },
  };
  const map = { getContext: () => output };
  const job = imageDifference(source(512, 130), source(11, 513), map);
  assert.equal(reads.length, 0);
  const first = job.next();
  assert.equal(first.done, false);
  assert.ok(first.value > 0 && first.value < 100);
  assert.equal(writes.length, 4);
  assert.deepEqual(job.next(), {
    done: true, value: { changed: 0, unchanged: 1430, added: 4213, removed: 65130, total: 70773 },
  });
  assert.deepEqual(writes.at(-1), [0, 512, 512, 1]);
  assert.deepEqual(reads.filter(([w]) => w === 512), [[512, 0, 0, 512, 128], [512, 0, 128, 512, 2]]);
  assert.deepEqual(reads.at(-1), [11, 0, 512, 11, 1]);
});
