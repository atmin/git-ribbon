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
export function createFileLoader(container, { mount, read, inflate = inflateRecord, images = null }) {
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
      if (info.kind === "image") {
        if (!images?.mount) throw new Error("Image previews are unavailable.");
        const record = await images.inflate(read(info.ordinal), info, task.signal, images.gif);
        if (task.signal.aborted) return null;
        const prepared = await images.mount(record, info, task.signal, images.gif);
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
      const noGzip = error instanceof GzipUnavailable || error?.gzipUnavailable;
      message(noGzip ? error.message : `The ${info.kind === "image" ? "preview" : "comparison"} for this file is missing or damaged.`, "alert", ...known);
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
  if (info.status === "A") return `Mode ${info.newMode}`;
  if (info.status === "D") return `Mode ${info.oldMode}`;
  if (info.oldMode !== info.newMode) return `Mode ${info.oldMode} to ${info.newMode}`;
  return info.kind === "summary" ? `Mode ${info.newMode}` : "";
}

// Only the selected record needs a read. The surrounding page keeps its
// controls when the comparison changes, including after a damaged record.
export function startReport(doc, mount, review = createReview(), images = null) {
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
  const title = element("h1", "title");
  const hash = scope.right?.slice(0, 7);
  const scopeText = hash && scope.title === "Commit " + hash ? hash : scope.title;
  title.append(icon("M1 10h4.5a4.5 4.5 0 1 1 9 0a4.5 4.5 0 1 1-9 0M14.5 10H19"), element("span", "scope", scopeText));
  if (scope.subject) title.append(element("span", "subject", scope.subject));
  const bar = element("div", "bar");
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
  // A file comment needs no row, so every entry with binary metadata takes one, even after a failed preview.
  const fileComment = button("File comment", "file-comment", "M5 3h10v14H5zM8 7h4M8 11h4");
  fileComment.append(element("span", "file-label", "File comment"));
  fileNav.append(previousFile, nextFile, fileComment);
  const status = element("span", "status");
  const mode = element("span", "mode");
  const delta = element("span", "delta");
  file.append(choice, fileNav, status, mode, delta);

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
  bar.append(file, views, slot, steps);
  const heading = element("div", "heading");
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
  header.append(heading, bar);
  const area = element("section", "comparison");
  area.setAttribute("tabindex", "-1");
  area.setAttribute("aria-label", "File comparison");
  area.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight ArrowUp ArrowDown");
  root.replaceChildren(header, area);
  const loader = createFileLoader(area, {
    mount,
    images,
    read: (ordinal) => doc.getElementById("ribbon-file-" + ordinal)?.textContent,
  });

  function button(label, name, d) {
    const node = element("button", name);
    node.setAttribute("type", "button");
    node.setAttribute("aria-label", label);
    node.setAttribute("title", label);
    node.append(icon(d));
    return node;
  }

  function showFile(info) {
    picker.value = String(info.ordinal);
    ordinal.replaceChildren(`${info.ordinal + 1} / ${files.length}`);
    const slash = info.newName.lastIndexOf("/") + 1;
    path.replaceChildren(element("span", "directory", info.newName.slice(0, slash)), element("strong", "name", info.newName.slice(slash)));
    if (info.oldName !== info.newName) path.append(` (was ${info.oldName})`);
    status.replaceChildren(statusNames[info.status]);
    const label = modeLabel(info);
    mode.hidden = !label;
    mode.replaceChildren(label);
    delta.classList.toggle("ribbon-binary", !!info.binary);
    file.classList.toggle("ribbon-file-binary", !!info.binary);
    if (info.binary) {
      delta.replaceChildren(binaryText(info.binary));
    } else if (info.counts) {
      delta.replaceChildren(element("span", "added", "+" + info.counts.additions), element("span", "removed", "−" + info.counts.removals));
    } else {
      delta.replaceChildren("Line counts unavailable");
    }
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
  let request = 0;
  let ready;
  let highlighted = null;
  let pendingVisit = null;

  function setDisabled(button, disabled) {
    if (disabled && !button.disabled && doc.activeElement === button) area.focus({ preventScroll: true });
    button.disabled = disabled;
  }

  function showChange(index) {
    active = index;
    const before = starts[selected];
    const label = active < 0 ? `${total} ${total === 1 ? "change" : "changes"}` : `${before + active + 1} / ${total}`;
    counter.replaceChildren(label);
    counter.setAttribute("aria-label", active < 0 ? label : `Change ${before + active + 1} of ${total}`);
    setDisabled(previous, !!review.draft || before + Math.max(active, 0) === 0);
    setDisabled(next, !!review.draft || before + (active < 0 ? files[selected].changes : active + 1) === total);
  }

  function showFiles() {
    fileNav.hidden = !files[selected].binary;
    setDisabled(previousFile, !!review.draft || selected === 0);
    setDisabled(nextFile, !!review.draft || selected === files.length - 1);
    setDisabled(fileComment, !!review.draft);
  }

  // Keep the requested file and change current even while the next file inflates.
  function selectFile(index, backwards = false, visit = null) {
    if (review.draft) {
      picker.value = String(selected);
      return;
    }
    invalid.remove();
    const info = files[index];
    if (!info) return;
    closeList(false);
    highlighted = null;
    pendingVisit = visit;
    const id = ++request;
    selected = index;
    handle = null;
    // Focus must not fall to the page when a focused control goes away.
    if (slot.contains(doc.activeElement) || (info.binary ? views : fileNav).contains(doc.activeElement)) area.focus({ preventScroll: true });
    views.hidden = !!info.binary;
    slot.hidden = true;
    showFile(info);
    showFiles();
    showView(null, false);
    showChange(backwards || !info.changes ? info.changes - 1 : 0);
    root.scrollIntoView({ block: "start" });
    ready = loader.loadFile(info, {
      view: wantedView, controls: false, keys: false, trackScroll: true, host: slot,
      stickyInset: () => header.getBoundingClientRect().height,
      onViewChange: showView, onActiveChange: showChange,
      lineActionLabel: "Add comment", onLineAction: openEditor,
    }).then((viewer) => {
      if (id !== request) return null;
      // An image has no lines, so only a text viewer is kept for navigation and comments.
      handle = info.kind === "image" ? null : viewer;
      const visit = pendingVisit;
      pendingVisit = null;
      slot.hidden = !slot.children.length;
      if (handle) {
        handle.goTo(active);
        if (visit) revealComment(visit);
        else renderMarkers();
      } else {
        if (!viewer) {
          showView(null, false);
          showChange(-1);
        }
        // A file comment needs no viewer. A failed load already has an alert in the comparison.
        if (visit?.comment.file) revealComment(visit);
        else if (visit && !viewer) comments.focus({ preventScroll: true });
      }
      return viewer;
    });
  }

  function step(direction) {
    pendingVisit = null;
    const target = active + direction;
    if (active >= 0 && target >= 0 && target < files[selected].changes) {
      if (handle) handle.goTo(target);
      else showChange(target);
      return;
    }
    let index = selected + direction;
    while (files[index] && !files[index].changes) index += direction;
    selectFile(index, direction < 0);
  }

  function keydown(event) {
    if (event.defaultPrevented || event.isComposing) return;
    if (manualCopy) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
        event.preventDefault();
        doc.getSelection().selectAllChildren(markdown);
      }
      return;
    }
    if (root.contains(list)) {
      if (event.key === "Escape") {
        closeList();
        event.preventDefault();
      }
      return;
    }
    if (review.draft) {
      if (event.key === "Escape") finishEditor(false);
      else if (event.target === draft && event.key === "Enter" && (event.metaKey || event.ctrlKey)) finishEditor(true);
      else return;
      event.preventDefault();
      return;
    }
    if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
    const target = event.target;
    if (target !== doc && target !== doc.body && target !== doc.documentElement && target !== area) return;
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
  const win = doc.defaultView;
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

  function syncReview() {
    updateCopy();
    if (review.dirty) win.addEventListener("beforeunload", warn);
    else win.removeEventListener("beforeunload", warn);
    comments.disabled = !!review.draft;
    save.disabled = !review.draft?.text.trim();
    if (picker.disabled !== !!review.draft) {
      picker.disabled = !!review.draft;
      showChange(active);
      showFiles();
    }
  }

  function describe({ file, side, first, last }) {
    if (file) return "File comment";
    const name = side === "old" ? "Old" : "New";
    return name + (first === last ? " line " + first : ` lines ${first}–${last}`);
  }

  function chooseSide(side) {
    const choice = choices.find((c) => c.side === side);
    const start = { ordinal: selected, side, line: choice.first, order: choice.order };
    const attach = review.draft ? review.switchSide : review.begin;
    if (!attach(start, { ...start, line: choice.last }, handle.rangeText)) return false;
    for (const [i, node] of sideButtons.entries()) {
      node.setAttribute("aria-pressed", String(side === (i ? "new" : "old")));
    }
    syncReview();
    return true;
  }

  function openEditor(ranges) {
    invalid.remove();
    if (review.draft || !handle) return;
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
  function openFileEditor() {
    invalid.remove();
    if (!files[selected].binary || !review.beginFile(selected)) return;
    closeList(false);
    pendingVisit = null;
    choices = [];
    location.replaceChildren(describe(review.draft));
    syncReview();
    showEditor();
  }

  function showEditor() {
    const { id, file, side, first, text } = review.draft;
    editor.setAttribute("aria-label", `${id === null ? "Add" : "Edit"} ${file ? "file comment" : "comment"}`);
    draft.value = text;
    editor.classList.toggle("ribbon-left", !file && side === "new" && handle.view === "split");
    editor.classList.toggle("ribbon-above", !file && handle.lineAt(side, first).getBoundingClientRect().top > win.innerHeight / 2);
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
    if (file) fileComment.focus({ preventScroll: true });
    else if (!handle.focusLine(side, first)) area.focus({ preventScroll: true });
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
    renderMarkers();
  }

  // Group only the starts of comments on the same side. A selected range
  // gets a small continuation mark on every line, including unchanged rows.
  function renderMarkers() {
    if (!handle) return;
    const marks = new Map();
    function at(side, line) {
      const key = side + line;
      if (!marks.has(key)) marks.set(key, { side, line, ids: [], element: element("span", "mark") });
      return marks.get(key);
    }
    for (const comment of review.list()) {
      if (comment.ordinal !== selected || comment.file) continue;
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
    handle.setMarkers([...marks.values()]);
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
    pendingVisit = null;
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
    const { id, side, first } = comment;
    if (comment.file) {
      if (edit && review.edit(id)) {
        location.replaceChildren(describe(comment));
        syncReview();
        showEditor();
      } else fileComment.focus({ preventScroll: true });
      return;
    }
    const row = handle.lineAt(side, first);
    if (!row || !handle.lineAt(side, comment.last)) {
      invalid.replaceChildren(`Could not locate ${describe(comment)}. Your comment is still in Comments.`);
      root.append(invalid);
      comments.focus({ preventScroll: true });
      renderMarkers();
      return;
    }
    highlighted = id;
    renderMarkers();
    row.scrollIntoView({ block: "center", inline: "nearest" });
    if (edit && review.edit(id)) {
      location.replaceChildren(describe(comment));
      syncReview();
      showEditor();
    } else handle.focusLine(side, first);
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
    if ((handle || saved[i].file) && selected === saved[i].ordinal) revealComment(visit);
    else selectFile(saved[i].ordinal, false, visit);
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
    pendingVisit = null;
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

  let pointer = false;
  listen(picker, "pointerdown", () => { pointer = true; });
  listen(picker, "keydown", () => { pointer = false; });
  listen(picker, "change", () => {
    selectFile(Number(picker.value));
    if (pointer) area.focus({ preventScroll: true });
    pointer = false;
  });
  listen(doc, "keydown", keydown);
  // Keep the focus a slider received directly or from a button being disabled.
  listen(slot, "click", (event) => {
    if (event.target.type === "range" || doc.activeElement?.type === "range") return;
    if (event.detail > 0 && doc.activeElement !== area) area.focus({ preventScroll: true });
  });
  // The editor takes focus itself, so a pointer click must not move it afterwards.
  listen(fileComment, "click", openFileEditor);
  click(previousFile, () => selectFile(selected - 1, true));
  click(nextFile, () => selectFile(selected + 1));
  click(previous, () => step(-1));
  click(next, () => step(1));
  for (const [node, view] of [[split, "split"], [unified, "unified"]]) {
    click(node, () => {
      wantedView = view;
      handle?.setView(view);
    });
  }
  updateCopy();
  selectFile(0);
  return {
    get ready() {
      return ready;
    },
    dispose() {
      request++;
      disposed = true;
      clearCopyTimer();
      if (manualCopy) {
        manual.close();
        manualCopy = null;
        markdown.replaceChildren();
      }
      win.removeEventListener("beforeunload", warn);
      for (const remove of listeners) remove();
      loader.dispose();
      handle = null;
      root.replaceChildren();
    },
  };
}
