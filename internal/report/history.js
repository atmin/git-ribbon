import { fileIdentity } from "./page.js";
import { mount as mountViewer } from "../../viewer/viewer.js";
import { mountTimeline, mountCommitList } from "../../viewer/ribbon-history.js";
import { comparisonPath, createHistoryLoader, readHistory } from "./history-load.js";
import { resizeSidebarKey, sidebarMinimum, sidebarWidthLimit } from "../../viewer/ribbon-reader.js";

const countBatchSize = 32;
const touchDelay = 110;
const validCount = (value) => Number.isSafeInteger(value) && value >= 0;

function localDay(unix) {
  const date = new Date(unix * 1000);
  return [String(date.getFullYear()).padStart(4, "0"), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, "0")).join("-");
}

export function mountHistoryPage(doc, {
  request = readHistory, mount = mountViewer, mountTimeline: timelineMount = mountTimeline, mountCommitList: listMount = mountCommitList,
} = {}) {
  const get = (id) => doc.getElementById(id);
  const win = doc.defaultView || globalThis;
  const compact = win.matchMedia("(max-width: 760px)");
  const track = get("timeline");
  const commitList = get("commit-list");
  const commitsToggle = get("show-commits");
  const filesToggle = get("show-files");
  const sidebarToggle = get("toggle-sidebar");
  const sidebarTabs = get("sidebar-tabs");
  const filesPanel = get("history-files-panel");
  const layout = get("layout");
  const scroller = get("diff-scroll");
  const commitsDivider = get("commits-divider");
  const all = get("all-commits");
  const retryHistory = get("retry-history");
  const feedback = get("history-feedback");
  const retryFile = get("retry-file");
  const retryCounts = get("retry-counts");
  const notice = get("history-notice");
  const timelineToggle = get("toggle-timeline");
  const previousCommit = get("previous-commit");
  const nextCommit = get("next-commit");
  const inspectionPosition = get("scope-position");
  const title = get("scope-title");
  const titleButton = get("scope-details-toggle");
  const details = get("scope-details");
  const detailsText = get("details-text");
  const detailsStatus = get("details-status");
  const closeDetailsButton = get("details-close");
  const copyDetailsButton = get("details-copy");
  const copyIDButton = get("details-copy-id");
  const caption = get("touch-caption");
  const captionPath = get("touch-path");
  const captionCount = get("touch-count");

  const listeners = [];
  let model = { entries: [], range: null, focus: null, hasEarlier: false };
  let sidebar = compact.matches ? null : "files";
  let lastSidebar = "files";
  const defaultCommitsWidth = 270;
  let preferredCommitsWidth = defaultCommitsWidth;
  let commitsWidth = defaultCommitsWidth;
  let dividerDrag;
  let tip;
  let repository;
  let detailState;
  let detailTimer;
  let hoverRequested = false;
  let next;
  let pageTask;
  let pendingStep;
  const loadedCursors = new Set();
  let countTask;
  let visibleIDs = [];
  const countState = new Map();
  const countRetries = new Set();
  let touchFile;
  let touchResult;
  let touchTimer;
  let stopTouches;
  let disposed = false;

  function listen(node, type, fn, capture = false) {
    node.addEventListener(type, fn, capture);
    listeners.push(() => node.removeEventListener(type, fn, capture));
  }

  function select(range, reveal = false) {
    if (model.range?.first === range.first && model.range.last === range.last && !model.focus) return;
    pendingStep = undefined;
    model = { ...model, range, focus: null };
    compare();
    if (reveal && !track.hidden) timeline.locate();
  }

  function inspect(focus) {
    if (model.range?.first === model.range?.last) {
      if (!detailState?.pinned) void showDetails(true);
      return;
    }
    if (model.focus === focus) return;
    pendingStep = undefined;
    model = { ...model, focus };
    compare();
  }

  function rangeIndices() {
    return {
      first: model.entries.findIndex(({ id }) => id === model.range?.first),
      last: model.entries.findIndex(({ id }) => id === model.range?.last),
      focus: model.entries.findIndex(({ id }) => id === model.focus),
    };
  }

  function step(direction) {
    if (direction < 0 && pendingStep) return;
    if ((direction < 0 ? previousCommit : nextCommit).disabled) return;
    const { first, last, focus } = rangeIndices();
    if (first < last) {
      const target = focus < 0 ? (direction < 0 ? last : first) : focus + direction;
      if (target >= first && target <= last) inspect(model.entries[target].id);
      return;
    }
    const neighbor = model.entries[first + direction]?.id;
    if (neighbor) {
      select({ first: neighbor, last: neighbor }, true);
    } else if (direction < 0 && model.canLoadEarlier) {
      pendingStep = model.range.first;
      updateSelection();
      void loadPage();
    }
  }

  const timeline = timelineMount(track, model, { onSelect: select, onEarlier: () => void loadPage(), caption });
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
    mount, scroller, request, onChange: showComparison,
    onClosePanel: closeSidebar, treePanel: filesPanel,
    onHideDivider: () => (sidebar === "files" ? filesToggle : sidebar === "commits" ? commitsToggle : sidebarToggle)
      .focus({ preventScroll: true }),
    onLayout({ height, width, stacked }) {
      layout.style.setProperty("--history-nav-height", height ? height + "px" : "");
      if (width) layout.style.setProperty("--history-files-width", width + "px");
      layout.classList.toggle("history-files-stacked", !!stacked);
    },
  });

  function endDividerDrag(event) {
    if (!dividerDrag || event && event.pointerId !== dividerDrag.id) return;
    const { id } = dividerDrag;
    dividerDrag = undefined;
    commitsDivider.classList.remove("ribbon-dragging");
    if (commitsDivider.hasPointerCapture?.(id)) commitsDivider.releasePointerCapture(id);
  }

  function sizeCommits(width) {
    const available = layout.clientWidth || win.innerWidth;
    const hidden = sidebar !== "commits" || available <= 700;
    if (hidden) {
      if (!commitsDivider.hidden && doc.activeElement === commitsDivider) {
        (sidebar === "commits" ? commitsToggle : sidebar === "files" ? filesToggle : sidebarToggle)
          .focus({ preventScroll: true });
      }
      commitsDivider.hidden = true;
      endDividerDrag();
      return;
    }
    commitsDivider.hidden = false;
    const maximum = sidebarWidthLimit(available);
    const clamp = (value) => Math.max(sidebarMinimum, Math.min(maximum, Math.round(value)));
    if (width !== undefined) preferredCommitsWidth = clamp(width);
    commitsWidth = clamp(preferredCommitsWidth);
    layout.style.setProperty("--history-commits-width", commitsWidth + "px");
    commitsDivider.setAttribute("aria-valuemax", maximum);
    commitsDivider.setAttribute("aria-valuenow", commitsWidth);
    commitsDivider.setAttribute("aria-valuetext", commitsWidth + " pixels");
  }

  function resizeCommits(width) {
    loader.showPanel(sidebar, () => sizeCommits(width));
  }

  function showSidebar(nextSidebar) {
    const commits = nextSidebar === "commits";
    const files = nextSidebar === "files";
    loader.showPanel(nextSidebar, () => {
      sidebar = nextSidebar;
      if (sidebar) lastSidebar = sidebar;
      get("sidebar").hidden = !commits;
      filesPanel.hidden = !files;
      layout.setAttribute("data-sidebar", sidebar ?? "closed");
      sizeCommits();
      commitList.hidden = !commits;
      sidebarTabs.hidden = !sidebar;
      sidebarToggle.setAttribute("aria-expanded", !!sidebar);
      setControlName(sidebarToggle, sidebar ? "Hide sidebar" : "Show " + (lastSidebar === "files" ? "Files" : "Commits"));
      for (const [tab, selected] of [[commitsToggle, commits], [filesToggle, files]]) {
        tab.setAttribute("aria-selected", selected);
        tab.setAttribute("tabindex", selected ? "0" : "-1");
      }
    });
    if (!commits) {
      cancelCounts();
    } else {
      updateList();
      void loadCounts();
    }
    showCountRetry();
  }

  function closeSidebar() {
    showSidebar(null);
    sidebarToggle.focus({ preventScroll: true });
  }

  function setControlName(node, name) {
    node.setAttribute("aria-label", name);
    node.setAttribute("title", name);
  }

  function setTabCount(tab, countNode, name, count) {
    get(countNode).replaceChildren(count > 999 ? "999+" : count ? String(count) : "");
    setControlName(tab, count ? name + " " + count : name);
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
    const { first, last, focus } = rangeIndices();
    const count = first < 0 || last < first ? 0 : last - first + 1;
    setTabCount(commitsToggle, "commits-count", "Commits", count);
    all.replaceChildren(count ? "All " + count + (count === 1 ? " commit" : " commits") : "All commits");
    all.hidden = model.focus === null;
    const active = model.entries[focus >= 0 ? focus : count === 1 ? first : -1];
    const focusedStep = doc.activeElement;
    previousCommit.disabled = !count || (count === 1 ? !first && !model.canLoadEarlier : focus === first);
    if (pendingStep) previousCommit.setAttribute("aria-disabled", "true");
    else previousCommit.removeAttribute("aria-disabled");
    nextCommit.disabled = !count || (count === 1 ? last === model.entries.length - 1 : focus === last);
    if (focusedStep === previousCommit && previousCommit.disabled) {
      (nextCommit.disabled ? titleButton : nextCommit).focus({ preventScroll: true });
    } else if (focusedStep === nextCommit && nextCommit.disabled) {
      (previousCommit.disabled ? titleButton : previousCommit).focus({ preventScroll: true });
    }
    inspectionPosition.hidden = focus < 0;
    inspectionPosition.replaceChildren(focus < 0 ? "" : focus - first + 1 + " of " + count);
    titleButton.disabled = !count;
    let nextTitle = "Repository history";
    if (active) {
      nextTitle = active.subject?.trim() || "Commit " + active.label;
    } else if (count) {
      const start = model.entries[first].day;
      const end = model.entries[last].day;
      nextTitle = count + " commits · " + (start === end ? start : start + " – " + end);
    }
    if (title.textContent !== nextTitle) title.replaceChildren(nextTitle);
  }

  function compare() {
    closeDetails(details.contains(doc.activeElement));
    // Capture the current reading position before changing the toolbar height.
    void loader.loadScope(model.focus
      ? { first: model.focus, last: model.focus, inspection: true }
      : model.range);
    updateSelection();
  }

  function showTimeline(visible) {
    loader.showPanel(sidebar, () => {
      if (!visible && track.contains(doc.activeElement)) timelineToggle.focus({ preventScroll: true });
      if (visible) beginTouches();
      else stopTouchLookup();
      timeline.setVisible(visible);
      timelineToggle.setAttribute("aria-expanded", String(visible));
    });
  }

  function closeDetails(returnFocus = false) {
    clearTimeout(detailTimer);
    hoverRequested = false;
    detailState?.controller.abort();
    detailState = undefined;
    details.hidden = true;
    titleButton.setAttribute("aria-expanded", "false");
    if (returnFocus) titleButton.focus({ preventScroll: true });
  }

  function identityText(identity) {
    const parts = [identity?.name, identity?.email && "<" + identity.email + ">", identity?.date];
    return parts.filter(Boolean).join(" ") || "Unavailable";
  }

  async function showDetails(pinned) {
    clearTimeout(detailTimer);
    if (!model.range) return;
    if (detailState) {
      if (pinned && detailState.pinned) closeDetails(true);
      else if (pinned) {
        detailState.pinned = true;
        closeDetailsButton.focus({ preventScroll: true });
      }
      return;
    }

    const { first, last } = model.range;
    const id = model.focus ?? (first === last ? first : null);
    const state = { pinned, id, controller: new AbortController() };
    detailState = state;
    details.hidden = false;
    titleButton.setAttribute("aria-expanded", "true");
    detailsStatus.replaceChildren();
    copyDetailsButton.hidden = true;
    copyIDButton.hidden = !id;
    if (pinned) closeDetailsButton.focus({ preventScroll: true });
    const heading = (repository || "Repository history") + "\nPinned tip " + tip + "\n\n";
    if (!id) {
      const start = model.entries.find((entry) => entry.id === first);
      const end = model.entries.find((entry) => entry.id === last);
      detailsText.replaceChildren(heading + "First commit " + first + " · " + start.day +
        "\nLast commit " + last + " · " + end.day +
        "\n\nNet changes from the first parent of the first commit through the last commit.");
      copyDetailsButton.hidden = false;
      return;
    }
    const idNode = doc.createElement("code");
    idNode.append(id);
    state.idNode = idNode;
    const subject = model.entries.find((entry) => entry.id === id)?.subject?.trim() || "";
    function renderCommit(body) {
      detailsText.replaceChildren(heading, "Commit ", idNode, body);
    }
    renderCommit("\n\n" + (subject ? subject + "\n\n" : "") + "Loading details…");
    try {
      const record = await request("details", { id }, state.controller.signal);
      if (detailState !== state) return;
      if (record?.id !== id) throw new Error("Missing commit details.");
      const message = record.message?.trim() ? record.message : "No commit message.";
      renderCommit("\nAuthor " + identityText(record.author) +
        "\nCommitter " + identityText(record.committer) + "\n\n" + message +
        (record.messageTruncated ? "\n\nMessage truncated at 64 KiB." : ""));
      copyDetailsButton.hidden = false;
    } catch {
      if (detailState !== state) return;
      renderCommit("\n\n" + (subject ? subject + "\n\n" : "") + "Could not load commit details.");
    }
  }

  function leaveDetails(event) {
    clearTimeout(detailTimer);
    if (detailState?.pinned || details.contains(event.relatedTarget) || titleButton.contains(event.relatedTarget)) return;
    detailTimer = setTimeout(() => {
      if (doc.getSelection()?.isCollapsed !== false && !details.contains(doc.activeElement)) closeDetails();
    }, 220);
  }

  async function copyDetails(idOnly) {
    const state = detailState;
    if (!state) return;
    try {
      await win.navigator.clipboard.writeText(idOnly ? state.id : detailsText.textContent);
      if (detailState === state) detailsStatus.replaceChildren("Copied.");
    } catch {
      if (detailState !== state) return;
      const range = doc.createRange();
      range.selectNodeContents(idOnly ? state.idNode : detailsText);
      const selection = doc.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      detailsStatus.replaceChildren("Copy the selected text.");
    }
  }

  function showHighlights(highlights) {
    if (!highlights && !model.highlights) return;
    model = { ...model, highlights };
    timeline.update(model);
  }

  function stopTouchLookup() {
    clearTimeout(touchTimer);
    touchTimer = undefined;
    stopTouches?.();
    stopTouches = undefined;
  }

  function multipleCommits() {
    return model.range && model.range.first !== model.range.last;
  }

  function beginTouches() {
    stopTouchLookup();
    const file = touchFile;
    if (!file || !multipleCommits() || touchResult?.code === "touch-limit") return;
    const label = comparisonPath(file);
    stopTouches = loader.watchTouches(file, model.range, (result) => {
      if (disposed || touchFile !== file) return;
      touchResult = result;
      showHighlights(result.phase === "ready" ? { ids: result.ids, label } : null);
      showTouchCaption();
    }, touchResult?.snapshot);
  }

  function followTouchFile(file) {
    if (touchFile ? file && fileIdentity(touchFile) === fileIdentity(file) : !file) return;
    stopTouchLookup();
    touchFile = file;
    touchResult = undefined;
    caption.setAttribute("aria-expanded", "false");
    showHighlights(null);
    showTouchCaption();
    if (file && multipleCommits() && !track.hidden) queueTouches();
  }

  function queueTouches() {
    clearTimeout(touchTimer);
    touchTimer = setTimeout(beginTouches, touchDelay);
  }

  function showTouchCaption() {
    caption.hidden = !touchFile || !multipleCommits();
    if (caption.hidden) {
      captionPath.replaceChildren();
      captionCount.replaceChildren();
      return;
    }
    const path = comparisonPath(touchFile);
    const phase = touchResult?.phase ?? "pending";
    let message;
    if (phase === "ready") {
      const { first, last } = rangeIndices();
      const matches = new Set(touchResult.ids);
      const count = model.entries.slice(first, last + 1).filter(({ id }) => matches.has(id)).length;
      message = count + " of " + (last - first + 1) + " commits";
    } else if (touchResult?.code === "touch-limit") {
      message = "Too many changes to highlight. Select a smaller range.";
    } else {
      message = phase === "pending" ? "Checking file changes…" : "File highlights unavailable.";
    }
    captionPath.replaceChildren(path.slice(path.lastIndexOf("/") + 1));
    captionCount.replaceChildren(message);
    caption.setAttribute("data-phase", phase);
    setControlName(caption, path + " · " + message);
  }

  function showComparison(state) {
    followTouchFile(state.file);
    setTabCount(filesToggle, "files-count", "Files", state.files.length);
    retryFile.hidden = state.phase !== "error" || !!state.file || state.code === "parent";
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

  async function loadPage(retry = false) {
    if (disposed || pageTask || tip && !next || !retry && !retryHistory.hidden && tip) return;
    const task = new AbortController();
    const cursor = next;
    pageTask = task;
    retryHistory.disabled = true;
    if (!tip) {
      feedback.hidden = false;
      notice.replaceChildren("Loading commits…");
    }
    try {
      const page = await request("commits", cursor ? { cursor } : {}, task.signal);
      if (pageTask !== task) return;
      const knownIDs = new Set(model.entries.map(({ id }) => id));
      if (!page.entries?.length || typeof page.tip !== "string" || !page.tip || tip && tip !== page.tip ||
          page.next && (typeof page.next !== "string" || loadedCursors.has(page.next) || page.next === cursor)) {
        throw new Error("Missing or stale history.");
      }
      const entries = page.entries.map(({ id, unix, subject, committer }) => {
        if (typeof id !== "string" || !id || knownIDs.has(id)) throw new Error("Duplicate history entry.");
        knownIDs.add(id);
        return { id, day: localDay(unix), label: id.slice(0, 7), subject, committer };
      });
      const initial = !tip;
      tip = page.tip;
      next = page.next;
      if (cursor) loadedCursors.add(cursor);
      model = { ...model, entries: [...entries, ...model.entries], hasEarlier: !!page.hasEarlier, canLoadEarlier: !!next };
      if (initial && typeof page.repository === "string" && page.repository) {
        repository = page.repository;
        doc.title = repository + " · Git Ribbon";
      }
      notice.replaceChildren(page.boundary ? "Earlier commits are unavailable. The oldest commit has an unavailable first parent." : "");
      feedback.hidden = !page.boundary;
      retryHistory.hidden = true;
      if (initial) {
        const newest = model.entries.at(-1).id;
        select({ first: newest, last: newest });
      } else {
        const source = pendingStep;
        pendingStep = undefined;
        const previous = source === model.range?.first && source === model.range?.last && entries.at(-1)?.id;
        if (previous) select({ first: previous, last: previous }, true);
        else updateSelection();
      }
    } catch {
      if (pageTask !== task) return;
      pendingStep = undefined;
      model = { ...model, canLoadEarlier: false };
      updateSelection();
      notice.replaceChildren(tip ? "Could not load earlier commits." : "Could not load the repository history.");
      feedback.hidden = false;
      retryHistory.hidden = false;
      retryHistory.replaceChildren(tip ? "Retry earlier commits" : "Retry loading commits");
    } finally {
      if (pageTask === task) {
        pageTask = undefined;
        retryHistory.disabled = false;
      }
    }
  }

  for (const [tab, name] of [[commitsToggle, "commits"], [filesToggle, "files"]]) {
    listen(tab, "click", () => {
      if (sidebar !== name) showSidebar(name);
    });
    listen(tab, "keydown", (event) => {
      const neighbor = event.key === "Home" ? "commits" : event.key === "End" ? "files"
        : ["ArrowLeft", "ArrowRight"].includes(event.key) ? (name === "files" ? "commits" : "files") : null;
      if (!neighbor || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
      event.preventDefault();
      if (neighbor !== sidebar) showSidebar(neighbor);
      (neighbor === "files" ? filesToggle : commitsToggle).focus({ preventScroll: true });
    });
  }
  listen(sidebarToggle, "click", () => {
    if (sidebar) closeSidebar();
    else showSidebar(lastSidebar);
  });
  commitsDivider.setAttribute("aria-valuemin", sidebarMinimum);
  const Observer = win.ResizeObserver ?? globalThis.ResizeObserver;
  let observedLayoutWidth = layout.clientWidth;
  const dividerObserver = Observer && new Observer(() => {
    const width = layout.clientWidth;
    if (width === observedLayoutWidth) return;
    observedLayoutWidth = width;
    if (sidebar === "commits") resizeCommits();
  });
  dividerObserver?.observe(layout);
  listen(commitsDivider, "keydown", (event) => {
    if (!commitsDivider.hidden) resizeSidebarKey(event, commitsWidth, resizeCommits, () => resizeCommits(defaultCommitsWidth));
  });
  listen(commitsDivider, "dblclick", () => {
    if (!commitsDivider.hidden) resizeCommits(defaultCommitsWidth);
  });
  listen(commitsDivider, "pointerdown", (event) => {
    if (commitsDivider.hidden || dividerDrag || event.button !== 0 || event.isPrimary === false) return;
    dividerDrag = { id: event.pointerId, x: event.clientX, width: commitsWidth };
    commitsDivider.setPointerCapture?.(event.pointerId);
    commitsDivider.classList.add("ribbon-dragging");
  });
  listen(commitsDivider, "pointermove", (event) => {
    if (dividerDrag?.id !== event.pointerId) return;
    const delta = event.clientX - dividerDrag.x;
    if (!dividerDrag.moved && Math.abs(delta) < 3) return;
    dividerDrag.moved = true;
    resizeCommits(dividerDrag.width + delta);
  });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) listen(commitsDivider, type, endDividerDrag);
  listen(timelineToggle, "click", () => showTimeline(track.hidden === true));
  listen(caption, "click", () => caption.setAttribute("aria-expanded", caption.getAttribute("aria-expanded") !== "true"));
  listen(scroller, "scroll", () => {
    if (touchTimer !== undefined) queueTouches();
  });
  listen(previousCommit, "click", () => step(-1));
  listen(nextCommit, "click", () => step(1));
  listen(titleButton, "click", () => void showDetails(true));
  listen(titleButton, "pointermove", (event) => {
    if (event.pointerType === "touch" || detailState || hoverRequested) return;
    hoverRequested = true;
    clearTimeout(detailTimer);
    detailTimer = setTimeout(() => void showDetails(false), 250);
  });
  listen(titleButton, "pointerleave", (event) => {
    hoverRequested = false;
    leaveDetails(event);
  });
  listen(details, "pointerenter", () => clearTimeout(detailTimer));
  listen(details, "pointerleave", leaveDetails);
  listen(closeDetailsButton, "click", () => closeDetails(true));
  listen(copyDetailsButton, "click", () => void copyDetails(false));
  listen(copyIDButton, "click", () => void copyDetails(true));
  listen(get("details-locate"), "click", () => {
    if (track.hidden) showTimeline(true);
    timeline.locate();
    closeDetails(true);
  });
  listen(all, "click", () => {
    if (!model.focus) return;
    select(model.range);
    (sidebar === "files" ? filesToggle : sidebar === "commits" ? commitsToggle : sidebarToggle).focus({ preventScroll: true });
  });
  listen(retryHistory, "click", () => void loadPage(true));
  listen(retryFile, "click", () => void loader.retry());
  listen(retryCounts, "click", () => {
    for (const id of failedCounts()) {
      countState.delete(id);
      countRetries.add(id);
    }
    showCountRetry();
    void loadCounts();
  });
  listen(doc, "keydown", (event) => {
    if (event.key !== "Escape") return;
    if (detailState) closeDetails(true);
    else if (caption.getAttribute("aria-expanded") === "true") caption.setAttribute("aria-expanded", "false");
    else return;
    event.preventDefault();
    event.stopPropagation?.();
  }, true);
  listen(doc, "pointerdown", (event) => {
    if (detailState && !details.contains(event.target) && !titleButton.contains(event.target)) closeDetails();
    if (!caption.contains(event.target)) caption.setAttribute("aria-expanded", "false");
  }, true);
  listen(get("history-app"), "keydown", (event) => {
    if (!sidebar || event.defaultPrevented || event.key !== "Escape") return;
    const target = event.target;
    if (target === sidebarToggle || target === commitsToggle || target === filesToggle ||
        sidebar === "commits" && (get("sidebar").contains(target) || commitList.contains(target)) ||
        get("diff-scroll").contains(target) && !target?.isContentEditable && doc.getSelection()?.isCollapsed !== false) {
      closeSidebar();
      event.preventDefault();
    }
  });

  showSidebar(sidebar);
  const ready = loadPage();
  return {
    ready,
    dispose() {
      if (disposed) return;
      disposed = true;
      stopTouchLookup();
      endDividerDrag();
      dividerObserver?.disconnect();
      closeDetails();
      pageTask?.abort();
      pageTask = undefined;
      pendingStep = undefined;
      cancelCounts();
      for (const remove of listeners) remove();
      loader.dispose();
      timeline.dispose();
      list.dispose();
    },
  };
}

if (typeof document !== "undefined") mountHistoryPage(document);
