// Helpers for image previews. They have no imports, so the report can join them
// with its other sources. A record is checked against the index before anything
// can present it.
const imageLimits = { json: 16 * 1024 * 1024, encoded: 24 * 1024 * 1024, bytes: 5 * 1024 * 1024, pixels: 16000000 };

function imageBase64(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const imageStarts = (bytes, text, at = 0) => [...text].every((c, i) => bytes[at + i] === c.charCodeAt(0));

function imageSignature(format, bytes) {
  switch (format) {
    case "png": return imageStarts(bytes, "\x89PNG\r\n\x1a\n");
    case "jpeg": return imageStarts(bytes, "\xff\xd8\xff");
    case "gif": return imageStarts(bytes, "GIF8") && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61;
    case "webp": return imageStarts(bytes, "RIFF") && imageStarts(bytes, "WEBP", 8);
  }
  return false;
}

const imageBE16 = (b, at) => (b[at] << 8) | b[at + 1];
const imageLE16 = (b, at) => b[at] | (b[at + 1] << 8);
const imageLE24 = (b, at) => imageLE16(b, at) | (b[at + 2] << 16);

// The pixel size from the first header of the format, or null. Nothing is decoded
// and every read stays inside the bytes.
function imageDimensions(format, b) {
  const n = b.length;
  switch (format) {
    case "png": // IHDR comes first, with 32-bit sizes
      return n >= 24 && imageStarts(b, "IHDR", 12) ? [imageBE16(b, 16) * 65536 + imageBE16(b, 18), imageBE16(b, 20) * 65536 + imageBE16(b, 22)] : null;
    case "gif":
      return n >= 10 ? [imageLE16(b, 6), imageLE16(b, 8)] : null;
    case "jpeg":
      // Walk the segments to the first frame header. Fill bytes may precede a marker.
      for (let at = 2; at + 4 <= n;) {
        const marker = b[at + 1];
        if (b[at] !== 0xff) return null;
        if (marker === 0xff) at++;
        else if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return at + 9 <= n ? [imageBE16(b, at + 7), imageBE16(b, at + 5)] : null;
        } else if (marker === 0xda || imageBE16(b, at + 2) < 2) return null;
        else at += 2 + imageBE16(b, at + 2);
      }
      return null;
    case "webp": {
      if (n < 25 || !imageStarts(b, "WEBP", 8)) return null;
      const chunk = String.fromCharCode(b[12], b[13], b[14], b[15]);
      if (chunk === "VP8 " && n >= 30) {
        return b[23] === 0x9d && b[24] === 1 && b[25] === 0x2a ? [imageLE16(b, 26) & 0x3fff, imageLE16(b, 28) & 0x3fff] : null;
      }
      if (chunk === "VP8L") {
        const bits = imageLE24(b, 21) | (b[24] << 24);
        return b[20] === 0x2f && b[24] >> 5 === 0 ? [(bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1] : null;
      }
      if (chunk === "VP8X" && n >= 30) return [imageLE24(b, 24) + 1, imageLE24(b, 27) + 1];
    }
  }
  return null;
}

// The base64 length follows from the size in the index, so a wrong length fails
// before decoding.
function imageSide(encoded, side) {
  if (typeof encoded !== "string" || !(side.size > 0 && side.size <= imageLimits.bytes) ||
      encoded.length !== 4 * Math.ceil(side.size / 3)) throw new Error("Invalid image length");
  const bytes = imageBase64(encoded);
  if (bytes.length !== side.size || !imageSignature(side.format, bytes)) throw new Error("Invalid image bytes");
  const size = imageDimensions(side.format, bytes);
  if (!size || size[0] !== side.width || size[1] !== side.height) throw new Error("Invalid image header");
  return bytes;
}

function checkImageRecord(record, info, gif) {
  if (!record || typeof record !== "object" || record.ordinal !== info.ordinal ||
      record.oldName !== info.oldName || record.newName !== info.newName || !info.binary) {
    throw new Error("The record does not match the file index.");
  }
  const result = { oldName: record.oldName, newName: record.newName };
  for (const key of ["old", "new"]) {
    const side = info.binary[key];
    if (!side && record[key] !== undefined) throw new Error("Unexpected image bytes");
    result[key] = side ? imageSide(record[key], side) : null;
    if (gif && side?.format === "gif" && side.frames > 1) {
      const name = key + "GIF";
      result[name] = gif.validate(record[name], result[key], side);
    }
  }
  return result;
}

// Resolves to the validated names and the bytes of each present side, or null
// for an absent one. The encoded text and the expanded JSON are capped, and the
// stream stops as soon as it passes the cap.
async function inflateImage(encoded, info, signal, gif) {
  if (typeof encoded !== "string" || !encoded || encoded.length > imageLimits.encoded) {
    throw new Error("The image record is missing or over the limit.");
  }
  let gzip;
  try {
    gzip = new DecompressionStream("gzip");
  } catch {
    throw Object.assign(new Error("This browser cannot decompress gzip files. Open the report in a browser with gzip support."), { gzipUnavailable: true });
  }
  const reader = new Blob([imageBase64(encoded)]).stream().pipeThrough(gzip, { signal }).getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > imageLimits.json) {
      await reader.cancel().catch(() => {});
      throw new Error("The image record is over the limit.");
    }
    chunks.push(value);
  }
  const json = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    json.set(chunk, at);
    at += chunk.length;
  }
  return checkImageRecord(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(json)), info, gif);
}

