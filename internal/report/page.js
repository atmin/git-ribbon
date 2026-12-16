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
  if (info.status === "A") return `Mode ${info.newMode}`;
  if (info.status === "D") return `Mode ${info.oldMode}`;
  if (info.oldMode !== info.newMode) return `Mode ${info.oldMode} to ${info.newMode}`;
  return info.kind === "summary" ? `Mode ${info.newMode}` : "";
}

// Only the selected record needs a read. The surrounding page keeps its
// controls when the comparison changes, including after a damaged record.
export function startReport(doc, mount, review = createReview()) {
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
  const status = element("span", "status");
  const mode = element("span", "mode");
  const delta = element("span", "delta");
  file.append(choice, status, mode, delta);

  const views = element("div", "views");
  const split = button("Side by side", "split", "M3 3h14v14H3zM10 3v14");
  const unified = button("Unified", "unified", "M3 3h14v14H3zM3 10h14");
  split.append(element("span", "caption", "Split"));
  unified.append(element("span", "caption", "Unified"));
  views.append(split, unified);
  const steps = element("div", "steps");
  const counter = element("span", "counter");
  counter.setAttribute("role", "group");
  const previous = button("Previous change", "previous", "M10 16V4m-5.5 5.5L10 4l5.5 5.5");
  const next = button("Next change", "next", "M10 4v12m-5.5-5.5L10 16l5.5-5.5");
  previous.setAttribute("aria-keyshortcuts", "ArrowUp");
  next.setAttribute("aria-keyshortcuts", "ArrowDown");
  steps.append(counter, previous, next);
  bar.append(file, views, steps);
  header.append(title, bar);
  const area = element("section", "comparison");
  area.setAttribute("tabindex", "-1");
  area.setAttribute("aria-label", "File comparison");
  area.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight ArrowUp ArrowDown");
  root.replaceChildren(header, area);
  const loader = createFileLoader(area, {
    mount,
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
    if (info.counts) {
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

  // Keep the requested file and change current even while the next file inflates.
  function selectFile(index, backwards = false) {
    if (review.draft) {
      picker.value = String(selected);
      return;
    }
    invalid.remove();
    const info = files[index];
    if (!info) return;
    const id = ++request;
    selected = index;
    handle = null;
    showFile(info);
    showView(null, false);
    showChange(backwards || !info.changes ? info.changes - 1 : 0);
    root.scrollIntoView({ block: "start" });
    ready = loader.loadFile(info, {
      view: wantedView, controls: false, keys: false, trackScroll: true,
      stickyInset: () => header.getBoundingClientRect().height,
      onViewChange: showView, onActiveChange: showChange,
      lineActionLabel: "Add comment", onLineAction: openEditor,
    }).then((viewer) => {
      if (id !== request) return null;
      handle = viewer;
      if (handle) handle.goTo(active);
      else {
        showView(null, false);
        showChange(-1);
      }
      return handle;
    });
  }

  function step(direction) {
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
  const invalid = element("p", "invalid", "Select consecutive lines on one side.");
  invalid.setAttribute("role", "alert");
  let choices = [];

  function warn(event) {
    event.preventDefault();
    event.returnValue = true;
  }

  function syncReview() {
    if (review.dirty) win.addEventListener("beforeunload", warn);
    else win.removeEventListener("beforeunload", warn);
    save.disabled = !review.draft?.text.trim();
    if (picker.disabled !== !!review.draft) {
      picker.disabled = !!review.draft;
      showChange(active);
    }
  }

  function describe({ side, first, last }) {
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
    choices = ranges;
    if (!ranges.length || !chooseSide(ranges[0].side)) {
      choices = [];
      root.append(invalid);
      return;
    }
    draft.value = "";
    if (ranges.length > 1) {
      for (const [i, node] of sideButtons.entries()) {
        node.replaceChildren(describe(ranges.find((c) => c.side === (i ? "new" : "old"))));
      }
      location.replaceChildren(...sideButtons);
    } else {
      location.replaceChildren(describe(ranges[0]));
    }
    editor.classList.toggle("ribbon-left", review.draft.side === "new" && handle.view === "split");
    const row = handle.lineAt(review.draft.side, review.draft.first);
    editor.classList.toggle("ribbon-above", row.getBoundingClientRect().top > win.innerHeight / 2);
    root.append(editor);
    doc.getSelection()?.removeAllRanges?.();
    draft.focus({ preventScroll: true });
  }

  function finishEditor(keep) {
    const { side, first } = review.draft;
    if (keep && !review.save()) return;
    if (!keep) review.cancel();
    choices = [];
    editor.remove();
    draft.value = "";
    syncReview();
    if (!handle.focusLine(side, first)) area.focus({ preventScroll: true });
  }

  listen(draft, "input", () => {
    review.write(draft.value);
    syncReview();
  });
  listen(cancel, "click", () => finishEditor(false));
  listen(save, "click", () => finishEditor(true));
  listen(doc, "selectionchange", () => invalid.remove());

  let pointer = false;
  listen(picker, "pointerdown", () => { pointer = true; });
  listen(picker, "keydown", () => { pointer = false; });
  listen(picker, "change", () => {
    selectFile(Number(picker.value));
    if (pointer) area.focus({ preventScroll: true });
    pointer = false;
  });
  listen(doc, "keydown", keydown);
  click(previous, () => step(-1));
  click(next, () => step(1));
  for (const [node, view] of [[split, "split"], [unified, "unified"]]) {
    click(node, () => {
      wantedView = view;
      handle?.setView(view);
    });
  }
  selectFile(0);
  return {
    get ready() {
      return ready;
    },
    dispose() {
      request++;
      win.removeEventListener("beforeunload", warn);
      for (const remove of listeners) remove();
      loader.dispose();
      handle = null;
      root.replaceChildren();
    },
  };
}
