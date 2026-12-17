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

export const reportGIF = { validate: validateGIF, timeline: gifTimeline };
