import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { fakeDom } from "./fake-dom.js";
import { createReview, formatReview } from "../../internal/report/comments.js";

const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const moduleText = [
  "../viewer.js", "../ribbon-markdown.js", "../ribbon-reader.js", "../../internal/report/comments.js", "../../internal/report/gif.js", "../../internal/report/images.js", "../../internal/report/page.js",
].map(source).join("\n");
const report = await import("data:text/javascript;base64," + Buffer.from(moduleText).toString("base64"));
const left = "a".repeat(40);
const right = "b".repeat(40);
const commit = { title: "Commit bbbbbbb", left, right, subject: "<unsafe>" };
const plain = { ordinal: 0, oldName: "lib/a.js", newName: "lib/a.js" };

function add(review, ordinal, side, first, last, order, excerpt, text) {
  const point = { ordinal, side, line: first, order };
  assert.ok(review.begin(point, { ...point, line: last }, () => excerpt));
  review.write(text);
  return review.save();
}

test("the documented deletion example includes its resolved parent and commit", () => {
  const scope = {
    title: "Commit 568b5aa",
    left: "4fd49911d6cfd319cb00a31c8f335edd1b9233d7",
    right: "568b5aa3cc8c984a6d7159e1c09d39c8fd4997cd",
  };
  const path = "internal/wiki/static/wiki.js";
  const review = createReview();
  add(review, 0, "old", 7, 7, 6, 'import { renderDiff } from "./diff.js";\n',
    "Can we keep the host independent of the scrolling geometry?");
  const files = [{ ordinal: 0, oldName: path, newName: path }];
  assert.equal(formatReview({ scope, files }, review.snapshot().comments), [
    "# Review of 568b5aa",
    "From `4fd49911d6cfd319cb00a31c8f335edd1b9233d7` to `568b5aa3cc8c984a6d7159e1c09d39c8fd4997cd`.",
    "## `internal/wiki/static/wiki.js`",
    "### Old line 7",
    '```\nimport { renderDiff } from "./diff.js";\n```',
    "Can we keep the host independent of the scrolling geometry?",
  ].join("\n\n") + "\n");
});

test("Markdown groups by file, keeps both rename paths, orders tied sides and preserves verbatim text", () => {
  const review = createReview();
  add(review, 1, "new", 41, 41, 5, "no LF", "  final note  ");
  add(review, 0, "new", 8, 8, 9, "context\n", "new");
  add(review, 0, "old", 9, 9, 9, "context\n", "old");
  add(review, 0, "old", 9, 9, 9, "context\n", "also old");
  add(review, 0, "old", 3, 4, 3, "a\r\n````code\r\n", "  first\n\n**verbatim**  ");
  const files = [plain, { ordinal: 1, oldName: "old\nname", newName: "new``file" }];
  assert.equal(formatReview({ scope: commit, files }, review.snapshot().comments), [
    "# Review of bbbbbbb",
    "From `" + left + "` to `" + right + "`.",
    "## `lib/a.js`",
    "### Old lines 3–4",
    "`````\na\r\n````code\r\n`````",
    "  first\n\n**verbatim**  ",
    "### Old line 9",
    "```\ncontext\n```",
    "old",
    "### Old line 9",
    "```\ncontext\n```",
    "also old",
    "### New line 8",
    "```\ncontext\n```",
    "new",
    '## `"old\\nname"` → ```"new``file"```',
    "### New line 41",
    "```\nno LF\n```",
    "*No newline at end of file.*",
    "  final note  ",
  ].join("\n\n") + "\n");
});

