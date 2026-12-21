import { decodeIndex, fileIdentity, gitReaderFile, inflateRecord, reportBinary } from "./page.js";
import { mountFiles } from "../../viewer/ribbon-reader.js";
import { reportPrism } from "./prism.js";
import { reportMarkdown } from "../../viewer/ribbon-markdown.js";
import { reportImages } from "./images.js";
import { reportGIF } from "./gif.js";

export async function readHistory(route, params, signal, send = globalThis.fetch) {
  const query = new URLSearchParams(params);
  const response = await send(query.size ? route + "?" + query : route, {
    headers: { "X-Git-Ribbon-History": "1" },
    mode: "same-origin",
    cache: "no-store",
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    const error = new Error(typeof body?.message === "string" ? body.message : "Could not read history.");
    error.code = body?.code;
    throw error;
  }
  return route === "file" ? response.text() : response.json();
}

function comparisonIndex(data) {
  if (typeof data?.key !== "string" || typeof data?.empty !== "boolean") {
    throw new Error("The comparison index is missing or damaged.");
  }
  return { key: data.key, files: data.empty ? [] : decodeIndex(data.index).files, counts: data.counts };
}

export function comparisonPath(file) {
  return file.status === "D" ? file.oldName : file.newName;
}

// Each comparison owns its index and shares a refresh. Only the section that
// requested a record owns that file request and its eventual viewer.
export function createHistoryScope({ first, last }, request = readHistory) {
  const controller = new AbortController();
  const indexListeners = new Set();
  let current;
  let pending;

  function publish(snapshot, error) {
    queueMicrotask(() => {
      if (current !== snapshot || controller.signal.aborted) return;
      for (const listener of indexListeners) listener(snapshot, error);
    });
  }

  function invalidate(snapshot) {
    if (current !== snapshot) return;
    current = undefined;
    publish(undefined);
  }

  function index() {
    if (controller.signal.aborted) return Promise.reject(controller.signal.reason);
    if (current) return Promise.resolve(current);
    pending ??= request("comparison", { first, last }, controller.signal).then((data) => {
      controller.signal.throwIfAborted();
      const snapshot = comparisonIndex(data);
      current = snapshot;
      publish(snapshot);
      return snapshot;
    }).catch((error) => {
      publish(undefined, error);
      throw error;
    }).finally(() => { pending = undefined; });
    return pending;
  }

  async function record(file, section) {
    const signal = section ? AbortSignal.any([controller.signal, section]) : controller.signal;
    const identity = fileIdentity(file);
    let snapshot = await index();
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const info = snapshot.files.find((candidate) => fileIdentity(candidate) === identity);
      if (!info || info.kind !== file.kind || info.changes !== file.changes) {
        invalidate(snapshot);
        throw Object.assign(new Error("The file is unavailable in the refreshed comparison."), { code: "file-unavailable" });
      }
      if (info.kind === "summary") return { info, encoded: undefined };
      try {
        const encoded = await request("file", { key: snapshot.key, ordinal: info.ordinal }, signal);
        signal.throwIfAborted();
        return { info, encoded };
      } catch (error) {
        signal.throwIfAborted();
        if (error?.code !== "stale") throw error;
        invalidate(snapshot);
        if (attempt) throw error;
        snapshot = await index();
      }
    }
  }

  function watchTouches(file, range, notify, cachedSnapshot) {
    const identity = fileIdentity(file);
    const lifetime = new AbortController();
    const sessionSignal = AbortSignal.any([controller.signal, lifetime.signal]);
    let seen = cachedSnapshot;
    let active;
    let limited = false;

    async function lookup(snapshot) {
      if (sessionSignal.aborted || snapshot === seen || limited) return;
      seen = snapshot;
      active?.abort();
      active = new AbortController();
      const signal = AbortSignal.any([sessionSignal, active.signal]);
      const target = snapshot.files.find((candidate) => fileIdentity(candidate) === identity);
      if (!target) {
        notify({ phase: "unavailable", code: "file-unavailable" });
        return;
      }
      notify({ phase: "pending" });
      try {
        const ids = await request("touches", { key: snapshot.key, ordinal: target.ordinal, ...range }, signal);
        if (signal.aborted || current !== snapshot) return;
        if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) {
          throw new Error("Missing file highlights.");
        }
        notify({ phase: "ready", ids, snapshot });
      } catch (error) {
        if (signal.aborted || current !== snapshot) return;
        limited = error?.code === "touch-limit";
        notify({ phase: "unavailable", code: error?.code });
      }
    }

    const update = (snapshot, error) => {
      if (sessionSignal.aborted || limited) return;
      if (snapshot) {
        void lookup(snapshot);
      } else {
        active?.abort();
        notify(pending && !error ? { phase: "pending" } : { phase: "unavailable", code: error?.code });
      }
    };
    if (!sessionSignal.aborted) {
      indexListeners.add(update);
      update(current);
    }
    return () => {
      indexListeners.delete(update);
      lifetime.abort();
    };
  }

  return {
    index, record, watchTouches,
    dispose() {
      indexListeners.clear();
      controller.abort();
    },
  };
}

