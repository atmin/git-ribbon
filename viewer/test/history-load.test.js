import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHistoryLoader, createHistoryScope, readHistory } from "../../internal/report/history-load.js";
import { decodeIndex, inflateRecord } from "../../internal/report/page.js";
import { reportImages } from "../../internal/report/images.js";
import { mount } from "../viewer.js";
import { createComparisonLoader } from "../ribbon-inspector.js";
import { fakeDom } from "./fake-dom.js";

const packed = JSON.parse(readFileSync(new URL("./packed.json", import.meta.url), "utf8"));
const pictures = JSON.parse(readFileSync(new URL("./images.json", import.meta.url), "utf8"));
const scope = (id) => ({ first: id, last: id });
const query = (id) => ({ key: "history-key", range: scope(id), focus: null });
const index = (key = "1", fixture = packed) => ({ key, index: fixture.Index, empty: false });
const failure = (code) => Object.assign(new Error("Request failed: " + code), { code });

function setup(t, overrides = {}) {
  const env = fakeDom();
  const panel = env.container(600);
  const scroller = Object.assign(env.container(600), { scrollTop: 0, clientTop: 0, clientHeight: 400, scrollBy(_x, y) { this.scrollTop += y; } });
  scroller.append(panel);
  const calls = [];
  const states = [];
  const loader = createHistoryLoader(panel, {
    mount, scroller, onChange: (state) => states.push(state),
    request: (route, args, signal) => new Promise((resolve, reject) => {
      calls.push({ route, args, signal, resolve, reject });
    }),
    ...overrides,
  });
  t.after(() => {
    loader.dispose();
    env.restore();
  });
  return { env, panel, scroller, calls, states, loader };
}

const turn = () => new Promise((resolve) => setImmediate(resolve));

test("a delayed index opens in the latest requested navigator", async (t) => {
  const { loader, calls, panel } = setup(t);
  const ready = loader.loadScope(query("combined"));
  loader.showPanel("files");
  loader.showPanel("commits");
  calls[0].resolve(index());
  await turn();
  calls[1].resolve(packed.Records[0]);
  await ready;
  assert.equal(panel.byClass("ribbon-section").length, 3);
  assert.equal(panel.byClass("ribbon-tree")[0].hidden, true);
  const active = panel.byClass("ribbon-current")[0];
  loader.showPanel("files");
  assert.equal(panel.byClass("ribbon-section")[0], active);
  assert.equal(panel.byClass("ribbon-tree")[0].hidden, false);
  assert.equal(calls.length, 2);
});

test("a comparison shares eviction recovery while neighboring requests settle independently", async () => {
  const calls = [];
  const comparison = createHistoryScope(scope("combined"), (route, args, signal) =>
    new Promise((resolve, reject) => calls.push({ route, args, signal, resolve, reject })));
  const initial = comparison.index();
  calls[0].resolve(index("old"));
  const { files } = await initial;
  const removed = new AbortController();
  const first = comparison.record(files[0], removed.signal);
  const last = comparison.record(files[2]);
  void first.catch(() => {});
  await turn();
  calls[2].reject(failure("stale"));
  calls[1].reject(failure("stale"));
  await turn();
  assert.deepEqual(calls.map(({ route }) => route), ["comparison", "file", "file", "comparison"]);
  const parsed = decodeIndex(packed.Index);
  const changed = { ...parsed, files: [files[2], files[1], files[0]].map((file, ordinal) => ({ ...file, ordinal })) };
  calls[3].resolve({ ...index("new"), index: Buffer.from(JSON.stringify(changed)).toString("base64") });
  await turn();
  const retried = calls.slice(4);
  assert.deepEqual(retried.map(({ args }) => args).sort((a, b) => a.ordinal - b.ordinal),
    [{ key: "new", ordinal: 0 }, { key: "new", ordinal: 2 }]);
  removed.abort();
  assert.equal(retried.find(({ args }) => args.ordinal === 2).signal.aborted, true);
  const other = retried.find(({ args }) => args.ordinal === 0);
  assert.equal(other.signal.aborted, false);
  other.resolve("neighbor");
  assert.deepEqual(await last, { info: changed.files[0], encoded: "neighbor" });
  retried.find(({ args }) => args.ordinal === 2).resolve("late");
  await assert.rejects(first, { name: "AbortError" });
  assert.deepEqual(await comparison.record(files[1]), { info: changed.files[1], encoded: undefined });
  const pending = comparison.record(files[0]);
  await turn();
  comparison.dispose();
  assert.equal(calls.at(-1).signal.aborted, true);
  calls.at(-1).resolve("late");
  await assert.rejects(pending, { name: "AbortError" });
});

