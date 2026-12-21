// Settle a read when the reader cancels it, even if the source ignores its signal.
export async function untilAborted(signal, read) {
  if (signal.aborted) return;
  let abort;
  const cancelled = new Promise((resolve) => { abort = () => resolve(); });
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([cancelled, read()]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function resolveText(info, signal, readText, prepareText) {
  const input = await untilAborted(signal, () => readText(info.id, signal));
  if (signal.aborted) return;
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("expected a comparison record");
  if (input.reason !== undefined) {
    if (typeof input.reason !== "string" || !input.reason.trim() ||
        ["oldName", "newName", "oldText", "newText", "original", "edits", "excerpts"].some(key => input[key] !== undefined)) {
      throw new TypeError("expected an unavailable body with a reason");
    }
    return { reason: input.reason };
  }
  const record = prepareText(input);
  return record.edits.length ? { record } : { reason: "No differences.", unchanged: true };
}

// A loader owns the comparison container alone. The picker remains usable after
// a bad record. Each load releases the previous viewer and cancels pending work.
// The optional images supply inflate(encoded, info, signal, gif), which validates the
// record, and mount(record, info, signal, gif). Mount resolves to a prepared handle
// with changes, attach(container) and dispose(). Nothing is attached after a
// newer load, so a late result is disposed.
export function createFileLoader(container, { mount, read, fetchRecord, inflate, images = null, binary = {}, item = "file", resolveRecord }) {
  let current = null;
  let pending = null;
  let outcome;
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
    outcome = undefined;
    const known = info.binary ? (binary.details?.(info.binary) ?? []).map((text) => note(text, "status")) : [];
    if (info.kind === "summary") {
      message(info.reason, "status", ...known);
      return null;
    }
    message(`Loading ${item}…`, "status");
    const task = new AbortController();
    pending = task;
    try {
      if (resolveRecord) {
        const result = await resolveRecord(info, task.signal);
        if (task.signal.aborted) return null;
        if (result.reason) {
          outcome = result.unchanged ? "unchanged" : "unavailable";
          message(result.reason, "status");
          return null;
        }
        const { record } = result;
        const syntaxPaths = { old: info.previousPath ?? info.path, new: info.path };
        const comparisonLabels = record.oldName !== syntaxPaths.old || record.newName !== syntaxPaths.new;
        container.replaceChildren();
        current = mount(container, record, { ...options, syntaxPaths, comparisonLabels, item });
        return current;
      }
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
        throw new Error(`The record does not match the ${item} index.`);
      }
      container.replaceChildren();
      current = mount(container, record, options);
      if (current.changes !== info.changes) throw new Error("Unexpected number of changes.");
      return current;
    } catch (error) {
      if (task.signal.aborted) return null;
      clear();
      const noGzip = !resolveRecord && error?.gzipUnavailable && typeof error.message === "string";
      const detail = fetchRecord && (error?.code === "file-unavailable" ? `The ${item} is unavailable in the refreshed comparison.`
        : error?.code === "stale" ? `This comparison expired. Retry the ${item}.` : "");
      message(noGzip ? error.message : detail || `The ${info.kind === "image" ? "preview" : "comparison"} for this ${item} is missing or damaged.`, "alert", ...known);
      return null;
    } finally {
      if (pending === task) pending = null;
    }
  }

  function dispose() {
    disposed = true;
    clear();
  }

  return { loadFile, get outcome() { return outcome; }, dispose };
}

