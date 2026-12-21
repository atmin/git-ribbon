import { test } from "node:test";
import assert from "node:assert/strict";
import { mountInspector } from "../ribbon-inspector.js";
import { fakeDom } from "./fake-dom.js";

const entries = [
  { id: "a,1", day: "2026-03-01", label: "A", subject: "<Created>" },
  { id: "b:2", day: "2026-03-02", label: "B", subject: "Held version" },
  { id: "c", day: "2026-03-01", label: "C", subject: "Moved on branch two" },
];
const range = { first: entries[0].id, last: entries[2].id };
const model = { key: "library:one", entries, range, focus: null };
const terms = { entry: "version", entries: "versions", item: "document", items: "documents" };
const find = (root, part) => {
  if (root.getAttribute?.("data-part") === part) return root;
  for (const child of root.children ?? []) {
    const match = find(child, part);
    if (match) return match;
  }
};
const raw = label => ({ oldName: "old version", newName: "new version", oldText: "Earlier words\n", newText: label + "\n" });

function comparison(query) {
  return {
    items: [
      { id: "guide", path: query.focus ? "manual/guide.md" : "notes/guide.md", note: query.key },
      { id: "new-guide", path: "notes/guide.md", status: "Added" },
      { id: "held", path: "notes/held.md", reason: "Parent <purged>" },
    ],
    read(id) { return raw(query.focus === "c" ? "Compared C against A" : query.focus === "b:2" ? "Branch B" : "Combined " + id); },
  };
}

function open(t, initial = model, options = {}, env = fakeDom()) {
  t.after(env.restore);
  const root = env.container(1100);
  const calls = [];
  const selected = [];
  const active = [];
  const handle = mountInspector(root, initial, {
    terms, compare(query, signal) { calls.push([query, signal]); return comparison(query); },
    onSelection: query => selected.push(query), onItem: id => active.push(id),
    ...options,
  });
  t.after(handle.dispose);
  const get = part => find(root, part);
  Object.assign(get("diff-scroll"), { clientTop: 0, clientHeight: 450, scrollTop: 0, scrollHeight: 1500,
    scrollBy(_, value) { this.scrollTop += value; } });
  return { handle, calls, selected, active, root, get, env };
}

