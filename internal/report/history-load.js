import { createFileLoader, decodeIndex, fileIdentity, markdownFile } from "./page.js";
import { reportPrism } from "./prism.js";
import { reportMarkdown } from "./markdown.js";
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

// Each comparison owns its index and shares a refresh. Only the section that
// requested a record owns that file request and its eventual viewer.
export function createHistoryScope({ first, last }, request = readHistory) {
  const controller = new AbortController();
  let current;
  let pending;

  function index() {
    if (controller.signal.aborted) return Promise.reject(controller.signal.reason);
    if (current) return Promise.resolve(current);
    pending ??= request("comparison", { first, last }, controller.signal).then((data) => {
      controller.signal.throwIfAborted();
      current = comparisonIndex(data);
      return current;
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
        throw new Error("The file is unavailable in the refreshed comparison.");
      }
      if (info.kind === "summary") return { info, encoded: undefined };
      try {
        const encoded = await request("file", { key: snapshot.key, ordinal: info.ordinal }, signal);
        signal.throwIfAborted();
        return { info, encoded };
      } catch (error) {
        signal.throwIfAborted();
        if (error?.code !== "stale") throw error;
        if (current === snapshot) current = undefined;
        if (attempt) throw error;
        snapshot = await index();
      }
    }
  }

  return { index, record, dispose: () => controller.abort() };
}

// Load only the record that the host displays. The file loader owns the
// viewer and its resources once a record has arrived.
export function createHistoryLoader(container, {
  mount, scroller, request = readHistory, onChange, inflate, images = reportImages,
}) {
  const positions = new Map();
  let scope;
  let scopeKey;
  let index;
  let file;
  let requestedIdentity;
  let job;
  let loader;
  let handle;
  let displayed = false;
  let disposed = false;

  function notify(phase, error) {
    onChange?.({
      phase,
      code: error?.code,
      files: index?.files ?? [],
      counts: index?.counts,
      file,
      rendered: displayed && file && markdownFile(file) ? handle?.rendered : undefined,
    });
  }

  function note(message, role = "status") {
    const node = container.ownerDocument.createElement("p");
    node.setAttribute("role", role);
    node.append(message);
    container.replaceChildren(node);
  }

  function known(task) {
    return job === task && !task.signal.aborted;
  }

  function remember() {
    if (!scopeKey || !file) return;
    const identity = fileIdentity(file);
    if (displayed) {
      positions.set(scopeKey, {
        identity, anchor: handle?.anchor?.(), top: scroller?.scrollTop ?? 0,
        view: handle?.view, active: handle?.active, rendered: handle?.rendered,
      });
    } else if (positions.get(scopeKey)?.identity !== identity) {
      positions.set(scopeKey, { identity, top: 0 });
    }
  }

  function begin() {
    job?.abort();
    loader?.dispose();
    loader = handle = undefined;
    displayed = false;
    if (scroller) scroller.scrollTop = 0;
    job = new AbortController();
    return job;
  }

  function fail(task, error) {
    if (!known(task)) return;
    note(error?.message || "Could not load this comparison.", "alert");
    notify("error", error);
  }

  async function fetchIndex(task) {
    const data = await request("comparison", { first: scope.first, last: scope.last }, task.signal);
    if (!known(task)) return false;
    index = comparisonIndex(data);
    return true;
  }

  async function fetchRecord(target, task) {
    try {
      return await request("file", { key: index.key, ordinal: target.ordinal }, task.signal);
    } catch (error) {
      if (known(task) && error?.code === "stale") index.key = null;
      throw error;
    }
  }

  async function refreshFile(task) {
    if (!await fetchIndex(task) || !known(task)) return false;
    file = index.files.find((entry) => fileIdentity(entry) === requestedIdentity);
    if (!file) throw new Error("The file is unavailable in the refreshed comparison.");
    notify("loading-file");
    return known(task);
  }

  async function displayFile(task, position) {
    requestedIdentity = fileIdentity(file);
    note("Loading file…");
    notify("loading-file");
    if (!known(task)) return;

    const refreshed = !index.key;
    if (refreshed && (!await refreshFile(task) || !known(task))) return;
    let encoded;
    if (file.kind !== "summary") {
      try {
        encoded = await fetchRecord(file, task);
      } catch (error) {
        if (!known(task)) return;
        if (error?.code !== "stale" || refreshed) throw error;
        if (!await refreshFile(task) || !known(task)) return;
        if (file.kind !== "summary") encoded = await fetchRecord(file, task);
      }
    }
    if (!known(task)) return;
    const selected = file;
    loader = createFileLoader(container, {
      mount: (node, record, options) => mount(node, record, {
        ...options,
        prism: reportPrism,
        formatter: reportMarkdown,
      }),
      read: (ordinal) => ordinal === selected.ordinal ? encoded : undefined,
      inflate,
      images: { ...images, gif: reportGIF },
    });
    const mounted = await loader.loadFile(selected, {
      scroller,
      view: position?.view,
      trackScroll: true,
      rendered: position?.rendered ?? markdownFile(selected),
      onViewMarkup(change) {
        if (!known(task) || !handle) return;
        handle.setRendered(false);
        handle.goTo(change);
        notify("ready");
      },
    });
    encoded = undefined;
    if (!known(task)) return;
    if (!mounted && selected.kind !== "summary") {
      notify("error");
      return;
    }
    displayed = true;
    handle = mounted;
    if (position) {
      if (selected.kind === "image" && position.view) handle?.setView?.(position.view);
      if (!position.anchor || !handle?.restore?.(position.anchor)) {
        if (scroller) scroller.scrollTop = position.top;
      }
      if (position.active >= 0) handle?.activate?.(position.active);
    }
    notify("ready");
  }

  async function loadScope(next, requiredIdentity) {
    if (disposed) return;
    remember();
    const task = begin();
    scope = { first: next.first, last: next.last, inspection: next.inspection === true };
    scopeKey = JSON.stringify([scope.first, scope.last, scope.inspection]);
    index = file = undefined;
    requestedIdentity = requiredIdentity;
    note("Loading comparison…");
    notify("loading-index");
    if (!known(task)) return;
    try {
      if (!await fetchIndex(task) || !known(task)) return;
      if (!index.files.length && requiredIdentity === undefined) {
        note("No changes in this comparison.");
        notify("empty");
        return;
      }
      const saved = positions.get(scopeKey);
      const identity = requiredIdentity ?? saved?.identity;
      file = index.files.find((entry) => fileIdentity(entry) === identity);
      if (!file && requiredIdentity !== undefined) throw new Error("The file is unavailable in the refreshed comparison.");
      file ??= index.files[0];
      await displayFile(task, fileIdentity(file) === saved?.identity ? saved : undefined);
    } catch (error) {
      fail(task, error);
    }
  }

  async function selectFile(ordinal) {
    const target = index?.files[ordinal];
    if (disposed || !target) return;
    remember();
    const task = begin();
    file = target;
    const saved = positions.get(scopeKey);
    try {
      await displayFile(task, saved?.identity === fileIdentity(target) ? saved : undefined);
    } catch (error) {
      fail(task, error);
    }
  }

  return {
    loadScope,
    selectFile,
    toggleRendered() {
      if (!displayed || !file || !markdownFile(file) || !handle?.setRendered) return;
      handle.setRendered(!handle.rendered);
      notify("ready");
    },
    retry() {
      if (file && index?.key) return selectFile(file.ordinal);
      if (scope) return loadScope(scope, requestedIdentity);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      job?.abort();
      loader?.dispose();
      container.replaceChildren();
      positions.clear();
    },
  };
}
