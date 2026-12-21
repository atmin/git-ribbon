import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeDom } from "./fake-dom.js";
import { mountComparison } from "../ribbon-comparison.js";
import { mountInspector } from "../ribbon-inspector.js";
import { libraryComparison, libraryModel, mountLibrary, mountSearch } from "../testdata/host/library.js";

function part(root, id) {
  if (root.getAttribute?.("data-part") === id) return root;
  for (const child of root.children ?? []) {
    const found = part(child, id);
    if (found) return found;
  }
}

function setup(t, view = "versions", compare) {
  const env = fakeDom();
  t.after(env.restore);
  const ui = {
    view, reader: env.container(1100), documentLink: env.container(),
    actions: env.container(), baseline: env.container(), clear: env.container(),
  };
  const host = mountLibrary(ui, { mountInspector, mountComparison, compare });
  t.after(host.dispose);
  const scroll = part(ui.reader, "diff-scroll");
  if (scroll) Object.assign(scroll, { clientTop: 0, clientHeight: 450, scrollTop: 0, scrollHeight: 1500,
    scrollBy(_, value) { this.scrollTop += value; } });
  if (scroll) env.doc.rectOf = (node) => {
    const section = node.hasClass("ribbon-section");
    const top = section ? 40 + Number(node.getAttribute("data-index")) * 320 - scroll.scrollTop : 0;
    const height = section ? 320 : node === scroll ? 450 : node.hasClass("ribbon-header") ? 40 : 0;
    return { top, bottom: top + height, height, width: 1100 };
  };
  return { host, ui, get: (name) => part(ui.reader, name), scroll };
}

test("the library compares stored versions, follows a move, and restores the combined reading position", async (t) => {
  const { host, ui, get, scroll } = setup(t);
  await host.reader.ready;
  assert.equal(ui.documentLink.getAttribute("href"), "/library/document");
  assert.match(ui.reader.textContent, /Published/);
  const versions = () => get("timeline").byClass("gr-timeline-mark");
  const checkMarks = async (expected) => {
    const currentMarks = () => versions().map(node => node.getAttribute("data-touched") !== null);
    for (let attempt = 0; attempt < 100; attempt++) {
      if (currentMarks().every((marked, index) => marked === expected[index])) break;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.deepEqual(currentMarks(), expected);
  };
  await checkMarks([true, false, true, false, false]);
  assert.match(versions()[0].getAttribute("aria-label"), /<Draft>/);
  assert.match(ui.reader.textContent, /Before A/);
  scroll.scrollTop = 73;
  get("previous-commit").click();
  await host.reader.ready;
  assert.equal(host.reader.position().focus, "publish/C");
  assert.equal(host.reader.position().comparison.id, "doc:guide,1");
  assert.match(ui.reader.textContent, /Version A/);
  assert.ok(ui.reader.byClass("history-header")[0].contains(ui.actions));
  get("show-commits").click();
  assert.match(get("details-text").textContent, /Move the guide into the manual/);
  assert.equal(get("net-counts").textContent, "");
  assert.equal(ui.reader.byClass("ribbon-delta")[0].textContent, "+2−2");
  get("show-files").click();
  await checkMarks([true, false, true, false, false]);
  get("previous-commit").click();
  await host.reader.ready;
  assert.equal(host.reader.position().comparison.id, "doc:catalog");
  await checkMarks([false, true, false, false, false]);
  get("all-commits").click();
  await host.reader.ready;
  assert.equal(host.reader.position().comparison.id, "doc:guide,1");
  assert.equal(scroll.scrollTop, 73);
  ui.baseline.value = "retained";
  ui.baseline.fire("change");
  await host.reader.ready;
  assert.match(ui.reader.textContent, /Baseline B/);
  assert.match(get("show-commits").getAttribute("aria-label"), /^Versions/);
  assert.match(get("show-files").getAttribute("aria-label"), /^Documents/);
  ui.clear.click();
  await host.reader.ready;
  assert.equal(ui.documentLink.getAttribute("href"), null);
  versions()[3].click();
  await host.reader.ready;
  assert.match(ui.reader.textContent, /parent version has been purged/);
});

test("a selected range resolves both endpoints and keep reused paths separate by ID", async () => {
  const model = libraryModel();
  const combined = libraryComparison(model);
  const [guide, catalog] = combined.items;
  assert.equal(guide.previousPath, catalog.path);
  assert.notEqual(guide.id, catalog.id);
  assert.equal((await combined.read(guide.id)).oldName, "Before A");

  const narrower = libraryComparison({ ...model, range: { ...model.range, first: "retained:B" } });
  assert.equal((await narrower.read(guide.id)).oldName, "Version A");
  const retained = libraryComparison({ ...model, key: "retained", focus: "publish/C" });
  assert.match((await retained.read(guide.id)).oldText, /Retained/);

  const throughUnchanged = libraryComparison({ ...model, range: { ...model.range, last: "verified" } });
  assert.ok(throughUnchanged.items.some(item => item.id === guide.id));
  assert.ok(throughUnchanged.items.some(item => item.id === catalog.id));
});

test("cleared, empty, failed and obsolete comparisons cannot leave a document link", async (t) => {
  const pending = Promise.withResolvers();
  let signal;
  let failVerified = true;
  const { host, ui, get } = setup(t, "versions", (query, current) => {
    if (query.key === "retained") {
      signal = current;
      return pending.promise;
    }
    if (query.range.first === "verified" && failVerified) throw Error("Source temporarily unavailable");
    return libraryComparison(query, current);
  });
  await host.reader.ready;
  assert.ok(ui.documentLink.getAttribute("href"));
  ui.baseline.value = "retained";
  ui.baseline.fire("change");
  assert.equal(ui.documentLink.getAttribute("href"), null);
  const old = host.reader.ready;
  ui.clear.click();
  await host.reader.ready;
  await old;
  assert.equal(signal.aborted, true);
  pending.resolve(libraryComparison(libraryModel()));
  await new Promise(setImmediate);
  assert.equal(ui.documentLink.getAttribute("href"), null);
  ui.baseline.value = "draft";
  ui.baseline.fire("change");
  const mark = get("timeline").byClass("gr-timeline-mark").at(-1);
  mark.click();
  await host.reader.ready;
  assert.match(ui.reader.textContent, /Source temporarily unavailable/);
  assert.equal(ui.documentLink.getAttribute("href"), null);
  assert.equal(get("retry-file").hidden, false);
  failVerified = false;
  get("retry-file").click();
  await host.reader.ready;
  assert.match(ui.reader.textContent, /No document changes in Verified/);
  assert.equal(ui.documentLink.getAttribute("href"), null);
  assert.equal(get("retry-file").hidden, true);
});

test("the standalone review and library search work as separate views", async (t) => {
  const { host, ui } = setup(t, "review");
  await host.reader.ready;
  assert.match(ui.reader.textContent, /Held for review/);
  assert.equal(ui.reader.byClass("gr-timeline").length, 0);
  const env = fakeDom();
  t.after(env.restore);
  const input = env.container();
  const results = [env.container(), env.container()];
  results[0].append("Field guide");
  results[1].append("Catalog entry");
  const dispose = mountSearch(input, results);
  t.after(dispose);
  input.value = "guide";
  input.fire("input");
  assert.equal(results[0].hidden, false);
  assert.equal(results[1].hidden, true);
});