test("file comments come first under their path, keep duplicates and verbatim text and carry no bytes", () => {
  const review = createReview();
  const note = (ordinal, text) => {
    assert.ok(review.beginFile(ordinal));
    review.write(text);
    return review.save();
  };
  add(review, 1, "new", 2, 2, 0, "x\n", "line note");
  note(2, "picture");
  note(1, "same");
  note(1, "same");
  note(0, "  keep  \n\n**md**\n");
  const files = [plain, { ordinal: 1, oldName: "old\nname", newName: "new``file" }, { ordinal: 2, oldName: "img.png", newName: "img.png" }];
  const markdown = formatReview({ scope: commit, files }, review.snapshot().comments);
  assert.equal(markdown, [
    "# Review of bbbbbbb",
    "From `" + left + "` to `" + right + "`.",
    "## `lib/a.js`",
    "### File comment",
    "  keep  \n\n**md**\n",
    '## `"old\\nname"` → ```"new``file"```',
    "### File comment",
    "same",
    "### File comment",
    "same",
    "### New line 2",
    "```\nx\n```",
    "line note",
    "## `img.png`",
    "### File comment",
    "picture",
  ].join("\n\n") + "\n");
});

test("scope and paths distinguish working, staged, root, unborn and merge-base comparisons", () => {
  const review = createReview();
  add(review, 0, "old", 7, 7, 0, "text\n", "note");
  const { comments } = review.snapshot();
  const base = "`" + left + "`";
  const tip = "`" + right + "`";
  for (const [scope, title, detail] of [
    [{ title: "HEAD to working tree", left }, "HEAD to working tree", "HEAD " + base + "."],
    [{ title: "HEAD to index", left }, "HEAD to index", "HEAD " + base + "."],
    [{ title: "HEAD to index", left, leftEmpty: true, unborn: true }, "HEAD to index", "Empty tree " + base + " (unborn HEAD)."],
    [{ kind: "working", title: "Index to working tree", left: "" }, "Index to working tree", "From the index to the working tree."],
    [{ kind: "working", title: "HEAD to working tree", left }, '`"HEAD to working tree"`', "From " + base + " to the working tree."],
    [{ kind: "staged", title: "v1 to index", left }, '`"v1 to index"`', "From " + base + " to the index."],
    [{ kind: "staged", title: "Empty tree to index", left, leftEmpty: true, unborn: true }, "Empty tree to index", "From empty tree " + base + " to the index."],
    [{ ...commit, leftEmpty: true }, "bbbbbbb", "From empty tree " + base + " to " + tip + "."],
    [{ kind: "merge-base", title: "main...HEAD", left, right }, "`main...HEAD`", "From merge base " + base + " to " + tip + "."],
    [{ kind: "direct", title: "main..HEAD", left, right }, "`main..HEAD`", "From " + base + " to " + tip + "."],
    [{ kind: "working", title: "Merge base with main to working tree", left, leftMergeBase: true },
      '`"Merge base with main to working tree"`', "From merge base " + base + " to the working tree."],
    [{ kind: "staged", title: "Merge base with main to index", left, leftMergeBase: true },
      '`"Merge base with main to index"`', "From merge base " + base + " to the index."],
    [{ kind: "merge-base", title: "Merge base of main and HEAD", left, right },
      '`"Merge base of main and HEAD"`', "From merge base " + base + " to " + tip + "."],
    [{ kind: "direct", title: "v1..HEAD:sub", left, right, leftTree: true, rightTree: true },
      '`"v1..HEAD:sub"`', "From tree " + base + " to tree " + tip + "."],
    [{ kind: "staged", title: "tree-tag to index", left, leftTree: true },
      '`"tree-tag to index"`', "From tree " + base + " to the index."],
    [{ kind: "direct", title: "main^{/fix...a}..HEAD", left, right }, '`"main^{/fix...a}..HEAD"`', "From " + base + " to " + tip + "."],
  ]) {
    const text = formatReview({ scope, files: [plain] }, comments);
    assert.equal(text.split("\n\n## ")[0], "# Review of " + title + "\n\n" + detail);
  }
  for (const [name, heading] of [
    ["plain/世界.js", "`plain/世界.js`"],
    ["\t lead\\path \"", '`"\\t lead\\\\path \\""`'],
    ["x\u202eby", '`"x\\u202eby"`'],
    ["<img src=x>", '`"<img src=x>"`'],
  ]) {
    const text = formatReview({ scope: commit, files: [{ ...plain, oldName: name, newName: name }] }, comments);
    assert.equal(text.split("\n\n")[2], "## " + heading);
  }
});

