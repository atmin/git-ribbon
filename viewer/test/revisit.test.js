import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { mount } from "../viewer.js";
import { reportMarkdown } from "../ribbon-markdown.js";
import { createReview } from "../../internal/report/comments.js";
import { mountFiles } from "../ribbon-reader.js";
import { startReport } from "../../internal/report/page.js";
import { fakeDom } from "./fake-dom.js";

// Binary entries follow the text files. Their previews load nothing, so a summary stays and an image fails.
const side = { size: 1, format: "png", width: 1, height: 1 };
const binaries = [
  { oldName: "a.bin", newName: "a.bin", kind: "summary", changes: 0, reason: "binary content", binary: { old: { size: 1 }, new: { size: 2 } } },
  { oldName: "p.png", newName: "p.png", kind: "image", changes: 1, binary: { old: side, new: side } },
];

async function setup(t, extra = [], markdown = false) {
  const env = fakeDom();
  const { doc } = env;
  const root = env.container();
  const records = [
    { oldName: "before", newName: "after", original: "one\nremoved\n" + "same\n".repeat(12), edits: [[1, 1, ""]] },
    { oldName: "huge", newName: "huge", reason: "large", excerpts: [
      { oldStart: 79, newStart: 79, oldCount: 1, newCount: 2, original: "line", edits: [[0, 1, "first\nend"]] },
    ] },
  ];
  if (markdown) {
    records[0] = { oldName: "old.md", newName: "new.md", original: "# Heading\n**removed**\r\n_context_\n", edits: [[1, 1, ""]] };
    records[1].oldName = records[1].newName = "huge.md";
  }
  const files = records.map(({ oldName, newName, excerpts }, ordinal) => ({
    oldName, newName, ordinal, kind: excerpts ? "excerpt" : "full", changes: 1, status: ordinal ? "M" : "R",
  }));
  files.push(...extra.map((b, i) => ({ ordinal: files.length + i, status: "M", oldMode: "100644", newMode: "100644", ...b })));
  const index = Buffer.from(JSON.stringify({ scope: { title: "Test" }, files })).toString("base64");
  const encoded = records.map((r) => gzipSync(JSON.stringify(r)).toString("base64"));
  doc.getElementById = (id) => {
    if (id === "ribbon") return root;
    return { textContent: id === "ribbon-index" ? index : encoded[id.at(-1)] };
  };
  const review = createReview();
  const page = startReport(doc, mountFiles, (area, record, options) => {
    area.clientWidth = 1000;
    return mount(area, record, { ...options, formatter: reportMarkdown });
  }, review, null, { filesOpen: false });
  t.after(() => {
    page.dispose();
    env.restore();
  });
  const all = (name, node = root) => node.byClass("ribbon-" + name);
  const get = (name, node) => all(name, node)[0];
  const type = (text) => {
    const field = get("draft");
    field.value = text;
    field.fire("input");
  };
  async function add(side, first, text, last = first) {
    const viewer = await page.ready;
    const row = viewer.lineAt(side, first);
    root.byClass("gr-viewer")[0].fire("pointerover", { target: row });
    const range = { startContainer: row, endContainer: viewer.lineAt(side, last) };
    doc.selection = { isCollapsed: first === last, rangeCount: 1, getRangeAt: () => range };
    row.byClass("gr-action")[0].click();
    doc.selection = { isCollapsed: true };
    type(text);
    get("save").click();
  }
  function choose(i, action = "revisit") {
    if (!get("list")) get("comments").click();
    const item = all("item")[i];
    get("list").fire("click", { target: get(action, item) });
  }
  function file(ordinal) {
    get("picker").value = String(ordinal);
    get("picker").fire("change");
    return page.ready;
  }
  await page.ready;
  return { env, page, review, root, all, get, type, add, choose, file, encoded };
}

test("a Markdown range survives unloading, source switches and a draft in Unified", async (t) => {
  const { page, get, type, add, choose, file, review } = await setup(t, [], true);
  assert.ok((await page.ready).rendered);
  await add("old", 2, "Keep this", 3);
  assert.equal(review.list()[0].excerpt, "**removed**\r\n_context_\n");
  await file(1);
  assert.ok(get("rendered").hidden);
  choose(0);
  const viewer = await page.ready;
  assert.ok(viewer.rendered);
  assert.ok(get("range", viewer.lineAt("old", 3)));
  get("rendered").click();
  get("unified").click();
  assert.ok(get("marker", viewer.lineAt("old", 2)));
  choose(0, "edit");
  type("Updated note");
  get("rendered").click();
  assert.ok(viewer.rendered);
  assert.equal(get("draft").value, "Updated note");
  get("save").click();
  assert.equal(review.list()[0].excerpt, "**removed**\r\n_context_\n");
  assert.equal(review.list()[0].text, "Updated note");
});