test("touch lookups wait for the reader and retry once on a neighbor's refreshed index", async () => {
  for (const staleFirst of [true, false]) {
    const calls = [];
    const comparison = createHistoryScope(scope("inspect"), (route, args, signal) =>
      new Promise((resolve, reject) => calls.push({ route, args, signal, resolve, reject })));
    const outer = { first: "older", last: "newer" };
    const info = decodeIndex(packed.Index);
    const states = [];
    const stopMissing = comparison.watchTouches(info.files[0], outer, (state) => states.push(state));
    assert.equal(calls.length, 0, "a marks lookup cannot initialize a comparison");
    stopMissing();
    const initial = comparison.index();
    const stop = comparison.watchTouches(info.files[0], outer, (state) => states.push(state));
    assert.equal(calls.length, 1, "just the reader's initial comparison");
    calls[0].resolve(index("old"));
    const loaded = await initial;
    await turn();
    const old = calls[1];
    assert.deepEqual(old.args, { key: "old", ordinal: 0, ...outer });
    if (staleFirst) {
      old.reject(failure("stale"));
      await turn();
      assert.equal(calls.length, 2, "stale marks cannot refresh the comparison");
    }
    const neighbor = comparison.record(loaded.files[2]);
    await turn();
    assert.equal(calls[2].route, "file");
    calls[2].reject(failure("stale"));
    await turn();
    assert.equal(calls[3].route, "comparison");
    const files = [info.files[2], info.files[1], info.files[0]].map((file, ordinal) => ({ ...file, ordinal }));
    calls[3].resolve({ ...index("new"), index: Buffer.from(JSON.stringify({ ...info, files })).toString("base64") });
    await turn();
    const retry = calls.find(({ route, args }) => route === "touches" && args.key === "new");
    assert.deepEqual(retry.args, { key: "new", ordinal: 2, ...outer });
    const file = calls.find(({ route, args }) => route === "file" && args.key === "new");
    file.resolve("neighbor");
    await neighbor;
    retry.resolve(["newer"]);
    await turn();
    if (!staleFirst) {
      assert.equal(old.signal.aborted, true);
      old.reject(failure("stale"));
      await turn();
    }
    assert.deepEqual(states.filter(({ phase }) => phase === "ready").map(({ ids }) => ids), [["newer"]]);
    assert.equal(calls.filter(({ route }) => route === "touches").length, 2);
    stop();
    comparison.dispose();
  }
});

test("touch-limit results are never retried by a reader refresh", async () => {
  const calls = [];
  const comparison = createHistoryScope(scope("inspect"), (route, args, signal) =>
    new Promise((resolve, reject) => calls.push({ route, args, signal, resolve, reject })));
  const initial = comparison.index();
  calls[0].resolve(index("old"));
  const { files } = await initial;
  const states = [];
  comparison.watchTouches(files[1], { first: "older", last: "newer" }, (state) => states.push(state));
  calls[1].reject(failure("touch-limit"));
  await turn();
  assert.equal(states.at(-1).code, "touch-limit");
  const neighbor = comparison.record(files[0]);
  await turn();
  calls[2].reject(failure("stale"));
  await turn();
  calls[3].resolve(index("new"));
  await turn();
  assert.deepEqual(calls.map(({ route }) => route), ["comparison", "touches", "file", "comparison", "file"]);
  calls[4].resolve("neighbor");
  await neighbor;
  comparison.dispose();
});

