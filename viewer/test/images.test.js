// Image previews run against doubles for the decoder, the blob URLs and the canvas.
// Real rendering is checked in a browser. The fixture comes from internal/report/pack_test.go.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decodeIndex, reportBinary } from "../../internal/report/page.js";
import { createFileLoader } from "../ribbon-reader.js";
import { imageGeometry, reportImages } from "../../internal/report/images.js";
import { reportGIF } from "../../internal/report/gif.js";
import { fakeDom } from "./fake-dom.js";

const packed = JSON.parse(readFileSync(new URL("./images.json", import.meta.url), "utf8"));
const files = decodeIndex(packed.Index).files;
const until = async (done) => {
  for (let i = 0; i < 400 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(done(), "timed out");
};

// The decoded sizes follow the byte size of each fixture image: two PNGs and a GIF.
function setup(t, sizes = { 86: [2, 2], 94: [3, 2], 43: [1, 1] }) {
  const env = fakeDom();
  const log = {
    sizes, created: 0, closed: 0, calls: [], draws: 0, context: true, decoder: null, minted: 0, urls: new Set(), types: [],
    canvases: [], drawError: false, failUrlAt: 0,
    bitmap(width, height) {
      log.created++;
      return { width, height, close: () => log.closed++ };
    },
  };
  const create = env.doc.createElement;
  env.doc.createElement = (tag) => {
    const el = create(tag);
    if (tag === "canvas") {
      log.canvases.push(el);
      el.getContext = () => log.context ? { drawImage: () => { if (log.drawError) throw new Error("draw failed"); log.draws++; } } : null;
    }
    return el;
  };
  const restores = [];
  const swap = (target, key, value) => {
    const saved = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { value, configurable: true, writable: true });
    restores.push(() => saved ? Object.defineProperty(target, key, saved) : delete target[key]);
  };
  swap(globalThis, "document", env.doc);
  swap(globalThis, "createImageBitmap", async (blob, options) => {
    log.calls.push({ type: blob.type, options });
    return log.decoder ? log.decoder(blob) : log.bitmap(...log.sizes[blob.size]);
  });
  swap(URL, "createObjectURL", (blob) => {
    if (log.minted + 1 === log.failUrlAt) throw new Error("no more addresses");
    const href = `blob:fake/${++log.minted}`;
    log.urls.add(href);
    log.types.push(blob.type);
    return href;
  });
  swap(URL, "revokeObjectURL", (href) => log.urls.delete(href));
  t.after(() => {
    restores.reverse().forEach((restore) => restore());
    env.restore();
  });
  return { env, log };
}

const load = async (ordinal) => ({
  record: await reportImages.inflate(packed.Records[ordinal], files[ordinal]),
  info: structuredClone(files[ordinal]),
});
const mounted = async (ordinal, container) => {
  const { record, info } = await load(ordinal);
  const handle = await reportImages.mount(record, info);
  handle.attach(container);
  return handle;
};
const button = (c, label) => c.byTag("button").find((b) => b.textContent === label);
const captions = (c) => c.byClass("ribbon-image-figure").map((f) => [f.byClass("ribbon-image-label")[0].textContent, f.byClass("ribbon-image-meta")[0].textContent]);
const balanced = (log, env) => assert.deepEqual([log.closed, log.urls.size, env.live().length], [log.created, 0, 0]);

// Two animated GIF sides, and a pair with one animated GIF and one PNG.
async function animatedPairs() {
  const gif = await load(1);
  const pair = await load(0);
  const side = { ...gif.info.binary.new, frames: 3 };
  return {
    both: { record: { ...gif.record, old: gif.record.new }, info: { ...gif.info, binary: { old: side, new: side } } },
    mixed: { record: { ...pair.record, old: gif.record.new }, info: { ...pair.info, binary: { old: side, new: pair.info.binary.new } } },
    still: gif,
  };
}

test("image geometry uses one origin and scale", () => {
  const wide = { width: 5, height: 3 };
  const tall = { width: 3, height: 6 };
  const same = imageGeometry(wide, wide, 8);
  assert.deepEqual(same.old, same.new);
  assert.equal(same.scale, 1);
  assert.deepEqual(same.bounds, { left: 1.5, width: 5, height: 3 });
  const pair = imageGeometry(wide, tall, 3.75);
  assert.deepEqual(pair, {
    old: { x: 0, y: 0, width: 5, height: 3 }, new: { x: 0, y: 0, width: 3, height: 6 },
    width: 5, height: 6, eligible: true, scale: 0.75, bounds: { left: 0, width: 3.75, height: 4.5 },
  });
  assert.deepEqual(imageGeometry(wide, tall, 0).bounds, { left: 0, width: 0, height: 0 });
  const fits = (width, height) => imageGeometry({ width, height: 1 }, { width: 1, height }, 300).eligible;
  assert.equal(fits(4000, 4000), true);
  assert.equal(fits(4000, 4001), false);
  assert.equal(fits(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER), false);
});

