import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mountFiles } from "../ribbon-reader.js";
import { reportMarkdown } from "../ribbon-markdown.js";
import { diffRows, mount, prepareTextComparison, preparedLines } from "../viewer.js";
import { fakeDom } from "./fake-dom.js";

const fixtures = JSON.parse(readFileSync(new URL("./diff-cases.json", import.meta.url), "utf8"));
const raw = (oldText = "one\n", newText = "two\n") => ({
  oldName: "<old version>", newName: "new version", oldText, newText,
});
const twoChanges = raw("one\nkeep\nthree\n", "first\nkeep\nlast\n");
const flushRead = () => new Promise(setImmediate);

test("raw pairs prepare once with the shared line matches and exact terminal patch", () => {
  for (const fixture of fixtures.cases) {
    const [oldName, newName] = fixtures.names;
    const input = { oldName, newName, oldText: fixture.old, newText: fixture.new };
    const prepared = prepareTextComparison(input);
    assert.deepEqual(Object.keys(prepared).sort(), ["edits", "newName", "oldName", "original"], fixture.name);
    const model = preparedLines(prepared);
    assert.equal(model.newLines.join(""), fixture.new, fixture.name);
    assert.equal(model.oldLines.join(""), fixture.old, fixture.name);
    assert.equal(model.blocks.length, prepared.edits.length, fixture.name);
    assert.equal(diffRows(oldName, newName, fixture.old, fixture.new).map(row => row.text + "\n").join(""), fixture.want);
    assert.equal(prepareTextComparison(prepared), prepared);
  }
  assert.deepEqual(prepareTextComparison(raw("", "")).edits, []);
  assert.throws(() => prepareTextComparison({ ...raw(), original: "", edits: [] }), /mixed/);
  assert.throws(() => prepareTextComparison({ ...raw(), newText: undefined }), /newText/);
});

function open(t, readText, options = {}) {
  const env = fakeDom();
  const panel = env.container(1100);
  const root = env.container(1100);
  panel.append(root);
  Object.assign(panel, {
    clientTop: 0, clientHeight: 420, scrollTop: 0, scrollHeight: 12000,
    scrollBy(_, distance) { this.scrollTop += distance; },
  });
  const items = options.items ?? Array.from({ length: 5 }, (_, i) => ({ id: "doc:" + i, path: "guide-" + i + ".md" }));
  const files = items.map((item, ordinal) => ({ kind: "full", ...item, ordinal }));
  const reads = [];
  const phases = [];
  env.doc.rectOf = (node) => {
    const section = node.closest(".ribbon-section");
    const top = section ? Number(section.getAttribute("data-index")) * 240 + 40 - panel.scrollTop : 0;
    const height = node === panel ? 420 : node.hasClass("ribbon-header") ? 40 : section ? 240 : 0;
    return { top, bottom: top + height, height, width: 1100 };
  };
  const reader = mountFiles(root, {
    files, filesOpen: false, scroller: panel, terms: { item: "document", items: "documents" },
    readText(id, signal) { reads.push(id); return readText(id, signal); },
    prepareText: prepareTextComparison,
    mount(node, record, opts) {
      node.clientWidth = 1000;
      return mount(node, record, { ...opts, formatter: reportMarkdown });
    },
    onFileChange(info, phase) { phases.push([info.id, phase]); },
    ...options.layout,
  });
  t.after(() => { reader.dispose(); env.restore(); });
  const get = name => root.byClass("ribbon-" + name)[0];
  const key = name => panel.fire("keydown", { key: name });
  return { reader, reads, phases, get, root, env, panel, key };
}

test("the text reader keeps unavailable and unchanged bodies distinct from failures", async (t) => {
  const body = [
    { reason: "Parent <purged>" }, raw("", ""), twoChanges,
    raw("x".repeat((1 << 20) + 1), ""), raw("x\n".repeat(10000), ""),
  ];
  const { reader, reads, root, phases, get } = open(t, id => body[Number(id.at(-1))]);
  await reader.ready;
  assert.deepEqual(reads, ["doc:0"]);
  assert.match(root.textContent, /Parent <purged>/);
  assert.equal(get("counter").textContent, "");
  assert.equal(get("counter").getAttribute("aria-label"), null);
  assert.equal(get("counter").hidden, true);
  assert.equal(get("retry-file"), undefined);
  assert.deepEqual(phases.at(-1), ["doc:0", "ready"]);
  await reader.select("doc:1");
  assert.match(root.textContent, /No differences/);
  await reader.select("doc:2");
  assert.equal(get("counter").textContent, "1 / 2");
  assert.deepEqual(root.byClass("gr-name").map(node => node.textContent), ["<old version>", "new version"]);
  get("unified").click();
  assert.ok(root.byClass("gr-urow").length);
  assert.deepEqual(root.byClass("gr-name").map(node => node.textContent), ["<old version>", "new version"]);
  assert.equal(reads.filter(id => id === "doc:2").length, 1);
  for (const id of ["doc:3", "doc:4"]) {
    await reader.select(id);
    assert.equal(get("split").disabled, true);
    assert.ok(root.byClass("gr-urow").length);
  }
});

