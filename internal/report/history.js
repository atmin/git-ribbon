import { mount as mountViewer } from "../../viewer/viewer.js";
import { mountTimeline, mountCommitList } from "../../viewer/ribbon-history.js";
import { createHistoryLoader, readHistory } from "./history-load.js";

const countBatchSize = 32;
const validCount = (value) => Number.isSafeInteger(value) && value >= 0;

function localDay(unix) {
  const date = new Date(unix * 1000);
  return [String(date.getFullYear()).padStart(4, "0"), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, "0")).join("-");
}

const fileStatuses = { A: "Added", C: "Copied", D: "Deleted", M: "Modified", R: "Renamed", T: "Type changed" };

function fileMetadata(file) {
  if (!file) return "";
  const { status, oldMode, newMode } = file;
  const modes = [oldMode, newMode].filter((mode) => mode && mode !== "000000");
  const change = oldMode !== newMode ? modes.join(" to ") : "";
  return [fileStatuses[status], change].filter(Boolean).join(" · ");
}

function fileLabel(file) {
  if (!file) return "";
  return file.oldName === file.newName ? file.newName : file.newName + " (was " + file.oldName + ")";
}

export function mountHistoryPage(doc, {
  request = readHistory, mount = mountViewer, mountTimeline: timelineMount = mountTimeline, mountCommitList: listMount = mountCommitList,
} = {}) {
  const get = (id) => doc.getElementById(id);
  const win = doc.defaultView || globalThis;
  const compact = win.matchMedia("(max-width: 760px)");
  const track = get("timeline");
  const commitList = get("commit-list");
  const fileList = get("file-list");
  const commitsToggle = get("show-commits");
  const filesToggle = get("show-files");
  const all = get("all-commits");
  const previousFile = get("previous-file");
  const nextFile = get("next-file");
  const earlier = get("load-earlier");
  const retryFile = get("retry-file");
  const rendered = get("toggle-rendered");
  const retryCounts = get("retry-counts");
  const notice = get("history-notice");

  const listeners = [];
  let model = { entries: [], range: null, focus: null, hasEarlier: false };
  let sidebar = compact.matches ? null : "commits";
  let tip;
  let next;
  let boundary;
  let pageTask;
  let countTask;
  let visibleIDs = [];
  const countState = new Map();
  const countRetries = new Set();
  let activeFiles = [];
  let fileButtons = [];
  let ordinal = -1;
  let disposed = false;

  function listen(node, type, fn) {
    node.addEventListener(type, fn);
    listeners.push(() => node.removeEventListener(type, fn));
  }

  function select(range) {
    if (compact.matches && sidebar) showSidebar(null);
    if (model.range?.first === range.first && model.range.last === range.last && !model.focus) return;
    model = { ...model, range, focus: null };
    compare();
  }

  function inspect(focus) {
    if (compact.matches) closeSidebar(commitsToggle);
    if (model.focus === focus) return;
    model = { ...model, focus };
    compare();
  }

  const timeline = timelineMount(track, model, { onSelect: select });
  const list = listMount(commitList, model, {
    onInspect: inspect,
    onVisible(ids) {
      visibleIDs = sidebar === "commits" ? [...new Set(ids)] : [];
      if (countTask && !countTask.ids.some((id) => visibleIDs.includes(id) || countRetries.has(id))) cancelCounts();
      showCountRetry();
      void loadCounts();
    },
  });
  const loader = createHistoryLoader(get("diff"), {
    mount, scroller: get("diff-scroll"), request, onChange: showComparison,
  });

  function coverComparison() {
    get("comparison").inert = compact.matches && sidebar !== null;
  }

  function showSidebar(nextSidebar) {
    sidebar = nextSidebar;
    const commits = sidebar === "commits";
    const files = sidebar === "files";
    get("sidebar").hidden = !sidebar;
    get("layout").setAttribute("data-sidebar", sidebar ?? "closed");
    coverComparison();
    commitList.hidden = !commits;
    fileList.hidden = !files;
    commitsToggle.setAttribute("aria-expanded", commits);
    filesToggle.setAttribute("aria-expanded", files);
    if (!commits) {
      cancelCounts();
    } else {
      updateList();
      void loadCounts();
    }
    showCountRetry();
  }

  function closeSidebar(toggle) {
    showSidebar(null);
    toggle.focus({ preventScroll: true });
  }

  function updateList() {
    const entries = model.entries.map((entry) => {
      const row = countState.get(entry.id);
      return row?.status === "known" ? { ...entry, additions: row.additions, removals: row.removals } : entry;
    });
    list.update({ ...model, entries });
  }

  function updateSelection() {
    timeline.update(model);
    updateList();
    const first = model.entries.findIndex(({ id }) => id === model.range?.first);
    const last = model.entries.findIndex(({ id }) => id === model.range?.last);
    const count = first < 0 || last < first ? 0 : last - first + 1;
    commitsToggle.replaceChildren(count ? "Commits " + count : "Commits");
    all.replaceChildren(count ? "All " + count + (count === 1 ? " commit" : " commits") : "All commits");
    all.disabled = model.focus === null;
    const inspected = model.entries.find(({ id }) => id === model.focus);
    get("scope-title").replaceChildren(inspected ? "Inspecting " + inspected.label : "");
  }

  function compare() {
    // Capture the current reading position before changing the toolbar height.
    void loader.loadScope(model.focus
      ? { first: model.focus, last: model.focus, inspection: true }
      : model.range);
    updateSelection();
  }

  function clearFileButtons() {
    for (const { node, choose } of fileButtons) node.removeEventListener("click", choose);
    fileList.replaceChildren();
    fileButtons = [];
  }

  function showFiles(files) {
    if (files === activeFiles) return;
    clearFileButtons();
    activeFiles = files;
    for (const file of files) {
      const node = doc.createElement("button");
      node.setAttribute("type", "button");
      node.setAttribute("class", "history-file-choice");
      node.append(fileLabel(file));
      const choose = () => {
        if (compact.matches) closeSidebar(filesToggle);
        void loader.selectFile(file.ordinal);
      };
      node.addEventListener("click", choose);
      fileButtons.push({ node, choose });
      fileList.append(node);
    }
    if (!files.length) fileList.append("No files to show.");
  }

  function showComparison(state) {
    showFiles(state.files);
    ordinal = state.file?.ordinal ?? -1;
    get("file-title").replaceChildren(fileLabel(state.file));
    get("file-meta").replaceChildren(fileMetadata(state.file));
    filesToggle.replaceChildren(state.files.length ? "Files " + state.files.length : "Files");
    previousFile.disabled = ordinal <= 0;
    nextFile.disabled = ordinal < 0 || ordinal + 1 >= state.files.length;
    retryFile.hidden = state.phase !== "error" || state.code === "parent";
    rendered.hidden = state.rendered === undefined;
    rendered.setAttribute("aria-pressed", state.rendered === true);
    for (let i = 0; i < fileButtons.length; i++) {
      const { node } = fileButtons[i];
      if (i === ordinal) node.setAttribute("aria-current", "true");
      else node.removeAttribute("aria-current");
    }
    const totals = get("net-counts");
    totals.replaceChildren();
    if (validCount(state.counts?.additions) && validCount(state.counts?.removals)) {
      for (const [value, label, sign, role] of [
        [state.counts.additions, "additions", "+", "ribbon-added"],
        [state.counts.removals, "removals", "−", "ribbon-removed"],
      ]) {
        const node = doc.createElement("span");
        node.setAttribute("class", role);
        node.setAttribute("aria-label", value + " " + label);
        node.append(sign + value.toLocaleString());
        totals.append(node);
      }
    } else if (state.phase === "ready" || state.phase === "empty") {
      totals.append("Line totals unavailable");
    }
  }

  function failedCounts() {
    return model.entries.filter(({ id }) => countState.get(id)?.status === "failed").map(({ id }) => id);
  }

  function showCountRetry() {
    retryCounts.hidden = sidebar !== "commits" || !failedCounts().length;
  }

  function cancelCounts() {
    if (!countTask) return;
    const task = countTask;
    countTask = undefined;
    task.controller.abort();
    for (const id of task.ids) countState.delete(id);
  }

  async function loadCounts() {
    if (disposed || countTask || sidebar !== "commits") return;
    const candidates = new Set([...countRetries, ...visibleIDs]);
    const ids = [...candidates].filter((id) => !countState.has(id)).slice(0, countBatchSize);
    if (!ids.length) return;
    const task = { ids, controller: new AbortController() };
    countTask = task;
    for (const id of ids) countState.set(id, { status: "pending" });
    try {
      const rows = await request("counts", { ids: ids.join(",") }, task.controller.signal);
      if (countTask !== task) return;
      const byID = new Map(rows.map((row) => [row.id, row]));
      for (const id of ids) {
        const row = byID.get(id);
        const status = !row ? "failed" : validCount(row.additions) && validCount(row.removals) ? "known" : "unavailable";
        countState.set(id, { status, additions: row?.additions, removals: row?.removals });
      }
    } catch {
      if (countTask !== task) return;
      for (const id of ids) countState.set(id, { status: "failed" });
    } finally {
      if (countTask === task) {
        countTask = undefined;
        for (const id of ids) countRetries.delete(id);
        updateList();
        showCountRetry();
        void loadCounts();
      }
    }
  }

  async function loadPage() {
    if (disposed || pageTask || tip && !next) return;
    const task = new AbortController();
    pageTask = task;
    earlier.disabled = true;
    if (!tip) notice.replaceChildren("Loading commits…");
    try {
      const page = await request("commits", next ? { cursor: next } : {}, task.signal);
      if (pageTask !== task) return;
      if (!page.entries?.length || tip && tip !== page.tip) throw new Error("Missing or stale history.");
      const initial = !tip;
      tip = page.tip;
      next = page.next;
      boundary = page.boundary;
      const entries = page.entries.map(({ id, unix, subject }) => ({ id, day: localDay(unix), label: id.slice(0, 7), subject }));
      model = { ...model, entries: [...entries, ...model.entries], hasEarlier: !!page.hasEarlier };
      const count = model.entries.length;
      get("pinned-tip").replaceChildren(tip);
      get("extent").replaceChildren(count + (count === 1 ? " commit loaded" : " commits loaded") +
        " · " + model.entries[0].day + " through " + model.entries.at(-1).day);
      notice.replaceChildren(boundary ? "Earlier commits are unavailable. The oldest commit has an unavailable first parent." : "");
      earlier.hidden = !next;
      earlier.replaceChildren("Load earlier");
      if (initial) {
        const newest = model.entries.at(-1).id;
        select({ first: newest, last: newest });
      } else {
        updateSelection();
      }
    } catch {
      if (pageTask !== task) return;
      notice.replaceChildren(tip ? "Could not load earlier commits." : "Could not load the repository history.");
      earlier.hidden = false;
      earlier.replaceChildren(tip ? "Retry earlier commits" : "Retry loading commits");
    } finally {
      if (pageTask === task) {
        pageTask = undefined;
        earlier.disabled = false;
      }
    }
  }

  listen(commitsToggle, "click", () => showSidebar(sidebar === "commits" ? null : "commits"));
  listen(filesToggle, "click", () => showSidebar(sidebar === "files" ? null : "files"));
  listen(all, "click", () => {
    if (!model.focus) return;
    select(model.range);
    commitsToggle.focus({ preventScroll: true });
  });
  listen(earlier, "click", () => void loadPage());
  listen(retryFile, "click", () => void loader.retry());
  listen(rendered, "click", () => loader.toggleRendered());
  listen(previousFile, "click", () => { if (!previousFile.disabled) void loader.selectFile(ordinal - 1); });
  listen(nextFile, "click", () => { if (!nextFile.disabled) void loader.selectFile(ordinal + 1); });
  listen(retryCounts, "click", () => {
    for (const id of failedCounts()) {
      countState.delete(id);
      countRetries.add(id);
    }
    showCountRetry();
    void loadCounts();
  });
  if (compact.addEventListener) listen(compact, "change", coverComparison);
  listen(get("history-app"), "keydown", (event) => {
    if (event.key === "Escape" && compact.matches && sidebar) {
      closeSidebar(sidebar === "commits" ? commitsToggle : filesToggle);
    }
  });

  showSidebar(sidebar);
  const ready = loadPage();
  return {
    ready,
    dispose() {
      if (disposed) return;
      disposed = true;
      pageTask?.abort();
      pageTask = undefined;
      cancelCounts();
      for (const remove of listeners) remove();
      clearFileButtons();
      loader.dispose();
      timeline.dispose();
      list.dispose();
    },
  };
}

if (typeof document !== "undefined") mountHistoryPage(document);