test("resizing a pair uses the oriented posters without allocating comparison canvases", async (t) => {
  const { env, log } = setup(t, { 86: [2, 2], 94: [2, 3] });
  const c = env.container();
  env.doc.rectOf = (node) => node.hasClass("ribbon-image-stage") && { width: c.clientWidth };
  const handle = await mounted(0, c);
  assert.deepEqual([handle.geometry.width, handle.geometry.height], [2, 3]);
  assert.equal(log.canvases.length, 2);
  for (const width of [719, 720, 0, 1, 320, 1000]) {
    env.resize(c, width);
    assert.equal(handle.geometry.scale, Math.min(1, width / 2));
  }
  assert.deepEqual([log.canvases.length, log.draws], [2, 2]);
  handle.dispose();

  const { record, info } = await load(0);
  Object.assign(info.binary.old, { width: 5000, height: 1 });
  Object.assign(info.binary.new, { width: 1, height: 5000 });
  log.sizes = { 86: [5000, 1], 94: [1, 5000] };
  const large = await reportImages.mount(record, info);
  large.attach(c);
  assert.equal(large.geometry.eligible, false);
  assert.ok(button(c, "Divider").disabled);
  assert.ok(button(c, "Difference").disabled);
  assert.match(c.textContent, /16,000,000 pixels/);
  large.setView("divider");
  assert.equal(large.view, "both");
  for (const view of ["old", "new", "both"]) {
    large.setView(view);
    assert.equal(large.view, view);
  }
  assert.deepEqual([log.canvases.length, log.draws], [4, 4]);
  large.dispose();
  balanced(log, env);
});

test("the decoder cannot allocate a poster over the pixel limit", async (t) => {
  const { env, log } = setup(t, { 86: [4001, 4000] });
  const { record, info } = await load(0);
  Object.assign(info.binary.old, { width: 4000, height: 4001 });
  await assert.rejects(reportImages.mount(record, info), /pixel limit/);
  assert.equal(log.canvases.length, 0);
  balanced(log, env);
});

test("a pair draws a poster for each side with labels, sizes and Both first", async (t) => {
  const { env, log } = setup(t);
  const c = env.container();
  const { record, info } = await load(0);
  const handle = await reportImages.mount(record, info);
  assert.deepEqual([handle.changes, c.children.length], [1, 0]);
  handle.attach(c);
  assert.deepEqual(captions(c), [["− Old", "2 × 2 px · 86 bytes"], ["+ New", "3 × 2 px · 94 bytes"]]);
  assert.deepEqual(c.byTag("canvas").map((k) => [k.width, k.height]), [[2, 2], [3, 2]]);
  const png = { type: "image/png", options: { imageOrientation: "from-image" } };
  assert.deepEqual([log.calls, log.created, log.closed, log.draws], [[png, png], 2, 2, 2]);
  assert.deepEqual([handle.view, c.byClass("ribbon-image-off").length, c.byTag("button").map((b) => b.textContent)], ["both", 0, ["Both", "Old", "New", "Divider", "Difference"]]);
  assert.equal(button(c, "Both").getAttribute("aria-pressed"), "true");
  handle.dispose();
  balanced(log, env);
});

test("sizes are human readable and an oriented image keeps its decoded size", async (t) => {
  const { env, log } = setup(t, { 86: [2, 2], 94: [2, 3] });
  const { record, info } = await load(0);
  for (const [size, text] of [[1, "1 byte"], [1023, "1023 bytes"], [1536, "1.5 KiB"], [2 * 1024 * 1024, "2 MiB"], [5242880, "5 MiB"]]) {
    info.binary.old.size = size;
    const c = env.container();
    const handle = await reportImages.mount(record, info);
    handle.attach(c);
    assert.deepEqual(captions(c), [["− Old", `2 × 2 px · ${text}`], ["+ New", "2 × 3 px · 94 bytes"]]);
    assert.deepEqual(c.byTag("canvas").map((k) => [k.width, k.height]), [[2, 2], [2, 3]]);
    handle.dispose();
  }
  balanced(log, env);
});

test("a pair stacks below 720 pixels and one side has no selector and fills the pane", async (t) => {
  const { env, log } = setup(t);
  const wide = env.container(1000);
  const pair = await mounted(0, wide);
  const root = wide.byClass("ribbon-image")[0];
  assert.equal(root.hasClass("ribbon-image-stacked"), false);
  for (const [width, stacked] of [[719, true], [720, false], [320, true], [1200, false]]) {
    env.resize(wide, width);
    assert.equal(root.hasClass("ribbon-image-stacked"), stacked, String(width));
  }
  const narrow = env.container(500);
  const other = await mounted(0, narrow);
  assert.equal(narrow.byClass("ribbon-image")[0].hasClass("ribbon-image-stacked"), true);
  pair.dispose();
  other.dispose();

  for (const [ordinal, caption] of [[1, ["+ New", "1 × 1 px · 43 bytes"]], [2, ["− Old", "2 × 2 px · 86 bytes"]]]) {
    const c = env.container();
    const handle = await mounted(ordinal, c);
    assert.deepEqual(captions(c), [caption]);
    assert.deepEqual([c.byClass("ribbon-image")[0].hasClass("ribbon-image-single"), c.byClass("ribbon-views").length, c.byClass("ribbon-image-off").length], [true, 0, 0]);
    handle.setView("old");
    handle.setView("new");
    handle.setView("divider");
    assert.equal(button(c, "Divider"), undefined);
    assert.equal(button(c, "Difference"), undefined);
    assert.equal(handle.view, "both");
    handle.dispose();
  }
  balanced(log, env);
});

test("Old and New show one side and keep the canvases of both", async (t) => {
  const { env, log } = setup(t);
  const c = env.container();
  const handle = await mounted(0, c);
  const canvases = c.byTag("canvas");
  const root = c.byClass("ribbon-image")[0];
  const states = () => [handle.view, c.byClass("ribbon-image-figure").map((f) => f.hasClass("ribbon-image-off")), root.hasClass("ribbon-image-expanded"),
    c.byClass("ribbon-image-view").filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.textContent)];
  button(c, "Old").click();
  assert.deepEqual(states(), ["old", [false, true], true, ["Old"]]);
  button(c, "New").click();
  assert.deepEqual(states(), ["new", [true, false], true, ["New"]]);
  handle.setView("sideways");
  assert.equal(handle.view, "new");
  button(c, "Both").click();
  assert.deepEqual(states(), ["both", [false, false], false, ["Both"]]);
  assert.ok(c.byTag("canvas").every((k, i) => k === canvases[i]) && canvases.length === 2);
  assert.equal(log.calls.length, 2);
  handle.dispose();
});