test("the count and compact list keep duplicates separate and use text for comments and paths", async (t) => {
  const { add, get, all, root, env, page } = await setup(t);
  assert.equal(get("count").textContent, "0");
  assert.equal(get("comments").getAttribute("aria-expanded"), "false");
  await add("new", 12, "unchanged");
  await add("old", 2, "<img src=x>");
  await add("old", 2, "second");
  assert.equal(get("count").textContent, "3");
  assert.equal(all("marker").length, 2);
  const row = (await page.ready).lineAt("old", 2);
  const marker = get("marker", row);
  assert.match(marker.getAttribute("aria-label"), /2 comments.*Old line 2/);
  get("comparison").fire("click", { target: marker });
  assert.equal(get("comments").getAttribute("aria-expanded"), "true");
  assert.equal(all("item").length, 3);
  assert.match(get("list-title").textContent, /2 comments on Old line 2/);
  assert.deepEqual(all("match"), all("item").slice(0, 2));
  assert.match(all("item")[0].textContent, /after.*before.*Old line 2.*<img src=x>/);
  assert.match(all("item")[1].textContent, /second/);
  assert.match(all("item")[2].textContent, /New line 12.*unchanged/);
  assert.equal(root.byTag("img").length, 0);
  assert.equal(get("revisit").focused, 1);
  assert.ok(env.doc.fire("keydown", { key: "Escape" }).defaultPrevented);
  assert.equal(get("comments").focused, 1);
  assert.equal(get("list"), undefined);
  get("comments").click();
  assert.equal(get("list-title").textContent, "Comments");
  assert.equal(all("match").length, 0);
});

test("revisit a deletion, unchanged context and an excerpt range across files and views", async (t) => {
  const { add, get, all, page, choose, file, env } = await setup(t);
  await add("old", 2, "why remove?");
  await add("new", 12, "context");
  await file(1);
  assert.equal(all("marker").length, 0);
  await add("new", 79, "excerpt", 80);
  choose(0);
  const viewer = await page.ready;
  assert.equal(get("picker").value, "0");
  assert.equal(get("list"), undefined);
  const removed = viewer.lineAt("old", 2);
  assert.ok(removed.scrolled.length);
  assert.ok(get("marker", removed));
  assert.equal(get("marker", viewer.lineAt("new", 2)), undefined);
  get("unified").click();
  choose(1);
  assert.equal(await page.ready, viewer, "same file keeps its viewer");
  const context = viewer.lineAt("new", 12);
  assert.equal(context, viewer.lineAt("old", 13));
  assert.ok(context.scrolled.length);
  assert.ok(get("range", context));
  get("split").click();
  assert.ok(get("range", viewer.lineAt("new", 12)));
  assert.equal(get("range", viewer.lineAt("old", 13)), undefined);
  env.resize(get("comparison"), 350);
  assert.equal(all("marker").length, 2);
  choose(2);
  const excerpt = await page.ready;
  assert.ok(excerpt.lineAt("new", 79).scrolled.length);
  for (const n of [79, 80]) assert.ok(get("range", excerpt.lineAt("new", n)));
  assert.equal(all("marker").length, 1);
  await file(0);
  assert.equal(all("marker").length, 2);
});

test("edit and cancel preserve the original side, ID and range and restore focus after resize", async (t) => {
  const { add, get, page, choose, type, file, review, env } = await setup(t);
  await add("old", 2, "original", 3);
  const [original] = review.list();
  await file(1);
  choose(0, "edit");
  const viewer = await page.ready;
  assert.equal(get("editor").getAttribute("aria-label"), "Edit comment");
  assert.equal(get("draft").value, "original");
  assert.equal(get("draft").focused, 2);
  assert.equal(get("old-side"), undefined);
  type("pending");
  assert.equal(get("comments").disabled, true);
  await file(1);
  assert.equal(get("picker").value, "0");
  get("comparison").fire("click", { target: get("marker") });
  assert.equal(get("list"), undefined);
  assert.equal(get("draft").value, "pending");
  get("cancel").click();
  assert.deepEqual(review.list(), [original]);
  choose(0, "edit");
  type("new text");
  env.resize(get("comparison"), 350);
  get("save").click();
  assert.deepEqual(review.list(), [{ ...original, text: "new text" }]);
  assert.equal(viewer.lineAt("old", 2).byClass("gr-action")[0].focused, 1);
  assert.equal(get("count").textContent, "1");
  get("comments").click();
  assert.match(get("item").textContent, /new text/);
});

test("delete one duplicate at a time, clear the last warning and release delegated listeners", async (t) => {
  const { add, get, all, page, choose, env, review } = await setup(t);
  await add("old", 2, "first");
  await add("old", 2, "other");
  const area = get("comparison");
  for (let i = 0; i < 5; i++) {
    get("comments").click();
    get("close-comments").click();
  }
  choose(0, "delete");
  const list = get("list");
  assert.equal(get("count").textContent, "1");
  assert.equal(all("marker").length, 1);
  assert.match(get("marker").getAttribute("aria-label"), /1 comment /);
  assert.equal(review.list()[0].text, "other");
  choose(0, "delete");
  assert.equal(get("count").textContent, "0");
  assert.equal(all("marker").length, 0);
  assert.equal(env.win.fire("beforeunload").defaultPrevented, false);
  page.dispose();
  assert.equal(area.listenerCount(), 0);
  assert.equal(list.listenerCount(), 0);
  assert.equal(env.doc.listenerCount(), 0);
});