test("backward steps resolve unknown neighbors, skip zeroes, retry errors and restore saved items", async (t) => {
  let failed = false;
  const { reader, reads, get, key, root } = open(t, id => {
    if (id === "doc:3") return raw("same", "same");
    if (id === "doc:2" && !failed) { failed = true; throw Error("offline"); }
    return twoChanges;
  });
  await reader.ready;
  await reader.select("doc:4");
  key("ArrowUp");
  await reader.ready;
  assert.deepEqual(reads, ["doc:0", "doc:4", "doc:3", "doc:2"]);
  assert.equal(reader.position().id, "doc:2");
  assert.ok(get("retry-file"));
  await reader.retry();
  assert.equal(reader.position().change, 1);
  assert.equal(get("retry-file"), undefined);
  assert.match(root.textContent, /last/);
  key("ArrowUp");
  assert.equal(reader.position().change, 0);
  key("ArrowUp");
  await reader.ready;
  assert.equal(reader.position().id, "doc:1");
  assert.equal(reader.position().change, 1);
  const saved = reader.position();
  await reader.select("doc:4");
  assert.equal(reader.position().id, "doc:4");
  assert.equal(get("counter").textContent, "7 / 8");
  const restored = open(t, () => twoChanges, { layout: { initialPosition: saved } });
  await restored.reader.ready;
  assert.equal(restored.reader.position().id, "doc:1");
  assert.equal(restored.reader.position().change, 1);
});

test("a newer choice cancels a search through unknown items and ignores late failures", async (t) => {
  const delayed = Promise.withResolvers();
  let signal;
  const { reader, reads, root, key, phases } = open(t, (id, current) => {
    if (id === "doc:3") {
      signal = current;
      return delayed.promise;
    }
    return twoChanges;
  });
  await reader.ready;
  await reader.select("doc:4");
  key("ArrowUp");
  const obsolete = reader.ready;
  assert.ok(signal);
  await reader.select("doc:0");
  assert.equal(signal.aborted, true);
  await obsolete;
  delayed.reject(Error("late failure"));
  await flushRead();
  assert.equal(reader.position().id, "doc:0");
  assert.deepEqual(phases.at(-1), ["doc:0", "ready"]);
  assert.doesNotMatch(root.textContent, /late failure|missing or damaged/);
  assert.ok(!reads.includes("doc:2"));
});

test("a continuous text reader requests only nearby bodies", async (t) => {
  const items = Array.from({ length: 100 }, (_, i) => ({ id: "id:" + i, path: "file/" + i }));
  const { reader, reads, root, env } = open(t, () => twoChanges, {
    items, layout: { filesOpen: true, mergedHeader: true },
  });
  await reader.ready;
  env.flush();
  assert.ok(reads.length < 6);
  assert.ok(!reads.includes("id:99"));
  root.byClass("ribbon-leaf").at(-1).click();
  await reader.ready;
  env.flush();
  assert.ok(reads.includes("id:99"));
  assert.ok(!reads.includes("id:60"));
});

test("raw Markdown uses prepared folds and reading anchors in both views", async (t) => {
  const clean = Array.from({ length: 32 }, (_, i) => "Line " + i + " stays.\n").join("");
  const input = raw("## Guide\n\nOld text\n" + clean + "Old end", "## Guide\n\nNew text\n" + clean + "New end");
  const { reader, get, root, reads } = open(t, () => input, {
    items: [{ id: "guide", path: "guide.md" }],
    layout: { filesOpen: true, mergedHeader: true },
  });
  const handle = await reader.ready;
  assert.equal(handle.rendered, true);
  assert.equal(handle.folds.length, 1);
  assert.equal(handle.folds[0].expanded, false);
  assert.ok(handle.reveal("new", 17));
  assert.equal(handle.lineAt("new", 17).textContent, "Line 13 stays.");
  get("unified").click();
  assert.ok(root.byClass("gr-urow").length);
  assert.equal(handle.folds[0].expanded, true);
  assert.equal(handle.lineAt("new", 17).textContent, "Line 13 stays.");
  assert.deepEqual(reads, ["guide"]);
});

