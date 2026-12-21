import { mount as mountViewer, prepareTextComparison } from "./viewer.js";
import { mountTimeline, mountCommitList } from "./ribbon-history.js";
import { comparisonIndex, mountFiles, resizeSidebarKey, restoreComparisonPosition, sidebarMinimum, sidebarWidthLimit, untilAborted } from "./ribbon-reader.js";
import { reportMarkdown } from "./ribbon-markdown.js";

const touchDelay = 110;
const validCount = (value) => Number.isSafeInteger(value) && value >= 0;

let inspectorSequence = 0;

function inspectorElements(container, { entry, entries, entryTitle, entriesTitle, itemTitle, itemsTitle, allowCopy }) {
  const doc = container.ownerDocument;
  const parts = new Map();
  let prefix;
  do prefix = "ribbon-inspector-" + ++inspectorSequence + "-";
  while (doc.querySelector?.('[id^="' + prefix + '"]'));

  function build(node, attributes, children) {
    for (const [name, value] of Object.entries(attributes)) {
      if (name === "id") {
        parts.set(value, node);
        node.setAttribute("data-part", value);
      }
      if (name === "hidden" || name === "disabled") node[name] = value;
      else node.setAttribute(name, ["id", "aria-controls", "aria-labelledby"].includes(name) ? prefix + value : value);
    }
    node.append(...children);
    return node;
  }

  const element = (tag, attributes, ...children) => build(doc.createElement(tag), attributes, children);
  const graphic = (tag, attributes, ...children) =>
    build(doc.createElementNS("http://www.w3.org/2000/svg", tag), attributes, children);

  const root = element("section", { id: "history-app", class: "gr-theme gr-inspector" },
    element("header", { class: "history-header" },
      element("button", { id: "toggle-timeline", type: "button", class: "history-button", "aria-expanded": "true", "aria-controls": "timeline" }, "Timeline"),
      element("div", { class: "history-steppers", role: "group", "aria-label": entryTitle + " navigation" },
        element("button", { id: "previous-commit", type: "button", class: "history-button", "aria-label": "Previous " + entry, title: "Previous " + entry, disabled: true }, "‹"),
        element("button", { id: "next-commit", type: "button", class: "history-button", "aria-label": "Next " + entry, title: "Next " + entry, disabled: true }, "›"),
      ),
      element("button", { id: "scope-details-toggle", type: "button", class: "history-title", "aria-haspopup": "dialog", "aria-controls": "scope-details", "aria-expanded": "false", disabled: true },
        element("span", { id: "scope-title", "aria-live": "polite" }, "Loading history…"),
      ),
      element("span", { id: "scope-position", class: "history-position", hidden: true }),
      element("button", { id: "all-commits", type: "button", class: "history-button", hidden: true }, "All " + entries),
      element("span", { id: "net-counts" }),
      element("button", { id: "retry-file", type: "button", class: "history-button", hidden: true }, "Retry comparison"),
      element("section", { id: "scope-details", class: "history-details", role: "dialog", "aria-label": "Comparison details", hidden: true },
        element("button", { id: "details-close", type: "button", class: "history-button", "aria-label": "Close comparison details" }, "×"),
        element("pre", { id: "details-text" }),
        element("div", { class: "history-controls" },
          ...(allowCopy ? [
            element("button", { id: "details-copy-id", type: "button", class: "history-button", hidden: true }, "Copy ID"),
            element("button", { id: "details-copy", type: "button", class: "history-button", hidden: true }, "Copy details"),
          ] : []),
          element("button", { id: "details-locate", type: "button", class: "history-button" }, "Show selection"),
          element("span", { id: "details-status", role: "status" }),
        ),
      ),
    ),
    element("section", { class: "history-track", "aria-label": "Select " + entries },
      element("div", { id: "history-feedback", class: "history-feedback", hidden: true },
        element("span", { id: "history-notice", role: "status" }),
        element("button", { id: "retry-history", type: "button", class: "history-button", hidden: true }, "Retry loading " + entries),
      ),
      element("div", { id: "timeline" }),
      element("button", { id: "touch-caption", type: "button", class: "history-touch-caption", "aria-expanded": "false", hidden: true },
        element("span", { id: "touch-path" }),
        element("span", { id: "touch-count" }),
      ),
    ),
    element("div", { class: "history-layout", id: "layout" },
      element("div", { class: "history-nav" },
        element("button", { id: "toggle-sidebar", type: "button", class: "history-button", "aria-label": "Toggle sidebar", "aria-controls": "sidebar-tabs" },
          graphic("svg", { viewBox: "0 0 20 20", "aria-hidden": "true" },
            graphic("rect", { x: "3", y: "4", width: "14", height: "12", rx: "2" }),
            graphic("path", { d: "M8 4v12" }),
          ),
        ),
        element("div", { id: "sidebar-tabs", class: "history-tabs", role: "tablist", "aria-label": "History sidebar", hidden: true },
          element("button", { id: "show-commits", type: "button", class: "history-button", role: "tab", "aria-controls": "sidebar" },
            graphic("svg", { viewBox: "0 0 20 20", "aria-hidden": "true" },
              graphic("path", { d: "M2 10h5m6 0h5" }),
              graphic("circle", { cx: "10", cy: "10", r: "3" }),
            ),
            element("span", { class: "history-tab-label" }, entriesTitle),
            element("span", { id: "commits-count", class: "history-tab-count" }),
          ),
          element("button", { id: "show-files", type: "button", class: "history-button", role: "tab", "aria-controls": "history-files-panel" },
            graphic("svg", { viewBox: "0 0 20 20", "aria-hidden": "true" },
              graphic("path", { d: "M8 3h7l3 3v9h-3M5 6h7l3 3v8H5z" }),
            ),
            element("span", { class: "history-tab-label" }, itemsTitle),
            element("span", { id: "files-count", class: "history-tab-count" }),
          ),
        ),
      ),
      element("nav", { id: "history-files-panel", class: "ribbon-tree", role: "tabpanel", "aria-labelledby": "show-files", hidden: true }),
      element("aside", { id: "sidebar", class: "history-sidebar", role: "tabpanel", "aria-labelledby": "show-commits", hidden: true },
        element("div", { id: "commit-list" }),
        element("button", { id: "retry-counts", type: "button", class: "history-button", hidden: true }, "Retry " + entry + " totals"),
      ),
      element("div", { id: "commits-divider", "data-resize-panel": true, class: "ribbon-divider history-divider", role: "separator", "aria-controls": "sidebar", "aria-orientation": "vertical", "aria-label": entriesTitle + " width", "aria-keyshortcuts": "ArrowLeft ArrowRight Home End Enter Space", title: "Drag to resize " + entriesTitle + ". Double-click or press Enter to reset.", tabindex: "0", hidden: true }),
      element("section", { id: "comparison", class: "history-comparison", "aria-label": "Diff" },
        element("div", { id: "diff-scroll", class: "history-scroll", role: "region", "aria-label": itemTitle + " comparison", tabindex: "0" },
          element("div", { id: "diff" }),
        ),
      ),
    ),
  );
  container.replaceChildren(root);
  return { root, get: (name) => parts.get(name) };
}

