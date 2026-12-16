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

function fileLabel(info) {
  return info.oldName === info.newName ? info.newName : `${info.newName} (was ${info.oldName})`;
}

function modeLabel(info) {
  if (info.status === "A") return `Added · Mode ${info.newMode}`;
  if (info.status === "D") return `Deleted · Mode ${info.oldMode}`;
  if (info.oldMode !== info.newMode) return `Mode ${info.oldMode} to ${info.newMode}`;
  return info.kind === "summary" ? `Mode ${info.newMode}` : "";
}

// Only the selected record needs a read. The surrounding page keeps its
// controls when the comparison changes, including after a damaged record.
export function startReport(doc, mount) {
  const root = doc.getElementById("ribbon");
  function element(tag, name, text) {
    const node = doc.createElement(tag);
    node.setAttribute("class", "ribbon-" + name);
    if (text) node.append(text);
    return node;
  }

  let index;
  try {
    index = decodeIndex(doc.getElementById("ribbon-index")?.textContent);
  } catch (error) {
    const alert = element("p", "error", error.message);
    alert.setAttribute("role", "alert");
    root.replaceChildren(alert);
    return null;
  }
  const { scope, files } = index;
  const header = element("header", "header");
  const title = element("h1", "title");
  title.append(element("span", "scope", scope.title));
  if (scope.subject) title.append(element("span", "subject", scope.subject));
  const bar = element("div", "bar");
  const choice = element("label", "choice");
  const path = element("span", "path");
  const picker = element("select", "picker");
  picker.setAttribute("aria-label", "File");
  for (const info of files) {
    const option = element("option", "option", `${info.ordinal + 1}. ${fileLabel(info)}`);
    option.setAttribute("value", String(info.ordinal));
    picker.append(option);
  }
  choice.append(path, picker);
  const mode = element("span", "mode");
  bar.append(choice, mode);
  header.append(title, bar);
  const area = element("section", "comparison");
  area.setAttribute("aria-label", "File comparison");
  root.replaceChildren(header, area);
  const loader = createFileLoader(area, {
    mount,
    read: (ordinal) => doc.getElementById("ribbon-file-" + ordinal)?.textContent,
  });

  function selectFile(info) {
    picker.value = String(info.ordinal);
    path.replaceChildren(fileLabel(info));
    const label = modeLabel(info);
    mode.hidden = !label;
    mode.replaceChildren(label);
    root.scrollIntoView({ block: "start" });
    return loader.loadFile(info, { stickyInset: () => header.getBoundingClientRect().height });
  }

  let ready = selectFile(files[0]);
  function pick() {
    const info = files[picker.value];
    if (info) ready = selectFile(info);
  }
  picker.addEventListener("change", pick);
  return {
    get ready() {
      return ready;
    },
    dispose() {
      picker.removeEventListener("change", pick);
      loader.dispose();
      root.replaceChildren();
    },
  };
}
