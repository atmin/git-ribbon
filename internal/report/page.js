// The report and the viewer share a module in the offline page. The host supplies
// mount and reads the inert element for a file only when it needs to display it.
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

const validCount = (n) => Number.isSafeInteger(n) && n >= 0;
const validDimension = (n) => Number.isSafeInteger(n) && n > 0;

// A side is null when absent. An image needs a size and valid pixels. Other
// binary files may know no more than a size.
function validSide(side, image) {
  if (side === null) return true;
  if (!side || typeof side !== "object" || Array.isArray(side)) return false;
  const { size, format, width, height, frames } = side;
  if (size === undefined ? image : !validCount(size) || image && (!size || size > 5242880)) return false;
  if (format === undefined) return !image && width === undefined && height === undefined && frames === undefined;
  return ["png", "jpeg", "gif", "webp"].includes(format) && validDimension(width) && validDimension(height) &&
    width <= Math.floor(16000000 / height) && (format === "gif" ? validDimension(frames) : frames === undefined);
}

// Which sides, old and new, each status has. The modes must agree, as the Go packer requires.
const statusSides = { A: [false, true], D: [true, false], M: [true, true], R: [true, true], C: [true, true] };

function validBinary(file, image) {
  const { old, new: added } = file.binary ?? {};
  const want = Object.hasOwn(statusSides, file.status) ? statusSides[file.status] : null;
  const modeFits = (side, mode) => side ? ["100644", "100755"].includes(mode) : mode === "000000";
  return file.counts == null && !!want && [old, added].every((side, i) => side !== undefined && validSide(side, image) && (side !== null) === want[i]) &&
    modeFits(old, file.oldMode) && modeFits(added, file.newMode);
}