const imageMime = { png: "image/png", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

function imageByteText(n) {
  if (n < 1024) return `${n} ${n === 1 ? "byte" : "bytes"}`;
  const mebi = n >= 1024 * 1024;
  return `${+(n / (mebi ? 1024 * 1024 : 1024)).toFixed(1)} ${mebi ? "MiB" : "KiB"}`;
}

// Both sources start at the top left in native pixels. Only the displayed
// bounds use the available width, so resizing never changes a source rectangle.
export function imageGeometry(old, next, available) {
  const rect = ({ width, height }) => ({ x: 0, y: 0, width, height });
  const width = Math.max(old.width, next.width);
  const height = Math.max(old.height, next.height);
  const eligible = width <= Math.floor(imageLimits.pixels / height);
  const fitted = Math.min(width, Math.max(0, available));
  const scale = fitted / width;
  const bounds = { left: (available - fitted) / 2, width: fitted, height: height * scale };
  return { old: rect(old), new: rect(next), width, height, eligible, scale, bounds };
}

export const imagePixel = { outside: 0, unchanged: 1, removed: 2, added: 3, changed: 4 };

function imagePixelsDiffer(a, i, b, j) {
  if (a[i + 3] !== b[j + 3]) return true;
  if (a[i + 3] === 0) return false;
  return a[i] !== b[j] || a[i + 1] !== b[j + 1] || a[i + 2] !== b[j + 2];
}

// Each side supplies the tile's intersection with its source as sRGB ImageData,
// or null. Both intersections start at the tile origin and can have different strides.
export function imagePixelTile(width, height, old, next) {
  const mask = new Uint8Array(width * height);
  const counts = { added: 0, removed: 0, changed: 0, unchanged: 0, total: 0 };
  for (let y = 0; y < height; y++) {
    const before = old && y < old.height ? old.width : 0;
    const after = next && y < next.height ? next.width : 0;
    const occupied = Math.max(before, after);
    counts.total += occupied;
    for (let x = 0; x < occupied; x++) {
      const at = y * width + x;
      if (x >= before) {
        mask[at] = imagePixel.added;
        counts.added++;
      } else if (x >= after) {
        mask[at] = imagePixel.removed;
        counts.removed++;
      } else if (imagePixelsDiffer(old.data, 4 * (y * before + x), next.data, 4 * (y * after + x))) {
        mask[at] = imagePixel.changed;
        counts.changed++;
      } else {
        mask[at] = imagePixel.unchanged;
        counts.unchanged++;
      }
    }
  }
  return { mask, counts };
}

function imageSamples(context, x, y, width, height) {
  const samples = context.getImageData(x, y, width, height, { colorSpace: "srgb" });
  if (samples.width !== width || samples.height !== height || samples.data.length !== 4 * width * height ||
      !(samples.data instanceof Uint8ClampedArray) || samples.colorSpace && samples.colorSpace !== "srgb") {
    throw new Error("Expected 8-bit sRGB pixels.");
  }
  return samples;
}

// Probe the result surface itself. Even a one-pixel image must support both
// opaque colors and clearing an existing pixel to transparent.
function checkImagePixels(context) {
  const sample = context.createImageData(1, 1);
  for (const expected of [[35, 177, 82, 255], [218, 41, 143, 255], [0, 0, 0, 0]]) {
    sample.data.set(expected);
    context.putImageData(sample, 0, 0);
    const { data } = imageSamples(context, 0, 0, 1, 1);
    if (expected.some((value, i) => value !== data[i])) throw new Error("Unexpected image pixels.");
  }
}

// Use image coordinates so the patterns continue across tile boundaries.
const imageTones = {
  [imagePixel.unchanged]: [[130, 137, 146, 45]],
  [imagePixel.changed]: [[232, 163, 33, 255], [150, 92, 0, 255]],
  [imagePixel.added]: [[68, 174, 114, 255], [24, 101, 61, 255]],
  [imagePixel.removed]: [[235, 112, 100, 255], [160, 56, 53, 255]],
};

function paintImageTile(context, x, y, width, height, mask) {
  const tile = context.createImageData(width, height);
  for (let i = 0; i < mask.length; i++) {
    const kind = mask[i];
    if (kind === imagePixel.outside) continue;
    const column = x + i % width, row = y + Math.floor(i / width);
    const stripe = kind === imagePixel.changed && (column + row) % 8 < 2 ||
      kind === imagePixel.added && column % 8 < 2 || kind === imagePixel.removed && row % 8 < 2;
    tile.data.set(imageTones[kind][stripe ? 1 : 0], i * 4);
  }
  context.putImageData(tile, x, y);
}

// Yield progress only. The caller publishes the completed canvas and counts together.
export function* imageDifference(old, next, canvas) {
  const { width, height, eligible } = imageGeometry(old, next, 0);
  if (!eligible) throw new Error("The comparison exceeds the pixel limit.");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  const sources = [old, next].map((source) => source.getContext("2d"));
  function checkContexts() {
    if ([context, ...sources].some((ctx) => !ctx || ctx.isContextLost?.())) {
      throw new Error("A canvas context is unavailable.");
    }
  }
  checkContexts();
  checkImagePixels(context);
  const counts = { added: 0, removed: 0, changed: 0, unchanged: 0, total: 0 };
  const columns = Math.min(65536, width);
  const rows = Math.floor(65536 / columns);
  let batch = 0;
  for (let y = 0; y < height; y += rows) {
    const h = Math.min(rows, height - y);
    for (let x = 0; x < width; x += columns) {
      const w = Math.min(columns, width - x);
      const samples = [old, next].map((side, i) => x < side.width && y < side.height
        ? imageSamples(sources[i], x, y, Math.min(w, side.width - x), Math.min(h, side.height - y)) : null);
      const tile = imagePixelTile(w, h, ...samples);
      for (const key of Object.keys(counts)) counts[key] += tile.counts[key];
      paintImageTile(context, x, y, w, h, tile.mask);
      if (++batch === 4 && (x + w < width || y + h < height)) {
        yield Math.floor(100 * (y * width + (x + w) * h) / (width * height));
        checkContexts();
        batch = 0;
      }
    }
  }
  checkContexts();
  return counts;
}

// Draws one side on a canvas. The bitmap closes however this ends. Orientation
// may swap the axes that the header reports.
async function imageCanvas(bytes, side, signal) {
  const bitmap = await createImageBitmap(new Blob([bytes], { type: imageMime[side.format] }), { imageOrientation: "from-image" });
  try {
    signal?.throwIfAborted();
    const { width, height } = bitmap;
    if (!(width === side.width && height === side.height || width === side.height && height === side.width)) {
      throw new Error("The decoded image has other dimensions than its header.");
    }
    if (width > Math.floor(imageLimits.pixels / height)) throw new Error("The decoded image exceeds the pixel limit.");
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    try {
      const context = canvas.getContext("2d");
      if (!context) throw new Error("This browser cannot draw the image on a canvas.");
      context.drawImage(bitmap, 0, 0);
    } catch (err) {
      canvas.width = canvas.height = 0;
      throw err;
    }
    return canvas;
  } finally {
    bitmap.close();
  }
}

// The native range, the visible thumb and both clips use the same fraction
// of the fitted image, independent of browser thumb insets.
function imageDivider(fit, range, line, [old, next], state) {
  function show(fraction) {
    // Drop floating-point noise from repeated key steps at subpixel precision.
    const percent = Number((Math.max(0, Math.min(1, fraction)) * 100).toFixed(9));
    state.divider = percent / 100;
    range.value = String(percent);
    range.setAttribute("aria-valuetext", `${+percent.toFixed(2)}% old, ${+(100 - percent).toFixed(2)}% new`);
    line.classList.toggle("ribbon-image-edge", percent === 0 || percent === 100);
    line.style.left = percent + "%";
    old.style.clipPath = `inset(0 ${100 - percent}% 0 0)`;
    next.style.clipPath = `inset(0 0 0 ${percent}%)`;
  }
  const input = () => show(Number(range.value) / 100);
  // Keep the pointer's fractional position when moving one percent by key.
  function step(event) {
    const delta = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[event.key];
    if (!delta || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    show((Number(range.value) + delta) / 100);
  }
  let pointer = null;
  function move(event) {
    if (event.pointerId !== pointer) return;
    const { left, width } = fit.getBoundingClientRect();
    if (width > 0) show((event.clientX - left) / width);
  }
  function end(event) {
    if (pointer === null || event && event.pointerId !== pointer) return;
    if (event?.type === "pointerup") move(event);
    fit.removeEventListener("pointermove", move);
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) fit.removeEventListener(type, end);
    if (fit.hasPointerCapture(pointer)) fit.releasePointerCapture(pointer);
    pointer = null;
  }
  function start(event) {
    if (pointer !== null || event.button !== 0 || event.isPrimary === false) return;
    event.preventDefault();
    range.focus({ preventScroll: true });
    pointer = event.pointerId;
    fit.setPointerCapture(pointer);
    fit.addEventListener("pointermove", move);
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) fit.addEventListener(type, end);
    // Let a vertical swipe scroll without moving the divider at first contact.
    if (event.pointerType !== "touch") move(event);
  }
  show(state.divider);
  range.addEventListener("input", input);
  range.addEventListener("keydown", step);
  fit.addEventListener("pointerdown", start);
  return () => {
    end();
    range.removeEventListener("input", input);
    range.removeEventListener("keydown", step);
    fit.removeEventListener("pointerdown", start);
  };
}

