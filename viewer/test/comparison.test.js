import { test } from "node:test";
import assert from "node:assert/strict";
import { mountComparison } from "../ribbon-comparison.js";
import { fakeDom } from "./fake-dom.js";

const raw = { oldName: "<old version>", newName: "new version", oldText: "old\n", newText: "new\n" };
const items = [
  { id: "page,one", path: "docs/guide.md", previousPath: "archive/old.md", status: "<Moved>", note: "Held" },
  { id: "page:two", path: "docs/guide.md", reason: "Parent <purged>" },
  { id: "equal", path: "notes/equal.txt" },
  { id: "bad", path: "notes/bad.txt", counts: { additions: 2, removals: 1 } },
];

test("standalone comparison uses opaque IDs, literal labels, source totals and a read-only reader", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const root = env.container(390);
  const reads = [];
  const active = [];
  const source = { items, counts: { additions: 3, removals: 2 }, notice: "<Draft comparison>", read(id, signal) {
    reads.push(id);
    assert.ok(signal instanceof AbortSignal);
    if (id === "equal") return { ...raw, newText: raw.oldText };
    return raw;
  } };
  const comparison = mountComparison(root, source, {
    terms: { item: "document", items: "documents" },
    onItem: id => active.push(id),
  });
  t.after(comparison.dispose);
  const get = name => root.byClass("ribbon-" + name)[0];
  await comparison.ready;
  assert.equal(get("files").getAttribute("aria-expanded"), "false");
  assert.equal(get("picker").getAttribute("aria-label"), "Choose a changed document");
  assert.equal(root.byClass("gr-theme").length, 1);
  assert.match(root.textContent, /<Draft comparison>/);
  assert.match(root.textContent, /\+3.*−2/);
  assert.match(root.textContent, /<Moved>Held/);
  assert.equal(root.byTag("script").length, 0);
  assert.equal(root.byTag("img").length, 0);
  assert.ok(!get("comments") && !get("copy") && !get("editor"));
  assert.deepEqual(reads, ["page,one"]);
  await comparison.select("page:two");
  assert.match(root.textContent, /Parent <purged>/);
  assert.deepEqual(reads, ["page,one"]);
  assert.ok(!get("retry-file"));
  await comparison.select("missing");
  assert.deepEqual(active, ["page,one", null, "page:two"]);
  await comparison.select("equal");
  assert.match(root.textContent, /No differences/);
  assert.deepEqual(active, ["page,one", null, "page:two", null, "equal"]);
  const saved = JSON.parse(JSON.stringify(comparison.position()));
  comparison.dispose();
  comparison.dispose();
  assert.equal(active.at(-1), null);
  const restored = mountComparison(root, { ...source, items: items.slice().reverse() }, { initialPosition: saved, filesOpen: false });
  t.after(restored.dispose);
  await restored.ready;
  assert.equal(restored.position().id, "equal");
});

test("empty sources show their notice and emit a single cleared target", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const root = env.container();
  const events = [];
  const comparison = mountComparison(root, {
    items: [], notice: "No documents for this filter", read: () => assert.fail("empty source read"),
  }, { onItem: id => events.push(id) });
  await comparison.ready;
  assert.match(root.textContent, /No documents for this filter/);
  assert.equal(comparison.position(), null);
  await comparison.select("unknown");
  await comparison.retry();
  comparison.dispose();
  comparison.dispose();
  assert.deepEqual(events, [null]);
  assert.equal(root.children.length, 0);
});

test("invalid sources fail before any body is requested", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const root = env.container();
  const read = () => assert.fail("invalid source read");
  for (const source of [
    { items: null, read },
    { items: [], aggregate: 0, read },
    { items: Array(1), read },
    { items: [items[0], items[0]], read },
    { items: [{ path: "no ID" }], read },
    { items: [{ id: "x", path: null }], read },
    { items: [{ id: "x", path: "x", counts: { additions: 1 } }], read },
    { items: [{ id: "x", path: "x", reason: 7 }], read },
    { items: [], counts: { additions: -1, removals: 0 }, read },
  ]) assert.throws(() => mountComparison(root, source), TypeError);
  assert.equal(root.children.length, 0);
});

test("invalid and failed reads offer retry, clear the target, and restore it only after success", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const root = env.container(390);
  const active = [];
  let attempt = 0;
  const comparison = mountComparison(root, {
    items, read(id) {
      if (id !== "bad") return raw;
      if (++attempt === 1) return { ...raw, original: "one\n", edits: [[0, 1, "two\n"]] };
      if (attempt === 2) throw Error("offline");
      if (attempt === 3) return { reason: "<mixed>", newText: "partial" };
      return { oldName: "ticket old", newName: "ticket new", original: "one\n", edits: [[0, 1, "two\n"]] };
    },
  }, { onItem: id => active.push(id) });
  t.after(comparison.dispose);
  const retry = () => root.byClass("ribbon-retry-file")[0];
  await comparison.ready;
  await comparison.select("bad");
  assert.ok(retry());
  assert.deepEqual(active, ["page,one", null]);
  await comparison.retry();
  assert.ok(retry());
  await comparison.retry();
  assert.ok(retry());
  assert.deepEqual(active, ["page,one", null]);
  await comparison.retry();
  assert.equal(retry(), undefined);
  assert.deepEqual(active, ["page,one", null, "bad"]);
});

