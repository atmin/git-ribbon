// Helpers for image previews. They have no imports, so the report can join them
// with its other sources. A record is checked against the index before anything
// can present it.
const imageLimits = { json: 16 * 1024 * 1024, encoded: 24 * 1024 * 1024, bytes: 5 * 1024 * 1024 };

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

function checkImageRecord(record, info) {
  if (!record || typeof record !== "object" || record.ordinal !== info.ordinal ||
      record.oldName !== info.oldName || record.newName !== info.newName || !info.binary) {
    throw new Error("The record does not match the file index.");
  }
  const result = { oldName: record.oldName, newName: record.newName };
  for (const key of ["old", "new"]) {
    const side = info.binary[key];
    if (!side && record[key] !== undefined) throw new Error("Unexpected image bytes");
    result[key] = side ? imageSide(record[key], side) : null;
  }
  return result;
}

// Resolves to the validated names and the bytes of each present side, or null
// for an absent one. The encoded text and the expanded JSON are capped, and the
// stream stops as soon as it passes the cap.
async function inflateImage(encoded, info, signal) {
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
  return checkImageRecord(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(json)), info);
}

export const reportImages = { inflate: inflateImage };