function localDay(unix) {
  const date = new Date(unix * 1000);
  return [String(date.getFullYear()).padStart(4, "0"), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, "0")).join("-");
}

function identityText(identity) {
  const parts = [identity?.name, identity?.email && "<" + identity.email + ">", identity?.date];
  return parts.filter(Boolean).join(" ") || "Unavailable";
}

const countBatchSize = 32;
const validCount = (value) => Number.isSafeInteger(value) && value >= 0;

function createGitHistoryCounts(request, onUpdate) {
  let active = false;
  let task;
  let visible = [];
  let entries = [];
  const rows = new Map();
  const retries = new Set();

  function failed() {
    return entries.filter(({ id }) => rows.get(id)?.status === "failed").map(({ id }) => id);
  }

  function cancel() {
    if (!task) return;
    const pending = task;
    task = undefined;
    pending.controller.abort();
    for (const id of pending.ids) rows.delete(id);
  }

  async function load() {
    if (!active || task) return;
    const candidates = new Set([...retries, ...visible]);
    const ids = [...candidates].filter((id) => !rows.has(id)).slice(0, countBatchSize);
    if (!ids.length) return;
    const pending = { ids, controller: new AbortController() };
    task = pending;
    for (const id of ids) rows.set(id, { status: "pending" });
    try {
      const result = await request("counts", { ids: ids.join(",") }, pending.controller.signal);
      if (task !== pending) return;
      const byID = new Map(result.map((row) => [row.id, row]));
      for (const id of ids) {
        const row = byID.get(id);
        const status = !row ? "failed" : validCount(row.additions) && validCount(row.removals) ? "known" : "unavailable";
        rows.set(id, { status, additions: row?.additions, removals: row?.removals });
      }
    } catch {
      if (task !== pending) return;
      for (const id of ids) rows.set(id, { status: "failed" });
    } finally {
      if (task === pending) {
        task = undefined;
        for (const id of ids) retries.delete(id);
        onUpdate();
        void load();
      }
    }
  }

  return {
    entries(current) {
      entries = current;
      return entries.map((entry) => {
        const row = rows.get(entry.id);
        return row?.status === "known" ? { ...entry, additions: row.additions, removals: row.removals } : entry;
      });
    },
    show(on) {
      active = on;
      if (active) void load();
      else cancel();
    },
    visible(ids) {
      visible = active ? [...new Set(ids)] : [];
      if (task && !task.ids.some((id) => visible.includes(id) || retries.has(id))) cancel();
      void load();
    },
    get hasFailures() { return failed().length > 0; },
    retry() {
      for (const id of failed()) {
        rows.delete(id);
        retries.add(id);
      }
      void load();
    },
    dispose() {
      active = false;
      cancel();
      rows.clear();
      retries.clear();
      visible = [];
      entries = [];
    },
  };
}

