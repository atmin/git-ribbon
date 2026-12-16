// Run the assembled JavaScript with a fake document. No server, browser or network is needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { fakeDom } from "./fake-dom.js";

const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const { Index, Records } = JSON.parse(source("./packed.json"));
const moduleText = ["../viewer.js", "../../internal/report/comments.js", "../../internal/report/page.js"].map(source).join("\n");
const loadModule = (text) => import("data:text/javascript;base64," + Buffer.from(text).toString("base64"));
const report = await loadModule(moduleText);

function setup(t, index = Index, records = Records) {
  const env = fakeDom();
  const root = env.container();
  const read = [];
  env.doc.getElementById = (id) => {
    if (id === "ribbon") return root;
    if (id === "ribbon-index") return { textContent: index };
    read.push(id);
    return { textContent: records[id.slice("ribbon-file-".length)] };
  };
  const page = report.startReport(env.doc, report.mount);
  t.after(() => {
    page?.dispose();
    env.restore();
  });
  return { page, root, read, env };
}

test("the complete inline module starts the report", async (t) => {
  const env = fakeDom();
  t.after(() => env.restore());
  const root = env.container();
  const index = report.decodeIndex(Index);
  index.files = [{ ...index.files[1], ordinal: 0 }];
  const encoded = Buffer.from(JSON.stringify(index)).toString("base64");
  env.doc.getElementById = (id) => ({ ribbon: root, "ribbon-index": { textContent: encoded } })[id];
  const saved = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { value: env.doc, configurable: true });
  try {
    // TestWrite checks that the generated module is exactly this source, including the entry point.
    await loadModule(moduleText + "\nstartReport(document, mount);\n");
    assert.equal(root.byClass("ribbon-comparison")[0].textContent, "binary content");
  } finally {
    if (saved) Object.defineProperty(globalThis, "document", saved);
    else delete globalThis.document;
  }
});

test("the first file opens and one picker can visit every file", async (t) => {
  const { page, root, read } = setup(t);
  await page.ready;
  const [picker] = root.byTag("select");
  assert.ok(picker.getAttribute("aria-label"));
  assert.deepEqual(picker.byTag("option").map((o) => o.getAttribute("value")), ["0", "1", "2"]);
  assert.match(picker.textContent, /café\.txt.*a\.bin.*long\.txt/);
  assert.equal(picker.value, "0");
  assert.match(root.textContent, /review <\/script>/);
  assert.match(root.textContent, /new 世界/);
  assert.deepEqual(read, ["ribbon-file-0"]);
  const [area] = root.byClass("ribbon-comparison");
  assert.equal(area.byClass("gr-viewer").length, 1);

  picker.value = "1";
  picker.fire("change");
  await page.ready;
  assert.equal(area.textContent, "binary content");
  assert.deepEqual(read, ["ribbon-file-0"]);
  picker.value = "2";
  picker.fire("change");
  await page.ready;
  assert.match(area.textContent, /Reduced context/);
  assert.equal(root.byClass("gr-viewer").length, 1);
  assert.deepEqual(read, ["ribbon-file-0", "ribbon-file-2"]);

  page.dispose();
  assert.equal(root.children.length, 0);
  assert.equal(picker.listenerCount(), 0);
});

test("paths, modes and hostile text appear safely on text and summary renames", async (t) => {
  const attack = "</script><img src=x onerror=alert(1)>";
  const names = { oldName: "before/" + attack, newName: "after/" + attack };
  const index = report.decodeIndex(Index);
  index.scope.subject = attack;
  for (const f of index.files.slice(0, 2)) Object.assign(f, names, { status: "R", newMode: "100755" });
  index.files[1].reason = attack;
  const encoded = Buffer.from(JSON.stringify(index)).toString("base64");
  const file = { ...names, original: "old\n", edits: [[0, 1, attack + "\n"]] };
  const { page, root } = setup(t, encoded, { 0: gzipSync(JSON.stringify(file)).toString("base64") });
  const [picker] = root.byTag("select");
  for (const i of [0, 1]) {
    if (i) {
      picker.value = "1";
      picker.fire("change");
    }
    await page.ready;
    assert.equal(root.byTag("script").length + root.byTag("img").length, 0);
    const path = root.byClass("ribbon-path")[0].textContent;
    assert.ok(path.includes(names.oldName) && path.includes(names.newName));
    assert.match(root.byClass("ribbon-mode")[0].textContent, /100644.*100755/);
    assert.ok(root.byClass("ribbon-comparison")[0].textContent.includes(attack));
  }
});

test("file labels omit absent and unchanged text modes", async (t) => {
  const index = report.decodeIndex(Index);
  Object.assign(index.files[1], { status: "A", oldMode: "000000" });
  Object.assign(index.files[2], { status: "D", newMode: "000000" });
  const { page, root } = setup(t, Buffer.from(JSON.stringify(index)).toString("base64"));
  const [picker] = root.byTag("select");
  await page.ready;
  assert.doesNotMatch(root.byClass("ribbon-bar")[0].textContent, /100644/);
  for (const [ordinal, status] of [["1", "Added"], ["2", "Deleted"]]) {
    picker.value = ordinal;
    picker.fire("change");
    await page.ready;
    const bar = root.byClass("ribbon-bar")[0].textContent;
    assert.ok(bar.includes(status));
    assert.match(bar, /100644/);
    assert.doesNotMatch(bar, /000000/);
  }
});

test("a missing record leaves the picker available", async (t) => {
  const { page, root } = setup(t, Index, {});
  await page.ready;
  assert.match(root.textContent, /damaged/i);
  const [picker] = root.byTag("select");
  picker.value = "1";
  picker.fire("change");
  await page.ready;
  assert.match(root.textContent, /binary content/);
});

test("a damaged index explains the failure without mounting a viewer", (t) => {
  const { root, read } = setup(t, "?");
  assert.match(root.textContent, /index.*damaged/i);
  assert.equal(root.byClass("gr-viewer").length, 0);
  assert.deepEqual(read, []);
});
