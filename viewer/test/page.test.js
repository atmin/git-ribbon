// Run the assembled JavaScript with a fake document. No server, browser or network is needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { fakeDom } from "./fake-dom.js";

const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const { Index, Records } = JSON.parse(source("./packed.json"));
const moduleText = [
  "../viewer.js", "../../internal/report/prism.js", "../ribbon-markdown.js", "../ribbon-reader.js", "../../internal/report/comments.js", "../../internal/report/gif.js",
  "../../internal/report/images.js", "../../internal/report/page.js",
].map(source).join("\n");
const loadModule = (text) => import("data:text/javascript;base64," + Buffer.from(text).toString("base64"));
const entry = "startReport(document, mountFiles, (container, record, options) => mount(container, record, { ...options, prism: reportPrism, formatter: reportMarkdown }), undefined, { ...reportImages, gif: reportGIF });";
const report = await loadModule(moduleText);

// Exercise the picker and single-file loading with the same bundled assets.
function openSingleFile(doc) {
  return report.startReport(doc, report.mountFiles, (container, record, options) =>
    report.mount(container, record, { ...options, prism: report.reportPrism, formatter: report.reportMarkdown }),
    undefined, { ...report.reportImages, gif: report.reportGIF }, { filesOpen: false });
}

function setup(t, index = Index, records = Records, start = openSingleFile) {
  const env = fakeDom();
  const root = env.container();
  const read = [];
  env.doc.getElementById = (id) => {
    if (id === "ribbon") return root;
    if (id === "ribbon-index") return { textContent: index };
    read.push(id);
    return { textContent: records[id.slice("ribbon-file-".length)] };
  };
  const page = start(env.doc);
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
    await loadModule(moduleText + "\n" + entry + "\n");
    assert.equal(root.byClass("ribbon-files")[0].getAttribute("aria-expanded"), "true");
    assert.equal(root.byClass("ribbon-leaf")[0].getAttribute("aria-current"), "true");
    assert.equal(root.byClass("ribbon-body")[0].textContent, "binary content");
  } finally {
    if (saved) Object.defineProperty(globalThis, "document", saved);
    else delete globalThis.document;
  }
});

test("the inline report colors only the selected source", async (t) => {
  const files = [];
  const records = {};
  function add(name, kind, record) {
    const ordinal = files.length;
    const names = { oldName: name, newName: name };
    files.push({ ...names, ordinal, kind, status: "M", changes: record ? 1 : 0, reason: record ? record.reason : "binary content" });
    if (record) records[ordinal] = gzipSync(JSON.stringify({ ...names, ...record })).toString("base64");
  }
  const js = { original: "const x = 1;\n", edits: [[0, 1, "const x = 2;\n"]] };
  add("app.js", "full", js);
  add("other.go", "full", { original: "package main\n", edits: [[0, 1, "package other\n"]] });
  add("unknown.xyz", "full", js);
  add("large.js", "excerpt", {
    reason: "large file",
    excerpts: [{ oldStart: 7, newStart: 7, oldCount: 1, newCount: 1, ...js }],
  });
  add("binary.js", "summary");
  const index = Buffer.from(JSON.stringify({ scope: { title: "Work" }, files })).toString("base64");
  const parsed = [];
  const { tokenize } = report.reportPrism;
  report.reportPrism.tokenize = (text, grammar) => {
    parsed.push(text);
    return tokenize(text, grammar);
  };
  t.after(() => { report.reportPrism.tokenize = tokenize; });
  const { page, root, read } = setup(t, index, records);
  const [picker] = root.byTag("select");
  async function select(ordinal) {
    picker.value = String(ordinal);
    picker.fire("change");
    return page.ready;
  }
  const keywords = () => root.byClass("gr-syntax-keyword").map((el) => el.textContent);
  await page.ready;
  assert.deepEqual(read, ["ribbon-file-0"]);
  assert.deepEqual(keywords(), ["const", "const"]);
  assert.deepEqual(parsed, ["const x = 1;\n", "const x = 2;\n"]);
  await select(1);
  assert.deepEqual(read, ["ribbon-file-0", "ribbon-file-1"]);
  assert.deepEqual(keywords(), ["package", "package"]);
  assert.deepEqual(parsed, ["const x = 1;\n", "const x = 2;\n", "package main\n", "package other\n"]);
  for (const [ordinal, line] of [[2, 1], [3, 7]]) {
    const viewer = await select(ordinal);
    assert.equal(viewer.rangeText("new", line, line), "const x = 2;\n");
    assert.equal(root.byClass("gr-syntax").length, 0);
    assert.equal(parsed.length, 4);
  }
  assert.equal(await select(4), null);
  assert.equal(parsed.length, 4);
  assert.equal(root.byClass("ribbon-comparison")[0].textContent, "binary content");
  assert.deepEqual(read, ["ribbon-file-0", "ribbon-file-1", "ribbon-file-2", "ribbon-file-3"]);
});

