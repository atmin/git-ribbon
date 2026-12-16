// Go builds the fixture in internal/report/pack_test.go. The browser decodes only the requested file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { createFileLoader, decodeIndex, inflateRecord } from "../../internal/report/page.js";
import { mount } from "../viewer.js";
import { fakeDom } from "./fake-dom.js";

const { Index, Records } = JSON.parse(readFileSync(new URL("./packed.json", import.meta.url), "utf8"));
const { files, scope } = decodeIndex(Index);
const full = { oldName: "café.txt", newName: "café.txt", original: "a\r\nold", edits: [[1, 1, "new 世界\n"]] };

function setup(t, overrides = {}) {
  const env = fakeDom();
  const c = env.container();
  const loader = createFileLoader(c, { mount, read: (i) => Records[i], ...overrides });
  t.after(() => {
    loader.dispose();
    env.restore();
  });
  return { c, env, loader };
}

test("the Go fixture has a small index and two independent gzip records", async () => {
  assert.deepEqual(scope, {
    title: "Commit bbbbbbb", subject: "review </script>", left: "a".repeat(40), right: "b".repeat(40),
  });
  assert.deepEqual(files.map((f) => [f.ordinal, f.kind, f.changes, f.counts]), [
    [0, "full", 1, { additions: 1, removals: 1 }], [1, "summary", 0, null], [2, "excerpt", 1, { additions: 1, removals: 1 }],
  ]);
  assert.deepEqual(await inflateRecord(Records[0]), full);
  assert.deepEqual(await inflateRecord(Records[2]), {
    oldName: "long.txt", newName: "long.txt", reason: "the original is larger than the limit",
    excerpts: [{ oldStart: 700, newStart: 700, oldCount: 1, newCount: 1, original: "was\n", edits: [[0, 1, "now\n"]] }],
  });
  assert.equal(Records[1], undefined);
  for (const bad of [null, "??", btoa("{}"), btoa("null")]) assert.throws(() => decodeIndex(bad), /index/i);
});

test("the index requires summary reasons and consistent counts", () => {
  for (const change of [
    { reason: undefined }, { reason: null }, { reason: 7 }, { reason: "" }, { reason: "  " },
    { changes: 1 }, { kind: "full", changes: -1 }, { kind: "full" }, { kind: "excerpt" },
    { counts: { additions: -1, removals: 1 } }, { counts: { additions: 1, removals: -1 } },
  ]) {
    const file = { ...files[1], ordinal: 0, ...change };
    const encoded = btoa(JSON.stringify({ scope, files: [file] }));
    assert.throws(() => decodeIndex(encoded), /index/i, JSON.stringify(change));
  }
});

test("only selected records inflate across 100 files and switching disposes the viewer", async (t) => {
  const hundred = Array.from({ length: 100 }, (_, ordinal) => ({ ...files[ordinal % 3], ordinal }));
  const read = [];
  let inflated = 0;
  const { c, loader, env } = setup(t, {
    read: (i) => { read.push(i); return Records[i % 3]; },
    inflate: (encoded, signal) => { inflated++; return inflateRecord(encoded, signal); },
  });
  assert.equal(inflated, 0);
  const old = await loader.loadFile(hundred[99], { controls: false });
  assert.equal(old.rangeText("new", 1, 2), "a\r\nnew 世界\n");
  assert.equal(c.byClass("gr-button").length, 0);
  assert.equal(inflated, 1);
  assert.equal(await loader.loadFile(hundred[1]), null);
  assert.equal(c.textContent, "binary content");
  assert.equal(old.changes, 0);
  assert.equal(env.live().length, 0);
  assert.equal(inflated, 1);
  const excerpt = await loader.loadFile(hundred[62]);
  assert.equal(excerpt.rangeText("new", 700, 700), "now\n");
  assert.equal(inflated, 2);
  assert.deepEqual(read, [99, 62]);
  assert.equal(c.byClass("gr-viewer").length, 1);
  loader.dispose();
  assert.equal(c.children.length, 0);
  assert.equal(excerpt.changes, 0);
});

test("a stale success or error cannot replace a newer file, a summary or a disposed page", async (t) => {
  const pending = [];
  const { c, loader } = setup(t, {
    inflate: (_, signal) => new Promise((resolve, reject) => pending.push({ resolve, reject, signal })),
  });
  const a = loader.loadFile(files[0]);
  const b = loader.loadFile(files[2]);
  assert.ok(pending[0].signal.aborted);
  pending[1].resolve(await inflateRecord(Records[2]));
  const current = await b;
  pending[0].resolve(full);
  assert.equal(await a, null);
  assert.equal(current.rangeText("new", 700, 700), "now\n");
  assert.equal(c.byClass("gr-viewer").length, 1);
  const failed = loader.loadFile(files[0]);
  assert.equal(current.changes, 0);
  await loader.loadFile(files[1]);
  pending[2].reject(new Error("old error"));
  assert.equal(await failed, null);
  assert.equal(c.textContent, "binary content");
  const last = loader.loadFile(files[0]);
  loader.dispose();
  pending[3].resolve(full);
  assert.equal(await last, null);
  assert.equal(c.children.length, 0);
});

test("corrupt records report the error locally and leave the next file usable", async (t) => {
  const encoded = (data) => gzipSync(data).toString("base64");
  let bad;
  const { c, loader, env } = setup(t, { read: (i) => i === 0 ? bad : Records[i] });
  for (bad of [
    null, "?", btoa("not gzip"), Records[0].slice(0, -4), Records[2],
    encoded("not JSON"), encoded(Buffer.from([0xff])), encoded("{}"),
    encoded(JSON.stringify({ ...full, edits: [[100, 1, ""]] })),
    encoded(JSON.stringify({ ...full, edits: [] })),
    encoded(JSON.stringify({ ...full, newName: "wrong path" })),
  ]) {
    assert.equal(await loader.loadFile(files[0]), null);
    assert.match(c.textContent, /damaged|corrupt/i);
    assert.equal(env.live().length, 0);
    const good = await loader.loadFile(files[2]);
    assert.equal(good.changes, 1);
    assert.doesNotMatch(c.textContent, /damaged|corrupt/i);
  }
});

test("a browser without gzip can still display summaries", async (t) => {
  const { c, loader } = setup(t);
  const saved = Object.getOwnPropertyDescriptor(globalThis, "DecompressionStream");
  Object.defineProperty(globalThis, "DecompressionStream", { value: undefined, configurable: true });
  try {
    assert.equal(await loader.loadFile(files[0]), null);
    assert.match(c.textContent, /browser.*gzip/i);
    assert.equal(await loader.loadFile({ ...files[1], reason: "<script>binary</script>" }), null);
    assert.equal(c.byTag("script").length, 0);
    assert.equal(c.textContent, "<script>binary</script>");
  } finally {
    Object.defineProperty(globalThis, "DecompressionStream", saved);
  }
});