test("reader invalidation cancels marks immediately and a failed refresh reports unavailable", async () => {
  const calls = [];
  const comparison = createHistoryScope(scope("inspect"), (route, args, signal) =>
    new Promise((resolve, reject) => calls.push({ route, args, signal, resolve, reject })));
  const initial = comparison.index();
  calls[0].resolve(index("old"));
  const snapshot = await initial;
  const states = [];
  const outer = { first: "older", last: "newer" };
  const stop = comparison.watchTouches(snapshot.files[1], outer, (state) => states.push(state));
  const touch = calls[1];
  const neighbor = comparison.record(snapshot.files[0]);
  void neighbor.catch(() => {});
  await turn();
  calls[2].reject(failure("stale"));
  await turn();
  assert.equal(touch.signal.aborted, true);
  assert.equal(states.at(-1).phase, "pending");
  touch.resolve(["newer"]);
  stop();
  comparison.watchTouches(snapshot.files[1], outer, (state) => states.push(state), snapshot);
  assert.equal(states.at(-1).phase, "pending");
  calls[3].reject(new Error("offline"));
  await assert.rejects(neighbor);
  await turn();
  assert.equal(states.at(-1).phase, "unavailable");
  assert.equal(states.some(({ phase }) => phase === "ready"), false);
  assert.equal(calls.filter(({ route }) => route === "comparison").length, 2);
  comparison.dispose();
});

test("scope and file changes abort older work and prevent stale failures", async (t) => {
  const { loader, calls, panel, states } = setup(t);
  const a = loader.loadScope(query("A"));
  const b = loader.loadScope(query("B"));
  assert.equal(calls[0].signal.aborted, true);
  calls[1].resolve(index("b"));
  await turn();
  assert.deepEqual(calls[2].args, { key: "b", ordinal: 0 });
  const switchFile = loader.selectFile(2);
  assert.equal(calls[2].signal.aborted, true);
  await turn();
  calls[3].resolve(packed.Records[2]);
  await switchFile;
  calls[2].reject(failure("stale"));
  calls[0].reject(failure("parent"));
  await Promise.all([a, b]);
  assert.match(panel.textContent, /now/);
  assert.equal(states.at(-1).file.ordinal, 2);
  assert.equal(states.at(-1).phase, "ready");
  await loader.selectFile(1);
  assert.equal(calls.length, 4);
  assert.equal(panel.byClass("ribbon-comparison")[0].textContent, "binary content");
});

test("a new scope prefers the current full path across file statuses", async (t) => {
  const { loader, calls, states } = setup(t);
  const added = loader.loadScope(query("added"));
  const parsed = decodeIndex(packed.Index);
  parsed.files[1].status = "A";
  calls[0].resolve({ ...index("added"), index: Buffer.from(JSON.stringify(parsed)).toString("base64") });
  await turn();
  calls[1].resolve(packed.Records[0]);
  await added;
  await loader.selectFile(1);
  assert.equal(states.at(-1).file.ordinal, 1);
  const failed = loader.loadScope(query("failed"));
  calls[2].reject(new Error("offline"));
  await failed;
  const modified = loader.loadScope(query("modified"));
  parsed.files[1].status = "M";
  calls[3].resolve({ ...index("modified"), index: Buffer.from(JSON.stringify(parsed)).toString("base64") });
  await turn();
  if (calls[4]) calls[4].resolve(packed.Records[0]);
  await modified;
  assert.equal(states.at(-1).file.ordinal, 1);
  assert.equal(states.at(-1).file.status, "M");
});

test("disposal aborts a pending inflation and discards its result", async (t) => {
  let pending;
  const { loader, calls, panel, env } = setup(t, {
    inflate: (encoded, signal) => new Promise((resolve) => { pending = { encoded, signal, resolve }; }),
  });
  const load = loader.loadScope(query("A"));
  calls[0].resolve(index());
  await turn();
  calls[1].resolve(packed.Records[0]);
  await turn();
  loader.dispose();
  assert.ok(pending.signal.aborted);
  pending.resolve(await inflateRecord(pending.encoded));
  await load;
  assert.equal(panel.children.length, 0);
  assert.equal(env.live().length, 0);
});