test("the header shows both sides and identifies the merge base", async (t) => {
  for (const [kind, title, prefix] of [
    ["direct", "main..HEAD", ""],
    ["merge-base", "main...HEAD", "Merge base "],
  ]) {
    const { get } = await setup(t, undefined, plain, "before\n", { kind, title, left, right });
    const details = get("subject");
    assert.equal(get("scope").textContent, title);
    assert.equal(details?.textContent, prefix + "aaaaaaa to bbbbbbb");
    assert.equal(details?.getAttribute("title"), prefix + left + " to " + right);
  }
});

test("the header identifies the index, empty tree and named working comparison", async (t) => {
  for (const [scope, id] of [
    [{ kind: "working", title: "Index to working tree", left: "" }, undefined],
    [{ kind: "working", title: "HEAD to working tree", left }, left],
    [{ kind: "staged", title: "v1 to index", left }, left],
    [{ kind: "staged", title: "Empty tree to index", left, leftEmpty: true }, undefined],
  ]) {
    const { get } = await setup(t, undefined, plain, "before\n", scope);
    assert.equal(get("scope").textContent, scope.title);
    assert.equal(get("subject")?.textContent, id?.slice(0, 7));
    assert.equal(get("subject")?.getAttribute("title"), id);
  }
});

test("the header identifies trees and an explicit merge base", async (t) => {
  for (const [scope, detail, full] of [
    [{ kind: "direct", title: "tree-tag..HEAD:sub", left, right, leftTree: true, rightTree: true },
      "Tree aaaaaaa to tree bbbbbbb", "Tree " + left + " to tree " + right],
    [{ kind: "working", title: "Merge base with main to working tree", left, leftMergeBase: true },
      "Merge base aaaaaaa", "Merge base " + left],
    [{ kind: "staged", title: "tree-tag to index", left, leftTree: true },
      "Tree aaaaaaa", "Tree " + left],
  ]) {
    const { get } = await setup(t, undefined, plain, "before\n", scope);
    assert.equal(get("subject")?.textContent, detail);
    assert.equal(get("subject")?.getAttribute("title"), full);
  }
});

async function setup(t, writeText, first = plain, original = "before\r\n", scope = commit) {
  const env = fakeDom();
  const { doc, win } = env;
  const timers = new Map();
  let next = 0;
  win.setTimeout = (fn, delay) => {
    timers.set(++next, { fn, delay });
    return next;
  };
  win.clearTimeout = (id) => timers.delete(id);
  async function expire() {
    assert.equal(timers.size, 1);
    const [[id, { fn, delay }]] = timers;
    assert.ok(delay > 0 && delay <= 5000);
    timers.delete(id);
    fn();
    await new Promise(setImmediate);
  }
  win.navigator = writeText ? { clipboard: { writeText } } : {};
  const root = env.container();
  const files = [first, { ordinal: 1, oldName: "b.txt", newName: "b.txt" }].map((f) =>
    ({ ...f, kind: "full", changes: 1, status: f.oldName === f.newName ? "M" : "R" }));
  files.push({
    ordinal: 2, oldName: "pic.bin", newName: "pic.bin", kind: "summary", changes: 0, status: "M", reason: "binary content",
    oldMode: "100644", newMode: "100644", binary: { old: { size: 1 }, new: { size: 3 } },
  });
  const index = { scope, files };
  const encoded = Buffer.from(JSON.stringify(index)).toString("base64");
  const reads = [];
  doc.getElementById = (id) => {
    if (id === "ribbon") return root;
    if (id === "ribbon-index") return { textContent: encoded };
    reads.push(id);
    const data = { ...files[id.at(-1)], original, edits: [[0, 1, "after"]] };
    return { textContent: gzipSync(JSON.stringify(data)).toString("base64") };
  };
  const create = doc.createElement;
  doc.createElement = (tag) => {
    const node = create(tag);
    if (tag === "dialog") {
      node.showModal = () => { node.open = true; };
      node.close = () => { node.open = false; };
    }
    return node;
  };
  doc.selection.selectAllChildren = (node) => { doc.selected = node; };
  const review = createReview();
  const page = report.startReport(doc, report.mountFiles, (area, record, options) =>
    report.mount(area, record, { ...options, formatter: report.reportMarkdown }), review, null, { filesOpen: false });
  t.after(() => {
    page.dispose();
    env.restore();
  });
  await page.ready;
  const get = (name) => root.byClass("ribbon-" + name)[0];
  const open = async (side, text) => {
    const row = (await page.ready).lineAt(side, 1);
    root.byClass("gr-viewer")[0].fire("pointerover", { target: row });
    row.byClass("gr-action")[0].click();
    get("draft").value = text;
    get("draft").fire("input");
  };
  const warns = () => win.fire("beforeunload").defaultPrevented;
  const copy = async () => {
    get("copy").click();
    await new Promise(setImmediate);
  };
  return { page, review, root, get, open, copy, warns, env, reads, index, timers, expire };
}

