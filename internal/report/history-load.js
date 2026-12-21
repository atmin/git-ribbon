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

// The history host owns comparison scopes and the saved position for each.
export function createHistoryLoader(container, {
  mount, scroller, request = readHistory, onChange, inflate = inflateRecord, images = reportImages, onClosePanel, onLayout, treePanel, onHideDivider,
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
      const file = index.files.find((candidate) => fileIdentity(candidate) === position.id);
      activePath = file && comparisonPath(file);
      reader.dispose();
    }
    reader = undefined;
    comparison?.dispose();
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
    scope = { first: next.first, last: next.last, inspection: next.inspection === true };
    scopeKey = JSON.stringify([scope.first, scope.last, scope.inspection]);
    const task = createHistoryScope(scope, request);
    comparison = task;
    index = undefined;
    note("Loading comparison…");
    notify("loading-index");
    try {
      const loaded = await task.index();
      if (disposed || comparison !== task) return;
      index = loaded;
      if (!index.files.length) {
        note("No changes in this comparison.");
        notify("empty");
        return;
      }
      const matches = activePath === undefined ? [] : index.files.filter((file) => comparisonPath(file) === activePath);
      const initialPosition = positions.get(scopeKey) ?? (matches.length === 1 ? { id: fileIdentity(matches[0]) } : undefined);
      reader = mountFiles(container, {
        files: index.files.map(gitReaderFile), scroller, continuous: !!panel, filesOpen: panel === "files", mergedHeader: true, onClosePanel,
        onLayout, treePanel, treePreference, onHideDivider,
        initialPosition,
        mount: (node, record, options) => mount(node, record, {
          ...options, prism: reportPrism, formatter: reportMarkdown,
        }),
        fetchRecord: task.record,
        inflate, binary: reportBinary, images: { ...images, gif: reportGIF },
        onFileChange(file, phase) {
          if (!disposed && comparison === task) notify(phase, file);
        },
      });
      return await reader.ready;
    } catch (error) {
      if (disposed || comparison !== task) return;
      note(error?.message || "Could not load this comparison.", "alert");
      notify("error", undefined, error);
    }
  }

  return {
    loadScope,
    watchTouches(file, range, notify, snapshot) {
      return comparison?.watchTouches(file, range, notify, snapshot);
    },
    selectFile(ordinal) {
      const file = index?.files[ordinal];
      if (file) return reader?.select(fileIdentity(file));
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