export function createGitHistoryData(doc, request = readHistory) {
  let key;
  let repository;
  let cursor;
  const seenCursors = new Set();
  const seenIDs = new Set();

  return {
    id: fileIdentity,
    path: comparisonPath,
    createLoader(container, options) {
      return createHistoryLoader(container, { request, ...options });
    },
    async readPage(signal) {
      const before = cursor;
      const page = await request("commits", before ? { cursor: before } : {}, signal);
      signal.throwIfAborted();
      if (!page.entries?.length || typeof page.tip !== "string" || !page.tip || key && key !== page.tip ||
          page.next && (typeof page.next !== "string" || seenCursors.has(page.next) || page.next === before)) {
        throw new Error("Missing or stale history.");
      }
      const pageIDs = new Set();
      const entries = page.entries.map(({ id, unix, subject, committer }) => {
        if (typeof id !== "string" || !id || pageIDs.has(id) || seenIDs.has(id)) throw new Error("Duplicate history entry.");
        pageIDs.add(id);
        return { id, day: localDay(unix), label: id.slice(0, 7), subject, committer };
      });
      if (!key && typeof page.repository === "string" && page.repository) {
        repository = page.repository;
        doc.title = repository + " · Git Ribbon";
      }
      key = page.tip;
      cursor = page.next;
      if (before) seenCursors.add(before);
      for (const id of pageIDs) seenIDs.add(id);
      return {
        key, entries, hasEarlier: !!page.hasEarlier, canLoadEarlier: !!cursor,
        notice: page.boundary ? "Earlier commits are unavailable. The oldest commit has an unavailable first parent." : "",
      };
    },
    createCounts(onUpdate) {
      return createGitHistoryCounts(request, onUpdate);
    },
    detailsHeading() {
      return (repository || "Repository history") + "\nPinned tip " + key + "\n\n";
    },
    rangeDetails(first, last) {
      return "First commit " + first.id + " · " + first.day + "\nLast commit " + last.id + " · " + last.day +
        "\n\nNet changes from the first parent of the first commit through the last commit.";
    },
    async details(id, signal) {
      const record = await request("details", { id }, signal);
      if (record?.id !== id) throw new Error("Missing commit details.");
      const message = record.message?.trim() ? record.message : "No commit message.";
      return "\nAuthor " + identityText(record.author) +
        "\nCommitter " + identityText(record.committer) + "\n\n" + message +
        (record.messageTruncated ? "\n\nMessage truncated at 64 KiB." : "");
    },
    copy(text) {
      return (doc.defaultView || globalThis).navigator.clipboard.writeText(text);
    },
  };
}

export function createHistoryLoader(container, {
  mount, request = readHistory, inflate = inflateRecord, images = reportImages, ...layout
}) {
  return createComparisonLoader(container, {
    ...layout,
    itemID: fileIdentity,
    itemPath: comparisonPath,
    openScope({ range, focus }) {
      return createHistoryScope(focus === null ? range : { first: focus, last: focus }, request);
    },
    openReader(node, index, options, task) {
      return mountFiles(node, {
        ...options, files: index.files.map(gitReaderFile),
        mount: (area, record, settings) => mount(area, record, {
          ...settings, prism: reportPrism, formatter: reportMarkdown,
        }),
        fetchRecord: task.record,
        inflate, binary: reportBinary, images: { ...images, gif: reportGIF },
      });
    },
  });
}

// Keep comparison lifetime and reading positions independent of the source.
export function createComparisonLoader(container, {
  openScope, openReader, itemID, itemPath, scroller, onChange, onClosePanel, onLayout, treePanel, onHideDivider,
}) {
  const positions = new Map();
  const treePreference = { width: 225, fitting: false };
  let scope;
  let scopeKey;
  let comparison;
  let index;
  let reader;
  let panel;
  let activePath;
  const treeHome = treePanel?.parentElement;
  let disposed = false;

  function notify(phase, file, error) {
    onChange?.({ phase, code: error?.code, files: index?.files ?? [], counts: index?.counts, file });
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

  async function loadScope(next) {
    if (disposed) return;
    release();
    if (scope?.key !== next.key) {
      positions.clear();
      activePath = undefined;
    }
    scope = { key: next.key, range: { ...next.range }, focus: next.focus ?? null };
    scopeKey = JSON.stringify([scope.key, scope.range.first, scope.range.last, scope.focus]);
    const generation = { task: null };
    comparison = generation;
    const current = () => !disposed && comparison === generation;
    index = undefined;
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
        note("No changes in this comparison.");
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
        onLayout, treePanel, treePreference, onHideDivider, initialPosition,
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