test("empty, damaged and unavailable comparisons stay recoverable", async (t) => {
  const { loader, calls, panel, states } = setup(t);
  const a = loader.loadScope(query("empty"));
  calls[0].resolve({ key: "empty", empty: true, counts: { additions: 0, removals: 0 } });
  await a;
  assert.equal(states.at(-1).phase, "empty");
  assert.match(panel.textContent, /no changes/i);
  const damaged = loader.loadScope(query("damaged"));
  calls[1].resolve(index());
  await turn();
  calls[2].resolve("not a packed record");
  await damaged;
  assert.equal(states.at(-1).phase, "error");
  assert.match(panel.textContent, /damaged/i);
  const retry = loader.retry();
  await turn();
  calls[3].resolve(packed.Records[0]);
  await retry;
  assert.match(panel.textContent, /new 世界/);
  const unavailable = loader.loadScope(query("unavailable"));
  calls[4].reject(failure("parent"));
  await unavailable;
  assert.equal(states.at(-1).code, "parent");
  assert.equal(states.at(-1).canRetry, false);
});

test("eviction refreshes once and rematches the file across changed ordinals", async (t) => {
  const { loader, calls, panel } = setup(t);
  const initial = loader.loadScope(query("A"));
  calls[0].resolve(index("old"));
  await turn();
  calls[1].resolve(packed.Records[0]);
  await initial;
  const load = loader.selectFile(2);
  await turn();
  calls[2].reject(failure("stale"));
  await turn();
  const parsed = decodeIndex(packed.Index);
  const moved = { ...parsed, files: [parsed.files[2], parsed.files[0]].map((file, ordinal) => ({ ...file, ordinal })) };
  calls[3].resolve({ ...index("fresh"), index: Buffer.from(JSON.stringify(moved)).toString("base64") });
  await turn();
  assert.deepEqual(calls[4].args, { key: "fresh", ordinal: 0 });
  calls[4].resolve(packed.Records[2]);
  await load;
  assert.match(panel.textContent, /now/);
  const again = loader.selectFile(0);
  await turn();
  calls[5].reject(failure("stale"));
  await turn();
  calls[6].resolve(index("another"));
  await turn();
  calls[7].reject(failure("stale"));
  await again;
  assert.equal(calls.length, 8);
  assert.match(panel.textContent, /expired/i);
});

test("image records read on demand and a return restores their panel offset", async (t) => {
  let disposed = 0;
  const { loader, panel, scroller, calls } = setup(t, {
    images: {
      inflate: reportImages.inflate,
      mount: async (record) => ({
        changes: 1,
        attach(target) { target.append(record.newName); },
        dispose() { disposed++; },
      }),
    },
  });
  const a = loader.loadScope(query("photos"));
  calls[0].resolve(index("photos", pictures));
  await turn();
  calls[1].resolve(pictures.Records[0]);
  await a;
  assert.equal(panel.byClass("ribbon-comparison")[0].textContent, "pic.png");
  scroller.scrollTop = 73;
  const b = loader.loadScope(query("other"));
  calls[2].resolve({ key: "empty", empty: true });
  await b;
  assert.equal(disposed, 1);
  assert.equal(scroller.scrollTop, 0);
  const back = loader.loadScope(query("photos"));
  calls[3].resolve(index("photos2", pictures));
  await turn();
  calls[4].resolve(pictures.Records[0]);
  await back;
  assert.equal(scroller.scrollTop, 73);
});

test("history requests send the same-origin header for indexes and records", async () => {
  const controller = new AbortController();
  const result = await readHistory("file", { key: "1", ordinal: 0 }, controller.signal, async (path, init) => {
    assert.equal(path, "file?key=1&ordinal=0");
    assert.equal(init.headers["X-Git-Ribbon-History"], "1");
    assert.equal(init.mode, "same-origin");
    assert.equal(init.redirect, "error");
    assert.equal(init.signal, controller.signal);
    return new Response("record");
  });
  assert.equal(result, "record");
});

