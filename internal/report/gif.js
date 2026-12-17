// Optional GIF helpers for the offline report. A bad table disables frame
// selection for this side and leaves the original bytes available for playback.
function validateGIF(table, bytes, side) {
  if (!table || !Array.isArray(table.frames) || side.format !== "gif" ||
      table.frames.length !== side.frames || side.frames < 2 || side.frames > 4096 ||
      bytes.length !== side.size || bytes.length < 13 || bytes.length > 5 * 1024 * 1024) return null;
  const word = (at) => bytes[at] | (bytes[at + 1] << 8);
  const colors = (flags) => flags & 128 ? 6 << (flags & 7) : 0;
  const width = word(6), height = word(8), palette = colors(bytes[10]);
  if (!width || !height || width > Math.floor(4000000 / height) ||
      width !== side.width || height !== side.height || width !== table.width || height !== table.height ||
      palette !== table.palette || palette && bytes[11] >= palette / 3) return null;

  // Walk from the validated GIF header. Only a terminated sub-block can end
  // an image, even if a compressed byte looks like a descriptor or a trailer.
  let at = 13 + palette;
  function skipBlocks() {
    while (at < bytes.length) {
      const length = bytes[at++];
      if (length === 0) return true;
      at += length;
    }
    return false;
  }
  const frames = [];
  let control = 0;
  while (at < bytes.length) {
    const start = at;
    const type = bytes[at++];
    if (type === 0x3b) {
      return !control && frames.length === side.frames ? { width, height, palette, frames } : null;
    }
    if (type === 0x21) {
      const label = bytes[at++];
      if (label === 0xf9) {
        if (control || bytes[at] !== 4 || bytes[at + 1] & 0xf2 || bytes[at + 5] !== 0) return null;
        control = at + 1;
        at += 6;
      } else if (label !== 0xfe && label !== 0xff || !skipBlocks()) return null;
      continue;
    }
    if (type !== 0x2c || at + 9 > bytes.length) return null;
    const x = word(at), y = word(at + 2), w = word(at + 4), h = word(at + 6), flags = bytes[at + 8];
    const local = colors(flags);
    at += 9 + local;
    if (!w || !h || x + w > width || y + h > height || flags & 0x18 || !(local || palette) ||
        bytes[at] < 2 || bytes[at] > 8 || !bytes[at + 1]) return null;
    at++;
    if (!skipBlocks()) return null;
    const delay = control ? word(control + 1) : 0;
    const disposal = control ? bytes[control] >> 2 : 0;
    const transparent = control && bytes[control] & 1 ? bytes[control + 3] : -1;
    control = 0;
    if (transparent >= (local || palette) / 3) return null;
    const restart = transparent < 0 && disposal !== 3 && w === width && h === height;
    const expected = [start, at, x, y, w, h, flags, delay, disposal, transparent, Number(restart)];
    const row = table.frames[frames.length];
    if (!Array.isArray(row) || row.length !== expected.length || expected.some((n, i) => row[i] !== n)) return null;
    frames.push({ start, end: at, x, y, width: w, height: h, flags, delay, disposal, transparent, restart });
  }
  return null;
}

function gifTrack(table) {
  const starts = [];
  let duration = 0;
  if (table?.frames.length > 1) {
    for (const { delay } of table.frames) {
      starts.push(duration);
      duration += delay >= 2 ? delay * 10 : 100;
    }
  }
  return { starts, duration };
}

// Find the first frame that starts after time, or at time if inclusive.
function gifBoundary(starts, time, inclusive = false) {
  let low = 0, high = starts.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (starts[mid] > time || inclusive && starts[mid] === time) high = mid;
    else low = mid + 1;
  }
  return low;
}

function gifTimeline(before, after) {
  const old = gifTrack(before), next = gifTrack(after);
  const starts = [...new Set([...old.starts, ...next.starts])].sort((a, b) => a - b);
  const duration = Math.max(old.duration, next.duration);
  const frame = (track, time) => track.starts.length ? gifBoundary(track.starts, time) - 1 : null;
  return {
    old, new: next, starts, duration,
    at(ms) {
      const time = Math.max(0, Math.min(duration, Math.floor(ms)));
      return { time, old: frame(old, time), new: frame(next, time) };
    },
    previous: (time) => starts[gifBoundary(starts, time, true) - 1] ?? 0,
    next: (time) => starts[gifBoundary(starts, time)] ?? starts.at(-1) ?? 0,
  };
}