function readInspectorModel(model) {
  if (typeof model?.key !== "string" || !Array.isArray(model.entries)) throw new TypeError("expected a history key and entries");
  const order = new Map();
  const entries = Array.from(model.entries, (entry, index) => {
    if (typeof entry?.id !== "string" || !entry.id || order.has(entry.id)) throw new TypeError("expected a unique entry ID");
    const date = typeof entry.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(entry.day) ? new Date(entry.day) : null;
    if (!date || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== entry.day ||
        typeof entry.label !== "string" || typeof entry.subject !== "string") {
      throw new TypeError("expected an entry day, label and subject");
    }
    order.set(entry.id, index);
    const { id, day, label, subject, committer, additions, removals } = entry;
    return { id, day, label, subject, committer, additions, removals };
  });
  const { range, focus = null } = model;
  const first = order.get(range?.first);
  const last = order.get(range?.last);
  const inspected = order.get(focus);
  if (range !== null && (first === undefined || last === undefined || first > last)) throw new TypeError("expected an ordered history range");
  if (focus !== null && (range === null || inspected === undefined || inspected < first || inspected > last)) {
    throw new TypeError("expected focus inside the history range");
  }
  return {
    key: model.key, entries, range: range && { first: range.first, last: range.last }, focus,
    hasEarlier: model.hasEarlier === true, canLoadEarlier: model.canLoadEarlier === true,
  };
}

function comparisonQuery(key, range, focus) {
  return { key, range: range && { first: range.first, last: range.last }, focus };
}