test("returning to a text comparison restores its anchor and selected file after a record retry", async (t) => {
  const anchors = [];
  const position = { side: "new", line: 700, offset: 13 };
  const { loader, calls, states } = setup(t, {
    mount: (node, record, options) => {
      assert.ok(options.prism);
      assert.equal(typeof options.formatter, "function");
      node.append(record.newName);
      return {
        changes: 1,
        anchor: () => position,
        folds: [], setView() {}, goTo() {},
        restore(anchor) { anchors.push(anchor); return true; },
        dispose() {},
      };
    },
  });
  const a = loader.loadScope(query("combined"));
  calls[0].resolve(index("one"));
  await turn();
  const select = loader.selectFile(2);
  await turn();
  calls[2].resolve(packed.Records[2]);
  await select;
  calls[1].resolve(packed.Records[0]);
  await a;
  assert.equal(states.at(-1).file.ordinal, 2);
  const inspected = loader.loadScope(query("one commit"));
  calls[3].resolve({ key: "two", empty: true });
  await inspected;
  const back = loader.loadScope(query("combined"));
  calls[4].resolve(index("three"));
  await turn();
  assert.deepEqual(calls[5].args, { key: "three", ordinal: 2 });
  calls[5].resolve("damaged");
  await back;
  assert.equal(states.at(-1).phase, "error");
  assert.deepEqual(anchors, []);
  const retry = loader.retry();
  await turn();
  assert.deepEqual(calls[6].args, { key: "three", ordinal: 2 });
  calls[6].resolve(packed.Records[2]);
  await retry;
  assert.deepEqual(anchors, [position]);
});

test("retry refreshes a stale index and keeps the requested file if it reappears", async (t) => {
  const { loader, calls, panel, states } = setup(t);
  const a = loader.loadScope(query("combined"));
  calls[0].resolve(index("one"));
  await turn();
  calls[1].resolve(packed.Records[0]);
  await a;

  const select = loader.selectFile(2);
  await turn();
  calls[2].reject(failure("stale"));
  await turn();
  calls[3].reject(failure("failed"));
  await select;
  const retry = loader.retry();
  await turn();
  assert.equal(calls[4].route, "comparison");
  const parsed = decodeIndex(packed.Index);
  calls[4].resolve({
    ...index("without"),
    index: Buffer.from(JSON.stringify({ ...parsed, files: [parsed.files[0]] })).toString("base64"),
  });
  await retry;
  assert.equal(states.at(-1).phase, "error");
  assert.match(panel.textContent, /unavailable/i);
  assert.equal(calls.length, 5);
  const back = loader.retry();
  await turn();
  calls[5].resolve(index("restored"));
  await turn();
  assert.deepEqual(calls[6].args, { key: "restored", ordinal: 2 });
  calls[6].resolve(packed.Records[2]);
  await back;
  assert.match(panel.textContent, /now/);
});

test("repeated returns keep the old-pane reading position inside a long deletion", async (t) => {
  const env = fakeDom();
  const panel = env.container(1000);
  const scroller = Object.assign(env.container(1000), {
    clientHeight: 400, clientTop: 0, scrollTop: 0,
    scrollBy(_x, y) { this.scrollTop += y; this.fire("scroll"); },
  });
  scroller.append(panel);
  const shift = (node) => Number(node.style.transform?.match(/translateY\((.*)px\)/)?.[1] ?? 0);
  const rect = (top, width, height, left = 0) => ({ top, bottom: top + height, left, right: left + width, width, height });
  env.doc.rectOf = (node) => {
    if (node === scroller) return rect(0, 1000, 400);
    const top = -scroller.scrollTop;
    if (node.hasClass("gr-side")) return rect(top + shift(node), 480, (node.children.length - 1) * 20);
    if (node.hasClass("gr-body")) return rect(top, 1000, parseFloat(node.style.height) || 4000);
    if (node.hasClass("gr-gap")) return rect(top, 40, 4000, 480);
    if (node.tag === "svg") return env.doc.rectOf(node.parent);
    if (node.hasClass("gr-line") || node.hasClass("gr-end")) {
      return rect(top + shift(node.parent) + Number(node.getAttribute("data-index")) * 20, 480, 20);
    }
    return rect(0, 0, 0);
  };
  const names = { oldName: "lines.txt", newName: "lines.txt" };
  const record = { ...names, original: "x\n".repeat(200), edits: [[50, 100, ""]] };
  const files = [{ ...names, ordinal: 0, kind: "full", changes: 1, status: "M" }];
  const encoded = Buffer.from(JSON.stringify({ scope: { title: "Test" }, files })).toString("base64");
  let viewer;
  const loader = createHistoryLoader(panel, {
    scroller,
    mount(area, data, options) {
      area.clientWidth = 1000;
      return (viewer = mount(area, data, options));
    },
    inflate: async () => record,
    request: async (route, params) => route === "file" ? "mock" : { key: "1", index: encoded, empty: params.first === "empty" },
  });
  t.after(() => { loader.dispose(); env.restore(); });
  await loader.loadScope(query("combined"));
  env.flush();
  scroller.scrollBy(0, 1800 - scroller.scrollTop);
  env.flush();
  const anchor = viewer.anchor();
  assert.equal(anchor.side, "old");
  for (let i = 0; i < 2; i++) {
    await loader.loadScope(query("empty"));
    await loader.loadScope(query("combined"));
    env.flush();
    assert.equal(scroller.scrollTop, 1800);
    assert.deepEqual(viewer.anchor(), anchor);
  }
});