// Give the browser a one-frame GIF at the patch's native size. Only the
// screen and the descriptor need edits. Keep the original palettes and LZW.
function gifPatch(bytes, table, index) {
  const { start, end, width, height, transparent } = table.frames[index];
  const header = Uint8Array.from(bytes.subarray(0, 13 + table.palette));
  header[4] = 0x39; // GIF89a for the control extension
  header.set([width, width >> 8, height, height >> 8], 6);
  const control = Uint8Array.of(0x21, 0xf9, 4, transparent < 0 ? 4 : 5, 0, 0, Math.max(0, transparent), 0);
  return new Blob([header, control, Uint8Array.of(0x2c, 0, 0, 0, 0), bytes.subarray(start + 5, end),
    Uint8Array.of(0x3b)], { type: "image/gif" });
}

function gifCanvas({ width, height }, onLost) {
  const canvas = document.createElement("canvas");
  try {
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Missing GIF canvas.");
    ctx.fillStyle = "#237ab4";
    ctx.fillRect(0, 0, 1, 1);
    const { data } = ctx.getImageData(0, 0, 1, 1);
    if (canvas.width !== width || canvas.height !== height || [35, 122, 180, 255].some((v, i) => data[i] !== v)) {
      throw new Error("Unusable GIF canvas.");
    }
    ctx.clearRect(0, 0, 1, 1);
    canvas.addEventListener("contextlost", onLost);
    return ctx;
  } catch (error) {
    canvas.width = canvas.height = 0;
    throw error;
  }
}

function gifCopy(to, from, { x = 0, y = 0, width, height }) {
  if (to.isContextLost?.() || from.isContextLost?.()) throw new Error("Lost GIF canvas.");
  to.clearRect(x, y, width, height);
  to.drawImage(from.canvas, x, y, width, height, x, y, width, height);
}

function gifYield(signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(finish, 0);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
  });
}

// Each side has at most four canvases here, plus the poster and one bitmap.
// current describes work only after a complete seek. The checkpoint describes
// the screen just before a draw, so it needs no disposal or saved rectangle.
function gifSide({ bytes, table }) {
  const { frames, width, height } = table;
  let work, display, saved, checkpoint;
  let current = -1, shown = -1, resume = -1;
  let canCheckpoint = true;
  // Restoration recreates an empty surface. No stored frame index can
  // establish which pixels survived, even when isContextLost() is false again.
  let lost = false;
  const onLost = () => { lost = true; };
  function checkSurface() {
    if (lost || work?.isContextLost?.()) throw new Error("Lost GIF canvas.");
  }

  function disposeFrame(frame) {
    if (frame.disposal === 2) work.clearRect(frame.x, frame.y, frame.width, frame.height);
    if (frame.disposal === 3) gifCopy(work, saved, frame);
  }

  function startAt(target) {
    const forward = current >= 0 && current < target ? current + 1 : 0;
    const start = Math.max(forward, resume <= target ? resume : 0);
    for (let i = target; i >= start; i--) {
      if (frames[i].restart) {
        work.clearRect(0, 0, width, height);
        return i;
      }
    }
    if (start === resume) gifCopy(work, checkpoint, table);
    else if (start === 0) work.clearRect(0, 0, width, height);
    else disposeFrame(frames[current]);
    return start;
  }

  async function compose(target, signal) {
    checkSurface();
    if (current === target) return;
    work ??= gifCanvas(table, onLost);
    const start = startAt(target);
    current = -1;
    for (let i = start; i <= target; i++) {
      signal.throwIfAborted();
      checkSurface();
      if (i > start) disposeFrame(frames[i - 1]);
      if (canCheckpoint && i > 0 && i % 8 === 0 && resume !== i) {
        // A checkpoint is optional. Replay if another surface will not fit.
        if (!checkpoint) {
          try { checkpoint = gifCanvas(table, onLost); } catch { canCheckpoint = false; }
        }
        if (checkpoint) {
          gifCopy(checkpoint, work, table);
          resume = i;
        }
      }
      const frame = frames[i];
      if (frame.disposal === 3) {
        saved ??= gifCanvas(table, onLost);
        gifCopy(saved, work, frame);
      }
      const bitmap = await createImageBitmap(gifPatch(bytes, table, i));
      try {
        signal.throwIfAborted();
        if (bitmap.width !== frame.width || bitmap.height !== frame.height) throw new Error("Unexpected GIF patch dimensions.");
        checkSurface();
        work.drawImage(bitmap, frame.x, frame.y);
      } finally {
        bitmap.close();
      }
      if (i < target) await gifYield(signal);
    }
    current = target;
  }

  function publish() {
    checkSurface();
    display ??= gifCanvas(table, onLost);
    if (shown !== current) gifCopy(display, work, table);
    if (display.isContextLost?.() || work.isContextLost?.()) throw new Error("Lost GIF canvas.");
    shown = current;
    return display.canvas;
  }

  function dispose() {
    for (const ctx of [work, display, saved, checkpoint]) {
      if (!ctx) continue;
      ctx.canvas.removeEventListener("contextlost", onLost);
      ctx.canvas.width = ctx.canvas.height = 0;
    }
  }

  return { compose, publish, dispose };
}