function positionKey({ key, range, focus }) {
  return JSON.stringify([key, range?.first, range?.last, focus]);
}

export function mountInspector(container, model, options) {
  const initialModel = readInspectorModel(model);
  if (typeof options?.compare !== "function") throw new TypeError("expected a comparison callback");
  const { compare, details, highlights, onEarlier, onItem, onSelection, allowSelection, prism, terms, initialPosition } = options;
  if ([details, highlights, onEarlier, onItem, onSelection, allowSelection]
    .some(callback => callback !== undefined && typeof callback !== "function")) throw new TypeError("expected optional callbacks to be functions");
  const data = {
    hostData: true,
    id: (file) => file.id,
    path: (file) => file.path,
    createLoader(root, layout) {
      return createComparisonLoader(root, {
        ...layout,
        itemID: data.id,
        openScope(query) {
          const controller = new AbortController();
          let source;
          return {
            async index() {
              source = await untilAborted(controller.signal, () => compare(
                comparisonQuery(query.key, query.range, query.focus), controller.signal,
              ));
              controller.signal.throwIfAborted();
              return comparisonIndex(source);
            },
            read(id, signal) { return source.read(id, signal); },
            watchTouches: highlights && ((file, range, notify) => {
              const lookup = new AbortController();
              const signal = AbortSignal.any([controller.signal, lookup.signal]);
              notify({ phase: "pending" });
              void (async () => {
                try {
                  const ids = await untilAborted(signal, () => highlights(
                    comparisonQuery(query.key, range, query.focus), file.id, signal,
                  ));
                  if (signal.aborted) return;
                  if (Array.isArray(ids) && ids.every(id => typeof id === "string")) notify({ phase: "ready", ids });
                  else notify({ phase: "unavailable" });
                } catch {
                  if (!signal.aborted) notify({ phase: "unavailable" });
                }
              })();
              return () => lookup.abort();
            }),
            dispose() { controller.abort(); },
          };
        },
        openReader(node, index, config, task) {
          return mountFiles(node, {
            ...config, files: index.files, notice: index.notice, aggregate: index.aggregate,
            initialPosition: restoreComparisonPosition(config.initialPosition, index.files),
            readText: task.read, prepareText: prepareTextComparison,
            mount: (area, record, settings) => mountViewer(area, record, {
              ...settings, prism, formatter: reportMarkdown,
            }),
          });
        },
      });
    },
    hasHighlights: !!highlights,
    selectionDetails: details && ((query, signal) =>
      untilAborted(signal, () => details(comparisonQuery(query.key, query.range, query.focus), signal))),
    readPage: onEarlier && (async (signal, boundary) => {
      const result = await untilAborted(signal, () => onEarlier({ ...boundary }, signal));
      signal.throwIfAborted();
      return readInspectorModel({ ...result, key: boundary.key, range: null, focus: null });
    }),
  };
  const host = mountHistoryInspector(container, data, { initialModel, initialPosition, terms, onItem, allowSelection, onSelection });
  return {
    get ready() { return host.ready.then(() => undefined); },
    update(next) { return host.update(readInspectorModel(next)).then(() => undefined); },
    position: host.position,
    dispose: host.dispose,
  };
}