test("two bounded mounts release their own requests and ignore a disposed body reply", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const a = env.container(1100);
  const b = env.container(390);
  const late = Promise.withResolvers();
  let signal;
  const events = [];
  const left = mountComparison(a, { items: [items[0]], read(_, current) {
    signal = current;
    return late.promise;
  } }, { onItem: id => events.push(id) });
  const right = mountComparison(b, { items: [items[1]], read: () => assert.fail("summary read") });
  t.after(right.dispose);
  await right.ready;
  assert.equal(a.byClass("ribbon-files")[0].getAttribute("aria-expanded"), "true");
  assert.equal(b.byClass("ribbon-files")[0].getAttribute("aria-expanded"), "false");
  const pending = left.ready;
  const scroll = a.byClass("ribbon-comparison-scroll")[0];
  left.dispose();
  assert.equal(signal.aborted, true);
  await pending;
  late.reject(Error("late"));
  await new Promise(setImmediate);
  assert.deepEqual(events, [null]);
  assert.equal(a.children.length, 0);
  assert.equal(scroll.listenerCount(), 0);
  assert.equal(right.position().id, "page:two");
});

test("replacing a pending body keeps a late success from restoring its target", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const root = env.container(390);
  const slow = Promise.withResolvers();
  let signal;
  const events = [];
  const comparison = mountComparison(root, {
    items, read(id, current) {
      if (id !== "bad") return raw;
      signal = current;
      return slow.promise;
    },
  }, { onItem: id => events.push(id) });
  t.after(comparison.dispose);
  assert.equal(await comparison.ready, undefined);
  const pending = comparison.select("bad");
  assert.deepEqual(events, ["page,one", null]);
  await comparison.select("page:two");
  assert.equal(signal.aborted, true);
  await pending;
  slow.resolve(raw);
  await new Promise(setImmediate);
  assert.deepEqual(events, ["page,one", null, "page:two"]);
  assert.match(root.textContent, /Parent <purged>/);
  assert.equal(comparison.position().id, "page:two");
});

test("ready settles when the active target changes even if the old item is still nearby", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const root = env.container(1100);
  const slow = Promise.withResolvers();
  const comparison = mountComparison(root, { items: items.slice(0, 2), read: () => slow.promise }, { filesOpen: true });
  t.after(comparison.dispose);
  const pending = comparison.ready;
  await comparison.select("page:two");
  assert.equal(await Promise.race([
    pending.then(() => "settled"),
    new Promise(resolve => setImmediate(() => resolve("pending"))),
  ]), "settled");
  assert.equal(comparison.position().id, "page:two");
});

test("malformed bodies and errors produce a plain retryable message", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const responses = [
    () => ({ oldName: "before", newName: "after", original: "one\n", edits: Array(1) }),
    () => Object.assign([], { reason: "Wrong record shape" }),
    () => { throw { gzipUnavailable: true, message: "Internal-only diagnostic" }; },
  ];
  for (const read of responses) {
    const root = env.container(390);
    const events = [];
    const reader = mountComparison(root, { items: [items[0]], read }, { onItem: id => events.push(id) });
    await reader.ready;
    assert.ok(root.byClass("ribbon-retry-file").length);
    assert.deepEqual(events, [null]);
    assert.match(root.textContent, /comparison for this file is missing or damaged/);
    assert.doesNotMatch(root.textContent, /Wrong record shape|Internal-only diagnostic/);
    reader.dispose();
  }
});

test("cancelling a queued jump keeps ready pending for the selected body", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const root = env.container(390);
  const body = Promise.withResolvers();
  const comparison = mountComparison(root, { items: items.slice(0, 2), read: () => body.promise });
  t.after(comparison.dispose);
  const scroll = root.byClass("ribbon-comparison-scroll")[0];
  scroll.scrollTop = 0;
  root.byClass("ribbon-next")[0].click();
  const obsolete = comparison.ready;
  scroll.scrollTop = 20;
  scroll.fire("scroll");
  await obsolete;
  assert.equal(await Promise.race([
    comparison.ready.then(() => "settled"),
    new Promise(resolve => setImmediate(() => resolve("pending"))),
  ]), "pending");
  body.resolve(raw);
  await comparison.ready;
  assert.equal(comparison.position().id, "page,one");
});