test("disposal settles a body read and late rejection leaves the reader empty", async (t) => {
  const delayed = Promise.withResolvers();
  let signal;
  const { reader, root, phases } = open(t, (_, current) => {
    signal = current;
    return delayed.promise;
  });
  const ready = reader.ready;
  reader.dispose();
  assert.equal(signal.aborted, true);
  await ready;
  delayed.reject(Error("late failure"));
  await flushRead();
  assert.deepEqual(phases, [["doc:0", "loading-file"]]);
  assert.equal(root.children.length, 0);
});

test("scrolling the current body supersedes a pending change search", async (t) => {
  const delayed = Promise.withResolvers();
  let signal;
  const { reader, get, key, panel } = open(t, (id, current) => {
    if (id === "doc:1") {
      signal = current;
      return delayed.promise;
    }
    return raw();
  });
  await reader.ready;
  key("ArrowDown");
  assert.ok(signal);
  const obsolete = reader.ready;
  panel.scrollTop = 90;
  panel.fire("scroll");
  assert.equal(signal.aborted, true);
  await obsolete;
  delayed.resolve(twoChanges);
  await flushRead();
  assert.equal(reader.position().id, "doc:0");
  assert.equal(get("counter").textContent, "1 / 1");
});

test("navigation skips unavailable bodies while their count stays unknown", async (t) => {
  const items = Array.from({ length: 3 }, (_, i) => ({ id: "doc:" + i, path: "guide-" + i }));
  const { reader, reads, key, get } = open(t, id => id === "doc:1" ? { reason: "Parent unavailable" } : raw(), { items });
  await reader.ready;
  key("ArrowDown");
  await reader.ready;
  assert.equal(reader.position().id, "doc:2");
  assert.equal(get("counter").textContent, "1 / 1");
  key("ArrowUp");
  await reader.ready;
  assert.equal(reader.position().id, "doc:0");
  assert.equal(reads.filter(id => id === "doc:1").length, 1);
});

test("unknown-count summaries are skipped without reading a body", async (t) => {
  const { reader, key, reads } = open(t, () => raw(), {
    items: [
      { id: "doc:0", path: "one" },
      { id: "held", path: "two", kind: "summary", reason: "Parent unavailable" },
      { id: "doc:2", path: "three" },
    ],
  });
  await reader.ready;
  key("ArrowDown");
  await reader.ready;
  assert.equal(reader.position().id, "doc:2");
  assert.deepEqual(reads, ["doc:0", "doc:2"]);
  await reader.select("held");
  assert.deepEqual(reads, ["doc:0", "doc:2"]);
});

test("Next waits for the selected body before looking for a neighboring change", async (t) => {
  const delayed = Promise.withResolvers();
  const { reader, get, key, reads } = open(t, id => id === "doc:0" ? delayed.promise : raw());
  key("ArrowDown");
  assert.deepEqual(reads, ["doc:0"]);
  delayed.resolve(twoChanges);
  await reader.ready;
  assert.equal(reader.position().id, "doc:0");
  assert.equal(reader.position().change, 1);
  assert.equal(get("counter").textContent, "2 / 2");
  assert.deepEqual(reads, ["doc:0"]);
});

test("the section, picker and toolbar use the prepared runs including a skipped equal pair", async (t) => {
  const bodies = [raw("", "a\nb"), raw("", ""), raw("a\nb\n", ""), raw("a\n", "a"), twoChanges];
  const { reader, get, root, key } = open(t, id => bodies[Number(id.at(-1))]);
  await reader.ready;
  assert.equal(get("delta").textContent, "+2−0");
  key("ArrowDown");
  await reader.ready;
  assert.equal(get("delta").textContent, "+0−2");
  assert.match(get("picker").byTag("option")[1].textContent, /\+0 −0/);
  await reader.select("doc:3");
  assert.equal(get("delta").textContent, "+1−1");
  reader.showPanel("files");
  await reader.select("doc:4");
  assert.equal(root.byClass("ribbon-current")[0].byClass("ribbon-delta")[0].textContent, "+2−2");
});