// The private adapter supplies history data and optional host behaviors.
export function mountHistoryInspector(container, data, {
  mount = mountViewer, mountTimeline: timelineMount = mountTimeline, mountCommitList: listMount = mountCommitList, terms,
  initialModel, initialPosition, onItem, allowSelection, onSelection,
} = {}) {
  const entry = terms?.entry ?? "commit";
  const entries = terms?.entries ?? "commits";
  const item = terms?.item ?? "file";
  const items = terms?.items ?? "files";
  const titleCase = (term) => term.charAt(0).toUpperCase() + term.slice(1);
  const entryTitle = titleCase(entry);
  const entriesTitle = titleCase(entries);
  const itemTitle = titleCase(item);
  const itemsTitle = titleCase(items);
  const allowCopy = typeof data.copy === "function";
  const saved = initialModel && initialPosition?.key === initialModel.key ? initialPosition : null;
  const { root, get } = inspectorElements(container, { entry, entries, entryTitle, entriesTitle, itemTitle, itemsTitle, allowCopy });
  const doc = root.ownerDocument;
  const win = doc.defaultView || globalThis;
  const width = root.clientWidth || container.clientWidth;
  const compact = width ? width <= 760 : win.matchMedia("(max-width: 760px)").matches;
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
  let model = initialModel ? { ...initialModel, canLoadEarlier: !!data.readPage && initialModel.canLoadEarlier }
    : { entries: [], range: null, focus: null, hasEarlier: false };
  const panels = ["files", "commits"];
  let sidebar = saved?.panel === null || panels.includes(saved?.panel) ? saved.panel : compact ? null : "files";
  let lastSidebar = panels.includes(saved?.lastPanel) ? saved.lastPanel : "files";
  const defaultCommitsWidth = 270;
  let preferredCommitsWidth = Number.isFinite(saved?.commitsWidth) ? saved.commitsWidth : defaultCommitsWidth;
  const treePreference = {
    width: Number.isFinite(saved?.filesWidth) ? saved.filesWidth : 225,
    fitting: saved?.fitFiles === true,
  };
  let commitsWidth = defaultCommitsWidth;
  let dividerDrag;
  let dataKey = initialModel?.key;
  let detailState;
  let detailTimer;
  let hoverRequested = false;
  let canLoadEarlier = initialModel ? model.canLoadEarlier : true;
  let pageTask;
  let pendingStep;
  let touchFile;
  let touchResult;
  let touchTimer;
  let stopTouches;
  let disposed = false;
  let currentItem;
  const query = () => comparisonQuery(dataKey, model.range, model.focus);

  function publishItem(id) {
    if (id === currentItem) return;
    currentItem = id;
    onItem?.(id);
  }

  function allowed(range, focus) {
    return allowSelection?.(comparisonQuery(dataKey, range, focus)) !== false;
  }

  function cancelPage() {
    pageTask?.abort();
    pageTask = undefined;
    pendingStep = undefined;
    retryHistory.disabled = false;
  }

  function listen(node, type, fn, capture = false) {
    node.addEventListener(type, fn, capture);
    listeners.push(() => node.removeEventListener(type, fn, capture));
  }

  function select(range, reveal = false, approved = false) {
    if (model.range?.first === range.first && model.range.last === range.last && !model.focus) return false;
    if (!approved && !allowed(range, null)) return false;
    pendingStep = undefined;
    model = { ...model, range, focus: null };
    const accepted = query();
    compare();
    if (reveal && !track.hidden && !disposed) timeline.locate();
    if (!disposed) onSelection?.(accepted);
    return true;
  }

  function inspect(focus) {
    if (model.range?.first === model.range?.last) {
      if (!detailState?.pinned) void showDetails(true);
      return;
    }
    if (model.focus === focus || !allowed(model.range, focus)) return;
    pendingStep = undefined;
    model = { ...model, focus };
    const accepted = query();
    compare();
    if (!disposed) onSelection?.(accepted);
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

  const counts = data.createCounts?.(() => {
    updateList();
    showCountRetry();
  });
  const timeline = timelineMount(track, model, {
    onSelect: (range) => select(range, false, true),
    allowSelection: allowSelection && ((range) => allowed(range, null)),
    onEarlier: data.readPage && (() => void loadPage()),
    caption, terms,
  });
  const list = listMount(commitList, model, {
    onInspect: inspect, terms,
    onVisible(ids) {
      counts?.visible(ids);
      showCountRetry();
    },
  });
  const loader = data.createLoader(get("diff"), {
    mount, scroller, onChange: showComparison, terms, treePreference,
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
    const available = layout.clientWidth || root.clientWidth || container.clientWidth || win.innerWidth;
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
      setControlName(sidebarToggle, sidebar ? "Hide sidebar" : "Show " + (lastSidebar === "files" ? itemsTitle : entriesTitle));
      for (const [tab, selected] of [[commitsToggle, commits], [filesToggle, files]]) {
        tab.setAttribute("aria-selected", selected);
        tab.setAttribute("tabindex", selected ? "0" : "-1");
      }
    });
    if (commits) updateList();
    counts?.show(commits);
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
    list.update({ ...model, entries: counts?.entries(model.entries) ?? model.entries });
  }

  function updateSelection() {
    timeline.update(model);
    updateList();
    const { first, last, focus } = rangeIndices();
    const count = first < 0 || last < first ? 0 : last - first + 1;
    setTabCount(commitsToggle, "commits-count", entriesTitle, count);
    all.replaceChildren(count ? "All " + count + " " + (count === 1 ? entry : entries) : "All " + entries);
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
    titleButton.disabled = !count || data.hostData && !data.selectionDetails;
    let nextTitle = data.title ?? "History";
    if (active) {
      nextTitle = active.subject?.trim() || entryTitle + " " + active.label;
    } else if (count) {
      const start = model.entries[first].day;
      const end = model.entries[last].day;
      nextTitle = count + " " + entries + " · " + (start === end ? start : start + " – " + end);
    }
    if (title.textContent !== nextTitle) title.replaceChildren(nextTitle);
  }

  function compare() {
    closeDetails(details.contains(doc.activeElement));
    // Capture the current reading position before changing the toolbar height.
    void loader.loadScope(query());
    if (!disposed) updateSelection();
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

  async function showDetails(pinned) {
    clearTimeout(detailTimer);
    if (!model.range || data.hostData && !data.selectionDetails) return;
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
    if (allowCopy) {
      copyDetailsButton.hidden = true;
      copyIDButton.hidden = !id;
    }
    if (pinned) closeDetailsButton.focus({ preventScroll: true });
    if (data.selectionDetails) {
      const subject = title.textContent;
      detailsText.replaceChildren(subject);
      detailsStatus.replaceChildren("Loading details…");
      try {
        const content = await data.selectionDetails(query(), state.controller.signal);
        if (detailState !== state) return;
        if (content !== undefined && typeof content !== "string") throw new TypeError("expected plain details");
        detailsText.replaceChildren(subject, content ? "\n\n" + content : "");
        detailsStatus.replaceChildren();
      } catch {
        if (detailState === state) detailsStatus.replaceChildren("Could not load comparison details. Reopen to retry.");
      }
      return;
    }
    const heading = data.detailsHeading();
    if (!id) {
      const start = model.entries.find((entry) => entry.id === first);
      const end = model.entries.find((entry) => entry.id === last);
      detailsText.replaceChildren(heading + data.rangeDetails(start, end));
      if (allowCopy) copyDetailsButton.hidden = false;
      return;
    }
    const idNode = doc.createElement("code");
    idNode.append(id);
    state.idNode = idNode;
    const subject = model.entries.find((entry) => entry.id === id)?.subject?.trim() || "";
    function renderCommit(body) {
      detailsText.replaceChildren(heading, entryTitle + " ", idNode, body);
    }
    renderCommit("\n\n" + (subject ? subject + "\n\n" : "") + "Loading details…");
    try {
      const body = await data.details(id, state.controller.signal);
      if (detailState !== state) return;
      renderCommit(body);
      if (allowCopy) copyDetailsButton.hidden = false;
    } catch {
      if (detailState !== state) return;
      renderCommit("\n\n" + (subject ? subject + "\n\n" : "") + "Could not load " + entry + " details.");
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
      await data.copy(idOnly ? state.id : detailsText.textContent);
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

  function canHighlightRange() {
    return model.range && (data.hostData || model.range.first !== model.range.last);
  }

  function beginTouches() {
    stopTouchLookup();
    const file = touchFile;
    if (data.hasHighlights === false || !file || !canHighlightRange() || touchResult?.terminal) return;
    const label = data.path(file);
    stopTouches = loader.watchTouches(file, model.range, (result) => {
      if (disposed || touchFile !== file) return;
      touchResult = result;
      showHighlights(result.phase === "ready" ? { ids: result.ids, label } : null);
      showTouchCaption();
    }, touchResult?.snapshot);
  }

  function followTouchFile(file) {
    if (touchFile ? file && data.id(touchFile) === data.id(file) : !file) return;
    stopTouchLookup();
    touchFile = file;
    touchResult = undefined;
    caption.setAttribute("aria-expanded", "false");
    showHighlights(null);
    showTouchCaption();
    if (file && canHighlightRange() && !track.hidden) queueTouches();
  }

  function queueTouches() {
    clearTimeout(touchTimer);
    touchTimer = setTimeout(beginTouches, touchDelay);
  }

  function showTouchCaption() {
    caption.hidden = data.hasHighlights === false || !touchFile || !canHighlightRange();
    if (caption.hidden) {
      captionPath.replaceChildren();
      captionCount.replaceChildren();
      return;
    }
    const path = data.path(touchFile);
    const phase = touchResult?.phase ?? "pending";
    let message;
    if (phase === "ready") {
      const { first, last } = rangeIndices();
      const matches = new Set(touchResult.ids);
      const count = model.entries.slice(first, last + 1).filter(({ id }) => matches.has(id)).length;
      const total = last - first + 1;
      message = count + " of " + total + " " + (total === 1 ? entry : entries);
    } else if (touchResult?.notice) {
      message = touchResult.notice;
    } else {
      message = phase === "pending" ? `Checking ${item} changes…` : `${itemTitle} highlights unavailable.`;
    }
    captionPath.replaceChildren(path.slice(path.lastIndexOf("/") + 1));
    captionCount.replaceChildren(message);
    caption.setAttribute("data-phase", phase);
    setControlName(caption, path + " · " + message);
  }

  function showComparison(state) {
    showTotals(state.counts, state.files);
    if (state.phase === "counts") return;
    const target = state.file && state.phase === "ready" ? data.id(state.file) : null;
    const keepsItem = state.phase === "loading-file" && state.file && data.id(state.file) === currentItem;
    if (!data.hostData || !keepsItem) followTouchFile(data.hostData && !target ? null : state.file);
    setTabCount(filesToggle, "files-count", itemsTitle, state.files.length);
    retryFile.hidden = state.phase !== "error" || !!state.file || state.canRetry === false;
    if (data.hostData && !keepsItem && (target !== null || currentItem !== undefined ||
        ["empty", "no-selection", "error"].includes(state.phase))) publishItem(target);
  }

  function showTotals(counts, files) {
    const totals = get("net-counts");
    totals.replaceChildren();
    const single = files.length === 1 && files[0].counts;
    if (single && single.additions === counts?.additions && single.removals === counts?.removals) return;
    if (validCount(counts?.additions) && validCount(counts?.removals)) {
      for (const [value, label, sign, role] of [
        [counts.additions, "additions", "+", "ribbon-added"],
        [counts.removals, "removals", "−", "ribbon-removed"],
      ]) {
        const node = doc.createElement("span");
        node.setAttribute("class", role);
        node.setAttribute("aria-label", value + " " + label);
        node.append(sign + value.toLocaleString());
        totals.append(node);
      }
    }
  }

  function showCountRetry() {
    retryCounts.hidden = sidebar !== "commits" || !counts?.hasFailures;
  }

  async function loadPage(retry = false) {
    if (disposed || pageTask || !canLoadEarlier || !data.readPage ||
        data.hostData && !model.entries.length || !retry && !retryHistory.hidden && dataKey !== undefined) return;
    const task = new AbortController();
    pageTask = task;
    retryHistory.disabled = true;
    const boundary = { key: dataKey, before: model.entries[0]?.id };
    if (dataKey === undefined) {
      feedback.hidden = false;
      notice.replaceChildren("Loading " + entries + "…");
    }
    try {
      const page = await data.readPage(task.signal, boundary);
      if (pageTask !== task) return;
      const { entries } = page;
      if (data.hostData) {
        const known = new Set(model.entries.map(({ id }) => id));
        if (page.key !== dataKey || model.entries[0]?.id !== boundary.before ||
            entries.some(({ id }) => known.has(id)) || !entries.length && page.canLoadEarlier) {
          throw new Error("The earlier page did not advance history.");
        }
      }
      const initial = dataKey === undefined;
      dataKey = page.key;
      canLoadEarlier = page.canLoadEarlier;
      model = { ...model, entries: [...entries, ...model.entries], hasEarlier: page.hasEarlier, canLoadEarlier };
      notice.replaceChildren(page.notice ?? "");
      feedback.hidden = !page.notice;
      retryHistory.hidden = true;
      if (initial) {
        const newest = model.entries.at(-1).id;
        select({ first: newest, last: newest });
      } else {
        const source = pendingStep;
        pendingStep = undefined;
        const previous = source === model.range?.first && source === model.range?.last && entries.at(-1)?.id;
        if (!previous || !select({ first: previous, last: previous }, true)) updateSelection();
      }
    } catch {
      if (pageTask !== task) return;
      pendingStep = undefined;
      model = { ...model, canLoadEarlier: false };
      updateSelection();
      notice.replaceChildren(dataKey !== undefined ? "Could not load earlier " + entries + "." : data.pageFailure ?? "Could not load history.");
      feedback.hidden = false;
      retryHistory.hidden = false;
      retryHistory.replaceChildren(dataKey !== undefined ? "Retry earlier " + entries : "Retry loading " + entries);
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
  if (allowCopy) {
    listen(copyDetailsButton, "click", () => void copyDetails(false));
    listen(copyIDButton, "click", () => void copyDetails(true));
  }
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
    counts?.retry();
    showCountRetry();
  });
  listen(root, "keydown", (event) => {
    if (event.key !== "Escape" || event.target?.closest?.(".gr-inspector") !== root) return;
    if (detailState) closeDetails(true);
    else if (caption.getAttribute("aria-expanded") === "true") caption.setAttribute("aria-expanded", "false");
    else return;
    event.preventDefault();
    event.stopPropagation?.();
  }, true);
  listen(root, "pointerdown", (event) => {
    if (event.target?.closest?.(".gr-inspector") !== root) return;
    if (detailState && !details.contains(event.target) && !titleButton.contains(event.target)) closeDetails();
    if (!caption.contains(event.target)) caption.setAttribute("aria-expanded", "false");
  }, true);
  listen(get("history-app"), "keydown", (event) => {
    if (!sidebar || event.defaultPrevented || event.key !== "Escape" || event.target?.closest?.(".gr-inspector") !== root) return;
    const target = event.target;
    if (target === sidebarToggle || target === commitsToggle || target === filesToggle ||
        sidebar === "commits" && (get("sidebar").contains(target) || commitList.contains(target)) ||
        get("diff-scroll").contains(target) && !target?.isContentEditable && doc.getSelection()?.isCollapsed !== false) {
      closeSidebar();
      event.preventDefault();
    }
  });

  showSidebar(sidebar);
  if (saved?.timelineVisible === false) showTimeline(false);
  let startup;
  if (initialModel) {
    const combined = { ...query(), focus: null };
    if (saved && saved.range?.first === model.range?.first && saved.range?.last === model.range?.last) {
      if (saved.combined) loader.rememberPosition(combined, saved.combined);
      if (saved.comparison && saved.focus === model.focus) loader.rememberPosition(query(), saved.comparison);
    }
    compare();
  } else {
    startup = loadPage();
  }
  return {
    get ready() { return initialModel ? loader.ready ?? Promise.resolve() : startup; },
    update(next) {
      if (disposed) return Promise.resolve();
      const previous = query();
      const newQuery = comparisonQuery(next.key, next.range, next.focus);
      const changed = positionKey(previous) !== positionKey(newQuery);
      const boundaryChanged = next.key !== dataKey || next.entries[0]?.id !== model.entries[0]?.id;
      if (boundaryChanged) {
        cancelPage();
        retryHistory.hidden = true;
        feedback.hidden = true;
      }
      if (changed) pendingStep = undefined;
      dataKey = next.key;
      canLoadEarlier = !!data.readPage && next.canLoadEarlier;
      model = { ...next, canLoadEarlier, highlights: changed ? null : model.highlights };
      if (changed) compare();
      else updateSelection();
      return loader.ready ?? Promise.resolve();
    },
    position() {
      if (disposed) return null;
      return {
        ...query(), panel: sidebar, lastPanel: lastSidebar, timelineVisible: !track.hidden,
        filesWidth: treePreference.width, fitFiles: treePreference.fitting, commitsWidth: preferredCommitsWidth,
        comparison: loader.positionFor(query()), combined: loader.positionFor({ ...query(), focus: null }),
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopTouchLookup();
      endDividerDrag();
      dividerObserver?.disconnect();
      closeDetails();
      cancelPage();
      pendingStep = undefined;
      counts?.dispose();
      for (const remove of listeners) remove();
      loader.dispose();
      timeline.dispose();
      list.dispose();
      root.remove();
      if (data.hostData) publishItem(null);
    },
  };
}

// Keep comparison lifetime and reading positions independent of the source.
export function createComparisonLoader(container, {
  openScope, openReader, itemID, itemPath = itemID, retryable, scroller, onChange, onClosePanel, onLayout, treePanel, onHideDivider, terms, treePreference = { width: 225, fitting: false },
}) {
  const positions = new Map();
  let scope;
  let scopeKey;
  let loadReady;
  let comparison;
  let index;
  let reader;
  let panel;
  let activePath;
  const treeHome = treePanel?.parentElement;
  let disposed = false;

  function notify(phase, file, error) {
    onChange?.({
      phase, code: error?.code, canRetry: phase === "error" && (retryable?.(error) ?? true),
      files: index?.files ?? [], counts: index?.counts, file,
    });
  }

  function note(message, role = "status") {
    const node = container.ownerDocument.createElement("p");
    node.setAttribute("role", role);
    node.append(message);
    container.replaceChildren(node);
  }

  function release() {
    if (reader) {
      const position = reader.position();
      positions.set(scopeKey, position);
      const file = index.files.find((candidate) => itemID(candidate) === position.id);
      activePath = file && itemPath(file);
      reader.dispose();
    }
    reader = undefined;
    const former = comparison;
    comparison = undefined;
    former?.task?.dispose();
    if (treePanel && treeHome && treePanel.parentElement !== treeHome) {
      treePanel.remove();
      treeHome.append(treePanel);
      treePanel.hidden = panel !== "files";
    }
    onLayout?.({ height: 0 });
    if (scroller) scroller.scrollTop = 0;
  }

  function loadScope(next) {
    // Set readiness before callbacks from this generation can start another load.
    const ready = Promise.withResolvers();
    loadReady = ready.promise;
    void runScope(next).then(ready.resolve, ready.reject);
    return ready.promise;
  }

  async function runScope(next) {
    if (disposed) return;
    release();
    if (scope && scope.key !== next.key) {
      positions.clear();
      activePath = undefined;
    }
    scope = comparisonQuery(next.key, next.range, next.focus ?? null);
    scopeKey = positionKey(scope);
    index = undefined;
    if (!scope.range) {
      note("No comparison selected.");
      notify("no-selection");
      return;
    }
    const generation = { task: null };
    comparison = generation;
    const current = () => !disposed && comparison === generation;
    note("Loading comparison…");
    notify("loading-index");
    if (!current()) return;
    try {
      const task = openScope(scope);
      if (!current()) {
        task.dispose();
        return;
      }
      generation.task = task;
      const loaded = await task.index();
      if (!current()) return;
      index = loaded;
      if (!index.files.length) {
        note(index.notice || "No changes in this comparison.");
        notify("empty");
        return;
      }
      const matches = activePath === undefined ? [] : index.files.filter((file) => itemPath(file) === activePath);
      const initialPosition = positions.get(scopeKey) ?? (matches.length === 1 ? { id: itemID(matches[0]) } : undefined);
      // Publish synchronous mount notifications only after the handle is owned.
      const notifications = [];
      let mounting = true;
      const mounted = openReader(container, index, {
        scroller, continuous: !!panel, filesOpen: panel === "files", mergedHeader: true, onClosePanel,
        onLayout, treePanel, treePreference, onHideDivider, initialPosition, terms,
        onCounts(counts) {
          if (!current()) return;
          index.counts = counts;
          if (!mounting) notify("counts");
        },
        onFileChange(file, phase) {
          if (mounting) notifications.push({ file, phase });
          else if (current()) notify(phase, file);
        },
      }, task);
      if (!current()) {
        mounted.dispose();
        return;
      }
      reader = mounted;
      mounting = false;
      for (const { file, phase } of notifications) {
        if (!current()) return;
        notify(phase, file);
      }
      if (current()) return await mounted.ready;
    } catch (error) {
      if (!current()) return;
      note(typeof error?.message === "string" && error.message || "Could not load this comparison.", "alert");
      notify("error", undefined, error);
    }
  }

  return {
    loadScope,
    get ready() { return reader?.ready ?? loadReady; },
    rememberPosition(query, position) { positions.set(positionKey(query), position); },
    positionFor(query) {
      const key = positionKey(query);
      return key === scopeKey && reader ? reader.position() : positions.get(key) ?? null;
    },
    watchTouches(file, range, notify, snapshot) {
      return comparison?.task?.watchTouches?.(file, range, notify, snapshot);
    },
    selectFile(ordinal) {
      const file = index?.files[ordinal];
      if (file) return reader?.select(itemID(file));
    },
    showPanel(next, applyLayout) {
      panel = next;
      if (reader) reader.showPanel(panel, applyLayout);
      else applyLayout?.();
    },
    retry() {
      if (reader) return reader.retry();
      if (scope) return loadScope(scope);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      release();
      container.replaceChildren();
      positions.clear();
    },
  };
}