// The handle is prepared off the page. Nothing joins the page before attach,
// and dispose removes the element, the animations and their blob addresses.
function imageHandle(sides, gif) {
  const make = (tag, name, ...kids) => {
    const node = document.createElement(tag);
    node.setAttribute("class", name);
    node.append(...kids);
    return node;
  };
  const button = (name, text, onClick) => {
    const node = make("button", name, text);
    node.setAttribute("type", "button");
    node.addEventListener("click", onClick);
    return node;
  };
  const root = make("div", sides.length === 1 ? "ribbon-image ribbon-image-single" : "ribbon-image");
  const tools = make("div", "ribbon-image-tools");
  const stage = make("div", "ribbon-image-stage");
  const note = make("p", "ribbon-image-note");
  note.setAttribute("role", "status");
  for (const s of sides) {
    const { width, height } = s.canvas;
    s.poster = s.canvas;
    const meta = [`${width} × ${height} px`, imageByteText(s.side.size)];
    s.animated = s.side.format === "gif" && s.side.frames > 1;
    if (s.animated) meta.push(`${s.side.frames} frames`);
    s.canvas.setAttribute("role", "img");
    s.canvas.setAttribute("data-side", s.key);
    s.canvas.setAttribute("aria-label", `${s.key === "old" ? "Old" : "New"} image, ${width} × ${height} pixels`);
    s.frame = make("div", "ribbon-image-frame", s.canvas);
    s.figure = make("figure", `ribbon-image-figure ribbon-image-${s.key}`,
      make("figcaption", "ribbon-image-caption",
        make("span", "ribbon-image-label", s.key === "old" ? "− Old" : "+ New"), make("span", "ribbon-image-meta", meta.join(" · "))),
      s.frame);
    stage.append(s.figure);
  }

  const state = { view: "both", divider: 0.5, geometry: null, render: null };
  let divider = null;
  let running = [];
  let observer = null;
  let attached = false;
  let disposed = false;
  const visible = (s) => state.view === "both" || state.view === s.key;
  const animated = sides.filter((s) => s.animated);
  const hasTools = sides.length === 2 || animated.length > 0;
  const viewButtons = new Map();
  let playback = null;
  let play = null;
  let stop = null;

  function sync() {
    const aligned = state.view === "divider" || state.view === "difference";
    for (const s of sides) {
      s.figure.classList.toggle("ribbon-image-off", !aligned && !visible(s));
      s.frame.classList.toggle("ribbon-image-off", aligned);
    }
    root.classList.toggle("ribbon-image-expanded", state.view === "old" || state.view === "new");
    for (const [name, node] of viewButtons) node.setAttribute("aria-pressed", String(name === state.view));
    playback?.sync();
    if (play) {
      // Disabling the focused button drops focus at once, so read it first and hand it on.
      const active = document.activeElement;
      play.disabled = running.length > 0 || !animated.some(visible);
      stop.disabled = running.length === 0;
      const next = active === play ? stop : active === stop ? play : null;
      if (next && active.disabled && !next.disabled) next.focus();
    }
  }

  // Invalidate all callbacks from the current render before releasing its resources.
  function stopAll() {
    state.render?.abort();
    state.render = null;
    for (const run of running.splice(0)) {
      run.img.removeEventListener("error", run.fail);
      run.side.frame.replaceChildren(run.side.canvas);
      URL.revokeObjectURL(run.href);
    }
    sync();
  }

  function playAll() {
    if (disposed || document.hidden || running.length) return;
    if (playback) {
      if (state.view !== "difference") playback.clock.play();
      return;
    }
    if (!animated.some(visible)) return;
    state.render = new AbortController();
    const { signal } = state.render;
    note.replaceChildren();
    for (const side of animated.filter(visible)) {
      let href = null;
      const img = make("img", "ribbon-image-playing");
      const run = { side, img, fail() {
        if (signal.aborted) return;
        stopAll();
        note.replaceChildren("The animation could not play.");
      } };
      try {
        href = URL.createObjectURL(new Blob([side.bytes], { type: imageMime.gif }));
        run.href = href;
        img.setAttribute("alt", "");
        img.addEventListener("error", run.fail);
        img.src = href;
        side.frame.replaceChildren(img);
        running.push(run);
      } catch {
        if (href) URL.revokeObjectURL(href);
        side.frame.replaceChildren(side.canvas);
        stopAll();
        note.replaceChildren("The animation could not play.");
        return;
      }
    }
    sync();
  }

  function nativeControls() {
    play = button("ribbon-image-play", "Play", playAll);
    stop = button("ribbon-image-stop", "Stop", stopAll);
    const label = animated.length > 1 ? "Native playback · independent timing" : "Native playback";
    tools.append(play, stop, make("span", "ribbon-gif-fallback", label));
  }

  function gifControls() {
    const progress = make("span", "ribbon-gif-progress", "Seeking…");
    progress.hidden = true;
    const input = Object.fromEntries(animated.map((s) => [s.key, s]));
    const controller = gif.controller(input, { progress: () => { progress.hidden = false; } });
    const { timeline } = controller;
    const clock = gif.playback(controller, document.defaultView, update, fallback);
    const toggle = button("ribbon-gif-play", "Play", () => clock.playing ? clock.pause() : playAll());
    const reset = button("ribbon-gif-stop", "Stop", () => clock.seek(0));
    const previous = button("ribbon-gif-previous", "Previous", () => clock.seek(timeline.previous(clock.position)));
    const next = button("ribbon-gif-next", "Next", () => clock.seek(timeline.next(clock.position)));
    previous.setAttribute("aria-label", "Previous frame");
    next.setAttribute("aria-label", "Next frame");
    const cancel = button("ribbon-gif-cancel", "Cancel seek", () => clock.pause());
    progress.append(cancel);
    const range = make("input", "ribbon-gif-seek");
    Object.assign(range, { type: "range", min: "0", max: String(timeline.duration), step: "1" });
    range.setAttribute("aria-label", "Seek GIF");
    range.addEventListener("input", () => clock.seek(Number(range.value)));
    const time = make("span", "ribbon-gif-time");
    const frames = make("span", "ribbon-gif-frames");
    const group = make("div", "ribbon-gif",
      make("div", "ribbon-gif-buttons", toggle, reset, previous, next),
      make("div", "ribbon-gif-track", range, time), frames, progress);
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", "GIF playback");
    tools.append(group);

    const seconds = (ms) => (ms / 1000).toFixed(3);
    const end = seconds(timeline.duration);
    function syncControls() {
      const { playing, shown, position, busy } = clock;
      const label = playing ? "Pause" : position === timeline.duration ? "Replay" : "Play";
      if (toggle.textContent !== label) toggle.replaceChildren(label);
      const active = document.activeElement;
      toggle.disabled = state.view === "difference";
      reset.disabled = !playing && !busy && !position;
      previous.disabled = !position;
      next.disabled = position >= timeline.starts.at(-1);
      if (!busy) progress.hidden = true;
      if (active === cancel && progress.hidden || group.contains(active) && active?.disabled) range.focus({ preventScroll: true });
      range.value = String(position);
      range.setAttribute("aria-valuetext", `${seconds(position)} of ${end} seconds`);
      time.replaceChildren(`${seconds(shown.time).padStart(end.length)} / ${end} s`);
      const text = animated.map(({ key, side }) => {
        const n = String(shown[key] + 1).padStart(String(side.frames).length);
        return `${key === "old" ? "Old" : "New"} ${n}/${side.frames}`;
      }).join(" · ");
      if (frames.textContent !== text) frames.replaceChildren(text);
    }

    function showPair(pair) {
      for (const s of animated) {
        const canvas = pair[s.key] ?? s.poster;
        if (canvas === s.canvas) continue;
        // A paused display may be read by Difference before the next seek.
        s.canvas.removeEventListener("contextlost", fallback);
        if (canvas !== s.poster) canvas.addEventListener("contextlost", fallback);
        for (const attr of ["role", "aria-label", "data-side"]) canvas.setAttribute(attr, s.poster.getAttribute(attr));
        s.canvas = canvas;
        (s.layer ?? s.frame).replaceChildren(canvas);
      }
    }

    function update(pair) {
      if (pair) showPair(pair);
      if (state.view === "difference") {
        if (pair || clock.busy) {
          state.render?.abort();
          state.render = null;
        }
        if (!clock.busy && !state.render) showDifference();
      }
      syncControls();
    }

    function disposePlayback() {
      showPair({});
      clock.dispose();
      group.remove();
    }

    function fallback() {
      const focus = group.contains(document.activeElement);
      disposePlayback();
      playback = null;
      nativeControls();
      setView("both");
      sync();
      note.replaceChildren("This browser could not draw a GIF frame. Use Play for native playback.");
      if (focus) play.focus({ preventScroll: true });
    }
    return { clock, sync: syncControls, dispose: disposePlayback };
  }

  function visibility() {
    if (document.hidden) pause();
  }

  function pause() {
    if (playback?.clock.playing) playback.clock.pause();
    if (running.length) stopAll();
  }

  function showDivider() {
    const { width, height, scale } = state.geometry;
    const layers = sides.map((s) => {
      s.canvas.remove();
      s.layer = make("div", "ribbon-image-layer", s.canvas);
      return s.layer;
    });
    const pixels = make("div", "ribbon-image-pixels", ...layers);
    pixels.style.width = width + "px";
    pixels.style.height = height + "px";
    pixels.style.transform = `scale(${scale})`;
    const range = make("input", "ribbon-image-range");
    Object.assign(range, { type: "range", min: "0", max: "100", step: "any" });
    range.setAttribute("aria-label", "Image divider, old on the left and new on the right");
    const line = make("div", "ribbon-image-line");
    line.setAttribute("aria-hidden", "true");
    const fit = make("div", "ribbon-image-fit", make("div", "ribbon-image-crop", pixels), range, line);
    fit.style.width = width + "px";
    fit.style.aspectRatio = `${width} / ${height}`;
    stage.append(fit);
    const release = imageDivider(fit, range, line, layers, state);
    divider = { pixels, dispose() {
      release();
      fit.remove();
      for (const s of sides) {
        s.layer = null;
        s.frame.replaceChildren(s.canvas);
      }
      divider = null;
    } };
  }

  function showDifference() {
    const win = document.defaultView;
    const progress = make("p", "ribbon-image-progress", "Comparing pixels…");
    const legend = make("div", "ribbon-image-legend");
    legend.setAttribute("role", "status");
    legend.setAttribute("aria-label", "Rendered pixels");
    const panel = make("div", "ribbon-image-difference", progress, legend);
    stage.append(panel);
    state.render = new AbortController();
    const { signal } = state.render;
    let map, job, frame;
    signal.addEventListener("abort", () => {
      win.cancelAnimationFrame(frame);
      job?.return();
      panel.remove();
      if (map) map.width = map.height = 0;
    }, { once: true });

    function publish(counts) {
      const items = [];
      if (counts.unchanged === counts.total) {
        items.push(make("strong", "ribbon-image-match", "No visible pixel differences in this browser"));
      }
      for (const key of ["changed", "added", "removed", "unchanged"]) {
        const label = key[0].toUpperCase() + key.slice(1);
        items.push(make("span", "ribbon-pixel-" + key, `${label} ${counts[key].toLocaleString("en-US")}`));
      }
      items.push(make("span", "ribbon-pixel-total", `${counts.total.toLocaleString("en-US")} ${counts.total === 1 ? "pixel" : "pixels"}`));
      map.setAttribute("role", "img");
      map.setAttribute("aria-label", `Pixel differences, ${map.width} × ${map.height} pixels`);
      progress.remove();
      legend.replaceChildren(...items);
      panel.append(map);
    }

    function compare() {
      if (signal.aborted) return;
      try {
        if (!job) {
          map = make("canvas", "ribbon-image-map");
          job = imageDifference(sides[0].canvas, sides[1].canvas, map);
        }
        const { done, value } = job.next();
        if (done) publish(value);
        else {
          progress.replaceChildren(`Comparing pixels… ${value}%`);
          frame = win.requestAnimationFrame(compare);
        }
      } catch {
        setView("both");
        note.replaceChildren("Difference is unavailable. This browser could not read or draw the pixels reliably.");
      }
    }
    frame = win.requestAnimationFrame(compare);
  }

  function setView(next) {
    const button = viewButtons.get(next);
    if (disposed || !button || button.disabled) return;
    if (next === "difference") playback?.clock.pause();
    stopAll();
    divider?.dispose();
    note.replaceChildren();
    state.view = next;
    if (next === "divider") showDivider();
    if (next === "difference") showDifference();
    sync();
  }

  // A host takes the tools from the comparison, for the report header.
  function attach(container, host) {
    if (disposed || attached) return;
    attached = true;
    container.append(root);
    if (host && hasTools) {
      tools.remove();
      host.append(tools);
    }
    const layout = (width) => {
      if (disposed) return;
      root.classList.toggle("ribbon-image-stacked", width < 720);
      if (sides.length === 2) {
        state.geometry = imageGeometry(sides[0].canvas, sides[1].canvas, stage.getBoundingClientRect().width);
        if (divider) divider.pixels.style.transform = `scale(${state.geometry.scale})`;
      }
    };
    layout(container.clientWidth);
    observer = new ResizeObserver((entries) => layout(entries[0].contentRect.width));
    observer.observe(container);
  }

  function dispose() {
    if (disposed) return;
    stopAll();
    divider?.dispose();
    playback?.dispose();
    document.removeEventListener("visibilitychange", visibility);
    disposed = true;
    observer?.disconnect();
    root.remove();
    tools.remove();
    for (const s of sides) s.poster.width = s.poster.height = 0;
    handle.changes = 0;
  }

  if (sides.length === 2) {
    state.geometry = imageGeometry(sides[0].canvas, sides[1].canvas, 0);
    const group = make("div", "ribbon-views ribbon-image-views");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", "Image version");
    for (const [name, text] of [["both", "Both"], ["old", "Old"], ["new", "New"], ["divider", "Divider"], ["difference", "Difference"]]) {
      const node = button("ribbon-image-view", text, () => setView(name));
      viewButtons.set(name, node);
      group.append(node);
    }
    if (!state.geometry.eligible) {
      viewButtons.get("divider").disabled = true;
      viewButtons.get("difference").disabled = true;
      stage.append(make("p", "ribbon-image-limit", "Divider and Difference are unavailable because the aligned images exceed 16,000,000 pixels."));
    }
    tools.append(group);
  }
  if (animated.length) {
    if (gif && sides.every((s) => s.canvas.width <= Math.floor(4000000 / s.canvas.height)) &&
        animated.every((s) => s.table?.width === s.canvas.width && s.table.height === s.canvas.height)) {
      playback = gifControls();
    } else nativeControls();
    document.addEventListener("visibilitychange", visibility);
  }
  root.append(...(hasTools ? [tools] : []), stage, note);
  sync();

  const handle = {
    changes: 1,
    get view() { return state.view; },
    get geometry() { return state.geometry; },
    get playing() { return playback?.clock.playing ?? running.length > 0; },
    setView, play: playAll, pause, stop() {
      if (playback) playback.clock.seek(0);
      else if (running.length) stopAll();
    }, attach, dispose,
  };
  return handle;
}

async function mountImages(record, info, signal, gif) {
  if (typeof createImageBitmap !== "function") throw new Error("This browser cannot decode images.");
  const sides = [];
  try {
    for (const key of ["old", "new"]) {
      const side = info.binary[key];
      if (!side) continue;
      signal?.throwIfAborted();
      sides.push({ key, side, bytes: record[key], table: record[key + "GIF"], canvas: await imageCanvas(record[key], side, signal) });
    }
    signal?.throwIfAborted();
    return imageHandle(sides, gif);
  } catch (err) {
    for (const s of sides) s.canvas.width = s.canvas.height = 0;
    throw err;
  }
}

export const reportImages = { inflate: inflateImage, mount: mountImages };