test("copying from rendered Markdown preserves the original line and both paths of a rename", async (t) => {
  const writes = [];
  const names = { ordinal: 0, oldName: "before.markdown", newName: "after.md" };
  const original = "## **Read** [this](a.md)\r\n";
  const { get, page, open, copy, review } = await setup(t, async (text) => writes.push(text), names, original);
  assert.ok((await page.ready).rendered);
  await open("old", "Keep this link");
  get("save").click();
  assert.equal(review.list()[0].excerpt, original);
  await copy();
  assert.ok(writes[0].includes(names.oldName));
  assert.ok(writes[0].includes(names.newName));
  assert.ok(writes[0].includes(original));
});

test("copy is disabled while empty or editing, copies retained excerpts once, then clears the warning", async (t) => {
  const writes = [];
  const { get, open, copy, warns, page, reads, review, index, timers } = await setup(t, async (text) => writes.push(text));
  assert.ok(get("copy").disabled);
  await copy();
  await open("old", "first note");
  assert.ok(get("copy").disabled);
  await copy();
  get("save").click();
  assert.ok(warns());
  get("picker").value = "1";
  get("picker").fire("change");
  await page.ready;
  await open("new", "second note");
  assert.ok(get("copy").disabled);
  get("save").click();
  assert.ok(!get("copy").disabled);
  await copy();
  assert.deepEqual(writes, [formatReview(index, review.list())]);
  assert.equal(timers.size, 0);
  assert.deepEqual(reads, ["ribbon-file-0", "ribbon-file-1"]);
  assert.match(get("copy").textContent, /Copied/);
  assert.equal(warns(), false);
  await open("new", "an edit");
  assert.ok(warns());
  get("cancel").click();
  assert.equal(warns(), false);
});