export function decodeIndex(encoded) {
  try {
    const index = reportJSON(reportBytes(encoded));
    const { scope, files } = index;
    if (typeof scope.title !== "string" || !Array.isArray(files) || !files.length) throw new Error("Invalid scope or file list");
    for (const [i, file] of files.entries()) {
      if (file.kind === "image" ? file.changes !== 1 || !validBinary(file, true)
        : file.binary !== undefined && (file.kind !== "summary" || !validBinary(file, false))) {
        throw new Error("Invalid binary metadata");
      }
      if (file.kind === "summary" && (typeof file.reason !== "string" || !file.reason.trim())) {
        throw new Error("Missing summary reason");
      }
      if (file.counts != null && (!validCount(file.counts.additions) || !validCount(file.counts.removals))) {
        throw new Error("Invalid line counts");
      }
      if (file.ordinal !== i || typeof file.oldName !== "string" || typeof file.newName !== "string" ||
          !["full", "excerpt", "summary", "image"].includes(file.kind) || !validCount(file.changes) ||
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

const grouped = (n) => n.toLocaleString("en-US");
const bytesText = (n) => `${grouped(n)} ${n === 1 ? "byte" : "bytes"}`;
const formatNames = { png: "PNG", jpeg: "JPEG", gif: "GIF", webp: "WebP" };

// The change as a percentage of the base, rounded to tenths with halves away
// from zero. Integers keep the ratio exact.
function percentText(diff, base) {
  const tenths = (BigInt(Math.abs(diff)) * 2000n + BigInt(base)) / (2n * BigInt(base));
  const sign = tenths === 0n ? "" : diff < 0 ? "−" : "+";
  return `${sign}${grouped(tenths / 10n)}${tenths % 10n ? "." + tenths % 10n : ""}%`;
}

// The header line of a binary file: the formats, the known sizes and the exact
// byte change. An absent side counts as zero bytes for the change alone, and an
// unknown size is never subtracted. A percentage needs a base that exists and is
// not zero, so a deletion has none. Unavailable values are left out.
function binaryText({ old, new: added }) {
  const sides = [["Old", old], ["New", added]].filter(([, s]) => s);
  const named = sides.filter(([, s]) => s.format);
  let format = [...new Set(named.map(([, s]) => formatNames[s.format]))].join(" → ");
  // A format that only one of two sides has must say which.
  if (sides.length === 2 && named.length === 1) format = `${named[0][0]} ${format}`;
  const sized = sides.filter(([, s]) => s.size !== undefined);
  const sizes = sized.length === 2 ? `${grouped(sized[0][1].size)} → ${bytesText(sized[1][1].size)}`
    : sized.map(([label, s]) => sides.length === 1 ? bytesText(s.size) : `${label} ${bytesText(s.size)}`).join(" · ");
  const parts = [format, sizes];
  const [from, to] = [old, added].map((s) => s ? s.size : 0);
  if (from !== undefined && to !== undefined) {
    const sign = to > from ? "+" : to < from ? "−" : "";
    parts.push(sign + bytesText(Math.abs(to - from)) + (old && added && from > 0 ? ` (${percentText(to - from, from)})` : ""));
  }
  return parts.filter(Boolean).join(" · ");
}

// What the body of a summary or a damaged preview says of each side that has details.
function binaryBreakdown({ old, new: added }) {
  return [["Old", old], ["New", added]].map(([label, s]) => {
    const details = s && [formatNames[s.format], s.width && `${s.width} × ${s.height} px`, s.size !== undefined && bytesText(s.size)].filter(Boolean);
    return details?.length ? `${label}: ${details.join(", ")}` : "";
  }).filter(Boolean);
}

// A loader owns the comparison container alone. The picker remains usable after
// a bad record. Each load releases the previous viewer and cancels pending work.
// The optional images supply inflate(encoded, info, signal, gif), which validates the
// record, and mount(record, info, signal, gif). Mount resolves to a prepared handle
// with changes, attach(container) and dispose(). Nothing is attached after a
// newer load, so a late result is disposed.
export function createFileLoader(container, { mount, read, fetchRecord, inflate = inflateRecord, images = null }) {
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

  function note(text, role) {
    const node = container.ownerDocument.createElement("p");
    node.setAttribute("role", role);
    node.append(text);
    return node;
  }

  function message(text, role, ...more) {
    container.replaceChildren(note(text, role), ...more);
  }

  async function loadFile(info, options = {}) {
    if (disposed) return null;
    clear();
    const known = info.binary ? binaryBreakdown(info.binary).map((text) => note(text, "status")) : [];
    if (info.kind === "summary") {
      message(info.reason, "status", ...known);
      return null;
    }
    message("Loading file…", "status");
    const task = new AbortController();
    pending = task;
    try {
      // Offline records are available synchronously. A history file can
      // receive a new ordinal after the comparison key expires.
      const input = fetchRecord ? await fetchRecord(info, task.signal) : { info, encoded: read(info.ordinal) };
      if (task.signal.aborted) return null;
      if (info.kind === "image") {
        if (!images?.mount) throw new Error("Image previews are unavailable.");
        const record = await images.inflate(input.encoded, input.info, task.signal, images.gif);
        if (task.signal.aborted) return null;
        const prepared = await images.mount(record, input.info, task.signal, images.gif);
        if (task.signal.aborted) {
          prepared?.dispose();
          return null;
        }
        current = prepared;
        if (current.changes !== info.changes) throw new Error("Unexpected number of changes.");
        container.replaceChildren();
        current.attach(container, options.host);
        return current;
      }
      const record = await inflate(input.encoded, task.signal);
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
      const noGzip = error instanceof GzipUnavailable || error?.gzipUnavailable;
      const detail = fetchRecord && (error?.code === "file-unavailable" ? "The file is unavailable in the refreshed comparison."
        : error?.code === "stale" ? "This comparison expired. Retry the file." : "");
      message(noGzip ? error.message : detail || `The ${info.kind === "image" ? "preview" : "comparison"} for this file is missing or damaged.`, "alert", ...known);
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

export function fileIdentity(file) {
  return JSON.stringify([file.oldName, file.newName, file.status]);
}

export const sidebarMinimum = 164;
const sidebarMaximum = 520;

export function sidebarWidthLimit(available) {
  return Math.max(sidebarMinimum, Math.min(sidebarMaximum, Math.floor(available * 0.46)));
}

export function resizeSidebarKey(event, width, setWidth, reset) {
  if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
  const step = event.shiftKey ? 32 : 8;
  switch (event.key) {
    case "ArrowLeft": setWidth(width - step); break;
    case "ArrowRight": setWidth(width + step); break;
    case "Home": setWidth(sidebarMinimum); break;
    case "End": setWidth(sidebarMaximum); break;
    case "Enter": case " ": if (!event.repeat) reset(); break;
    default: return;
  }
  event.preventDefault();
}

// Only fixed SVG paths reach the icon. A test directory can also contain documentation and fixtures.
function fileIcon(path) {
  // DisplayPath quotes paths with tabs, quotes or other escaped characters.
  if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1);
  if (/\.json$/i.test(path)) return ["json", "M7 2C2 2 7 10 2 10c5 0 0 8 5 8M13 2c5 0 0 8 5 8-5 0 0 8-5 8"];
  if (/\.(md|markdown)$/i.test(path)) return ["markdown", "M1 4h18v12H1zM4 13V7l3 3 3-3v6M15 7v6m-2-2 2 2 2-2"];
  if (!/\.([cm]?[jt]sx?|go|rs|py|rb|sh|bash|zsh|html?|css|sql|java|c|cpp|h|hpp|cs|swift|kt|php)$/i.test(path)) {
    return ["file", "M5 2h7l4 4v12H5zM12 2v5h4"];
  }
  if (/(^|\/)(tests?|__tests__)\/|(^|[./_-])(test|spec)[._-]/i.test(path)) {
    return ["test", "M7 2h6M8 2v6L3 16q-1 2 1 2h12q2 0 1-2l-5-8V2M6 13h8"];
  }
  if (/\.[cm]?[jt]sx?$/i.test(path)) {
    const letter = /\.[cm]?tsx?$/i.test(path) ? "M1 5h7M4.5 5v10" : "M8 5v7c0 3-4 4-6 1";
    return ["source", letter + "M18 6c-3-2-7-1-7 1.5s7 2 7 5-4 3.5-7 1.5"];
  }
  return ["source", "M6 5l-5 5 5 5m8-10 5 5-5 5M12 3 8 17"];
}

// A rename or copy needs two Markdown paths. Additions and deletions
// have only one side, even when the index supplies both display names.
export function markdownFile(info) {
  return info.kind === "full" &&
    (info.status === "A" || fileIcon(info.oldName)[0] === "markdown") &&
    (info.status === "D" || fileIcon(info.newName)[0] === "markdown");
}

// Sort a copy by reversed name. Each file shares its longest suffix with one
// of its neighbors. Prefer the end that needs fewer characters to distinguish the pair.
function distinguishEndings(entries) {
  const files = entries.filter((entry) => entry.info);
  for (const file of files) file.reversed = file.chars.slice().reverse().join("");
  files.sort((a, b) => a.reversed < b.reversed ? -1 : a.reversed > b.reversed ? 1 : 0);
  for (let i = 1; i < files.length; i++) {
    const a = files[i - 1];
    const b = files[i];
    let shared = 0;
    while (shared < a.chars.length && a.chars.at(-1 - shared) === b.chars.at(-1 - shared)) shared++;
    let prefix = 0;
    while (prefix < a.chars.length && a.chars[prefix] === b.chars[prefix]) prefix++;
    // Allow eight characters for a file ending or at least three for the visible prefix.
    if (prefix + 8 < shared + 3) continue;
    a.keep = Math.max(a.keep || 0, shared + 3);
    b.keep = Math.max(b.keep || 0, shared + 3);
  }
}

function modeLabel(info) {
  if (info.status === "A") return `Mode ${info.newMode}`;
  if (info.status === "D") return `Mode ${info.oldMode}`;
  if (info.oldMode !== info.newMode) return `Mode ${info.oldMode} to ${info.newMode}`;
  return info.kind === "summary" ? `Mode ${info.newMode}` : "";
}

function reportElement(doc, tag, name, text) {
  const node = doc.createElement(tag);
  node.setAttribute("class", "ribbon-" + name);
  if (text) node.append(text);
  return node;
}

// The report host owns its embedded records and review controls.
export function startReport(doc, mount, review = createReview(), images = null, { filesOpen = true } = {}) {
  const root = doc.getElementById("ribbon");
  let index;
  try {
    index = decodeIndex(doc.getElementById("ribbon-index")?.textContent);
  } catch (error) {
    const alert = reportElement(doc, "p", "error", error.message);
    alert.setAttribute("role", "alert");
    root.replaceChildren(alert);
    return null;
  }
  return mountFiles(root, {
    files: index.files, mount, images, filesOpen,
    read: (ordinal) => doc.getElementById("ribbon-file-" + ordinal)?.textContent,
    attachReview: (reader) => mountReportControls(reader, index, review),
  });
}

// Internal shared file tree and comparison reader. The host supplies its file index and record source.
export function mountFiles(root, {
  files, mount, read, fetchRecord, images = null, inflate, filesOpen = true, scroller = null, attachReview,
  initialPosition, continuous = filesOpen, mergedHeader = false, onClosePanel, onFileChange, onLayout, treePanel,
  treePreference = { width: 225, fitting: false }, onHideDivider,
}) {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const element = (tag, name, text) => reportElement(doc, tag, name, text);
  const viewportTop = () => scroller ? scroller.getBoundingClientRect().top + scroller.clientTop : 0;
  const viewportHeight = () => scroller ? scroller.clientHeight : win.innerHeight;
  const scrollPosition = () => scroller ? scroller.scrollTop : win.scrollY;
  const scrollHeight = () => scroller ? scroller.scrollHeight : doc.documentElement.scrollHeight;
  function scrollBy(distance) {
    if (scroller) scroller.scrollTop += distance;
    else win.scrollBy(0, distance);
  }
  let annotation;
  let disposed = false;
  const locked = () => !!annotation?.locked;

  const statusNames = { A: "Added", C: "Copied", D: "Deleted", R: "Renamed", M: "Modified", T: "Type changed" };
  let total = 0;
  const starts = files.map((info) => {
    const start = total;
    total += info.changes;
    return start;
  });

  function icon(d) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = doc.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 20 20");
    svg.setAttribute("aria-hidden", "true");
    const shape = doc.createElementNS(ns, "path");
    shape.setAttribute("d", d);
    svg.append(shape);
    return svg;
  }

  const header = element("header", "header");
  const bar = element("div", "bar");
  const filesButton = button(`Files (${files.length})`, "files", "M2 3h16v14H2zM8 3v14");
  filesButton.append("Files", element("span", "file-count", String(files.length)));
  filesButton.setAttribute("aria-expanded", "false");
  filesButton.setAttribute("aria-controls", "ribbon-tree");
  const file = element("div", "file");
  const choice = element("label", "choice");
  const ordinal = element("span", "ordinal");
  const path = element("span", "path");
  const picker = element("select", "picker");
  picker.setAttribute("aria-label", "Choose a changed file");
  for (const info of files) {
    const counts = info.counts ? `+${info.counts.additions} −${info.counts.removals}` : "Line counts unavailable";
    const label = `${info.ordinal + 1}. ${fileLabel(info)} · ${statusNames[info.status]} · ${counts}`;
    const option = element("option", "option", label);
    option.setAttribute("value", String(info.ordinal));
    picker.append(option);
  }
  choice.append(ordinal, path, icon("m5 8 5 5 5-5"), picker);
  // Binary entries step between files here, as text entries step between changes.
  const fileNav = element("div", "filenav");
  fileNav.hidden = true;
  const previousFile = button("Previous file", "previous-file", "m12 5-5 5 5 5");
  const nextFile = button("Next file", "next-file", "m8 5 5 5-5 5");
  previousFile.setAttribute("aria-keyshortcuts", "ArrowLeft");
  nextFile.setAttribute("aria-keyshortcuts", "ArrowRight");
  fileNav.append(previousFile, nextFile);
  const status = element("span", "status");
  const mode = element("span", "mode");
  const delta = element("span", "delta");
  file.append(choice, fileNav, status, mode, delta);

  const formatNote = element("span", "format-note");
  formatNote.setAttribute("role", "status");
  const rendered = button("Rendered", "rendered", "M10 5Q6 2 2 4v12q4-2 8 1 4-3 8-1V4q-4-2-8 1v12");
  rendered.append(element("span", "caption", "Rendered"));
  const views = element("div", "views");
  const split = button("Side by side", "split", "M3 3h14v14H3zM10 3v14");
  const unified = button("Unified", "unified", "M3 3h14v14H3zM3 10h14");
  split.append(element("span", "caption", "Split"));
  unified.append(element("span", "caption", "Unified"));
  views.append(split, unified);
  // An image takes the place of the text views here with its own tools.
  const slot = element("div", "slot");
  slot.hidden = true;
  const steps = element("div", "steps");
  const counter = element("span", "counter");
  counter.setAttribute("role", "group");
  const previous = button("Previous change", "previous", "M10 16V4m-5.5 5.5L10 4l5.5 5.5");
  const next = button("Next change", "next", "M10 4v12m-5.5-5.5L10 16l5.5-5.5");
  previous.setAttribute("aria-keyshortcuts", "ArrowUp");
  next.setAttribute("aria-keyshortcuts", "ArrowDown");
  steps.append(counter, previous, next);
  if (!onClosePanel) bar.append(filesButton);
  bar.append(file, formatNote, rendered, views, slot, steps);
  const area = element("section", "comparison");
  area.setAttribute("tabindex", "-1");
  area.setAttribute("aria-label", "File comparison");
  area.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight ArrowUp ArrowDown");
  const workspace = element("div", "workspace");
  const tree = treePanel ?? element("nav", "tree");
  tree.setAttribute("id", "ribbon-tree");
  tree.setAttribute("aria-label", "Changed files");
  tree.hidden = true;
  const paths = element("div", "paths");
  tree.replaceChildren(paths);
  const divider = element("div", "divider");
  divider.setAttribute("role", "separator");
  divider.setAttribute("tabindex", "0");
  divider.setAttribute("aria-orientation", "vertical");
  divider.setAttribute("aria-controls", "ribbon-tree");
  divider.setAttribute("aria-label", "Files width");
  divider.setAttribute("title", "Drag to resize Files. Double-click or press Enter to fit or restore.");
  divider.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight Home End Enter Space");
  if (treePanel) tree.remove();
  workspace.append(tree, divider);
  if (mergedHeader) workspace.append(header);
  workspace.append(area);
  root.classList.toggle("ribbon-bounded", !!scroller);
  if (scroller) root.style.setProperty("--ribbon-viewport-height", viewportHeight() + "px");
  root.replaceChildren(...(mergedHeader ? [] : [header]), workspace);

  function button(label, name, d) {
    const node = element("button", name);
    node.setAttribute("type", "button");
    node.setAttribute("aria-label", label);
    node.setAttribute("title", label);
    node.append(icon(d));
    return node;
  }

  // Group adjacent paths in report order. A file and a folder can share a name
  // when a comparison replaces one with the other.
  const leaves = [];
  function buildTree() {
    const entries = [];
    const segmenter = Intl.Segmenter && new Intl.Segmenter();
    const characters = (name) => segmenter ? Array.from(segmenter.segment(name), (part) => part.segment) : [name];
    for (const info of files) {
      const parts = info.newName.split("/");
      const name = parts.pop();
      let items = entries;
      for (const part of parts) {
        const last = items.at(-1);
        if (!last?.items || last.name !== part) items.push({ name: part, items: [] });
        items = items.at(-1).items;
      }
      items.push({ name, info, chars: characters(name) });
    }

    // Let flexbox shorten the stem as the tree narrows. Keep the full text for
    // copying and for measuring the width that would show every visible name.
    function basename(chars, keep = 0) {
      const split = Math.max(5, chars.length - Math.max(8, keep));
      const label = element("span", "basename");
      label.append(element("span", "stem", chars.slice(0, split).join("")), element("span", "ending", chars.slice(split).join("")));
      return label;
    }

    function branch(parent, entries, ancestors) {
      distinguishEndings(entries);
      for (let { name, items, info, chars, keep } of entries) {
        if (info) {
          const label = fileLabel(info) + " · " + statusNames[info.status];
          const [type, shape] = fileIcon(info.newName);
          const leaf = button(label, "leaf", shape);
          leaf.setAttribute("data-type", type);
          const code = element("span", "code", info.status);
          code.setAttribute("data-status", info.status);
          leaf.append(basename(chars, keep), code);
          click(leaf, () => selectFile(info.ordinal));
          leaves[info.ordinal] = { leaf, ancestors };
          parent.append(leaf);
          continue;
        }
        while (items.length === 1 && items[0].items) {
          name += "/" + items[0].name;
          items = items[0].items;
        }
        const folder = button(name, "folder", "m6 3 7 7-7 7");
        folder.append(icon("M1 5q0-2 2-2h5l2 2h7q2 0 2 2v8q0 2-2 2H3q-2 0-2-2Z"), basename(characters(name)));
        const group = element("div", "branch");
        function expand(open) {
          const changed = group.hidden === open;
          group.hidden = !open;
          folder.setAttribute("aria-expanded", String(open));
          if (changed && treePreference.fitting) sizeTree();
        }
        expand(true);
        listen(folder, "click", () => expand(group.hidden));
        parent.append(folder, group);
        branch(group, items, [...ancestors, expand]);
      }
    }
    branch(paths, entries, []);
  }

  let treeWidth;
  let workspaceWidth;
  let drag;
  let reflow;
  divider.setAttribute("aria-valuemin", String(sidebarMinimum));

  function fitWidth() {
    // Measure the whole visible tree once, including indentation, icons and status.
    const extra = tree.getBoundingClientRect().width - paths.getBoundingClientRect().width;
    paths.classList.add("ribbon-measure");
    const width = Math.ceil(paths.getBoundingClientRect().width + extra);
    paths.classList.remove("ribbon-measure");
    return width;
  }

  function cancelReflow() {
    if (reflow) win.cancelAnimationFrame(reflow.frame);
    reflow = null;
  }

  // The viewers observe their new widths after layout and can switch between
  // Split and Unified before the next frame. Keep the same file until then.
  function waitForLayout() {
    if (reflow) win.cancelAnimationFrame(reflow.frame);
    else reflow = {
      anchor: drag?.anchor ?? handle?.anchor(),
      offset: browsing && !handle && !destination ? readingPosition().offset : undefined,
    };
    reflow.frame = win.requestAnimationFrame(() => {
      reflow.frame = win.requestAnimationFrame(restoreReadingLine);
    });
  }

  function restoreReadingLine() {
    const { anchor, offset } = reflow;
    measureHeader();
    compensate();
    if (anchor) handle.restore(anchor);
    else if (offset !== undefined) restoreSectionOffset(offset);
    rememberChange();
    reflow = null;
    pin();
  }

  function stackedLayout(available = workspace.clientWidth || root.clientWidth) {
    return scroller && available > 0 ? available <= 700 : win.matchMedia("(max-width: 700px)").matches;
  }

  function sizeTree(width) {
    const available = workspace.clientWidth || root.clientWidth;
    const stacked = stackedLayout(available);
    const preserve = browsing || handle;
    if (preserve && workspaceWidth && !destination && (available !== workspaceWidth || treeOpen && stacked !== divider.hidden)) {
      // The window already has its new width. Read the line with the old
      // wrapping and tree position before applying the new layout.
      workspace.style.width = workspaceWidth + "px";
      waitForLayout();
      workspace.style.width = "";
    }
    workspaceWidth = available;
    workspace.classList.toggle("ribbon-stacked", treeOpen && stacked);
    const hideDivider = !treeOpen || stacked;
    if (hideDivider && !divider.hidden && doc.activeElement === divider) onHideDivider?.();
    divider.hidden = hideDivider;
    if (divider.hidden) {
      endDrag();
      return;
    }
    const maximum = sidebarWidthLimit(available);
    const clamp = (n) => Math.max(sidebarMinimum, Math.min(maximum, Math.round(n)));
    if (width !== undefined) {
      treePreference.width = clamp(width);
      treePreference.fitting = false;
    }
    const next = clamp(treePreference.fitting ? fitWidth() : treePreference.width);
    divider.setAttribute("aria-valuemax", String(maximum));
    if (next === treeWidth) return;
    if (handle && !destination && live.get(selected)?.text === handle) waitForLayout();
    treeWidth = next;
    workspace.style.setProperty("--ribbon-tree-width", next + "px");
    divider.setAttribute("aria-valuenow", String(next));
    divider.setAttribute("aria-valuetext", next + " pixels");
    if (onLayout) measureHeader();
  }

  function toggleFit() {
    if (divider.hidden || locked()) return;
    treePreference.fitting = !treePreference.fitting;
    sizeTree();
  }

  function adjustTree(event) {
    if (!divider.hidden && !locked()) resizeSidebarKey(event, treeWidth, sizeTree, toggleFit);
  }

  function endDrag(event) {
    if (!drag || event && event.pointerId !== drag.id) return;
    const { id } = drag;
    drag = null;
    divider.classList.remove("ribbon-dragging");
    if (divider.hasPointerCapture(id)) divider.releasePointerCapture(id);
  }

  function showLeaf(index) {
    const { leaf, ancestors } = leaves[index];
    for (const expand of ancestors) expand(true);
    leaf.setAttribute("aria-current", "true");
    scrollLeaf(leaf);
  }

  function scrollLeaf(leaf) {
    const box = tree.getBoundingClientRect();
    const row = leaf.getBoundingClientRect();
    if (!row.height) return;
    if (row.top < box.top) tree.scrollTop += row.top - box.top;
    else if (row.bottom > box.bottom) tree.scrollTop += row.bottom - box.bottom;
  }

  function describeFile(info, path, status, mode, delta) {
    const slash = info.newName.lastIndexOf("/") + 1;
    path.replaceChildren(element("span", "directory", info.newName.slice(0, slash)), element("strong", "name", info.newName.slice(slash)));
    if (info.oldName !== info.newName) {
      const former = ` (was ${info.oldName})`;
      path.append(mergedHeader ? element("span", "former-path", former) : former);
    }
    path.setAttribute("title", fileLabel(info));
    status.replaceChildren(statusNames[info.status]);
    const label = modeLabel(info);
    mode.hidden = !label;
    mode.replaceChildren(label);
    delta.classList.toggle("ribbon-binary", !!info.binary);
    if (info.binary) {
      delta.replaceChildren(binaryText(info.binary));
    } else if (info.counts) {
      delta.replaceChildren(element("span", "added", "+" + info.counts.additions), element("span", "removed", "−" + info.counts.removals));
    } else {
      delta.replaceChildren("Line counts unavailable");
    }
  }

  function showFile(info) {
    picker.value = String(info.ordinal);
    if (mergedHeader) picker.setAttribute("title", fileLabel(info));
    if (treeOpen) showLeaf(info.ordinal);
    if (browsing && !mergedHeader) return;
    ordinal.replaceChildren(`${info.ordinal + 1} / ${files.length}`);
    file.classList.toggle("ribbon-file-binary", !!info.binary);
    describeFile(info, path, status, mode, delta);
  }

  function showView(view, canSplit) {
    split.disabled = !canSplit;
    unified.disabled = !view;
    split.setAttribute("aria-pressed", String(view === "split"));
    unified.setAttribute("aria-pressed", String(view === "unified"));
  }

  let selected = 0;
  let active = -1;
  let handle = null;
  let wantedView = "split";
  let wantRendered = true;
  let request = 0;
  let ready;
  let afterRead = null;

  function setDisabled(button, disabled) {
    if (disabled && !button.disabled && doc.activeElement === button) area.focus({ preventScroll: true });
    button.disabled = disabled;
  }

  function showRendering() {
    const entry = live.get(selected);
    const available = markdownFile(files[selected]) && (!entry?.loaded || !!entry.text);
    const error = entry?.text?.renderError || "";
    setDisabled(rendered, !available || !entry?.text || !!error);
    rendered.hidden = !available;
    rendered.setAttribute("aria-pressed", String(entry?.text?.rendered ?? wantRendered));
    formatNote.hidden = !error;
    formatNote.replaceChildren(error);
  }

  function setRendering(value) {
    const atStart = browsing && Math.abs(sectionTop(selected) - inset) <= 1;
    wantRendered = value;
    // Restore the selected file's line before changing heights above it.
    handle?.setRendered(value);
    for (const entry of live.values()) {
      if (entry.index !== selected && entry.markdown) entry.text?.setRendered(value);
    }
    showRendering();
    if (browsing) measureHeader();
    compensate();
    pin(atStart);
    rememberChange();
  }

  function showChange(index) {
    active = index;
    const before = starts[selected];
    const label = active < 0 ? `${total} ${total === 1 ? "change" : "changes"}` : `${before + active + 1} / ${total}`;
    counter.replaceChildren(label);
    counter.setAttribute("aria-label", active < 0 ? label : `Change ${before + active + 1} of ${total}`);
    setDisabled(previous, locked() || before + Math.max(active, 0) === 0);
    setDisabled(next, locked() || before + (active < 0 ? files[selected].changes : active + 1) === total);
  }

  function showFiles() {
    fileNav.hidden = !files[selected].binary;
    setDisabled(previousFile, locked() || selected === 0);
    setDisabled(nextFile, locked() || selected === files.length - 1);
  }

  // A light section stands in for each distant file. Only sections near the
  // viewport and the owner of an open editor need a loader and a viewer.
  const live = new Map();
  const expanded = new Map();
  let sections = [];
  let browsing = false;
  let treeOpen = false;
  let frame;
  let observer;
  let inset = 0;
  let position;
  let lastScroll;
  let destination = null;

  function measureHeader() {
    const height = header.getBoundingClientRect().height;
    workspace.style.setProperty("--ribbon-header-height", height + "px");
    const stacked = stackedLayout();
    const treeInset = treeOpen && stacked ? tree.getBoundingClientRect().height : 0;
    if (mergedHeader) workspace.style.setProperty("--ribbon-tree-inset", treeInset + "px");
    inset = height + treeInset;
    workspace.style.setProperty("--ribbon-inset", inset + "px");
    onLayout?.({ height, width: treeOpen && !stacked ? treeWidth : undefined, stacked: treeOpen && stacked });
  }

  function sectionTop(index) {
    const boundary = mergedHeader ? live.get(index)?.head?.getBoundingClientRect().height ?? 0 : 0;
    return sections[index].getBoundingClientRect().top - viewportTop() + boundary;
  }

  // A correction to the document scroll leaves the reading line in place.
  // Record the new scroll position before the viewer tracks the next frame.
  function rememberChange() {
    if (!destination) live.get(selected)?.text?.activate(active);
  }

  // Keep the document offset of the current file, separate from the user's
  // scroll. A late load or a resize above this file can change that offset.
  function offset() {
    return sectionTop(selected) + scrollPosition() - inset;
  }

  function compensate(before = scrollPosition()) {
    if (!browsing || position === undefined) return;
    const delta = offset() - position;
    if (Math.abs(delta) < 0.5) return;
    position += delta;
    // At the end, shrinking a section can clamp the scroll before the
    // observer runs. Count that movement toward the correction.
    if (delta < 0 && before < lastScroll && scrollPosition() + viewportHeight() >= scrollHeight() - 1) {
      before = Math.min(lastScroll, before - delta);
    }
    const distance = before + delta - scrollPosition();
    if (Math.abs(distance) >= 0.5) scrollBy(distance);
    if (before === lastScroll) {
      rememberChange();
      lastScroll = scrollPosition();
    }
  }

  function release(entry) {
    const { index, node, loader, comment } = entry;
    live.delete(index);
    if (node) {
      observer.unobserve(node);
      if (entry.loaded) node.style.height = node.getBoundingClientRect().height + "px";
      annotation?.release(comment);
    }
    loader.dispose();
    if (entry.imageToolsHome) entry.slot.remove();
    node?.replaceChildren();
  }

  function sectionHeader(entry, info) {
    if (mergedHeader && info.ordinal === 0) return null;
    const head = element("div", "section-head");
    if (mergedHeader) {
      head.append(element("span", "ordinal", String(info.ordinal + 1)), element("span", "path", fileLabel(info)));
      head.setAttribute("title", fileLabel(info));
      return head;
    }
    const path = element("span", "path");
    const status = element("span", "status");
    const mode = element("span", "mode");
    const delta = element("span", "delta");
    describeFile(info, path, status, mode, delta);
    head.append(element("span", "ordinal", String(info.ordinal + 1)), path, status, mode, delta);
    if (info.binary && annotation) {
      entry.comment = annotation.fileButton();
      head.append(entry.comment);
    }
    if (info.kind === "image") {
      entry.slot = element("div", "slot");
      entry.slot.hidden = true;
      head.append(entry.slot);
    }
    return head;
  }

  function showImageTools(entry, former) {
    if (!mergedHeader || !browsing) return;
    if (former && former !== entry && former.imageToolsHome) {
      former.slot.remove();
      former.imageToolsHome.append(former.slot);
    }
    if (entry.imageToolsHome && !slot.contains(entry.slot)) {
      const focused = doc.activeElement;
      entry.slot.remove();
      slot.append(entry.slot);
      if (focused && entry.slot.contains(focused) && doc.activeElement !== focused) {
        focused.focus({ preventScroll: true });
      }
    }
    slot.hidden = !entry.imageToolsHome || entry.slot.hidden;
  }

  function load(index) {
    if (live.has(index)) return live.get(index);
    const info = files[index];
    const node = sections[index];
    const body = node ? element("div", "body") : area;
    const entry = { index, node, body, slot: node ? null : slot, markdown: markdownFile(info) };
    live.set(index, entry);
    if (node) {
      entry.head = sectionHeader(entry, info);
      node.inert = locked() && index !== selected;
      if (mergedHeader && info.kind === "image") {
        entry.slot = element("div", "slot");
        entry.slot.hidden = true;
        entry.imageToolsHome = element("div", "image-tools-home");
        entry.imageToolsHome.append(entry.slot);
      }
      node.replaceChildren(...[entry.head, entry.imageToolsHome, body].filter(Boolean));
      observer.observe(node);
      if (!expanded.has(index)) expanded.set(index, new Set());
    }
    const current = () => live.get(index) === entry;
    const ownsScroll = () => current() && selected === index;
    entry.loader = createFileLoader(body, {
      mount,
      images,
      read,
      fetchRecord,
      inflate,
    });
    entry.ready = entry.loader.loadFile(info, {
      view: wantedView, controls: false, keys: false, paneHeaders: false, trackScroll: true,
      scroller, host: entry.slot, ownsScroll: () => !reflow && ownsScroll(),
      // Inflation can finish after the reader has changed the preference.
      get rendered() { return entry.markdown && wantRendered; },
      onViewMarkup(change) {
        if (!current() || !entry.text || locked() && !ownsScroll()) return;
        cancelReflow();
        if (!ownsScroll()) follow(index);
        setRendering(false);
        entry.text.goTo(change);
        pin();
        if (!locked()) area.focus({ preventScroll: true });
      },
      fold: node && { expanded: expanded.get(index) },
      stickyInset: () => viewportTop() + (node
        ? inset + (mergedHeader ? 0 : entry.head.getBoundingClientRect().height)
        : header.getBoundingClientRect().height),
      onViewChange(view, canSplit) {
        entry.view = view;
        entry.canSplit = canSplit;
        if (ownsScroll()) showView(view, canSplit);
      },
      onActiveChange(change) {
        if (ownsScroll() && !destination && !reflow) showChange(change);
      },
      ...(annotation && {
        lineActionLabel: "Add comment",
        onLineAction(ranges) {
          if (!current() || locked()) return;
          if (!ownsScroll()) follow(index);
          annotation.openEditor(ranges);
        },
      }),
    }).then((viewer) => {
      if (!current()) return null;
      entry.loaded = true;
      entry.viewer = viewer;
      entry.failed = !viewer && info.kind !== "summary";
      if (entry.failed && fetchRecord) {
        const retry = element("button", "retry-file", "Retry file");
        retry.setAttribute("type", "button");
        body.append(retry);
      }
      entry.text = info.kind === "image" ? null : viewer;
      if (entry.slot) entry.slot.hidden = !entry.slot.children.length;
      if (entry.text) {
        entry.text.setView(wantedView);
        annotation?.renderMarkers(entry);
      }
      if (ownsScroll()) {
        showRendering();
        if (entry.imageToolsHome) showImageTools(entry);
      }
      if (node) {
        const before = scrollPosition();
        node.style.height = "";
        if (mergedHeader && ownsScroll()) measureHeader();
        compensate(before);
        schedule();
      }
      return viewer;
    });
    return entry;
  }

  // Find the last header that has reached a given vertical position. Search
  // the section boxes, since sticky headers move within them.
  function fileAt(y) {
    let low = 0;
    let high = files.length;
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2);
      if (sectionTop(mid) <= y) low = mid;
      else high = mid;
    }
    return low;
  }

  function trimWindow() {
    const margin = viewportHeight() / 2;
    const first = fileAt(-margin);
    const last = fileAt(viewportHeight() + margin);
    for (const entry of live.values()) {
      if (entry.index !== selected && (entry.index < first || entry.index > last)) release(entry);
    }
    return { first, last };
  }

  function updateWindow() {
    frame = undefined;
    if (disposed || !browsing || reflow) return;
    compensate();
    if (lastScroll !== scrollPosition() && !locked()) {
      // A resize can round several section heights to fractional pixels.
      // Keep the current header until a sliver of the previous file is visible.
      const index = fileAt(inset + 0.5);
      if (index > selected || index < selected && sectionTop(selected) > inset + 2) follow(index);
    }
    if (!locked()) lastScroll = scrollPosition();
    const { first, last } = trimWindow();
    for (let i = first; i <= last; i++) load(i);
  }

  function schedule() {
    if (browsing && frame === undefined) frame = win.requestAnimationFrame(updateWindow);
  }

  function clearWindow() {
    endDrag();
    cancelReflow();
    for (const entry of live.values()) release(entry);
    observer?.disconnect();
    if (frame !== undefined) win.cancelAnimationFrame(frame);
    frame = position = undefined;
    sections = [];
    area.replaceChildren();
  }

  function toggleFiles() {
    changeLayout(!browsing, !browsing);
  }

  function changeLayout(readContinuously, showTree, applyLayout) {
    if (locked()) return;
    if (readContinuously === browsing) {
      if (browsing) waitForLayout();
      applyLayout?.();
      setTreeOpen(showTree);
      if (treeOpen) showLeaf(selected);
      resizeReader();
      if (browsing) {
        measureHeader();
        compensate();
      }
      return;
    }
    const saved = readingPosition();
    const { anchor } = saved;
    const first = !browsing && !annotation?.highlighted && anchor && handle?.lineAt(anchor.side, 1)?.getBoundingClientRect();
    const atFirst = first && first.top >= viewportTop() + header.getBoundingClientRect().height - 1 && first.top < viewportTop() + viewportHeight();
    const box = live.get(selected)?.body.getBoundingClientRect();
    const start = !browsing && scrollPosition() <= 1;
    const fits = box?.height > 0 && box.bottom <= viewportTop() + viewportHeight() + 1;
    clearWindow();
    applyLayout?.();
    setReadingMode(readContinuously, showTree);
    selectFile(selected, false, null, { ...saved, atFirst, start: start && fits });
  }

  function readingPosition() {
    const entry = live.get(selected);
    const saved = destination ?? entry?.restoreTarget;
    const anchor = reflow?.anchor ?? handle?.anchor() ?? saved?.anchor;
    const offset = saved?.offset ?? (browsing ? Math.max(0, inset - sectionTop(selected)) : scrollPosition());
    const imageView = files[selected].kind === "image" ? entry?.viewer?.view ?? saved?.imageView : undefined;
    return {
      ordinal: selected, identity: fileIdentity(files[selected]), anchor, offset,
      change: active >= 0 ? active : saved?.change ?? active, view: wantedView, rendered: wantRendered, imageView,
    };
  }

  function restoreSectionOffset(offset) {
    const top = sectionTop(selected);
    const height = sections[selected].getBoundingClientRect().bottom - viewportTop() - top;
    scrollBy(top - inset + Math.min(offset, Math.max(0, height - 2)));
  }

  function setTreeOpen(open) {
    treeOpen = open;
    filesButton.setAttribute("aria-expanded", String(treeOpen));
    workspace.classList.toggle("ribbon-tree-open", treeOpen);
    tree.hidden = !treeOpen;
    if (treeOpen && !leaves.length) buildTree();
  }

  function setReadingMode(open, showTree) {
    browsing = open;
    setTreeOpen(showTree);
    workspace.classList.toggle("ribbon-browsing", browsing);
    file.hidden = picker.hidden = browsing && !mergedHeader;
    if (browsing) {
      sections = files.map((info) => {
        const node = element("section", "section");
        node.setAttribute("data-index", info.ordinal);
        node.setAttribute("aria-label", fileLabel(info));
        node.style.height = (info.kind === "image" ? 420 : info.kind === "summary" ? 110 : 220) + "px";
        area.append(node);
        return node;
      });
      let treeHeight = tree.getBoundingClientRect().height;
      observer = new ResizeObserver((entries) => {
        if (disposed || !browsing) return;
        measureHeader();
        if (entries.some((entry) => entry.target === tree)) {
          const height = tree.getBoundingClientRect().height;
          if (treeOpen && height !== treeHeight) scrollLeaf(leaves[selected].leaf);
          treeHeight = height;
        }
        compensate();
        schedule();
      });
      observer.observe(header);
      observer.observe(tree);
    }
    sizeTree();
    if (mergedHeader) measureHeader();
  }

  // Centering a line near the start of a short file can put the previous
  // file back under the header. Clamp the jump to this file's start.
  function pin(start = false) {
    if (!browsing) return;
    const distance = sectionTop(selected) - inset;
    if ((start && distance < 0) || distance > 0) {
      scrollBy(distance);
      rememberChange();
    }
    lastScroll = scrollPosition();
    schedule();
  }

  // Scroll and controls inside a neighbor can make it current without any jump.
  function follow(index, target = null) {
    cancelReflow();
    const info = files[index];
    const id = ++request;
    const former = live.get(selected);
    if (index !== selected) {
      former?.viewer?.pause?.();
      annotation?.leaveFile(former);
    }
    leaves[selected]?.leaf.removeAttribute("aria-current");
    sections[selected]?.classList.remove("ribbon-current");
    selected = index;
    sections[selected]?.classList.add("ribbon-current");
    destination = target;
    if (!target) afterRead = null;
    // Focus must not fall to the page when a focused control goes away.
    if (slot.contains(doc.activeElement) || (info.binary ? views : fileNav).contains(doc.activeElement)) area.focus({ preventScroll: true });
    views.hidden = (!browsing || mergedHeader) && !!info.binary;
    slot.hidden = true;
    showRendering();
    showFile(info);
    showFiles();
    if (browsing) {
      measureHeader();
      position = offset();
      if (target) {
        pin(true);
        // Rapid choices can start many decodes before the next animation frame.
        trimWindow();
      }
    } else {
      if (former) release(former);
      if (scroller) scrollBy(-scrollPosition());
      else root.scrollIntoView({ block: "start" });
    }
    const entry = load(index);
    showImageTools(entry, former);
    if (browsing && mergedHeader) {
      measureHeader();
      compensate();
    }
    handle = entry.text;
    showView(entry.view, !!entry.canSplit);
    const current = entry.loaded && !entry.viewer ? -1 : handle?.active >= 0 ? handle.active : info.changes ? 0 : -1;
    if (!target && handle?.active < 0) handle.activate(current);
    else showChange(target?.change >= 0 ? target.change : current);
    ready = entry.ready.then((viewer) => {
      if (id !== request) return null;
      handle = entry.text;
      const complete = afterRead;
      afterRead = null;
      if (entry.failed && target) entry.restoreTarget = target;
      destination = null;
      if (handle) {
        if (target) {
          handle.goTo(active);
          // At the start of the file the center can fall in the trailing
          // context. Keep that fold closed while the first line is visible.
          const { anchor } = target;
          const keepStart = target.atFirst && anchor && handle.lineAt(anchor.side, 1) && !handle.lineAt(anchor.side, anchor.line);
          if (anchor && !keepStart) handle.restore(anchor);
          // The leading fold sits above the Split body that goTo centers.
          const leading = !target.anchor && !active && handle.folds.some((f) => f.key === "start" && !f.expanded);
          pin(target.start || leading || keepStart);
        } else if (handle.active < 0) handle.activate(active);
      } else {
        if (!viewer) {
          showView(null, false);
          showChange(-1);
        }
        if (target?.imageView) viewer?.setView?.(target.imageView);
        if (target?.offset && !entry.failed) {
          if (browsing) restoreSectionOffset(target.offset);
          else scrollBy(target.offset - scrollPosition());
          lastScroll = scrollPosition();
          schedule();
        }
      }
      complete?.(viewer);
      onFileChange?.(info, entry.failed ? "error" : "ready");
      return viewer;
    });
    onFileChange?.(info, "loading-file");
  }

  function selectFile(index, backwards = false, complete = null, target = null) {
    if (locked()) {
      picker.value = String(selected);
      return;
    }
    const info = files[index];
    if (!info) return;
    annotation?.beforeSelect();
    afterRead = complete;
    follow(index, target ?? { change: backwards || !info.changes ? info.changes - 1 : 0 });
  }

  function step(direction) {
    cancelReflow();
    afterRead = null;
    const target = active + direction;
    if (active >= 0 && target >= 0 && target < files[selected].changes) {
      if (handle && !destination) {
        handle.goTo(target);
        pin();
      } else if (destination) {
        destination.anchor = null;
        destination.start = false;
        showChange(target);
      } else {
        follow(selected, { change: target });
      }
      return;
    }
    let index = selected + direction;
    while (files[index] && !files[index].changes) index += direction;
    selectFile(index, direction < 0);
  }

  function keydown(event) {
    if (event.defaultPrevented || event.isComposing) return;
    if (annotation?.keydown(event)) return;
    if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
    const target = event.target;
    if (browsing && event.key === "Escape" && !target?.isContentEditable && doc.getSelection()?.isCollapsed !== false) {
      if (onClosePanel) onClosePanel();
      else {
        toggleFiles();
        filesButton.focus({ preventScroll: true });
      }
      event.preventDefault();
      return;
    }
    if (target !== area && target !== scroller && (scroller || target !== doc && target !== doc.body && target !== doc.documentElement)) return;
    const selection = doc.getSelection();
    if (target?.isContentEditable || (selection && !selection.isCollapsed)) return;
    switch (event.key) {
      case "ArrowUp": step(-1); break;
      case "ArrowDown": step(1); break;
      case "ArrowLeft": selectFile(selected - 1, true); break;
      case "ArrowRight": selectFile(selected + 1); break;
      default: return;
    }
    event.preventDefault();
  }

  const listeners = [];
  function listen(node, type, fn) {
    node.addEventListener(type, fn);
    listeners.push(() => node.removeEventListener(type, fn));
  }
  function click(node, fn) {
    listen(node, "click", (event) => {
      fn();
      if (event.detail > 0 && doc.activeElement !== area) area.focus({ preventScroll: true });
    });
  }
  annotation = attachReview?.({
    root, doc, win, header, area, fileNav, files, live, element, button, icon, listen,
    get selected() { return selected; },
    get handle() { return handle; },
    get browsing() { return browsing; },
    cancelReflow, selectFile, follow, pin, clearVisit() { afterRead = null; },
    syncLock() {
      picker.disabled = filesButton.disabled = tree.inert = divider.inert = locked();
      if (locked()) endDrag();
      for (const entry of live.values()) {
        if (entry.node) entry.node.inert = locked() && entry.index !== selected;
        if (entry.comment) entry.comment.disabled = locked();
      }
      schedule();
      showChange(active);
      showFiles();
    },
  });
  header.append(bar);

  if (!onClosePanel) click(filesButton, toggleFiles);
  listen(scroller ?? win, "scroll", schedule);
  function resizeReader() {
    if (disposed) return;
    if (scroller) root.style.setProperty("--ribbon-viewport-height", viewportHeight() + "px");
    sizeTree();
    schedule();
  }
  listen(win, "resize", resizeReader);
  const viewportObserver = scroller && new ResizeObserver(resizeReader);
  viewportObserver?.observe(scroller);
  listen(divider, "keydown", adjustTree);
  listen(divider, "dblclick", toggleFit);
  listen(divider, "pointerdown", (event) => {
    if (divider.hidden || locked() || drag || event.button !== 0 || event.isPrimary === false) return;
    drag = { id: event.pointerId, x: event.clientX, width: treeWidth, anchor: reflow?.anchor ?? handle?.anchor() };
    divider.setPointerCapture(event.pointerId);
    divider.classList.add("ribbon-dragging");
  });
  listen(divider, "pointermove", (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    const delta = event.clientX - drag.x;
    if (!drag.moved && Math.abs(delta) < 3) return;
    drag.moved = true;
    sizeTree(drag.width + delta);
  });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) listen(divider, type, endDrag);
  function imageControl(event) {
    if (!browsing || locked() || !event.target.closest(".ribbon-slot")) return;
    const node = event.target.closest(".ribbon-section");
    const index = Number(node.getAttribute("data-index"));
    if (index !== selected && live.get(index)?.node === node) follow(index);
    if (!mergedHeader && event.type === "click") focusAfterImageClick(event);
  }
  if (mergedHeader) {
    // Let the image control handle the click or slider change before moving its tools.
    listen(area, "change", imageControl);
  } else {
    listen(area, "focusin", imageControl);
    listen(area, "pointerdown", imageControl);
  }
  listen(area, "click", imageControl);
  if (fetchRecord) {
    listen(area, "click", (event) => {
      if (!event.target.closest(".ribbon-retry-file")) return;
      const section = event.target.closest(".ribbon-section");
      const index = section ? Number(section.getAttribute("data-index")) : selected;
      area.focus({ preventScroll: true });
      retryFile(index);
    });
  }
  let pointer = false;
  listen(picker, "pointerdown", () => { pointer = true; });
  listen(picker, "keydown", () => { pointer = false; });
  listen(picker, "change", () => {
    selectFile(Number(picker.value));
    if (pointer) area.focus({ preventScroll: true });
    pointer = false;
  });
  listen(scroller ?? doc, "keydown", keydown);
  // Keep the focus a slider received directly or from a button being disabled.
  function focusAfterImageClick(event) {
    if (event.target.type === "range" || doc.activeElement?.type === "range") return;
    if (event.detail > 0 && doc.activeElement !== area) area.focus({ preventScroll: true });
  }
  if (!mergedHeader) listen(slot, "click", focusAfterImageClick);
  click(previousFile, () => selectFile(selected - 1, true));
  click(nextFile, () => selectFile(selected + 1));
  click(rendered, () => setRendering(!wantRendered));
  click(previous, () => step(-1));
  click(next, () => step(1));
  for (const [node, view] of [[split, "split"], [unified, "unified"]]) {
    click(node, () => {
      wantedView = view;
      for (const entry of live.values()) entry.text?.setView(view);
      compensate();
      pin();
    });
  }
  setReadingMode(continuous, filesOpen);
  wantedView = initialPosition?.view ?? wantedView;
  wantRendered = initialPosition?.rendered ?? wantRendered;
  const firstFile = initialPosition?.identity === undefined ? files[initialPosition?.ordinal ?? 0]
    : files.find((info) => fileIdentity(info) === initialPosition.identity);
  selectFile(firstFile?.ordinal ?? 0, false, null, firstFile ? initialPosition ?? null : null);

  function retryFile(index) {
    const entry = live.get(index);
    if (!entry?.failed) return ready;
    const target = index === selected && readingPosition();
    release(entry);
    if (!target) return load(index).ready;
    follow(selected, target);
    return ready;
  }

  return {
    get ready() {
      return ready;
    },
    position: readingPosition,
    select(ordinal) {
      selectFile(ordinal);
      return ready;
    },
    retry() { return retryFile(selected); },
    showPanel(panel, applyLayout) {
      changeLayout(!!panel, panel === "files", applyLayout);
    },
    dispose() {
      if (disposed) return;
      request++;
      disposed = true;
      viewportObserver?.disconnect();
      annotation?.dispose();
      for (const remove of listeners) remove();
      clearWindow();
      handle = null;
      if (treePanel) tree.replaceChildren();
      if (scroller) {
        root.classList.remove("ribbon-bounded");
        root.style.setProperty("--ribbon-viewport-height", "");
      }
      root.replaceChildren();
    },
  };
}


// The offline report alone decorates the reader with annotation and copy actions.
function mountReportControls(reader, index, review) {
  const { root, doc, win, header, area, fileNav, files, live, element, button, icon, listen,
    cancelReflow, selectFile, follow, pin } = reader;
  const { scope } = index;
  let highlighted = null;
  const heading = element("div", "heading");
  const title = element("h1", "title");
  const hash = scope.right?.slice(0, 7);
  const scopeText = hash && scope.title === "Commit " + hash ? hash : scope.title;
  title.append(icon("M1 10h4.5a4.5 4.5 0 1 1 9 0a4.5 4.5 0 1 1-9 0M14.5 10H19"), element("span", "scope", scopeText));
  if (scope.subject) title.append(element("span", "subject", scope.subject));
  const tools = element("div", "tools");
  const comments = button("Comments", "comments", "M3 3h14v11H9l-5 3v-3H3z");
  const count = element("span", "count", "0");
  comments.append(element("span", "caption", "Comments"), count);
  comments.setAttribute("aria-expanded", "false");
  comments.setAttribute("aria-haspopup", "dialog");
  const copy = button("Copy review", "copy", "M7 7h10v10H7zM4 13H3V3h10v1");
  const copyLabel = element("span", "copy-label", "Copy review");
  copyLabel.setAttribute("role", "status");
  copy.append(copyLabel);
  tools.append(comments, copy);
  heading.append(title, tools);
  header.append(heading);
  // A file comment needs no row, so every entry with binary metadata takes one, even after a failed preview.
  function commentButton() {
    const node = button("File comment", "file-comment", "M5 3h10v14H5zM8 7h4M8 11h4");
    node.append(element("span", "file-label", "File comment"));
    return node;
  }
  const fileComment = commentButton();
  fileNav.append(fileComment);

  function keydown(event) {
    if (manualCopy) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
        event.preventDefault();
        doc.getSelection().selectAllChildren(markdown);
      }
      return true;
    }
    if (root.contains(list)) {
      if (event.key === "Escape") {
        closeList();
        event.preventDefault();
      }
      return true;
    }
    if (review.draft) {
      if (event.key === "Escape") finishEditor(false);
      else if (event.target === draft && event.key === "Enter" && (event.metaKey || event.ctrlKey)) finishEditor(true);
      else return true;
      event.preventDefault();
      return true;
    }
    return false;
  }

  const editor = element("section", "editor");
  editor.setAttribute("role", "dialog");
  editor.setAttribute("aria-label", "Add comment");
  const location = element("div", "location");
  const sideButtons = ["old", "new"].map((side) => {
    const node = element("button", side + "-side");
    node.setAttribute("type", "button");
    listen(node, "click", () => {
      chooseSide(side);
      draft.focus({ preventScroll: true });
    });
    return node;
  });
  const draft = element("textarea", "draft");
  draft.setAttribute("aria-label", "Comment");
  draft.setAttribute("placeholder", "Write a comment…");
  draft.setAttribute("autocomplete", "off");
  draft.setAttribute("spellcheck", "false");
  const lifetime = element("p", "lifetime", "Comments stay in this tab. Closing or reloading can erase them without warning.");
  lifetime.setAttribute("id", "ribbon-lifetime");
  draft.setAttribute("aria-describedby", "ribbon-lifetime");
  const actions = element("div", "actions");
  const cancel = element("button", "cancel", "Cancel");
  const save = element("button", "save", "Save");
  save.setAttribute("aria-keyshortcuts", "Meta+Enter Control+Enter");
  save.setAttribute("title", "Save (⌘ or Ctrl + Enter)");
  actions.append(cancel, save);
  editor.append(location, draft, lifetime, actions);
  const invalid = element("p", "invalid");
  invalid.setAttribute("role", "alert");
  let choices = [];

  function warn(event) {
    event.preventDefault();
    event.returnValue = true;
  }

  let wasLocked = false;
  function syncReview() {
    updateCopy();
    if (review.dirty) win.addEventListener("beforeunload", warn);
    else win.removeEventListener("beforeunload", warn);
    comments.disabled = fileComment.disabled = !!review.draft;
    save.disabled = !review.draft?.text.trim();
    if (wasLocked !== !!review.draft) {
      wasLocked = !!review.draft;
      reader.syncLock();
    }
  }

  function describe({ file, side, first, last }) {
    if (file) return "File comment";
    const name = side === "old" ? "Old" : "New";
    return name + (first === last ? " line " + first : ` lines ${first}–${last}`);
  }

  function chooseSide(side) {
    const choice = choices.find((c) => c.side === side);
    const start = { ordinal: reader.selected, side, line: choice.first, order: choice.order };
    const attach = review.draft ? review.switchSide : review.begin;
    if (!attach(start, { ...start, line: choice.last }, reader.handle.rangeText)) return false;
    for (const [i, node] of sideButtons.entries()) {
      node.setAttribute("aria-pressed", String(side === (i ? "new" : "old")));
    }
    syncReview();
    return true;
  }

  function openEditor(ranges) {
    invalid.remove();
    if (review.draft || !reader.handle) return;
    closeList(false);
    choices = ranges;
    if (!ranges.length || !chooseSide(ranges[0].side)) {
      choices = [];
      invalid.replaceChildren("Select consecutive lines on one side.");
      root.append(invalid);
      return;
    }
    if (ranges.length > 1) {
      for (const [i, node] of sideButtons.entries()) {
        node.replaceChildren(describe(ranges.find((c) => c.side === (i ? "new" : "old"))));
      }
      location.replaceChildren(...sideButtons);
    } else {
      location.replaceChildren(describe(ranges[0]));
    }
    showEditor();
  }

  // A file comment has no row to sit beside, so it keeps the default corner.
  function commentControl() {
    return live.get(reader.selected)?.comment ?? fileComment;
  }

  function openFileEditor(event) {
    if (review.draft) return;
    const node = event.currentTarget.closest(".ribbon-section");
    if (node) {
      const index = Number(node.getAttribute("data-index"));
      if (live.get(index)?.node !== node) return;
      if (index !== reader.selected) follow(index);
    }
    invalid.remove();
    if (!files[reader.selected].binary || !review.beginFile(reader.selected)) return;
    closeList(false);
    reader.clearVisit();
    choices = [];
    location.replaceChildren(describe(review.draft));
    syncReview();
    showEditor();
  }

  function showEditor() {
    const { id, file, side, first, text } = review.draft;
    editor.setAttribute("aria-label", `${id === null ? "Add" : "Edit"} ${file ? "file comment" : "comment"}`);
    draft.value = text;
    editor.classList.toggle("ribbon-left", !file && side === "new" && reader.handle.view === "split");
    editor.classList.toggle("ribbon-above", !file && reader.handle.lineAt(side, first).getBoundingClientRect().top > win.innerHeight / 2);
    root.append(editor);
    doc.getSelection()?.removeAllRanges?.();
    draft.focus({ preventScroll: true });
  }

  function finishEditor(keep) {
    const { file, side, first } = review.draft;
    if (keep) {
      const saved = review.save();
      if (!saved) return;
      if (!file) highlighted = saved.id;
      updateComments();
    } else review.cancel();
    choices = [];
    editor.remove();
    draft.value = "";
    syncReview();
    if (file) commentControl().focus({ preventScroll: true });
    else if (!reader.handle.focusLine(side, first)) area.focus({ preventScroll: true });
  }

  listen(draft, "input", () => {
    review.write(draft.value);
    syncReview();
  });
  listen(cancel, "click", () => finishEditor(false));
  listen(save, "click", () => finishEditor(true));
  listen(doc, "selectionchange", () => invalid.remove());

  const list = element("section", "list");
  list.setAttribute("role", "dialog");
  list.setAttribute("aria-label", "Comments");
  const listHead = element("div", "list-head");
  const close = element("button", "close-comments", "Close");
  const listTitle = element("strong", "list-title");
  listHead.append(listTitle, close);
  const items = element("ol", "items");
  list.append(listHead, items);

  function updateComments() {
    count.replaceChildren(String(review.count));
    comments.setAttribute("aria-label", `Comments (${review.count})`);
    for (const entry of live.values()) renderMarkers(entry);
  }

  // Group only the starts of comments on the same side. A selected range
  // gets a small continuation mark on every line, including unchanged rows.
  function renderMarkers(entry = live.get(reader.selected)) {
    if (!entry?.text) return;
    const marks = new Map();
    function at(side, line) {
      const key = side + line;
      if (!marks.has(key)) marks.set(key, { side, line, ids: [], element: element("span", "mark") });
      return marks.get(key);
    }
    for (const comment of review.list()) {
      if (comment.ordinal !== entry.index || comment.file) continue;
      const { side, first, last, id } = comment;
      at(side, first).ids.push(id);
      if (id === highlighted) {
        for (let line = first; line <= last; line++) {
          const range = element("span", "range");
          range.setAttribute("aria-hidden", "true");
          at(side, line).element.append(range);
        }
      }
    }
    for (const mark of marks.values()) {
      const n = mark.ids.length;
      if (!n) continue;
      const marker = element("button", "marker");
      const atLine = describe({ side: mark.side, first: mark.line, last: mark.line });
      const label = `${n} ${n === 1 ? "comment" : "comments"} on ${atLine}`;
      marker.setAttribute("aria-label", label);
      marker.setAttribute("title", label);
      marker.setAttribute("data-id", mark.ids[0]);
      marker.classList.toggle("ribbon-multiple", n > 1);
      mark.element.append(marker);
    }
    entry.text.setMarkers([...marks.values()]);
  }

  function closeList(restore = true) {
    if (!root.contains(list)) return;
    list.remove();
    items.replaceChildren();
    comments.setAttribute("aria-expanded", "false");
    if (restore) comments.focus({ preventScroll: true });
  }

  // The empty list names the targets that this report offers.
  const lines = files.some((f) => f.kind === "full" || f.kind === "excerpt");
  const whole = files.some((f) => f.binary);
  const hint = lines && whole ? "Use + on a line or File comment on a binary file to add a comment."
    : whole ? "Use File comment to add a comment on a binary file."
    : lines ? "Use + on a line to add a comment." : "No files in this review support comments.";

  function openList(id, markerLabel) {
    if (review.draft) return;
    invalid.remove();
    reader.clearVisit();
    const saved = review.list();
    const group = markerLabel && saved.find((c) => c.id === id);
    listTitle.replaceChildren(markerLabel || "Comments");
    items.replaceChildren();
    let focus;
    for (const comment of saved) {
      const item = element("li", "item");
      item.setAttribute("data-id", comment.id);
      if (group && group.ordinal === comment.ordinal && group.side === comment.side && group.first === comment.first) {
        item.classList.add("ribbon-match");
      }
      const jump = element("button", "revisit");
      const name = fileLabel(files[comment.ordinal]);
      jump.append(element("span", "comment-path", name), element("span", "comment-line", describe(comment)),
        element("span", "comment-text", comment.text));
      const edit = element("button", "edit", "Edit");
      const remove = element("button", "delete", "Delete");
      item.append(jump, edit, remove);
      items.append(item);
      if (!focus || comment.id === id) focus = jump;
    }
    if (!saved.length) items.append(element("li", "no-comments", hint));
    if (!root.contains(list)) root.append(list);
    comments.setAttribute("aria-expanded", "true");
    (focus || close).focus();
  }

  function revealComment({ comment, edit }) {
    cancelReflow();
    const { id, side, first } = comment;
    if (comment.file) {
      if (edit && review.edit(id)) {
        location.replaceChildren(describe(comment));
        syncReview();
        showEditor();
      } else commentControl().focus({ preventScroll: true });
      return;
    }
    reader.handle.reveal(side, first, comment.last);
    const row = reader.handle.lineAt(side, first);
    if (!row || !reader.handle.lineAt(side, comment.last)) {
      invalid.replaceChildren(`Could not locate ${describe(comment)}. Your comment is still in Comments.`);
      root.append(invalid);
      comments.focus({ preventScroll: true });
      renderMarkers();
      return;
    }
    highlighted = id;
    renderMarkers();
    row.scrollIntoView({ block: "center", inline: "nearest" });
    if (reader.browsing) reader.handle.restore({ side, line: first, offset: 0 });
    pin();
    if (edit && review.edit(id)) {
      location.replaceChildren(describe(comment));
      syncReview();
      showEditor();
    } else reader.handle.focusLine(side, first);
  }

  // Delegation keeps replaced items and markers free of listener closures.
  listen(comments, "click", () => root.contains(list) ? closeList() : openList());
  listen(close, "click", () => closeList());
  listen(doc, "pointerdown", (event) => {
    if (!list.contains(event.target) && !comments.contains(event.target)) closeList(false);
  });
  listen(area, "click", (event) => {
    const marker = event.target.closest(".ribbon-marker");
    if (marker) openList(Number(marker.getAttribute("data-id")), marker.getAttribute("aria-label"));
  });
  listen(list, "click", (event) => {
    const item = event.target.closest(".ribbon-item");
    if (!item || review.draft) return;
    const id = Number(item.getAttribute("data-id"));
    const saved = review.list();
    const i = saved.findIndex((c) => c.id === id);
    if (i < 0) return;
    if (event.target.closest(".ribbon-delete")) {
      review.remove(id);
      if (id === highlighted) highlighted = null;
      syncReview();
      updateComments();
      openList((saved[i + 1] || saved[i - 1])?.id);
      return;
    }
    const edit = !!event.target.closest(".ribbon-edit");
    if (!edit && !event.target.closest(".ribbon-revisit")) return;
    closeList(false);
    const visit = { comment: saved[i], edit };
    if ((reader.handle || saved[i].file) && reader.selected === saved[i].ordinal) revealComment(visit);
    else selectFile(saved[i].ordinal, false, (viewer) => {
      if (visit.comment.file || viewer) revealComment(visit);
      else comments.focus({ preventScroll: true });
    });
  });

  // Keep the original text node for manual copying. A textarea would
  // normalize CRLF before the reader could select the Markdown.
  const manual = element("dialog", "manual");
  manual.setAttribute("aria-label", "Copy review manually");
  const instructions = element("p", "instructions",
    "The browser hasn’t confirmed the copy. Copy the selected Markdown with Command+C or Ctrl+C, then confirm below.");
  const markdown = element("pre", "markdown");
  markdown.setAttribute("tabindex", "0");
  markdown.setAttribute("aria-label", "Review Markdown");
  const manualActions = element("div", "actions");
  const dismiss = element("button", "close-copy", "Close");
  const confirm = element("button", "confirm-copy", "I copied it");
  manualActions.append(dismiss, confirm);
  manual.append(element("strong", "manual-title", "Copy review manually"), instructions, markdown, manualActions);
  let manualCopy = null;
  let writing = false;
  let copyTimer;
  let disposed = false;

  function clearCopyTimer() {
    if (copyTimer !== undefined) win.clearTimeout(copyTimer);
    copyTimer = undefined;
  }

  function updateCopy() {
    copy.disabled = writing || !!manualCopy || !review.canCopy;
    const copied = !writing && review.canCopy && !review.dirty;
    const label = writing ? "Copying…" : copied ? "Copied" : "Copy review";
    if (label !== copyLabel.textContent) copyLabel.replaceChildren(label);
    copy.classList.toggle("ribbon-copied", copied);
  }

  function showManual(snapshot, text) {
    closeList(false);
    reader.clearVisit();
    manualCopy = snapshot;
    markdown.replaceChildren(text);
    root.append(manual);
    manual.showModal();
    markdown.focus({ preventScroll: true });
    doc.getSelection().selectAllChildren(markdown);
    markdown.scrollTop = 0;
  }

  function closeManual(success) {
    if (!manualCopy) return;
    if (success) review.acknowledge(manualCopy);
    manualCopy = null;
    manual.close();
    manual.remove();
    markdown.replaceChildren();
    syncReview();
    copy.focus({ preventScroll: true });
  }

  async function copyReview() {
    if (writing || manualCopy) return;
    const snapshot = review.snapshot();
    if (!snapshot) return;
    closeList(false);
    const text = formatReview(index, snapshot.comments);
    writing = true;
    updateCopy();
    try {
      if (win.isSecureContext === false || !win.navigator?.clipboard?.writeText) {
        showManual(snapshot, text);
        return;
      }
      // A browser permission prompt can stay open indefinitely. Settle this
      // attempt once so a late clipboard result cannot dismiss the warning.
      const timeout = new Promise((_, reject) => {
        copyTimer = win.setTimeout(() => reject(new Error("Clipboard timeout")), 3000);
      });
      await Promise.race([win.navigator.clipboard.writeText(text), timeout]);
      if (!disposed) review.acknowledge(snapshot);
    } catch {
      // A late failure must not interrupt a new draft or present stale text.
      if (!disposed && review.snapshot() === snapshot) showManual(snapshot, text);
    } finally {
      clearCopyTimer();
      writing = false;
      if (!disposed) syncReview();
    }
  }

  listen(copy, "click", copyReview);
  listen(dismiss, "click", () => closeManual(false));
  listen(confirm, "click", () => closeManual(true));
  listen(manual, "cancel", (event) => {
    event.preventDefault();
    closeManual(false);
  });


  // The editor takes focus itself, so a pointer click must not move it afterwards.
  listen(fileComment, "click", openFileEditor);
  updateCopy();
  return {
    get locked() { return !!review.draft; },
    get highlighted() { return highlighted !== null; },
    openEditor, renderMarkers, keydown,
    beforeSelect() {
      invalid.remove();
      closeList(false);
    },
    leaveFile(entry) {
      if (highlighted === null) return;
      highlighted = null;
      if (entry?.text) renderMarkers(entry);
    },
    fileButton() {
      const node = commentButton();
      node.disabled = !!review.draft;
      node.addEventListener("click", openFileEditor);
      return node;
    },
    release(node) { node?.removeEventListener("click", openFileEditor); },
    dispose() {
      disposed = true;
      clearCopyTimer();
      if (manualCopy) {
        manual.close();
        manualCopy = null;
        markdown.replaceChildren();
      }
      win.removeEventListener("beforeunload", warn);
    },
  };
}