test("a saved text offset restores when no line anchor was available", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const root = env.container(390);
  const source = { items: [items[0]], read: () => raw };
  const initial = mountComparison(root, source);
  await initial.ready;
  root.byClass("ribbon-comparison-scroll")[0].scrollTop = 85;
  const position = JSON.parse(JSON.stringify(initial.position()));
  assert.equal(position.offset, 85);
  assert.equal(position.anchor, undefined);
  initial.dispose();
  const restored = mountComparison(root, source, { initialPosition: position });
  t.after(restored.dispose);
  const scroller = root.byClass("ribbon-comparison-scroll")[0];
  scroller.scrollTop = 0;
  await restored.ready;
  assert.equal(scroller.scrollTop, 85);
});

test("disposing during a scroll-driven active target transition releases the frame", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const root = env.container(1100);
  const events = [];
  let comparison;
  comparison = mountComparison(root, { items: items.slice(0, 2), read: () => raw }, {
    filesOpen: true,
    onItem(id) {
      events.push(id);
      if (id === null) comparison.dispose();
    },
  });
  t.after(comparison.dispose);
  const scroll = root.byClass("ribbon-comparison-scroll")[0];
  Object.assign(scroll, { clientTop: 0, clientHeight: 180, scrollTop: 0, scrollHeight: 480 });
  env.doc.rectOf = (node) => {
    const index = node.getAttribute("data-index");
    const top = index === null ? 0 : 40 + Number(index) * 220 - scroll.scrollTop;
    const height = node.hasClass("ribbon-header") ? 40 : index === null ? 180 : 220;
    return { top, bottom: top + height, height, width: 1100 };
  };
  await comparison.ready;
  await comparison.select("page,one");
  env.flush();
  scroll.scrollTop = 220;
  scroll.fire("scroll");
  env.flush();
  assert.deepEqual(events, ["page,one", null]);
  assert.equal(root.children.length, 0);
  assert.equal(scroll.listenerCount(), 0);
});

test("totals wait for every item and count each ID once across evictions and a retry", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const root = env.container(390);
  const reads = [];
  let failed = false;
  const source = {
    items: [items[0], items[2], items[3], { id: "last", path: items[0].path }],
    read(id) {
      reads.push(id);
      if (id === "equal") return { ...raw, newText: raw.oldText };
      if (id === "last") {
        const remove = failed ? 1 : 7;
        failed = true;
        return { oldName: "old", newName: "new", original: "one\n", edits: [[0, remove, "two\nthree"]] };
      }
      return raw;
    },
  };
  const comparison = mountComparison(root, source);
  t.after(comparison.dispose);
  const get = name => root.byClass("ribbon-" + name)[0];
  await comparison.ready;
  assert.deepEqual(reads, ["page,one"]);
  assert.doesNotMatch(root.textContent, /counts unavailable/);
  assert.equal(get("delta").textContent, "+1−1");
  await comparison.select("bad");
  assert.equal(get("delta").textContent, "+2−1");
  await comparison.select("page,one");
  await comparison.select("equal");
  assert.equal(get("delta").textContent, "+0−0");
  assert.ok(get("comparison-summary").hidden);
  await comparison.select("last");
  assert.ok(get("retry-file"));
  assert.equal(get("delta").textContent, "");
  assert.ok(get("comparison-summary").hidden);
  await comparison.retry();
  assert.equal(get("delta").textContent, "+2−1");
  assert.equal(get("comparison-totals").textContent, "+5−3");
  assert.equal(get("comparison-summary").hidden, false);
  assert.deepEqual(get("picker").byTag("option").map(option => option.textContent.split(" · ").at(-1)),
    ["+1 −1", "+0 −0", "+2 −1", "+2 −1"]);
  assert.equal(source.items[0].counts, undefined);
});

test("comparison totals honor supplied counts, unavailable items, opt-out and single items", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const counts = { additions: 20, removals: 9 };
  for (const [options, expected] of [
    [{ items: [items[0]] }, undefined],
    [{ items: [items[0], items[1]] }, undefined],
    [{ items: [items[0], items[3]], aggregate: false }, undefined],
    [{ items: [items[0], items[3]], aggregate: false, counts }, "+20−9"],
    [{ items: [items[3], { ...items[1], counts }] }, "+22−10"],
    [{ items: [items[3], { ...items[1], counts: { ...counts, additions: Number.MAX_SAFE_INTEGER } }] }, undefined],
  ]) {
    const root = env.container(390);
    const comparison = mountComparison(root, { ...options, read: () => raw });
    await comparison.ready;
    assert.equal(root.byClass("ribbon-comparison-totals")[0]?.textContent, expected);
    comparison.dispose();
  }
});