test("a file comment warns, copies and falls back to manual copy like a line comment", async (t) => {
  const { get, page, copy, warns, review, index } = await setup(t, async () => { throw new Error("denied"); });
  get("picker").value = "2";
  get("picker").fire("change");
  await page.ready;
  get("file-comment").click();
  assert.ok(get("copy").disabled);
  get("draft").value = "  whole file  ";
  get("draft").fire("input");
  assert.ok(warns());
  get("save").click();
  assert.equal(get("file-comment").focused, 1);
  const expected = formatReview(index, review.list());
  assert.match(expected, /^## `pic\.bin`\n\n### File comment\n\n {2}whole file {2}\n$/m);
  await copy();
  assert.equal(get("markdown").textContent, expected);
  assert.ok(warns(), "showing the text alone keeps the warning");
  get("confirm-copy").click();
  assert.equal(warns(), false);
  // An edit that is still open when the page goes away leaves no warning behind.
  get("comments").click();
  get("list").fire("click", { target: get("edit") });
  assert.equal(get("editor").getAttribute("aria-label"), "Edit file comment");
  get("draft").value = "changed";
  get("draft").fire("input");
  assert.ok(warns());
  page.dispose();
  assert.equal(warns(), false);
});

test("denied clipboard and unsupported contexts offer the same complete, selected Markdown", async (t) => {
  const attempts = [];
  const { get, open, copy, warns, env, review, index, timers } = await setup(t, async (text) => {
    attempts.push(text);
    throw new Error("denied");
  });
  await open("old", "  <strong>please keep</strong>  ");
  get("save").click();
  const expected = formatReview(index, review.list());
  await copy();
  assert.deepEqual(attempts, [expected]);
  assert.ok(get("manual").open);
  assert.equal(timers.size, 0);
  assert.equal(get("markdown").textContent, expected);
  assert.equal(get("markdown").byTag("strong").length, 0);
  assert.equal(env.doc.selected, get("markdown"));
  env.doc.selected = null;
  assert.ok(env.doc.fire("keydown", { key: "a", ctrlKey: true }).defaultPrevented);
  assert.equal(env.doc.selected, get("markdown"), "Select All is restricted to the review text");
  assert.match(get("manual").textContent, /Ctrl\+C/);
  assert.ok(warns(), "showing the text alone keeps the warning");
  get("close-copy").click();
  assert.ok(warns());
  env.win.navigator = {};
  await copy();
  assert.equal(get("markdown").textContent, expected);
  get("manual").fire("cancel");
  assert.ok(warns());
  env.win.isSecureContext = false;
  env.win.navigator = { clipboard: { writeText: async (text) => attempts.push(text) } };
  await copy();
  assert.equal(attempts.length, 1, "an insecure context goes directly to manual copy");
  assert.equal(get("markdown").textContent, expected);
  get("confirm-copy").click();
  assert.equal(warns(), false);
  assert.ok(get("copy").focused);
});

test("a stale clipboard result never acknowledges new work, opens a stale dialog or leaks after disposal", async (t) => {
  const requests = [];
  const { get, page, open, copy, warns, env, review } = await setup(t, () =>
    new Promise((resolve, reject) => requests.push({ resolve, reject })));
  await open("old", "first");
  get("save").click();
  await copy();
  assert.ok(get("copy").disabled);
  await copy();
  assert.equal(requests.length, 1);
  await open("new", "changed");
  get("save").click();
  requests[0].resolve();
  await new Promise(setImmediate);
  assert.ok(warns());
  assert.doesNotMatch(get("copy").textContent, /Copied/);
  await copy();
  await open("new", "pending");
  requests[1].reject(new Error("denied"));
  await new Promise(setImmediate);
  assert.equal(get("manual"), undefined);
  assert.equal(review.draft.text, "pending");
  get("cancel").click();
  await copy();
  page.dispose();
  requests[2].reject(new Error("too late"));
  await new Promise(setImmediate);
  assert.equal(env.win.listenerCount(), 0);
  assert.equal(get("manual"), undefined);
});

test("manual confirmation applies only to the exact snapshot shown", async (t) => {
  const { get, open, copy, review, warns } = await setup(t);
  await open("old", "original");
  get("save").click();
  await copy();
  const [comment] = review.list();
  assert.ok(review.edit(comment.id));
  review.write("newer");
  review.save();
  get("confirm-copy").click();
  assert.ok(warns());
  assert.doesNotMatch(get("copy").textContent, /Copied/);
});

test("a hung write offers manual copy and late results cannot interfere with newer attempts", async (t) => {
  const requests = [];
  const { get, page, open, copy, warns, expire, timers } = await setup(t, (text) =>
    new Promise((resolve, reject) => requests.push({ text, resolve, reject })));
  await open("old", "first");
  get("save").click();
  await copy();
  assert.ok(get("copy").disabled);
  assert.equal(get("manual"), undefined);
  await expire();
  assert.equal(get("markdown").textContent, requests[0].text);
  assert.ok(warns());
  get("close-copy").click();
  await copy();
  requests[0].resolve();
  await new Promise(setImmediate);
  assert.ok(warns(), "a late success after timeout is not confirmation");
  assert.ok(get("copy").disabled, "the newer write remains in flight");
  await open("new", "updated");
  get("save").click();
  await expire();
  assert.equal(get("manual"), undefined, "a stale timeout cannot offer old text");
  assert.equal(get("copy").disabled, false);
  requests[1].reject(new Error("late rejection"));
  await new Promise(setImmediate);
  assert.equal(get("manual"), undefined);
  await copy();
  assert.equal(timers.size, 1);
  page.dispose();
  assert.equal(timers.size, 0);
});