test("divider keeps both origins fixed", async (t) => {
  const { env, log } = setup(t, { 86: [500, 300], 94: [300, 600] });
  const { record, info } = await load(0);
  Object.assign(info.binary.old, { width: 500, height: 300 });
  Object.assign(info.binary.new, { width: 600, height: 300 });
  const c = env.container(751);
  env.doc.rectOf = (node) => node.hasClass("ribbon-image-stage") && { width: c.clientWidth };
  const handle = await reportImages.mount(record, info);
  handle.attach(c);
  const posters = c.byTag("canvas");
  button(c, "Divider").click();
  const [fit] = c.byClass("ribbon-image-fit");
  const [pixels] = fit.byClass("ribbon-image-pixels");
  const [range] = fit.byTag("input");
  const [line] = fit.byClass("ribbon-image-line");
  const [old, next] = pixels.byClass("ribbon-image-layer");
  assert.deepEqual([handle.view, button(c, "Divider").getAttribute("aria-pressed")], ["divider", "true"]);
  assert.deepEqual([pixels.style.width, pixels.style.height, pixels.style.transform], ["500px", "600px", "scale(1)"]);
  assert.deepEqual([old.children[0], next.children[0]], posters);
  assert.equal(c.byClass("ribbon-image-caption").length, 2);
  assert.deepEqual([range.type, range.min, range.max, range.step, range.value], ["range", "0", "100", "any", "50"]);
  assert.match(range.getAttribute("aria-label"), /divider/i);
  const check = (percent) => {
    assert.equal(line.style.left, percent + "%");
    assert.equal(line.hasClass("ribbon-image-edge"), percent === 0 || percent === 100);
    assert.equal(old.style.clipPath, "inset(0 " + (100 - percent) + "% 0 0)");
    assert.equal(next.style.clipPath, "inset(0 0 0 " + percent + "%)");
  };
  check(50);
  for (let i = 0; i < 50; i++) range.fire("keydown", { key: "ArrowLeft" });
  check(0);
  for (const value of [49, 0, 100, 25]) {
    range.value = String(value);
    range.fire("input");
    check(value);
  }
  env.resize(c, 375);
  assert.equal(pixels.style.transform, "scale(0.75)");
  check(25);
  handle.setView("old");
  assert.deepEqual(c.byTag("canvas"), posters);
  assert.equal(fit.listenerCount(), 0);
  handle.setView("divider");
  assert.equal(c.byTag("input")[0].value, "25");
  assert.deepEqual([log.draws, log.canvases.length], [2, 2]);
  handle.dispose();
  const fresh = await reportImages.mount(record, info);
  fresh.attach(c);
  assert.equal(fresh.view, "both");
  fresh.setView("divider");
  assert.equal(c.byTag("input")[0].value, "50");
  fresh.dispose();
  balanced(log, env);
});

test("divider maps drags and touches to the fitted width and releases capture", async (t) => {
  const { env, log } = setup(t);
  const c = env.container();
  const handle = await mounted(0, c);
  handle.setView("divider");
  const [fit] = c.byClass("ribbon-image-fit");
  const [range] = fit.byTag("input");
  let captured = null;
  fit.setPointerCapture = (id) => captured = id;
  fit.hasPointerCapture = (id) => captured === id;
  fit.releasePointerCapture = (id) => { assert.equal(captured, id); captured = null; };
  let width = 200;
  fit.getBoundingClientRect = () => ({ left: 67.5, width });
  const pointer = (type, clientX, pointerId = 3, pointerType = "mouse") =>
    fit.fire("pointer" + type, { pointerId, clientX, pointerType });
  pointer("down", 117.5);
  assert.deepEqual([range.value, captured], ["25", 3]);
  pointer("move", 0, 4);
  assert.equal(range.value, "25");
  pointer("move", 0);
  assert.equal(range.value, "0");
  pointer("up", 400);
  assert.deepEqual([range.value, captured], ["100", null]);
  pointer("move", 67.5);
  assert.equal(range.value, "100");
  width = 500;
  pointer("down", 194.5);
  pointer("up", 194.5);
  const [line] = fit.byClass("ribbon-image-line");
  const position = (percent) => {
    assert.ok(Math.abs(Number(range.value) - percent) < 1e-10);
    assert.equal(line.style.left, range.value + "%");
  };
  position(25.4);
  for (const [key, percent] of [["ArrowRight", 26.4], ["ArrowUp", 27.4], ["ArrowLeft", 26.4], ["ArrowDown", 25.4]]) {
    range.fire("keydown", { key });
    position(percent);
  }
  width = 120;
  pointer("down", 97.5, 5, "touch");
  pointer("up", 97.5, 5, "touch");
  assert.equal(range.value, "25");
  pointer("down", 97.5, 6, "touch");
  pointer("move", 127.5, 6, "touch");
  pointer("cancel", 0, 6, "touch");
  pointer("move", 0, 6, "touch");
  assert.deepEqual([range.value, captured], ["50", null]);
  pointer("down", 67.5);
  handle.dispose();
  assert.deepEqual([captured, fit.listenerCount()], [null, 0]);
  balanced(log, env);
});

test("Divider stops native GIF playback and compares the posters", async (t) => {
  const { env, log } = setup(t);
  const { both } = await animatedPairs();
  const c = env.container();
  const handle = await reportImages.mount(both.record, both.info);
  handle.attach(c);
  handle.play();
  button(c, "Divider").click();
  handle.play();
  assert.deepEqual([handle.playing, log.urls.size, button(c, "Play").disabled], [false, 0, true]);
  assert.deepEqual(c.byClass("ribbon-image-fit")[0].byTag("canvas"), log.canvases);
  button(c, "Both").click();
  handle.play();
  assert.equal(log.urls.size, 2);
  handle.dispose();
  balanced(log, env);
});