function fileLabel(info) {
  return info.previousPath ? `${info.path} (was ${info.previousPath})` : info.path;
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

// Both displayed paths must be Markdown when both sides exist.
function markdownFile(info) {
  return info.kind === "full" &&
    (info.leftPresent === false || fileIcon(info.previousPath ?? info.path)[0] === "markdown") &&
    (info.rightPresent === false || fileIcon(info.path)[0] === "markdown");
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

let readerTreeSequence = 0;

function readerElement(doc, tag, name, text) {
  const node = doc.createElement(tag);
  node.setAttribute("class", "ribbon-" + name);
  if (text) node.append(text);
  return node;
}

function comparisonCounts(counts) {
  if (counts === undefined) return;
  if (!counts || typeof counts !== "object" || Array.isArray(counts) ||
      ![counts.additions, counts.removals].every(value => Number.isSafeInteger(value) && value >= 0)) {
    throw new TypeError("expected nonnegative addition and removal counts");
  }
  return { additions: counts.additions, removals: counts.removals };
}

// Copy only the display fields supported by a public comparison source.
export function comparisonIndex(source) {
  if (!Array.isArray(source?.items) || typeof source.read !== "function") {
    throw new TypeError("expected comparison items and a read callback");
  }
  if (source.notice !== undefined && typeof source.notice !== "string") throw new TypeError("expected a plain notice");
  if (source.aggregate !== undefined && typeof source.aggregate !== "boolean") throw new TypeError("expected a boolean aggregate option");
  const seen = new Set();
  const files = Array.from(source.items, (item, ordinal) => {
    if (typeof item?.id !== "string" || !item.id || seen.has(item.id)) throw new TypeError("expected a unique item ID");
    if (typeof item.path !== "string" || !item.path) throw new TypeError("expected an item path");
    const { id, path, previousPath, status, note, counts, reason } = item;
    if ([previousPath, status, note, reason].some(value => value !== undefined && typeof value !== "string")) {
      throw new TypeError("expected plain item labels and reason");
    }
    seen.add(id);
    return {
      id, path, previousPath, statusText: status, note, ordinal,
      counts: comparisonCounts(counts), reason, kind: reason?.trim() ? "summary" : "full",
    };
  });
  const counts = comparisonCounts(source.counts);
  // A single item's header can carry the total on its own.
  if (files.length === 1 && counts) {
    files[0].counts ??= counts;
    if (files[0].counts.additions === counts.additions && files[0].counts.removals === counts.removals) {
      return { files, notice: source.notice };
    }
  }
  return { files, counts, notice: source.notice, aggregate: !counts && files.length > 1 && source.aggregate !== false };
}

// Close over the selected source's IDs and accept only serializable reading state.
export function restoreComparisonPosition(position, files) {
  if (!position || !files.some(file => file.id === position.id)) return;
  const { id, view, rendered, change, offset, anchor } = position;
  const validAnchor = (anchor?.side === "old" || anchor?.side === "new") &&
    Number.isSafeInteger(anchor.line) && anchor.line > 0 && Number.isFinite(anchor.offset);
  return {
    id,
    view: view === "split" || view === "unified" ? view : undefined,
    rendered: typeof rendered === "boolean" ? rendered : undefined,
    change: Number.isSafeInteger(change) && change >= -1 ? change : -1,
    offset: Number.isFinite(offset) && offset >= 0 ? offset : undefined,
    anchor: validAnchor ? { side: anchor.side, line: anchor.line, offset: anchor.offset } : undefined,
  };
}

// Internal shared file tree and comparison reader. The host supplies its file index and record source.
export function mountFiles(root, {
  files, mount, read, fetchRecord, images = null, inflate, binary, filesOpen = true, scroller = null, attachReview,
  initialPosition, continuous = filesOpen, mergedHeader = false, onClosePanel, onFileChange, onLayout, treePanel,
  treePreference = { width: 225, fitting: false }, onHideDivider, terms, readText, prepareText, notice, aggregate, onCounts,
}) {
  const doc = root.ownerDocument;
  const win = doc.defaultView || globalThis;
  const Observer = win.ResizeObserver ?? globalThis.ResizeObserver;
  const item = terms?.item ?? "file";
  const items = terms?.items ?? "files";
  const itemTitle = item.charAt(0).toUpperCase() + item.slice(1);
  const itemsTitle = items.charAt(0).toUpperCase() + items.slice(1);
  const indices = new Map(files.map((info, ordinal) => [info.id, ordinal]));
  let treeID = treePanel?.getAttribute("id");
  if (!treeID) {
    do treeID = "ribbon-tree-" + ++readerTreeSequence;
    while (doc.querySelector?.("#" + treeID));
  }
  const element = (tag, name, text) => readerElement(doc, tag, name, text);
  const viewportTop = () => scroller ? scroller.getBoundingClientRect().top + scroller.clientTop : 0;
  const viewportHeight = () => scroller ? scroller.clientHeight : win.innerHeight;
  const scrollPosition = () => scroller ? scroller.scrollTop : win.scrollY;
  const scrollHeight = () => scroller ? scroller.scrollHeight : doc.documentElement.scrollHeight;
  function scrollBy(distance) {
    adjustingScroll = true;
    try {
      if (scroller) scroller.scrollTop += distance;
      else win.scrollBy(0, distance);
    } finally {
      adjustingScroll = false;
      if (pendingJump) jumpScroll = scrollPosition();
    }
  }
  let annotation;
  let disposed = false;
  const locked = () => !!annotation?.locked;

  const directRecord = readText && ((info, signal) => resolveText(info, signal, readText, prepareText));
  const resolvedChanges = new Map();
  const unavailable = new Set();
  let unknown = files.filter(info => info.changes === undefined).length;
  let total = 0;
  let starts;
  const changesAt = (index) => files[index].changes ?? resolvedChanges.get(files[index].id);

  function sumChanges() {
    starts = files.map((_, index) => {
      const start = total;
      total += changesAt(index);
      return start;
    });
  }
  if (!unknown) sumChanges();

  function rememberCount(info, count) {
    if (info.changes !== undefined || info.kind === "summary" || resolvedChanges.has(info.id)) return false;
    resolvedChanges.set(info.id, count);
    if (--unknown === 0) sumChanges();
    return true;
  }

  function skippable(index) {
    const info = files[index];
    return info.kind === "summary" || changesAt(index) === 0 || unavailable.has(info.id);
  }

  function nextChanged(index, direction) {
    while (files[index] && skippable(index)) index += direction;
    return files[index] ? index : -1;
  }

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
  const filesButton = button(`${itemsTitle} (${files.length})`, "files", "M2 3h16v14H2zM8 3v14");
  filesButton.append(itemsTitle, element("span", "file-count", String(files.length)));
  filesButton.setAttribute("aria-expanded", "false");
  filesButton.setAttribute("aria-controls", treeID);
  const file = element("div", "file");
  const choice = element("label", "choice");
  const ordinal = element("span", "ordinal");
  const path = element("span", "path");
  const picker = element("select", "picker");
  picker.setAttribute("aria-label", `Choose a changed ${item}`);
  function optionLabel(info) {
    const counts = info.counts && `+${info.counts.additions} −${info.counts.removals}`;
    return [`${info.ordinal + 1}. ${fileLabel(info)}`, info.statusText, info.note, counts].filter(Boolean).join(" · ");
  }
  for (const info of files) {
    const option = element("option", "option", optionLabel(info));
    option.setAttribute("value", String(info.ordinal));
    picker.append(option);
  }
  choice.append(ordinal, path, icon("m5 8 5 5 5-5"), picker);
  // Binary entries step between files here, as text entries step between changes.
  const fileNav = element("div", "filenav");
  fileNav.hidden = true;
  const previousFile = button(`Previous ${item}`, "previous-file", "m12 5-5 5 5 5");
  const nextFile = button(`Next ${item}`, "next-file", "m8 5 5 5-5 5");
  previousFile.setAttribute("aria-keyshortcuts", "ArrowLeft");
  nextFile.setAttribute("aria-keyshortcuts", "ArrowRight");
  fileNav.append(previousFile, nextFile);
  const status = element("span", "status");
  const mode = element("span", "mode");
  const note = element("span", "note");
  const delta = element("span", "delta");
  file.append(choice, fileNav, status, mode, note, delta);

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
  area.setAttribute("aria-label", `${itemTitle} comparison`);
  area.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight ArrowUp ArrowDown");
  const workspace = element("div", "workspace");
  const tree = treePanel ?? element("nav", "tree");
  tree.setAttribute("id", treeID);
  tree.setAttribute("aria-label", `Changed ${items}`);
  tree.hidden = true;
  const paths = element("div", "paths");
  tree.replaceChildren(paths);
  const divider = element("div", "divider");
  divider.setAttribute("role", "separator");
  divider.setAttribute("tabindex", "0");
  divider.setAttribute("aria-orientation", "vertical");
  divider.setAttribute("aria-controls", treeID);
  divider.setAttribute("aria-label", `${itemsTitle} width`);
  divider.setAttribute("title", `Drag to resize ${itemsTitle}. Double-click or press Enter to fit or restore.`);
  divider.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight Home End Enter Space");
  if (treePanel) tree.remove();
  workspace.append(tree, divider);
  if (mergedHeader) workspace.append(header);
  workspace.append(area);
  root.classList.add("ribbon-reader");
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
  const leaves = new Map();
  function buildTree() {
    const entries = [];
    const segmenter = Intl.Segmenter && new Intl.Segmenter();
    const characters = (name) => segmenter ? Array.from(segmenter.segment(name), (part) => part.segment) : [name];
    for (const info of files) {
      const parts = info.path.split("/");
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
          const label = [fileLabel(info), info.statusText, info.note].filter(Boolean).join(" · ");
          const [type, shape] = fileIcon(info.path);
          const leaf = button(label, "leaf", shape);
          leaf.setAttribute("data-type", type);
          leaf.setAttribute("data-id", info.id);
          leaf.append(basename(chars, keep));
          if (info.statusCode || info.statusText) {
            const code = element("span", "code", info.statusCode ?? info.statusText);
            if (info.statusCode) code.setAttribute("data-status", info.statusCode);
            leaf.append(code);
          }
          click(leaf, () => selectFile(indices.get(info.id)));
          leaves.set(info.id, { leaf, ancestors });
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
    return available > 0 ? available <= 700 : win.matchMedia("(max-width: 700px)").matches;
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
    const { leaf, ancestors } = leaves.get(files[index].id);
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

  function describeFile(info, path, status, mode, note, delta) {
    const slash = info.path.lastIndexOf("/") + 1;
    path.replaceChildren(element("span", "directory", info.path.slice(0, slash)), element("strong", "name", info.path.slice(slash)));
    if (info.previousPath) {
      const former = ` (was ${info.previousPath})`;
      path.append(mergedHeader ? element("span", "former-path", former) : former);
    }
    path.setAttribute("title", fileLabel(info));
    status.hidden = !info.statusText;
    status.replaceChildren(info.statusText ?? "");
    mode.hidden = !info.mode;
    mode.replaceChildren(info.mode ?? "");
    note.hidden = !info.note;
    note.replaceChildren(info.note ?? "");
    showDelta(info, delta);
  }

  function showDelta(info, delta) {
    delta.hidden = !info.binary && !info.counts;
    delta.classList.toggle("ribbon-binary", !!info.binary);
    if (info.binary) {
      delta.replaceChildren(binary?.label(info.binary) ?? "");
    } else if (info.counts) {
      delta.replaceChildren(element("span", "added", "+" + info.counts.additions), element("span", "removed", "−" + info.counts.removals));
    } else {
      delta.replaceChildren();
    }
  }

  // The index owns one entry per ID for the lifetime of the comparison, even
  // when its section leaves the reading window. Sum the index once, when complete.
  let missing = aggregate ? files.filter(info => !info.counts).length : 0;
  function publishTotal() {
    let additions = 0;
    let removals = 0;
    for (const info of files) {
      additions += info.counts.additions;
      removals += info.counts.removals;
    }
    if (Number.isSafeInteger(additions) && Number.isSafeInteger(removals)) onCounts?.({ additions, removals });
  }
  if (aggregate && !missing) publishTotal();

  function rememberLines(info, viewer) {
    if (info.counts) return;
    info.counts = viewer ? viewer.lineCounts : { additions: 0, removals: 0 };
    if (!info.counts) return;
    picker.children[info.ordinal].replaceChildren(optionLabel(info));
    const sectionDelta = live.get(info.ordinal)?.delta;
    if (sectionDelta) showDelta(info, sectionDelta);
    if (info.ordinal === selected && (!browsing || mergedHeader)) showDelta(info, delta);
    if (aggregate && --missing === 0) publishTotal();
  }

  function showFile(info) {
    picker.value = String(info.ordinal);
    if (mergedHeader) picker.setAttribute("title", fileLabel(info));
    if (treeOpen) showLeaf(info.ordinal);
    if (browsing && !mergedHeader) return;
    ordinal.replaceChildren(`${info.ordinal + 1} / ${files.length}`);
    file.classList.toggle("ribbon-file-binary", !!info.binary);
    describeFile(info, path, status, mode, note, delta);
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
  let activeRead;
  let activeWait;
  let afterRead = null;
  let pendingJump;
  let jumpScroll;
  let adjustingScroll = false;
  let probing;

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
    const before = starts?.[selected] ?? 0;
    const local = changesAt(selected);
    const count = starts ? total : local;
    counter.hidden = count === undefined;
    if (counter.hidden) {
      counter.replaceChildren();
      counter.removeAttribute("aria-label");
    } else {
      const label = active < 0 ? `${count} ${count === 1 ? "change" : "changes"}` : `${before + active + 1} / ${count}`;
      counter.replaceChildren(label);
      counter.setAttribute("aria-label", active < 0 ? label : `Change ${before + active + 1} of ${count}`);
    }
    const atStart = starts ? before + Math.max(active, 0) === 0
      : active <= 0 && nextChanged(selected - 1, -1) < 0;
    const countPending = local === undefined && !skippable(selected) && !live.get(selected)?.loaded;
    const atEnd = starts ? before + (active < 0 ? local : active + 1) === total
      : !countPending && (local === undefined || active < 0 || active + 1 >= local) && nextChanged(selected + 1, 1) < 0;
    setDisabled(previous, locked() || atStart);
    setDisabled(next, locked() || atEnd);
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
    const note = element("span", "note");
    const delta = element("span", "delta");
    entry.delta = delta;
    describeFile(info, path, status, mode, note, delta);
    head.append(element("span", "ordinal", String(info.ordinal + 1)), path, status, mode, note, delta);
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

  function load(index, resolveRecord = directRecord) {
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
      binary,
      item,
      resolveRecord,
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
      const { outcome } = entry.loader;
      entry.failed = !viewer && !outcome && info.kind !== "summary";
      if (directRecord && (viewer || outcome === "unchanged")) rememberLines(info, viewer);
      if (outcome === "unavailable") {
        unavailable.add(info.id);
        showChange(active);
      } else if (!entry.failed && rememberCount(info, viewer?.changes ?? 0)) {
        showChange(active);
      }
      if (entry.failed && (fetchRecord || directRecord)) {
        const retry = element("button", "retry-file", `Retry ${item}`);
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
      if (disposed) return;
    }
    if (!locked()) lastScroll = scrollPosition();
    const { first, last } = trimWindow();
    for (let i = first; i <= last; i++) {
      if (i !== probing) load(i);
    }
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
    cancelJump();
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
      id: files[selected].id, anchor, offset,
      change: active >= 0 ? active : saved?.change ?? active, view: wantedView, rendered: wantRendered, imageView,
    };
  }

  function restoreSectionOffset(offset) {
    const top = sectionTop(selected);
    const height = sections[selected].getBoundingClientRect().bottom - viewportTop() - top;
    scrollBy(top - inset + Math.min(offset, Math.max(0, height - 2)));
  }

  function restoreOffset(offset) {
    if (!Number.isFinite(offset)) return;
    if (browsing) restoreSectionOffset(offset);
    else scrollBy(offset - scrollPosition());
    rememberChange();
    lastScroll = scrollPosition();
    schedule();
  }

  function setTreeOpen(open) {
    treeOpen = open;
    filesButton.setAttribute("aria-expanded", String(treeOpen));
    workspace.classList.toggle("ribbon-tree-open", treeOpen);
    tree.hidden = !treeOpen;
    if (treeOpen && !leaves.size) buildTree();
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
      observer = new Observer((entries) => {
        if (disposed || !browsing) return;
        measureHeader();
        if (entries.some((entry) => entry.target === tree)) {
          const height = tree.getBoundingClientRect().height;
          if (treeOpen && height !== treeHeight) scrollLeaf(leaves.get(files[selected].id).leaf);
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

  function cancelJump() {
    if (pendingJump) {
      pendingJump.abort();
      pendingJump = undefined;
      ready = activeRead;
    }
    probing = undefined;
  }

  // Scroll and controls inside a neighbor can make it current without any jump.
  function follow(index, target = null, resolveRecord) {
    activeWait?.abort();
    activeWait = directRecord ? new AbortController() : null;
    cancelJump();
    cancelReflow();
    const info = files[index];
    const id = ++request;
    const former = live.get(selected);
    if (index !== selected) {
      former?.viewer?.pause?.();
      annotation?.leaveFile(former);
    }
    leaves.get(files[selected].id)?.leaf.removeAttribute("aria-current");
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
    const entry = load(index, resolveRecord);
    showImageTools(entry, former);
    if (browsing && mergedHeader) {
      measureHeader();
      compensate();
    }
    handle = entry.text;
    showView(entry.view, !!entry.canSplit);
    const current = entry.loaded && !entry.viewer ? -1 : handle?.active >= 0 ? handle.active : changesAt(index) ? 0 : -1;
    if (!target && handle?.active < 0) handle.activate(current);
    else showChange(target?.change >= 0 ? target.change : current);
    // A previous item can stay in the nearby window after its active wait ends.
    const loaded = activeWait ? untilAborted(activeWait.signal, () => entry.ready) : entry.ready;
    ready = activeRead = loaded.then((viewer) => {
      if (id !== request) return null;
      handle = entry.text;
      const complete = afterRead;
      afterRead = null;
      if (entry.failed && target) entry.restoreTarget = target;
      destination = null;
      if (handle) {
        if (target) {
          const change = target.lastChange ? handle.changes - 1 : Math.min(active, handle.changes - 1);
          handle.goTo(change);
          // At the start of the file the center can fall in the trailing
          // context. Keep that fold closed while the first line is visible.
          const { anchor } = target;
          const keepStart = target.atFirst && anchor && handle.lineAt(anchor.side, 1) && !handle.lineAt(anchor.side, anchor.line);
          const restored = anchor && !keepStart && handle.restore(anchor);
          // The leading fold sits above the Split body that goTo centers.
          const leading = !target.anchor && !active && handle.folds.some((f) => f.key === "start" && !f.expanded);
          pin(target.start || leading || keepStart);
          if (!restored && !keepStart) restoreOffset(target.offset);
        } else if (handle.active < 0) handle.activate(active);
      } else {
        if (!viewer) {
          showView(null, false);
          showChange(-1);
        }
        if (target?.imageView) viewer?.setView?.(target.imageView);
        if (!entry.failed) restoreOffset(target?.offset);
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
    const count = changesAt(index);
    const change = backwards ? (count ?? 0) - 1 : count === 0 ? -1 : 0;
    follow(index, target ?? { change, lastChange: backwards && count === undefined });
  }

  function step(direction) {
    cancelJump();
    cancelReflow();
    afterRead = null;
    if (directRecord && changesAt(selected) === undefined && !live.get(selected)?.loaded) {
      queueJump((task) => stepAfterLoad(activeRead, direction, task.signal));
      return;
    }
    const target = active + direction;
    if (active >= 0 && target >= 0 && target < changesAt(selected)) {
      if (handle && !destination) {
        handle.goTo(target);
        pin();
      } else if (destination) {
        destination.anchor = null;
        destination.start = false;
        destination.lastChange = false;
        showChange(target);
      } else {
        follow(selected, { change: target });
      }
      return;
    }
    const index = nextChanged(selected + direction, direction);
    if (index < 0) return;
    if (!directRecord || changesAt(index) !== undefined) {
      selectFile(index, direction < 0);
    } else {
      queueJump((task) => resolveNeighbor(index, direction, task));
    }
  }

  function queueJump(run) {
    const task = new AbortController();
    pendingJump = task;
    jumpScroll = scrollPosition();
    ready = run(task);
  }

  async function stepAfterLoad(load, direction, signal) {
    await untilAborted(signal, () => load);
    if (signal.aborted) return null;
    cancelJump();
    ready = load;
    if (!live.get(selected)?.failed) step(direction);
    return ready;
  }

  async function resolveNeighbor(first, direction, task) {
    const { signal } = task;
    const target = { change: direction < 0 ? -1 : 0, lastChange: direction < 0 };
    try {
      for (let index = first; index >= 0; index = nextChanged(index + direction, direction)) {
        const entry = live.get(index);
        if (entry) {
          await untilAborted(signal, () => entry.ready);
          if (signal.aborted) return null;
          if (skippable(index)) continue;
          if (live.has(index)) {
            follow(index, target);
            return ready;
          }
        }
        if (changesAt(index) !== undefined) {
          follow(index, target);
          return ready;
        }
        let result;
        try {
          probing = index;
          result = await directRecord(files[index], signal);
        } catch (error) {
          if (signal.aborted) return null;
          follow(index, target, () => { throw error; });
          return ready;
        }
        if (signal.aborted) return null;
        if (result.reason) {
          if (result.unchanged) {
            rememberLines(files[index]);
            rememberCount(files[index], 0);
          } else unavailable.add(files[index].id);
          showChange(active);
          continue;
        }
        follow(index, target, () => result);
        return ready;
      }
      return null;
    } finally {
      if (pendingJump === task) {
        cancelJump();
        schedule();
      }
    }
  }

  function keydown(event) {
    if (event.defaultPrevented || event.isComposing) return;
    const target = event.target;
    const pageTarget = !scroller && attachReview && (target === doc || target === doc.body || target === doc.documentElement);
    if (!pageTarget && target !== scroller && !root.contains(target)) return;
    if (annotation?.keydown(event)) return;
    if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
    if (browsing && event.key === "Escape" && !target?.isContentEditable && doc.getSelection()?.isCollapsed !== false) {
      if (onClosePanel) onClosePanel();
      else {
        toggleFiles();
        filesButton.focus({ preventScroll: true });
      }
      event.preventDefault();
      return;
    }
    if (target !== area && target !== scroller && !pageTarget) return;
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
      cancelJump();
      fn();
      if (!disposed && event.detail > 0 && doc.activeElement !== area) area.focus({ preventScroll: true });
    });
  }
  annotation = attachReview?.({
    fileLabel,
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
  if (notice) {
    const message = element("div", "gr-notice", notice);
    message.setAttribute("role", "status");
    header.append(message);
  }

  if (!onClosePanel) click(filesButton, toggleFiles);
  listen(scroller ?? win, "scroll", () => {
    if (pendingJump && !adjustingScroll && Math.abs(scrollPosition() - jumpScroll) >= 0.5) cancelJump();
    schedule();
  });
  function resizeReader() {
    if (disposed) return;
    if (scroller) root.style.setProperty("--ribbon-viewport-height", viewportHeight() + "px");
    sizeTree();
    schedule();
  }
  listen(win, "resize", resizeReader);
  const viewportObserver = new Observer(resizeReader);
  if (scroller) viewportObserver.observe(scroller);
  viewportObserver.observe(root);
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
  if (fetchRecord || directRecord) {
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
  listen(scroller ?? (attachReview ? doc : root), "keydown", keydown);
  // Keep the focus a slider received directly or from a button being disabled.
  function focusAfterImageClick(event) {
    if (event.target.type === "range" || doc.activeElement?.type === "range") return;
    if (!disposed && event.detail > 0 && doc.activeElement !== area) area.focus({ preventScroll: true });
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
  const first = indices.get(initialPosition?.id);
  selectFile(first ?? 0, false, null, first === undefined ? null : initialPosition);

  function retryFile(index) {
    const entry = live.get(index);
    if (!entry?.failed) return ready;
    const target = index === selected && { ...entry.restoreTarget, ...readingPosition() };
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
    select(id) {
      if (!disposed) selectFile(indices.get(id));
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
      activeWait?.abort();
      cancelJump();
      viewportObserver.disconnect();
      annotation?.dispose();
      for (const remove of listeners) remove();
      clearWindow();
      handle = null;
      root.classList.remove("ribbon-reader");
      if (treePanel) tree.replaceChildren();
      if (scroller) {
        root.classList.remove("ribbon-bounded");
        root.style.setProperty("--ribbon-viewport-height", "");
      }
      root.replaceChildren();
    },
  };
}