test("the inline report offers Rendered only for complete Markdown comparisons", async (t) => {
  const files = [];
  const records = [];
  function add(oldName, newName, status, kind = "full", text = "# Here\n") {
    const ordinal = files.length;
    const names = { oldName, newName };
    files.push({ ...names, status, ordinal, kind, changes: kind === "summary" ? 0 : 1, reason: "large" });
    const data = { original: status === "A" ? "" : text, edits: [[0, status === "A" ? 0 : 1, status === "D" ? "" : "# There\n"]] };
    const record = kind === "excerpt" ? { reason: "large", excerpts: [
      { oldStart: 2, newStart: 2, oldCount: 1, newCount: 1, ...data },
    ] } : data;
    records.push(gzipSync(JSON.stringify({ ...names, ...record })).toString("base64"));
  }
  add("old.MARKDOWN", "new.mD", "R");
  add("other.md", "other.js", "R");
  add("other.js", "other.md", "R");
  add("large.md", "large.md", "M", "excerpt");
  add("empty.md", "empty.md", "M", "summary");
  add("", "added.md", "A");
  add("deleted.markdown", "", "D");
  add("long.md", "long.md", "M", "full", "x".repeat(17000) + "\n");
  const index = Buffer.from(JSON.stringify({ scope: { title: "Work" }, files })).toString("base64");
  const { page, root } = setup(t, index, records);
  const [toggle] = root.byClass("ribbon-rendered");
  const [picker] = root.byTag("select");
  const select = (i) => {
    picker.value = String(i);
    picker.fire("change");
    return page.ready;
  };
  assert.equal((await page.ready).rendered, true);
  assert.equal(toggle.getAttribute("aria-label"), "Rendered");
  assert.equal(toggle.getAttribute("aria-pressed"), "true");
  assert.equal(root.byClass("gr-md-h1").length, 2);
  for (const i of [1, 2, 3, 4]) {
    const viewer = await select(i);
    assert.ok(toggle.hidden);
    assert.ok(!viewer?.rendered);
  }
  for (const i of [5, 6]) {
    assert.equal((await select(i)).rendered, true);
    assert.ok(!toggle.hidden);
  }
  const large = await select(7);
  assert.ok(large.renderError);
  assert.equal(large.rendered, false);
  assert.ok(toggle.disabled);
  assert.ok(root.textContent.includes(large.renderError));
  assert.equal((await select(0)).rendered, true);
  assert.ok(!toggle.disabled);
  assert.ok(!root.textContent.includes(large.renderError));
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

test("one report holds images, binary summaries, damage, syntax and excerpts with the right header", async (t) => {
  const pictures = JSON.parse(source("./images.json"));
  const first = report.decodeIndex(pictures.Index);
  const text = report.decodeIndex(Index).files.map((f) => ({ ...f, ordinal: f.ordinal + first.files.length }));
  const names = { oldName: "app.js", newName: "app.js" };
  Object.assign(text[0], names, { changes: 1, counts: { additions: 1, removals: 1 } });
  const index = Buffer.from(JSON.stringify({ ...first, files: [...first.files, ...text] })).toString("base64");
  // The images are files 0 to 3 and file 2 is damaged. The text files follow as 4 to 6: JavaScript, a summary and an excerpt.
  const js = { ...names, original: "const x = 1;\n", edits: [[0, 1, "const x = 2;\n"]] };
  const records = { ...pictures.Records, 2: "damaged", 4: gzipSync(JSON.stringify(js)).toString("base64"), 6: Records[2] };
  const sizes = { 86: [2, 2], 94: [3, 2], 43: [1, 1] };
  const start = (doc) => {
    const create = doc.createElement;
    doc.createElement = (tag) => {
      const el = create(tag);
      if (tag === "canvas") {
        const ctx = {
          drawImage() {},
          createImageData: (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
          putImageData(data) { this.last = data; },
          getImageData(x, y, width, height) { return this.last ?? this.createImageData(width, height); },
        };
        el.getContext = () => ctx;
      }
      return el;
    };
    for (const [key, value] of [["document", doc], ["createImageBitmap", async (blob) => ({ width: sizes[blob.size][0], height: sizes[blob.size][1], close() {} })]]) {
      Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
      t.after(() => delete globalThis[key]);
    }
    return openSingleFile(doc);
  };
  const { page, root, read, env } = setup(t, index, records, start);
  const [picker] = root.byTag("select");
  const get = (name) => root.byClass("ribbon-" + name)[0];
  const shown = async (ordinal) => {
    if (ordinal) {
      picker.value = String(ordinal);
      picker.fire("change");
    }
    await page.ready;
    return [get("views").hidden, get("slot").hidden, root.byTag("canvas").length, get("counter").textContent.replace(/\d+/g, "#")];
  };
  assert.deepEqual(await shown(0), [true, false, 2, "# / #"]);
  const views = get("slot").byTag("button");
  assert.deepEqual(views.map((b) => b.textContent), ["Both", "Old", "New", "Divider", "Difference"]);
  const delta = get("delta").textContent;
  get("file-comment").click();
  get("draft").value = "Check the logo";
  get("draft").fire("input");
  for (const view of views) {
    view.click();
    env.flush();
    assert.equal(view.getAttribute("aria-pressed"), "true");
    assert.equal(get("delta").textContent, delta);
    assert.equal(get("draft").value, "Check the logo");
  }
  assert.equal(get("pixel-total").textContent, "6 pixels");
  get("save").click();
  get("comments").click();
  assert.match(get("items").textContent, /Check the logo/);
  get("close-comments").click();
  assert.deepEqual(await shown(1), [true, true, 1, "# / #"]);
  assert.deepEqual(await shown(2), [true, true, 0, "# changes"]);
  assert.match(get("comparison").textContent, /preview.*damaged/);
  assert.deepEqual(await shown(3), [true, true, 0, "# changes"]);
  assert.equal(get("comparison").textContent, "binary contentOld: 0 bytesNew: 7 bytes");
  assert.equal(get("delta").textContent, "0 → 7 bytes · +7 bytes");
  assert.deepEqual(await shown(4), [false, true, 0, "# / #"]);
  assert.deepEqual(root.byClass("gr-syntax-keyword").map((el) => el.textContent), ["const", "const"]);
  assert.equal(get("slot").children.length, 0);
  assert.deepEqual(await shown(5), [false, true, 0, "# changes"]);
  assert.deepEqual(await shown(6), [false, true, 0, "# / #"]);
  assert.match(get("comparison").textContent, /Reduced context/);
  assert.deepEqual(read, ["ribbon-file-0", "ribbon-file-1", "ribbon-file-2", "ribbon-file-4", "ribbon-file-6"]);
});

test("the inline report loads GIF timing per selection and copies only a whole-file comment", async (t) => {
  const packed = JSON.parse(source("./gif.json"));
  const index = report.decodeIndex(packed.Index);
  index.files.push(report.decodeIndex(Index).files[1]);
  const encoded = Buffer.from(JSON.stringify(index)).toString("base64");
  const { page, root, env } = setup(t, encoded, packed.Records, (doc) => {
    const create = doc.createElement;
    doc.createElement = (tag) => {
      const el = create(tag);
      if (tag === "canvas") el.getContext = () => ({ drawImage() {} });
      return el;
    };
    globalThis.document = doc;
    globalThis.createImageBitmap = async () => ({ width: 3, height: 2, close() {} });
    return openSingleFile(doc);
  });
  t.after(() => { delete globalThis.document; delete globalThis.createImageBitmap; });
  await page.ready;
  const get = (name) => root.byClass("ribbon-" + name)[0];
  const range = get("gif-seek");
  get("file-comment").click();
  get("draft").value = "Check animation";
  get("draft").fire("input");
  range.value = "90";
  range.fire("input");
  assert.equal(get("gif-time").textContent, "0.090 / 0.450 s");
  assert.equal(get("counter").textContent, "1 / 1");
  get("save").click();
  let copied;
  Object.assign(env.win, { setTimeout, clearTimeout, navigator: { clipboard: { writeText(text) { copied = text; } } } });
  get("copy").click();
  assert.match(copied, /anim\.gif[\s\S]*Check animation/);
  assert.doesNotMatch(copied, /0\.090|0\.450|1\/2|frame|pixel/i);
  get("next-file").click();
  await page.ready;
  assert.equal(get("gif-seek"), undefined);
  get("picker").value = "0";
  get("picker").fire("change");
  await page.ready;
  assert.equal(get("gif-seek").value, "0");
});

test("binary files show their format, known sizes and exact byte change, wrapped under a long path", async (t) => {
  const pic = (size, format = "png") => ({ size, format, width: 4, height: 3, ...(format === "gif" && { frames: 2 }) });
  // Each case has the binary sides, the header text and, where given, the exact breakdown in the body.
  const cases = [
    [{ old: { size: 1000 }, new: { size: 1003 } }, "1,000 → 1,003 bytes · +3 bytes (+0.3%)", "Old: 1,000 bytesNew: 1,003 bytes"],
    [{ old: { size: 3 }, new: { size: 2 } }, "3 → 2 bytes · −1 byte (−33.3%)"],
    [{ old: { size: 4 }, new: { size: 5 } }, "4 → 5 bytes · +1 byte (+25%)"],
    [{ old: { size: 5 }, new: { size: 5 } }, "5 → 5 bytes · 0 bytes (0%)"],
    [{ old: { size: 0 }, new: { size: 4 } }, "0 → 4 bytes · +4 bytes"],
    [{ old: null, new: pic(9) }, "PNG · 9 bytes · +9 bytes", "New: PNG, 4 × 3 px, 9 bytes"],
    [{ old: pic(9), new: null }, "PNG · 9 bytes · −9 bytes", "Old: PNG, 4 × 3 px, 9 bytes"],
    [{ old: {}, new: { size: 7 } }, "New 7 bytes", "New: 7 bytes"],
    [{ old: { size: 7 }, new: {} }, "Old 7 bytes"],
    [{ old: {}, new: {} }, "", ""],
    // The ratio rounds to tenths exactly, with halves away from zero.
    [{ old: { size: 80 }, new: { size: 103 } }, "80 → 103 bytes · +23 bytes (+28.8%)"],
    [{ old: { size: 80 }, new: { size: 57 } }, "80 → 57 bytes · −23 bytes (−28.8%)"],
    [{ old: { size: 2000 }, new: { size: 2001 } }, "2,000 → 2,001 bytes · +1 byte (+0.1%)"],
    [{ old: { size: 2000 }, new: { size: 1999 } }, "2,000 → 1,999 bytes · −1 byte (−0.1%)"],
    // A format that only one side has says which side it is, in both directions.
    [{ old: pic(10), new: { size: 12 } }, "Old PNG · 10 → 12 bytes · +2 bytes (+20%)", "Old: PNG, 4 × 3 px, 10 bytesNew: 12 bytes"],
    [{ old: { size: 12 }, new: pic(10) }, "New PNG · 12 → 10 bytes · −2 bytes (−16.7%)"],
    [{ old: pic(156314, "gif"), new: pic(154260, "gif") }, "GIF · 156,314 → 154,260 bytes · −2,054 bytes (−1.3%)"],
    [{ old: pic(5, "jpeg"), new: pic(6, "webp") }, "JPEG → WebP · 5 → 6 bytes · +1 byte (+20%)"],
  ];
  const long = "bin/" + "long-".repeat(30);
  const files = cases.map(([binary], ordinal) => ({
    ordinal, kind: "summary", changes: 0, reason: "binary content", counts: null, binary,
    status: binary.old && binary.new ? "M" : binary.new ? "A" : "D",
    oldMode: binary.old ? "100644" : "000000", newMode: binary.new ? "100644" : "000000",
    oldName: long + ordinal, newName: long + ordinal,
  }));
  const { page, root } = setup(t, Buffer.from(JSON.stringify({ scope: { title: "Work" }, files })).toString("base64"), {});
  const [picker] = root.byTag("select");
  for (const [ordinal, [, text, breakdown]] of cases.entries()) {
    picker.value = String(ordinal);
    picker.fire("change");
    await page.ready;
    const delta = root.byClass("ribbon-delta")[0];
    assert.equal(delta.textContent, text);
    assert.equal(delta.hasClass("ribbon-binary"), true);
    // The body gives the reason and a breakdown by side, never the change again.
    const body = root.byClass("ribbon-comparison")[0].textContent;
    assert.doesNotMatch(body, /→|\(.*%\)/);
    if (breakdown !== undefined) assert.equal(body, "binary content" + breakdown);
    assert.ok(root.byClass("ribbon-path")[0].textContent.includes(long + ordinal));
  }
});

test("a damaged index explains the failure without mounting a viewer", (t) => {
  const { root, read } = setup(t, "?");
  assert.match(root.textContent, /index.*damaged/i);
  assert.equal(root.byClass("gr-viewer").length, 0);
  assert.deepEqual(read, []);
});
