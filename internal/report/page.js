// The report and the viewer share a module in the offline page. The host supplies
// mount and reads the inert element for a file only when the reader selects it.
function reportBytes(encoded) {
  if (typeof encoded !== "string" || !encoded) throw new Error("Missing data");
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function reportJSON(bytes) {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

export function decodeIndex(encoded) {
  try {
    const index = reportJSON(reportBytes(encoded));
    const { scope, files } = index;
    if (typeof scope.title !== "string" || !Array.isArray(files) || !files.length) throw new Error("Invalid scope or file list");
    const validCount = (n) => Number.isSafeInteger(n) && n >= 0;
    for (const [i, file] of files.entries()) {
      if (file.kind === "summary" && (typeof file.reason !== "string" || !file.reason.trim())) {
        throw new Error("Missing summary reason");
      }
      if (file.counts != null && (!validCount(file.counts.additions) || !validCount(file.counts.removals))) {
        throw new Error("Invalid line counts");
      }
      if (file.ordinal !== i || typeof file.oldName !== "string" || typeof file.newName !== "string" ||
          !["full", "excerpt", "summary"].includes(file.kind) || !validCount(file.changes) ||
          (file.kind === "summary") !== (file.changes === 0)) throw new Error("Invalid file entry");
    }
    return index;
  } catch (cause) {
    throw new Error("The report index is missing or damaged.", { cause });
  }
}

class GzipUnavailable extends Error {}

export async function inflateRecord(encoded, signal) {
  let gzip;
  try {
    gzip = new DecompressionStream("gzip");
  } catch {
    throw new GzipUnavailable("This browser cannot decompress gzip files. Open the report in a browser with gzip support.");
  }
  const stream = new Blob([reportBytes(encoded)]).stream().pipeThrough(gzip, { signal });
  return reportJSON(await new Response(stream).arrayBuffer());
}

// A loader owns the comparison container alone. The picker remains usable after
// a bad record. Each load releases the previous viewer and cancels pending work.
export function createFileLoader(container, { mount, read, inflate = inflateRecord }) {
  let current = null;
  let pending = null;
  let disposed = false;

  function clear() {
    pending?.abort();
    pending = null;
    current?.dispose();
    current = null;
    container.replaceChildren();
  }

  function message(text, role) {
    const note = container.ownerDocument.createElement("p");
    note.setAttribute("role", role);
    note.append(text);
    container.replaceChildren(note);
  }

  async function loadFile(info, options = {}) {
    if (disposed) return null;
    clear();
    if (info.kind === "summary") {
      message(info.reason, "status");
      return null;
    }
    message("Loading file…", "status");
    const task = new AbortController();
    pending = task;
    try {
      const record = await inflate(read(info.ordinal), task.signal);
      if (task.signal.aborted) return null;
      if (record.oldName !== info.oldName || record.newName !== info.newName ||
          (info.kind === "full" ? !Array.isArray(record.edits) : !Array.isArray(record.excerpts))) {
        throw new Error("The record does not match the file index.");
      }
      container.replaceChildren();
      current = mount(container, record, options);
      if (current.changes !== info.changes) throw new Error("Unexpected number of changes.");
      return current;
    } catch (error) {
      if (task.signal.aborted) return null;
      clear();
      message(error instanceof GzipUnavailable ? error.message : "The comparison for this file is missing or damaged.", "alert");
      return null;
    } finally {
      if (pending === task) pending = null;
    }
  }

  function dispose() {
    disposed = true;
    clear();
  }

  return { loadFile, dispose };
}