async function until(predicate) {
  for (let i = 0; i < 80; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.ok(predicate(), "inspector state did not settle");
}

test("external inspection preserves the outer range and a document position across a move", async (t) => {
  const highlights = [];
  const { handle, calls, selected, active, get, root } = open(t, model, {
    highlights(query, id, signal) {
      highlights.push([query, id, signal]);
      return ["a,1", "c", "outside"];
    },
    details(query) { return "<Selection> " + query.key; },
  });
  await handle.ready;
  await until(() => highlights.length);
  assert.equal(get("touch-count").textContent, "2 of 3 versions");
  assert.equal(root.byClass("gr-timeline-mark").filter(node => node.getAttribute("data-touched") !== null).length, 2);
  assert.match(get("show-files").getAttribute("aria-label"), /^Documents/);
  assert.deepEqual(active, ["guide"]);

  get("show-commits").click();
  await until(() => get("details-text").textContent.includes("<Selection>"));
  assert.equal(get("details-text").byTag("selection").length, 0);
  assert.equal(get("details-copy"), undefined);
  get("show-files").click();
  get("previous-commit").click();
  await handle.ready;
  assert.equal(calls.at(-1)[0].focus, "c");
  assert.match(root.textContent, /Compared C against A/);
  assert.deepEqual(calls.at(-1)[0].range, range);
  assert.equal(handle.position().comparison.id, "guide");
  get("previous-commit").click();
  await handle.ready;
  assert.equal(calls.at(-1)[0].focus, "b:2");
  get("all-commits").click();
  await handle.ready;
  assert.equal(calls.at(-1)[0].focus, null);
  assert.deepEqual(selected.map(query => query.focus), ["c", "b:2", null]);
  assert.equal(handle.position().comparison.id, "guide");

  get("toggle-timeline").click();
  get("show-commits").click();
  assert.equal(calls.length, 4);
  const saved = JSON.parse(JSON.stringify(handle.position()));
  const restored = open(t, model, { initialPosition: saved });
  await restored.handle.ready;
  assert.equal(restored.get("timeline").hidden, true);
  assert.equal(restored.get("show-commits").getAttribute("aria-selected"), "true");
  assert.equal(restored.handle.position().comparison.id, "guide");

  handle.update({ ...model, key: "library:baseline" });
  await handle.ready;
  assert.equal(calls.at(-1)[0].key, "library:baseline");
  assert.equal(selected.length, 3);
  assert.throws(() => handle.update({ ...model, range: { first: "c", last: "a,1" } }), /range/);
  assert.equal(handle.position().key, "library:baseline");
});

test("vetoes leave the range and reads untouched, and empty histories do not compare", async (t) => {
  const allowed = [];
  const controls = open(t, { ...model, entries: [], range: null }, {
    allowSelection(query) { allowed.push(query); return query.focus !== "c"; },
  });
  const { handle, calls, selected, active, get } = controls;
  await handle.ready;
  assert.deepEqual(calls, []);
  assert.deepEqual(active, [null]);
  handle.update(model);
  await handle.ready;
  get("previous-commit").click();
  assert.equal(calls.length, 1);
  assert.equal(selected.length, 0);
  assert.equal(allowed.length, 1);
  assert.equal(allowed[0].focus, "c");
  get("next-commit").click();
  await handle.ready;
  assert.equal(selected.length, 1);
  const withMetadata = { ...model, entries: entries.map(entry => ({ ...entry, committer: "Author" })), focus: "a,1" };
  handle.update(withMetadata);
  await handle.ready;
  assert.equal(calls.length, 2);
  handle.update({ ...model, range: null });
  await handle.ready;
  assert.equal(active.at(-1), null);
  assert.equal(calls.length, 2);
});

test("earlier pages coalesce, merge into the latest selection and abort on a new key", async (t) => {
  const pages = [];
  const oldest = { ...model, range: { first: "a,1", last: "a,1" }, canLoadEarlier: true, hasEarlier: true };
  const { handle, selected, get } = open(t, oldest, { onEarlier(query, signal) {
    const task = Promise.withResolvers();
    pages.push({ query, signal, ...task });
    return task.promise;
  } });
  await handle.ready;
  const previous = get("previous-commit");
  previous.click();
  previous.click();
  assert.equal(pages.length, 1);
  assert.deepEqual(pages[0].query, { key: "library:one", before: "a,1" });
  get("next-commit").click();
  pages[0].resolve({ entries: [{ id: "earlier", label: "Earlier", day: "2026-02-01", subject: "Older" }], hasEarlier: true, canLoadEarlier: true });
  await until(() => get("timeline").byClass("gr-timeline-mark").length === 4);
  assert.equal(selected.length, 1);
  assert.equal(handle.position().range.first, "b:2");

  const pager = get("timeline").byClass("gr-timeline-pager")[0].byTag("button")[0];
  pager.click();
  assert.equal(pages[1].query.before, "earlier");
  handle.update({ ...oldest, key: "library:two" });
  assert.equal(pages[1].signal.aborted, true);
  pages[1].resolve({ entries: [], hasEarlier: true, canLoadEarlier: true });
  await handle.ready;
  pager.click();
  pages[2].resolve({ entries: [], hasEarlier: true, canLoadEarlier: true });
  await until(() => !get("retry-history").hidden);
  get("retry-history").click();
  assert.equal(pages.length, 4);
  handle.dispose();
  assert.equal(pages[3].signal.aborted, true);
  pages[3].resolve({ entries: [], hasEarlier: false, canLoadEarlier: false });
});

test("late comparisons, details and mark lookups cannot update a new baseline or disposed mount", async (t) => {
  const pending = Promise.withResolvers();
  const detail = Promise.withResolvers();
  const marks = Promise.withResolvers();
  let detailSignal, markSignal, compareSignal;
  const { handle, active, root, get } = open(t, model, {
    compare(query, signal) {
      if (query.key === "obsolete") { compareSignal = signal; return pending.promise; }
      if (query.key === "failure") throw Error("Source unavailable");
      if (query.key === "empty") return { items: [], read: () => assert.fail("empty body"), notice: "No document changes" };
      return comparison(query);
    },
    details(_, signal) { detailSignal ??= signal; return detail.promise; },
    highlights(_, __, signal) { markSignal = signal; return marks.promise; },
  });
  await handle.ready;
  get("show-commits").click();
  await until(() => markSignal);
  handle.update({ ...model, key: "obsolete" });
  assert.equal(detailSignal.aborted, true);
  assert.equal(markSignal.aborted, true);
  assert.equal(active.at(-1), null);
  const stale = handle.ready;
  handle.update({ ...model, key: "failure" });
  await handle.ready;
  await stale;
  assert.equal(compareSignal.aborted, true);
  assert.match(root.textContent, /Source unavailable/);
  assert.equal(get("retry-file").hidden, false);
  handle.update({ ...model, key: "empty" });
  await handle.ready;
  assert.match(root.textContent, /No document changes/);
  pending.resolve(comparison(model));
  detail.reject(Error("late details"));
  marks.resolve(["c"]);
  await new Promise(setImmediate);
  assert.equal(active.at(-1), null);
  assert.equal(root.byClass("gr-timeline-mark").filter(node => node.getAttribute("data-touched") !== null).length, 0);
  handle.dispose();
  handle.dispose();
  assert.equal(root.children.length, 0);
});

test("public mounts with different nouns have independent marks and optional features", async (t) => {
  const env = fakeDom();
  const a = open(t, model, {}, env);
  const b = open(t, model, { terms: undefined }, env);
  await Promise.all([a.handle.ready, b.handle.ready]);
  assert.match(a.get("show-commits").getAttribute("aria-label"), /^Versions/);
  assert.match(b.get("show-commits").getAttribute("aria-label"), /^Commits/);
  assert.equal(a.get("scope-details-toggle"), undefined);
  assert.equal(a.get("touch-caption").hidden, true);
  a.get("previous-commit").click();
  await a.handle.ready;
  assert.equal(a.handle.position().focus, "c");
  assert.equal(b.handle.position().focus, null);
  assert.equal(b.calls.length, 1);
});

test("ready waits for a retry of the current comparison", async (t) => {
  const delayed = Promise.withResolvers();
  let attempts = 0;
  const { handle, get, active } = open(t, model, {
    compare() {
      if (++attempts === 1) throw Error("Source unavailable");
      return delayed.promise;
    },
  });
  await handle.ready;
  get("retry-file").click();
  assert.equal(await Promise.race([
    handle.ready.then(() => "ready"),
    new Promise(resolve => setImmediate(() => resolve("pending"))),
  ]), "pending");
  delayed.resolve(comparison(model));
  await handle.ready;
  assert.equal(attempts, 2);
  assert.deepEqual(active, [null, "guide"]);
});

test("a host prepend cancels the pending Previous action without blocking later steps", async (t) => {
  const delayed = Promise.withResolvers();
  let signal;
  const oldest = { ...model, range: { first: "a,1", last: "a,1" }, canLoadEarlier: true };
  const earlier = { id: "older", label: "Older", day: "2026-02-01", subject: "Earlier document" };
  const { handle, selected, get } = open(t, oldest, { onEarlier(_, current) {
    signal = current;
    return delayed.promise;
  } });
  await handle.ready;
  get("previous-commit").click();
  assert.ok(signal);
  handle.update({ ...oldest, entries: [earlier, ...entries] });
  assert.equal(signal.aborted, true);
  get("previous-commit").click();
  await handle.ready;
  assert.equal(selected.at(-1)?.range.first, "older");
  delayed.resolve({ entries: [], hasEarlier: false, canLoadEarlier: false });
});

test("vetoing a Previous step still displays the page it fetched", async (t) => {
  const oldest = { ...model, range: { first: "a,1", last: "a,1" }, canLoadEarlier: true };
  const { handle, selected, get } = open(t, oldest, {
    onEarlier: () => ({ entries: [{ id: "older", day: "2026-02-01", label: "Older", subject: "Earlier document" }] }),
    allowSelection: () => false,
  });
  await handle.ready;
  get("previous-commit").click();
  await until(() => get("previous-commit").getAttribute("aria-disabled") === null);
  assert.equal(get("timeline").byClass("gr-timeline-mark").length, 4);
  assert.deepEqual(selected, []);
  assert.equal(handle.position().range.first, "a,1");
});

test("ready belongs to a baseline selected synchronously from onItem", async (t) => {
  const delayed = Promise.withResolvers();
  let handle;
  const opened = open(t, model, {
    onItem(id) {
      if (id === null && handle?.position()?.key === "intermediate") {
        handle.update({ ...model, key: "final" });
      }
    },
    compare(query) { return query.key === "final" ? delayed.promise : comparison(query); },
  });
  handle = opened.handle;
  await handle.ready;
  const intermediate = handle.update({ ...model, key: "intermediate" });
  assert.equal(handle.position().key, "final");
  assert.equal(await Promise.race([
    handle.ready.then(() => "settled"),
    new Promise(resolve => setImmediate(() => resolve("pending"))),
  ]), "pending");
  delayed.resolve(comparison(model));
  await intermediate;
  await handle.ready;
  assert.equal(handle.position().comparison.id, "guide");
});

test("the highlight callback skips single versions and marks each matching version on one day", async (t) => {
  const calls = [];
  const { handle, get } = open(t, { ...model, range: { first: "c", last: "c" } }, {
    highlights(query) { calls.push(query); return ["a,1", "c", "outside"]; },
  });
  await handle.ready;
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(calls, []);
  assert.equal(get("touch-caption").hidden, true);
  await handle.update({ ...model, focus: "b:2" });
  await until(() => get("touch-count").textContent === "2 of 3 versions");
  assert.equal(calls[0].focus, "b:2");
  assert.equal(get("timeline").byClass("gr-timeline-mark").filter(node => node.getAttribute("data-touched") !== null).length, 2);
});

test("reopening the timeline clears its marks while a refresh is pending", async (t) => {
  const delayed = Promise.withResolvers();
  let requests = 0;
  const { handle, root, get } = open(t, model, {
    highlights() { return ++requests === 1 ? ["c"] : delayed.promise; },
  });
  const marked = () => root.byClass("gr-timeline-mark").filter(node => node.getAttribute("data-touched") !== null);
  await handle.ready;
  await until(() => marked().length === 1);
  get("toggle-timeline").click();
  get("toggle-timeline").click();
  assert.equal(requests, 2);
  assert.equal(marked().length, 0);
  assert.match(get("touch-count").textContent, /Checking document changes/);
  delayed.resolve([]);
  await until(() => get("touch-count").textContent === "0 of 3 versions");
});

test("a delayed neighbor completes the net counts without changing the active item", async (t) => {
  const late = Promise.withResolvers();
  const ids = [];
  const { handle, get, active, env } = open(t, model, {
    compare: () => ({
      items: comparison(model).items.slice(0, 2),
      read(id) {
        ids.push(id);
        return id === "guide" ? raw("one") : late.promise;
      },
    }),
  });
  await handle.ready;
  env.flush();
  assert.deepEqual(ids, ["guide", "new-guide"]);
  assert.equal(get("net-counts").textContent, "");
  late.resolve(raw("two\nthree"));
  await until(() => get("net-counts").textContent === "+3−2");
  assert.deepEqual(active, ["guide"]);
  assert.equal(handle.position().comparison.id, "guide");
});

test("host actions survive updates and details follow the inspected row with the outer range", async (t) => {
  const env = fakeDom();
  const actions = env.doc.createElement("button");
  const calls = [];
  const changed = entries.map(e => ({ ...e, message: "Reason <img> " + e.label }));
  const { root, handle, get } = open(t, { ...model, entries: changed }, {
    actions, details(query) { calls.push(query); return "Parents <id> " + query.focus; },
  }, env);
  await handle.ready;
  const header = root.byClass("history-header")[0];
  assert.ok(header.contains(actions));
  assert.deepEqual(calls, []);
  get("show-commits").click();
  const rows = root.byClass("gr-commit-row");
  assert.match(rows[1].textContent, /Reason <img> B/);
  assert.equal(rows[1].byTag("img").length, 0);
  rows[0].fire("keydown", { key: "ArrowDown" });
  await handle.ready;
  await until(() => get("details-text").textContent.includes("Parents <id> b:2"));
  assert.deepEqual(calls.at(-1), { key: model.key, range, focus: "b:2" });
  assert.equal(get("scope-details").parent, rows[1].parent);
  assert.match(get("details-text").textContent, /^Reason <img> B/);
  assert.equal(rows[1].contains(get("scope-details")), false);
  assert.equal(rows[1].focused, 1);
  assert.equal(get("details-text").byTag("id").length, 0);
  get("all-commits").click();
  await handle.ready;
  assert.equal(handle.position().focus, null);
  await handle.update({ ...model, key: "new" });
  assert.ok(header.contains(actions));
  assert.throws(() => handle.update({ ...model, entries: [{ ...entries[0], message: 9 }] }), /message/);
  handle.dispose();
  assert.equal(actions.parent, null);
});

test("a saved open version list reads only the selected details once", async (t) => {
  const calls = [];
  const { handle } = open(t, model, {
    initialPosition: { key: model.key, panel: "commits" },
    details(query) { calls.push(query); return "Details"; },
  });
  await handle.ready;
  assert.equal(calls.length, 1);
});