// Only the latest seek can publish. Wait for any outstanding bitmap from a
// cancelled seek before reusing its side. A still or absent side has no work.
function gifController(input, { progress } = {}) {
  const timeline = gifTimeline(input.old?.table, input.new?.table);
  const sides = ["old", "new"].filter((key) => timeline[key].starts.length)
    .map((key) => ({ key, ...gifSide(input[key]) }));
  let active, queued, disposed = false;

  function cancel() {
    clearTimeout(active?.timer);
    clearTimeout(queued?.timer);
    active?.controller.abort();
    queued?.resolve(null);
    queued = null;
  }

  function dispose() {
    disposed = true;
    cancel();
    for (const side of sides) side.dispose();
  }

  async function run(request) {
    const { target, resolve, reject } = request;
    active = request;
    const { signal } = request.controller;
    const jobs = sides.map((side) => side.compose(target[side.key], signal));
    try {
      await Promise.all(jobs);
      if (signal.aborted) return resolve(null);
      const pair = { time: target.time, old: null, new: null };
      for (const side of sides) pair[side.key] = side.publish();
      resolve(pair);
    } catch (error) {
      if (signal.aborted) {
        await Promise.allSettled(jobs);
        resolve(null);
      } else {
        dispose();
        reject(error);
      }
    } finally {
      clearTimeout(request.timer);
      active = null;
      if (queued) {
        const next = queued;
        queued = null;
        run(next);
      }
    }
  }

  function seek(ms) {
    if (disposed) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      if (active) cancel();
      const request = { target: timeline.at(ms), resolve, reject, controller: new AbortController() };
      if (progress) request.timer = setTimeout(() => progress(request.target.time), 150);
      if (active) queued = request;
      else run(request);
    });
  }

  return { timeline, seek, cancel, dispose };
}

// Schedule the next paint only after the current pair has settled. The clock
// keeps running during a decode, so one late pair never creates a backlog.
function gifPlayback(controller, win, update, fail) {
  const { timeline } = controller;
  const same = (a, b) => a.old === b.old && a.new === b.new;
  let shown = timeline.at(0), pending = null;
  let playing = false, disposed = false, origin, frame;

  function present(target, pair) {
    pending = null;
    shown = target;
    if (shown.time === timeline.duration) playing = false;
    if (playing) frame = win.requestAnimationFrame(() => draw(timeline.at(win.performance.now() - origin)));
    update(pair);
  }

  async function draw(target) {
    if (disposed) return;
    if (same(shown, target)) return present(target);
    if (!target.old && !target.new) return present(target, { old: null, new: null });
    pending = target;
    update();
    let pair;
    try {
      pair = await controller.seek(target.time);
    } catch {
      if (pending === target) fail();
      return;
    }
    if (pending === target && pair) present(target, pair);
  }

  function cancel() {
    win.cancelAnimationFrame(frame);
    if (pending) controller.cancel();
    pending = null;
    playing = false;
  }

  return {
    get playing() { return playing; },
    get busy() { return !!pending; },
    get shown() { return shown; },
    get position() { return playing ? shown.time : pending?.time ?? shown.time; },
    play() {
      if (disposed || playing) return;
      const start = pending?.time ?? shown.time;
      const replay = start === timeline.duration;
      if (replay) cancel();
      origin = win.performance.now() - (replay ? 0 : start);
      playing = true;
      if (pending) update();
      else draw(replay ? timeline.at(0) : shown);
    },
    pause() {
      if (disposed) return;
      cancel();
      update();
    },
    seek(ms) {
      if (disposed) return;
      const target = timeline.at(ms);
      if (pending && same(pending, target)) {
        playing = false;
        pending.time = target.time;
        update();
        return;
      }
      cancel();
      draw(target);
    },
    dispose() {
      disposed = true;
      cancel();
      controller.dispose();
    },
  };
}

export const reportGIF = { validate: validateGIF, timeline: gifTimeline, patch: gifPatch, controller: gifController, playback: gifPlayback };