test("a later choice supersedes an unfinished edit load and a damaged file leaves the list usable", async (t) => {
  const { add, get, all, page, choose, file, review, encoded } = await setup(t);
  await add("old", 2, "file zero");
  await file(1);
  await add("new", 80, "file one");
  choose(0, "edit");
  const late = page.ready;
  choose(1);
  const winner = await page.ready;
  assert.equal(await late, null);
  assert.equal(review.draft, null);
  assert.equal(get("picker").value, "1");
  assert.equal(all("marker").length, 1);
  assert.ok(get("marker", winner.lineAt("new", 80)));
  encoded[0] = "?";
  choose(0, "edit");
  assert.equal(await page.ready, null);
  assert.equal(review.draft, null);
  assert.match(get("comparison").textContent, /damaged/);
  assert.equal(get("comparison").all((e) => e.getAttribute("role") === "alert").length, 1);
  assert.equal(get("invalid"), undefined, "keep the loader's existing alert alone");
  assert.equal(get("comments").focused, 1);
  choose(1);
  assert.ok(await page.ready);
  assert.equal(get("count").textContent, "2");
});

test("a missing row reports the failed revisit and lets the reader reopen Comments", async (t) => {
  const { add, get, choose, page, review } = await setup(t);
  await add("old", 2, "source");
  const viewer = await page.ready;
  const lineAt = viewer.lineAt;
  viewer.lineAt = () => null;
  choose(0, "edit");
  assert.equal(get("invalid").getAttribute("role"), "alert");
  assert.match(get("invalid").textContent, /Old line 2/);
  assert.equal(get("comments").focused, 1);
  assert.equal(review.draft, null);
  viewer.lineAt = lineAt;
  choose(0);
  assert.equal(get("invalid"), undefined);
  assert.equal(review.count, 1);
});

test("file comments on a summary and a failed preview mix with line comments through every kind of visit", async (t) => {
  const { add, get, all, choose, file, type, review, page } = await setup(t, binaries);
  let field;
  const mark = (ordinal, text) => {
    get("file-comment").click();
    field = get("draft");
    type(text);
    get("save").click();
    assert.deepEqual([review.list().at(-1).ordinal, get("editor")], [ordinal, undefined]);
  };
  await add("old", 2, "line");
  for (const [ordinal, text] of [[2, "summary note"], [3, "image note"]]) {
    assert.equal(await file(ordinal), null);
    mark(ordinal, text);
  }
  assert.equal(get("count").textContent, "3");
  assert.equal(get("file-comment").focused, 2);
  get("comments").click();
  assert.equal(all("item").length, 3);
  assert.match(all("item")[1].textContent, /a\.bin.*File comment.*summary note/);
  assert.match(all("item")[2].textContent, /p\.png.*File comment.*image note/);

  // A revisit of a file comment leaves the loader's null result and returns to File comment.
  choose(1);
  assert.equal(await page.ready, null);
  assert.deepEqual([get("picker").value, review.draft, get("file-comment").focused], ["2", null, 3]);
  // Editing a failed preview, then cancelling, keeps the saved comment and the focus.
  const focused = field.focused;
  choose(2, "edit");
  assert.equal(await page.ready, null);
  assert.equal(get("editor").getAttribute("aria-label"), "Edit file comment");
  assert.match(get("location").textContent, /File comment/);
  assert.deepEqual([get("draft").value, get("draft").focused, get("comments").disabled], ["image note", focused + 1, true]);
  type("changed");
  get("cancel").click();
  assert.deepEqual([review.list()[2].text, get("file-comment").focused, get("editor")], ["image note", 4, undefined]);
  // A later choice supersedes an unfinished edit visit.
  choose(1, "edit");
  const late = page.ready;
  choose(0);
  assert.ok(await page.ready);
  assert.equal(await late, null);
  assert.deepEqual([get("picker").value, review.draft, get("editor")], ["0", null, undefined]);

  // Deleting one comment at a time ends with the hint for both kinds of target.
  choose(2, "delete");
  choose(1, "delete");
  choose(0, "delete");
  assert.equal(get("count").textContent, "0");
  assert.equal(get("no-comments").textContent, "Use + on a line or File comment on a binary file to add a comment.");
});

test("a short line range wraps as a unit after a long path", () => {
  const css = readFileSync(new URL("../../internal/report/page.css", import.meta.url), "utf8");
  assert.match(css, /\.ribbon-comment-line\s*\{[^}]*display: inline-block/);
});