function pixelAccess(env, log) {
  const create = env.doc.createElement;
  const pixels = {
    reads: 0, output: [], failure: "",
    isContextLost() { return this.lost === "map"; },
    createImageData: (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
    putImageData(data) {
      this.last = data;
      if (data.width > 1 || data.height > 1) this.output.push(data);
    },
    getImageData(x, y, width, height) {
      if (this.failure === "silent") return this.createImageData(width, height);
      if (this.failure === "transparent" && !this.last.data[3]) this.last.data[3] = 255;
      return this.last;
    },
  };
  env.doc.createElement = (tag) => {
    const el = create(tag);
    if (tag === "canvas") el.getContext = () => pixels.failure === "allocation" ? null : pixels;
    return el;
  };
  for (const [i, canvas] of log.canvases.entries()) {
    canvas.getContext = () => ({
      isContextLost: () => pixels.lost === i,
      getImageData(x, y, width, height) {
        if (pixels.failure === "read") throw new Error("blocked");
        pixels.reads++;
        const data = pixels.createImageData(width, height);
        if (pixels.failure === "color") data.colorSpace = "display-p3";
        if (pixels.failure === "depth") data.data = new Float32Array(data.data.length);
        if (i && pixels.edit) data.data[3] = 1;
        return data;
      },
    });
  }
  return pixels;
}

test("Difference compares the posters on demand and publishes the legend once", async (t) => {
  const { env, log } = setup(t, { 86: [2, 2], 94: [2, 3] });
  const c = env.container();
  const handle = await mounted(0, c);
  const pixels = pixelAccess(env, log);
  pixels.edit = true;
  for (const view of ["old", "new", "divider", "both"]) handle.setView(view);
  assert.deepEqual([pixels.reads, env.frames.size, log.canvases.length], [0, 0, 2]);
  button(c, "Difference").click();
  assert.deepEqual([handle.view, env.frames.size], ["difference", 1]);
  env.flush();
  const [legend] = c.byClass("ribbon-image-legend");
  assert.deepEqual([legend.getAttribute("role"), legend.getAttribute("aria-label")], ["status", "Rendered pixels"]);
  assert.deepEqual(legend.byTag("span").map((s) => s.textContent),
    ["Changed 1", "Added 2", "Removed 0", "Unchanged 3", "6 pixels"]);
  const [map] = c.byClass("ribbon-image-map");
  assert.deepEqual([map.width, map.height, map.getAttribute("role")], [2, 3, "img"]);
  assert.match(map.getAttribute("aria-label"), /differences/i);
  assert.equal(pixels.output.length, 1);
  const { data } = pixels.output[0];
  assert.notDeepEqual(data.slice(0, 4), data.slice(4, 8));
  assert.notDeepEqual(data.slice(0, 4), data.slice(16, 20));
  env.resize(c, 320);
  assert.deepEqual([pixels.reads, env.frames.size, log.canvases.length], [2, 0, 3]);
  assert.equal(c.byClass("ribbon-image-legend")[0], legend);
  handle.setView("divider");
  assert.deepEqual([map.width, map.height, c.byClass("ribbon-image-legend").length], [0, 0, 0]);
  handle.dispose();
  balanced(log, env);
});

test("Difference cancels partial totals, ignores stale work and releases a result on disposal", async (t) => {
  const { env, log } = setup(t, { 86: [512, 513], 94: [512, 513] });
  const { record, info } = await load(0);
  for (const side of Object.values(info.binary)) Object.assign(side, { width: 512, height: 513 });
  const c = env.container();
  const handle = await reportImages.mount(record, info);
  handle.attach(c);
  const pixels = pixelAccess(env, log);
  handle.setView("difference");
  env.flush();
  assert.equal(pixels.reads, 8);
  assert.match(c.byClass("ribbon-image-progress")[0].textContent, /\d+%/);
  assert.equal(c.byClass("ribbon-image-legend")[0].textContent, "");
  const [late] = env.frames.values();
  handle.setView("new");
  assert.deepEqual([env.frames.size, log.canvases.at(-1).width], [0, 0]);
  handle.setView("difference");
  late();
  assert.equal(pixels.reads, 8);
  env.flush();
  env.flush();
  assert.match(c.textContent, /No visible pixel differences in this browser/);
  assert.equal(c.byClass("ribbon-pixel-total")[0].textContent, "262,656 pixels");
  handle.setView("both");
  handle.setView("difference");
  env.flush();
  handle.dispose();
  assert.equal(env.frames.size, 0);
  assert.ok(log.canvases.every((canvas) => canvas.width === 0 && canvas.height === 0));
  balanced(log, env);
});

test("Difference restores Both if a canvas context is lost between batches or during the final write", async (t) => {
  const { env, log } = setup(t, { 86: [512, 513], 94: [512, 513] });
  const { record, info } = await load(0);
  for (const side of Object.values(info.binary)) Object.assign(side, { width: 512, height: 513 });
  const c = env.container();
  const handle = await reportImages.mount(record, info);
  handle.attach(c);
  const pixels = pixelAccess(env, log);
  for (const lost of [0, 1, "map", "write"]) {
    pixels.lost = null;
    handle.setView("difference");
    env.flush();
    assert.ok(c.byClass("ribbon-image-progress").length);
    const reads = pixels.reads;
    if (lost === "write") pixels.putImageData = () => { pixels.lost = "map"; };
    else pixels.lost = lost;
    env.flush();
    assert.equal(handle.view, "both");
    assert.equal(pixels.reads, reads + (lost === "write" ? 2 : 0));
    assert.match(c.textContent, /Difference is unavailable/);
    assert.equal(c.byClass("ribbon-image-legend").length, 0);
    assert.equal(log.canvases.at(-1).width, 0);
  }
  handle.dispose();
  balanced(log, env);
});

test("Difference stops native GIFs and restores Both when probing, allocating or reading fails", async (t) => {
  const { env, log } = setup(t);
  const { both } = await animatedPairs();
  const c = env.container();
  const handle = await reportImages.mount(both.record, both.info);
  handle.attach(c);
  const pixels = pixelAccess(env, log);
  for (const failure of ["allocation", "silent", "transparent", "read", "color", "depth"]) {
    pixels.failure = failure;
    handle.play();
    handle.setView("difference");
    assert.deepEqual([log.urls.size, handle.playing], [0, false]);
    env.flush();
    assert.equal(handle.view, "both", failure);
    assert.match(c.textContent, /Difference is unavailable/);
    assert.equal(c.byClass("ribbon-image-legend").length, 0);
    assert.equal(log.canvases.at(-1).width, 0);
  }
  pixels.failure = "";
  handle.setView("difference");
  env.flush();
  assert.equal(handle.view, "difference");
  assert.match(c.textContent, /No visible pixel differences/);
  handle.dispose();
  balanced(log, env);
});

test("an unusable image fails locally and releases every resource", async (t) => {
  const cases = [
    ["a dimension mismatch", (s) => { s.log.sizes[94] = [5, 5]; }, /dimensions/i],
    ["no canvas context", (s) => { s.log.context = false; }, /canvas/i],
    ["a decoder that rejects", (s) => { s.log.decoder = async () => { throw new Error("cannot decode"); }; }, /cannot decode/],
    ["no decoder", () => Object.defineProperty(globalThis, "createImageBitmap", { value: undefined, configurable: true }), /decode/i],
  ];
  for (const [name, arrange, pattern] of cases) {
    await t.test(name, async (sub) => {
      const s = setup(sub);
      const { record, info } = await load(0);
      arrange(s);
      await assert.rejects(reportImages.mount(record, info), pattern);
      balanced(s.log, s.env);
      assert.equal(s.log.minted, 0);
    });
  }
});

test("a decode that finishes after the signal aborted closes its bitmap and shows nothing", async (t) => {
  const { env, log } = setup(t);
  const { record, info } = await load(0);
  const gates = [];
  log.decoder = () => new Promise((resolve) => gates.push(() => resolve(log.bitmap(2, 2))));
  const abort = new AbortController();
  const pending = reportImages.mount(record, info, abort.signal);
  await until(() => gates.length === 1);
  abort.abort();
  gates[0]();
  await assert.rejects(pending, { name: "AbortError" });
  assert.deepEqual([log.created, log.closed, log.calls.length], [1, 1, 1]);
  await assert.rejects(reportImages.mount(record, info, AbortSignal.abort()), { name: "AbortError" });
  assert.equal(log.calls.length, 1);
  balanced(log, env);
});

async function gifTools(t) {
  const { env, log } = setup(t, { 69: [3, 2], 98: [3, 2] });
  const fixture = JSON.parse(readFileSync(new URL("./gif.json", import.meta.url), "utf8"));
  const [info] = decodeIndex(fixture.Index).files;
  const record = await reportImages.inflate(fixture.Records[0], info, undefined, reportGIF);
  const c = env.container(320);
  const get = (name) => c.byClass("ribbon-gif-" + name)[0];
  const seeks = [];
  env.win.performance = { now: () => log.now };
  log.now = 0;
  const gif = { controller(input, { progress }) {
    log.progress = progress;
    return {
      timeline: reportGIF.timeline(input.old?.table, input.new?.table),
      seek(time) { return new Promise((resolve, reject) => seeks.push({ time, resolve, reject })); },
      cancel() { log.cancelled = true; },
      dispose() { log.disposed = true; },
    };
  }, playback: reportGIF.playback };
  const mount = async () => {
    const handle = await reportImages.mount(record, info, undefined, gif);
    handle.attach(c);
    return handle;
  };
  const seek = (ms) => {
    get("seek").value = String(ms);
    get("seek").fire("input");
  };
  return { env, log, c, get, seek, seeks, mount, record, info };
}

test("GIF controls keep both sides on one clock through view changes, seeking, hiding and replay", async (t) => {
  const { env, log, c, get, seeks, seek, mount } = await gifTools(t);
  const handle = await mount();
  const posters = c.byTag("canvas");
  const range = get("seek");
  assert.deepEqual([range.type, range.max, range.step, range.value, range.getAttribute("aria-label")],
    ["range", "450", "1", "0", "Seek GIF"]);
  assert.equal(get("time").textContent, "0.000 / 0.450 s");
  assert.deepEqual([get("frames").textContent, get("previous").disabled, log.canvases.length, env.frames.size],
    ["Old 1/2 · New 1/3", true, 2, 0]);
  const pair = { old: env.doc.createElement("canvas"), new: env.doc.createElement("canvas") };
  for (const canvas of Object.values(pair)) Object.assign(canvas, { width: 3, height: 2 });
  get("play").click();
  for (const view of ["old", "new", "divider"]) handle.setView(view);
  log.now = 170;
  env.flush();
  assert.deepEqual([get("play").textContent, seeks[0].time, c.byTag("canvas")], ["Pause", 170, posters]);
  seeks[0].resolve(pair);
  await Promise.resolve();
  assert.deepEqual(c.byClass("ribbon-image-layer").map((el) => el.children[0]), [pair.old, pair.new]);
  assert.equal(get("frames").textContent, "Old 2/2 · New 2/3");
  handle.setView("both");
  env.doc.hidden = true;
  env.doc.fire("visibilitychange");
  env.doc.hidden = false;
  env.doc.fire("visibilitychange");
  assert.deepEqual([handle.playing, range.value, env.frames.size], [false, "170", 0]);
  handle.play();
  seek(130);
  get("next").click();
  get("next").click();
  assert.equal(handle.playing, false);
  assert.equal(seeks.at(-1).time, 250);
  log.progress(250);
  assert.equal(get("progress").hidden, false);
  env.doc.activeElement = button(c, "Cancel seek");
  env.doc.activeElement.click();
  assert.deepEqual([range.value, range.focused, log.cancelled, get("progress").hidden], ["150", 1, true, true]);
  env.doc.activeElement = range;
  seek(450);
  seeks.at(-1).resolve(pair);
  await Promise.resolve();
  assert.deepEqual([get("time").textContent, get("play").textContent, get("next").disabled],
    ["0.450 / 0.450 s", "Replay", true]);
  seek(170);
  log.progress(170);
  assert.equal(get("play").textContent, "Play");
  button(c, "Cancel seek").click();
  assert.equal(get("play").textContent, "Replay");
  get("play").click();
  assert.deepEqual([range.value, handle.playing, c.byTag("canvas")], ["0", true, posters]);
  get("stop").click();
  assert.equal(handle.playing, false);
  seek(150);
  handle.dispose();
  seeks.at(-1).resolve(pair);
  await Promise.resolve();
  assert.deepEqual([log.disposed, env.doc.listeners.get("visibilitychange").size, env.frames.size, c.children.length],
    [true, 0, 0, 0]);
  balanced(log, env);
});

test("one GIF keeps its timeline beside a still or missing side and respects the still's pixel limit", async (t) => {
  const { env, log, c, get, seeks, mount, info } = await gifTools(t);
  const still = info.binary.old;
  Object.assign(still, { frames: 1, width: 2000, height: 2000 });
  log.sizes[69] = [2000, 2000];
  const mixed = await mount();
  const [poster] = c.byTag("canvas");
  mixed.setView("old");
  get("play").click();
  log.now = 180;
  env.flush();
  assert.equal(seeks[0].time, 180);
  seeks[0].resolve({ new: env.doc.createElement("canvas") });
  await Promise.resolve();
  mixed.setView("both");
  assert.equal(c.byTag("canvas")[0], poster);
  assert.equal(get("frames").textContent, "New 2/3");
  const display = c.byTag("canvas")[1];
  mixed.dispose();
  assert.equal(display.listenerCount(), 0);
  still.width++;
  log.sizes[69][0]++;
  const large = await mount();
  assert.equal(get("fallback").textContent, "Native playback");
  large.dispose();
  info.binary.old = null;
  const single = await mount();
  assert.deepEqual([get("frames").textContent, get("seek").max], ["New 1/3", "450"]);
  single.dispose();
  balanced(log, env);
});

test("Difference pauses GIFs and drops old counts until both new frames settle", async (t) => {
  const { env, log, c, get, seeks, seek, mount } = await gifTools(t);
  const handle = await mount();
  const pair = { old: env.doc.createElement("canvas"), new: env.doc.createElement("canvas") };
  for (const canvas of Object.values(pair)) Object.assign(canvas, { width: 3, height: 2 });
  const pixels = pixelAccess(env, log);
  pair.old.getContext = log.canvases[0].getContext;
  handle.play();
  handle.setView("difference");
  env.flush();
  assert.deepEqual([handle.playing, get("play").disabled, pixels.reads], [false, true, 2]);
  const [map] = c.byClass("ribbon-image-map");
  pixels.edit = true;
  get("next").click();
  seek(220);
  assert.deepEqual([map.width, c.byClass("ribbon-image-legend").length], [0, 0]);
  seeks[0].resolve(pair);
  await Promise.resolve();
  env.flush();
  assert.equal(pixels.reads, 2);
  seeks[1].resolve(pair);
  await Promise.resolve();
  env.flush();
  assert.equal(pixels.reads, 4);
  assert.equal(c.byClass("ribbon-pixel-changed")[0].textContent, "Changed 1");
  get("previous").click();
  assert.equal(get("seek").value, "150");
  get("stop").click();
  assert.equal(get("seek").value, "0");
  handle.setView("divider");
  env.flush();
  assert.deepEqual([get("play").disabled, pixels.reads], [false, 4]);
  handle.dispose();
});

test("losing a paused GIF display cancels Difference before it can read restored pixels", async (t) => {
  const { c, env, log, get, seeks, seek, mount } = await gifTools(t);
  const handle = await mount();
  const posters = c.byTag("canvas");
  const pair = { old: env.doc.createElement("canvas"), new: env.doc.createElement("canvas") };
  for (const canvas of Object.values(pair)) Object.assign(canvas, { width: 3, height: 2 });
  const pixels = pixelAccess(env, log);
  seek(200);
  seeks[0].resolve(pair);
  await Promise.resolve();
  handle.setView("difference");
  pair.new.fire("contextlost");
  pair.new.fire("contextrestored");
  env.flush();
  assert.deepEqual([handle.view, pixels.reads, log.disposed], ["both", 0, true]);
  assert.deepEqual(c.byTag("canvas"), posters);
  assert.match(get("fallback").textContent, /native/i);
  assert.equal(pair.old.listenerCount() + pair.new.listenerCount(), 0);
  handle.dispose();
});

test("GIF failure restores the posters and clearly identifies independent native playback", async (t) => {
  const { c, env, log, get, seeks, seek, mount, record } = await gifTools(t);
  const handle = await mount();
  const posters = c.byTag("canvas");
  handle.setView("divider");
  env.doc.activeElement = get("seek");
  seek(200);
  seeks[0].reject(new Error("lost canvas"));
  await Promise.resolve();
  assert.deepEqual([log.disposed, handle.view, c.byTag("canvas")], [true, "both", posters]);
  assert.match(c.byClass("ribbon-image-note")[0].textContent, /frame/i);
  assert.match(get("fallback").textContent, /native.*independent/i);
  assert.equal(button(c, "Play").focused, 1);
  handle.play();
  assert.equal(log.urls.size, 2);
  env.doc.hidden = true;
  env.doc.fire("visibilitychange");
  assert.equal(log.urls.size, 0);
  handle.dispose();
  record.oldGIF = null;
  const basic = await mount();
  assert.equal(get("seek"), undefined);
  assert.match(get("fallback").textContent, /native.*independent/i);
  basic.dispose();
  balanced(log, env);
});

test("Play starts every visible animated side at once and Stop restores the posters", async (t) => {
  const { env, log } = setup(t);
  const { both, mixed, still } = await animatedPairs();
  const c = env.container();
  const handle = await reportImages.mount(both.record, both.info);
  handle.attach(c);
  assert.deepEqual(captions(c), [["− Old", "1 × 1 px · 43 bytes · 3 frames"], ["+ New", "1 × 1 px · 43 bytes · 3 frames"]]);
  const posters = c.byTag("canvas");
  assert.deepEqual([button(c, "Play").disabled, button(c, "Stop").disabled, handle.playing], [false, true, false]);

  button(c, "Play").click();
  const imgs = c.byTag("img");
  assert.deepEqual([imgs.length, c.byTag("canvas").length, log.minted, log.types, handle.playing], [2, 0, 2, ["image/gif", "image/gif"], true]);
  assert.ok(imgs.every((img) => log.urls.has(img.src)) && new Set(imgs.map((img) => img.src)).size === 2);
  assert.deepEqual([button(c, "Play").disabled, button(c, "Stop").disabled], [true, false]);
  button(c, "Stop").click();
  assert.deepEqual([c.byTag("img").length, log.urls.size, handle.playing], [0, 0, false]);
  assert.ok(c.byTag("canvas").every((k, i) => k === posters[i]) && c.byTag("canvas").length === 2);
  assert.deepEqual([button(c, "Play").disabled, button(c, "Stop").disabled], [false, true]);

  // A view change stops playback, and Play then covers the visible side alone.
  handle.play();
  handle.setView("old");
  assert.deepEqual([c.byTag("img").length, log.urls.size, handle.playing], [0, 0, false]);
  handle.play();
  assert.deepEqual([c.byTag("img").length, log.urls.size], [1, 1]);
  handle.stop();
  handle.dispose();

  // A still side keeps its canvas, and Play is unavailable when no animated side is visible.
  const d = env.container();
  const second = await reportImages.mount(mixed.record, mixed.info);
  second.attach(d);
  const stillCanvas = d.byTag("canvas")[1];
  second.play();
  assert.deepEqual([d.byTag("img").length, d.byTag("canvas")], [1, [stillCanvas]]);
  second.setView("new");
  assert.deepEqual([button(d, "Play").disabled, d.byTag("canvas")[1] === stillCanvas, d.byTag("img").length], [true, true, 0]);
  second.setView("both");
  second.dispose();

  // A GIF of one frame has no animation to play.
  const e = env.container();
  const single = await reportImages.mount(still.record, still.info);
  single.attach(e);
  assert.deepEqual([e.byTag("button").length, e.byTag("img").length], [0, 0]);
  single.play();
  assert.equal(e.byTag("img").length, 0);
  single.dispose();
  assert.equal(log.calls.filter((call) => call.type === "image/gif").length, 4);
  balanced(log, env);
});

test("a failed animation restores the posters and a late callback cannot stop a newer run", async (t) => {
  const { env, log } = setup(t);
  const { both } = await animatedPairs();
  const c = env.container();
  const handle = await reportImages.mount(both.record, both.info);
  handle.attach(c);
  handle.play();
  const first = c.byTag("img");
  const lateError = [...first[1].listeners.get("error")][0];
  first[0].fire("error");
  assert.deepEqual([c.byTag("img").length, c.byTag("canvas").length, log.urls.size, handle.playing], [0, 2, 0, false]);
  assert.equal(c.byClass("ribbon-image-note")[0].textContent, "The animation could not play.");
  handle.play();
  assert.equal(c.byClass("ribbon-image-note")[0].textContent, "");
  const second = c.byTag("img");
  lateError();
  first[1].fire("error");
  first[0].fire("error");
  assert.deepEqual([handle.playing, second.every((img) => img.parent), log.urls.size], [true, true, 2]);
  second[0].fire("error");
  assert.deepEqual([handle.playing, log.urls.size], [false, 0]);
  handle.dispose();
  balanced(log, env);
});

test("a failed or aborted second decode, or a failed draw, releases the canvases already made", async (t) => {
  const { log } = setup(t);
  const { record, info } = await load(0);
  const empty = () => assert.deepEqual(log.canvases.map((k) => [k.width, k.height]), log.canvases.map(() => [0, 0]));

  log.decoder = (blob) => {
    if (blob.size === 94) throw new Error("decode failed");
    return log.bitmap(2, 2);
  };
  await assert.rejects(reportImages.mount(record, info), /decode failed/);
  assert.deepEqual([log.canvases.length, log.closed], [1, 1]);
  empty();

  log.canvases.length = 0;
  const controller = new AbortController();
  log.decoder = (blob) => {
    if (blob.size === 94) controller.abort();
    return blob.size === 94 ? log.bitmap(3, 2) : log.bitmap(2, 2);
  };
  await assert.rejects(reportImages.mount(record, info, controller.signal), { name: "AbortError" });
  assert.equal(log.canvases.length, 1);
  empty();

  log.canvases.length = 0;
  log.decoder = null;
  log.drawError = true;
  await assert.rejects(reportImages.mount(record, info), /draw failed/);
  assert.equal(log.canvases.length, 1);
  empty();
  assert.equal(log.created, log.closed);

  log.canvases.length = 0;
  log.context = false;
  await assert.rejects(reportImages.mount(record, info), /cannot draw/);
  empty();
});

test("a start failure of the second animation stops the first and restores both posters", async (t) => {
  const { env, log } = setup(t);
  const { both } = await animatedPairs();
  const c = env.container();
  const handle = await reportImages.mount(both.record, both.info);
  handle.attach(c);
  log.failUrlAt = 2;
  handle.play();
  assert.deepEqual([handle.playing, c.byTag("img").length, c.byTag("canvas").length, log.urls.size], [false, 0, 2, 0]);
  assert.deepEqual([button(c, "Play").disabled, button(c, "Stop").disabled], [false, true]);
  assert.equal(c.byClass("ribbon-image-note")[0].textContent, "The animation could not play.");
  log.failUrlAt = 0;
  handle.play();
  assert.deepEqual([handle.playing, c.byTag("img").length], [true, 2]);
  handle.dispose();
  balanced(log, env);
});

test("Play and Stop pass focus to each other only when one of them has it", async (t) => {
  const { env, log } = setup(t);
  const { mixed } = await animatedPairs();
  const c = env.container();
  const handle = await reportImages.mount(mixed.record, mixed.info);
  handle.attach(c);
  const [play, stop] = [button(c, "Play"), button(c, "Stop")];
  // As in a browser, disabling the focused button drops focus to the body at once.
  for (const node of [play, stop]) {
    let disabled = node.disabled;
    Object.defineProperty(node, "disabled", {
      get: () => disabled,
      set(value) {
        disabled = value;
        if (value && env.doc.activeElement === node) env.doc.activeElement = null;
      },
    });
  }

  play.click();
  assert.deepEqual([play.focused, stop.focused], [0, 0]);
  stop.click();
  assert.deepEqual([play.focused, stop.focused], [0, 0]);

  env.doc.activeElement = play;
  play.click();
  assert.deepEqual([play.focused, stop.focused], [0, 1]);
  env.doc.activeElement = stop;
  stop.click();
  assert.deepEqual([play.focused, stop.focused], [1, 1]);

  env.doc.activeElement = play;
  play.click();
  const view = button(c, "New");
  env.doc.activeElement = view;
  view.click();
  assert.deepEqual([play.disabled, stop.disabled, play.focused, stop.focused, view.focused], [true, true, 1, 2, 0]);
  handle.dispose();
  balanced(log, env);
});

test("disposal stops playback, disconnects the observer and ignores later calls", async (t) => {
  const { env, log } = setup(t);
  const { both } = await animatedPairs();
  const c = env.container();
  const handle = await reportImages.mount(both.record, both.info);
  handle.attach(c);
  handle.play();
  const imgs = c.byTag("img");
  assert.equal(env.watching(c).length, 1);
  handle.dispose();
  assert.deepEqual([c.children.length, handle.changes, log.urls.size, env.live().length], [0, 0, 0, 0]);
  handle.dispose();
  handle.play();
  handle.setView("old");
  imgs[0].fire("error");
  env.resize(c, 300);
  assert.deepEqual([c.children.length, log.minted, log.urls.size], [0, 2, 0]);
  // A handle disposed before it is attached never touches the page.
  const late = await reportImages.mount(both.record, both.info);
  late.dispose();
  late.attach(c);
  assert.deepEqual([c.children.length, env.live().length], [0, 0]);
  balanced(log, env);
});

test("the loader attaches the real handle and replaces it without leaks, even when a decode is late", async (t) => {
  const { env, log } = setup(t);
  const c = env.container();
  const loader = createFileLoader(c, { binary: reportBinary, mount: () => assert.fail("a text mount ran"), read: (i) => packed.Records[i], images: reportImages });
  const first = await loader.loadFile(files[0]);
  assert.deepEqual([first.changes, c.byClass("ribbon-image").length, env.live().length], [1, 1, 1]);
  assert.equal(await loader.loadFile(files[3]), null);
  assert.deepEqual([first.changes, c.byClass("ribbon-image").length, c.textContent], [0, 0, "binary contentOld: 0 bytesNew: 7 bytes"]);
  balanced(log, env);

  const gates = [];
  log.decoder = () => new Promise((resolve) => gates.push((w, h) => resolve(log.bitmap(w, h))));
  const stale = loader.loadFile(files[0]);
  await until(() => gates.length === 1);
  const current = loader.loadFile(files[2]);
  await until(() => gates.length === 2);
  gates[1](2, 2);
  const handle = await current;
  gates[0](2, 2);
  assert.equal(await stale, null);
  assert.deepEqual([handle.changes, c.byClass("ribbon-image").length, log.created, log.closed], [1, 1, 4, 4]);
  loader.dispose();
  assert.deepEqual([handle.changes, c.children.length], [0, 0]);
  balanced(log, env);
});

test("the image styles preserve compact button padding and the sticky header's touch width", () => {
  const css = readFileSync(new URL("../../internal/report/page.css", import.meta.url), "utf8");
  assert.match(css, /@media \(max-width: 850px\)\s*\{\s*\.ribbon-image-views button\s*\{[^}]*padding-inline:\s*5px/);
  assert.match(css, /@media \(pointer: coarse\)\s*\{\s*\.ribbon-header \.ribbon-image-tools button\s*\{[^}]*min-width:\s*44px/);
});