test("the Git adapter uses the inspected endpoint and keeps positions with the data key and outer range", async (t) => {
  const { loader, calls, scroller } = setup(t);
  const a = { key: "one", range: { first: "a", last: "d" }, focus: "c" };
  const b = { ...a, range: { first: "b", last: "d" } };
  async function load(query, key) {
    const start = calls.length;
    const pending = loader.loadScope(query);
    assert.deepEqual(calls[start].args, { first: "c", last: "c" });
    calls[start].resolve(index(key));
    await turn();
    assert.deepEqual(calls[start + 1].args, { key, ordinal: 0 });
    calls[start + 1].resolve(packed.Records[0]);
    await pending;
  }
  await load(a, "first");
  scroller.scrollTop = 73;
  await load(b, "second");
  assert.equal(scroller.scrollTop, 0);
  scroller.scrollTop = 19;
  await load(a, "third");
  assert.equal(scroller.scrollTop, 73);
  await load({ ...a, key: "two" }, "fourth");
  assert.equal(scroller.scrollTop, 0);
  await load(a, "fifth");
  assert.equal(scroller.scrollTop, 0);
});

test("a synchronous adapter failure produces an error state and can be retried", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const panel = env.container();
  const phases = [];
  let found = false;
  const loader = createComparisonLoader(panel, {
    onChange: state => phases.push([state.phase, state.canRetry]),
    openScope() {
      if (!found) { found = true; throw Object.assign(Error("Source unavailable"), { code: "parent" }); }
      return { index: async () => ({ files: [] }), dispose() {} };
    },
  });
  t.after(loader.dispose);
  await loader.loadScope(query("test"));
  assert.deepEqual(phases, [["loading-index", false], ["error", true]]);
  assert.match(panel.textContent, /Source unavailable/);
  await loader.retry();
  assert.deepEqual(phases.at(-1), ["empty", false]);
});

test("disposal from a synchronous reader notification releases the returned reader", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const panel = env.container();
  const file = { id: "doc", path: "guide" };
  let released = 0;
  let closed = 0;
  const loader = createComparisonLoader(panel, {
    itemID: file => file.id, itemPath: file => file.path,
    onChange(state) { if (state.phase === "ready") loader.dispose(); },
    openScope: () => ({ index: async () => ({ files: [file] }), dispose() { closed++; } }),
    openReader(_, __, options) {
      options.onFileChange(file, "ready");
      return { ready: Promise.resolve(), position: () => ({ id: file.id }), dispose() { released++; } };
    },
  });
  await loader.loadScope(query("test"));
  assert.equal(released, 1);
  assert.equal(closed, 1);
  assert.equal(panel.children.length, 0);
});

test("the shared loader carries an item by ID when a different item reuses its path", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const panel = env.container();
  const old = [{ id: "doc", path: "guide.md" }];
  const moved = [{ id: "replacement", path: "guide.md" }, { id: "doc", path: "manual.md" }];
  const handles = [];
  const loader = createComparisonLoader(panel, {
    itemID: file => file.id,
    openScope(query) { return { index: async () => ({ files: query.focus ? moved : old }), dispose() {} }; },
    openReader(_, index, options) {
      const current = options.initialPosition?.id ?? index.files[0].id;
      handles.push(current);
      return { ready: Promise.resolve(), position: () => ({ id: current }), dispose() {} };
    },
  });
  t.after(loader.dispose);
  const combined = { key: "library", range: { first: "a", last: "b" }, focus: null };
  await loader.loadScope(combined);
  await loader.loadScope({ ...combined, focus: "b" });
  assert.deepEqual(handles, ["doc", "doc"]);
});
