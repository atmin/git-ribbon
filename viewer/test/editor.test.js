import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { createReview, formatReview } from "../../internal/report/comments.js";
import { reportPrism } from "../../internal/report/prism.js";
import { mountFiles } from "../ribbon-reader.js";
import { startReport } from "../../internal/report/page.js";
import { mount } from "../viewer.js";
import { fakeDom } from "./fake-dom.js";

const full = { original: "one\ngone\nthree\r\nfour\nlast", edits: [[1, 1, ""]] };
const reduced = {
  reason: "large",
  excerpts: [
    { oldStart: 71, oldCount: 2, newStart: 71, newCount: 1, original: "gone\ncontext\n", edits: [[0, 1, ""]] },
    { oldStart: 80, oldCount: 1, newStart: 79, newCount: 1, original: "old", edits: [[0, 1, "added"]] },
  ],
};

async function setup(t, record = full, prism) {
  const env = fakeDom();
  const { doc, win } = env;
  const root = env.container();
  const names = { oldName: record.oldName ?? "before", newName: record.newName ?? "after" };
  const files = [0, 1].map((ordinal) => ({
    ...names, ordinal, kind: record.excerpts ? "excerpt" : "full", changes: record.excerpts ? 2 : 1, status: "R",
  }));
  const index = Buffer.from(JSON.stringify({ scope: { title: "Work" }, files })).toString("base64");
  const file = gzipSync(JSON.stringify({ ...names, ...record })).toString("base64");
  doc.getElementById = (id) => id === "ribbon" ? root : { textContent: id === "ribbon-index" ? index : file };
  const review = createReview();
  const page = startReport(doc, mountFiles, (area, record, options) => {
    area.clientWidth = 1000;
    return mount(area, record, { ...options, prism });
  }, review, null, { filesOpen: false });
  t.after(() => {
    page.dispose();
    env.restore();
  });
  const viewer = await page.ready;
  const get = (name) => root.byClass("ribbon-" + name)[0];
  const hover = (side, line) => {
    const row = viewer.lineAt(side, line);
    root.byClass("gr-viewer")[0].fire("pointerover", { target: row.byClass("gr-text")[0] });
    return row.byClass("gr-action")[0];
  };
  const select = (a, b) => {
    const text = (row) => row.byClass("gr-text")[0];
    const range = { startContainer: text(a), endContainer: text(b) };
    doc.selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => range };
  };
  const type = (text) => {
    const field = get("draft");
    field.value = text;
    field.fire("input");
  };
  const key = (key, extra = {}) => doc.fire("keydown", { key, target: get("draft"), ...extra }).defaultPrevented;
  const warns = () => win.fire("beforeunload").defaultPrevented;
  return { env, page, root, viewer, get, hover, select, type, key, warns, review };
}

test("hover opens a floating editor and Escape restores the line action", async (t) => {
  const { root, viewer, get, hover, key, type, review, warns, env } = await setup(t);
  env.flush();
  const rows = root.byClass("gr-line");
  const paths = root.byClass("gr-band");
  const action = hover("old", 2);
  assert.match(action.getAttribute("aria-label"), /comment.*old line 2/i);
  assert.equal(warns(), false);
  action.click();
  assert.equal(get("editor").getAttribute("role"), "dialog");
  assert.match(get("editor").textContent, /Old line 2/);
  assert.match(get("editor").textContent, /tab.*warning/i);
  assert.equal(get("draft").focused, 1);
  assert.equal(get("save").disabled, true);
  assert.equal(warns(), false);
  type("pending");
  assert.equal(warns(), true);
  assert.equal(key("Escape", { isComposing: true }), false);
  assert.equal(key("Enter"), false);
  assert.equal(review.draft.text, "pending");
  assert.equal(viewer.lineAt("old", 2), rows[1]);
  assert.deepEqual(root.byClass("gr-line"), rows);
  assert.deepEqual(root.byClass("gr-band"), paths);
  assert.equal(key("Escape"), true);
  assert.equal(get("editor"), undefined);
  assert.equal(review.count, 0);
  assert.equal(warns(), false);
  assert.equal(action.focused, 1);
  assert.deepEqual(action.focusOptions, { preventScroll: true });
});

test("a text report has no file comment and keeps its line hint and editor layout", async (t) => {
  const { get, hover, review } = await setup(t);
  assert.equal(get("filenav").hidden, true);
  get("comments").click();
  assert.equal(get("no-comments").textContent, "Use + on a line to add a comment.");
  get("close-comments").click();
  hover("new", 1).click();
  assert.equal(get("editor").getAttribute("aria-label"), "Add comment");
  assert.equal(review.draft.file, undefined);
  assert.match(get("location").textContent, /New line 1/);
});

test("one keyboard stop per pane moves between lines, saves, and cleans up", async (t) => {
  const { root, get, type, review, warns, env, page, viewer } = await setup(t);
  const actions = root.byClass("gr-action");
  assert.equal(actions.length, 2);
  const button = actions[1];
  button.fire("focus");
  const at = viewer.locate(button).line;
  assert.ok(button.fire("keydown", { key: "ArrowDown" }).defaultPrevented);
  assert.equal(viewer.locate(button).line, at + 1);
  assert.ok(button.fire("keydown", { key: "ArrowUp" }).defaultPrevented);
  button.click(); // Native Enter activation.
  type("  keep spaces  ");
  get("save").click();
  assert.equal(review.list()[0].text, "  keep spaces  ");
  assert.equal(review.list()[0].side, "new");
  assert.equal(review.list()[0].first, at);
  assert.equal(warns(), true);
  assert.equal(get("picker").disabled, false);
  page.dispose();
  assert.equal(button.listenerCount(), 0);
  assert.equal(env.win.listenerCount(), 0);
  assert.equal(env.doc.listenerCount(), 0);
  assert.equal(env.frames.size, 0);
});

test("the selected text anchors whole lines and protects a draft across navigation, scroll and resize", async (t) => {
  const { root, viewer, get, hover, select, type, key, review, env, page } = await setup(t);
  select(viewer.lineAt("new", 2), viewer.lineAt("new", 4));
  const button = hover("new", 4);
  assert.ok(button.fire("mousedown").defaultPrevented, "a mouse click must preserve the selection");
  button.click();
  assert.match(get("editor").textContent, /New lines 2–4/);
  type("draft");
  assert.ok(get("picker").disabled);
  get("picker").value = "1";
  get("picker").fire("change");
  get("next").click();
  env.doc.selection = { isCollapsed: true };
  env.doc.fire("keydown", { key: "ArrowRight" });
  assert.equal(get("picker").value, "0");
  assert.equal(await page.ready, viewer);
  env.win.scrollBy(0, 30);
  env.resize(get("comparison"), 350);
  env.flush();
  assert.equal(viewer.view, "unified");
  assert.equal(get("draft").value, "draft");
  assert.equal(key("Enter", { metaKey: true }), true);
  const [comment] = review.list();
  assert.equal(comment.excerpt, "three\r\nfour\nlast");
  assert.equal(comment.ordinal, 0);
  assert.equal(comment.order, 2);
  assert.equal(root.byClass("gr-action").length, 1);
  assert.equal(viewer.lineAt("new", 2).byClass("gr-action")[0].focused, 1);
  env.doc.fire("keydown", { key: "ArrowRight" });
  assert.notEqual(await page.ready, viewer);
});

test("opening a comment keeps the Unified outline and original line addresses", async (t) => {
  const { viewer, hover, get, review, key } = await setup(t, reduced);
  assert.ok(viewer.goTo(1));
  const old = viewer.lineAt("old", 80);
  const added = viewer.lineAt("new", 79);
  function checkRows() {
    assert.equal(viewer.lineAt("old", 80), old);
    assert.equal(viewer.lineAt("new", 79), added);
    for (const row of [old, added]) {
      assert.equal(row.getAttribute("data-block"), "1");
      assert.ok(row.hasClass("gr-block-change") && row.hasClass("gr-active"));
      assert.equal(row.hasClass("gr-first"), row === old);
      assert.equal(row.hasClass("gr-last"), row === added);
    }
  }
  checkRows();
  const action = hover("old", 80);
  action.click();
  assert.match(get("editor").textContent, /Old line 80/);
  const { side, first, last, excerpt } = review.draft;
  assert.deepEqual({ side, first, last, excerpt }, { side: "old", first: 80, last: 80, excerpt: "old" });
  checkRows();
  assert.ok(key("Escape"));
  assert.equal(action.focused, 1);
  assert.deepEqual(viewer.locate(action), { side: "old", line: 80 });
  checkRows();
});

test("Unified context offers both sides with their own numbers and retains draft text", async (t) => {
  const { get, hover, viewer, select, type, key, review } = await setup(t);
  viewer.setView("unified");
  select(viewer.lineAt("new", 2), viewer.lineAt("new", 3));
  hover("new", 2).click();
  assert.match(get("editor").textContent, /Old lines 3–4/);
  assert.match(get("editor").textContent, /New lines 2–3/);
  type("about old context");
  const location = get("editor").classes;
  get("old-side").click();
  assert.deepEqual(get("editor").classes, location, "choosing a side keeps the editor in place");
  assert.equal(get("old-side").getAttribute("aria-pressed"), "true");
  assert.equal(review.draft.text, "about old context");
  assert.ok(key("Enter", { ctrlKey: true }));
  assert.deepEqual(review.list()[0], {
    id: 1, ordinal: 0, order: 2, first: 3, last: 4, side: "old", text: "about old context", excerpt: "three\r\nfour\n",
  });
});

test("a split crossing, a Unified gap and a mixed replacement cannot attach a misleading range", async (t) => {
  const a = await setup(t);
  a.select(a.viewer.lineAt("old", 2), a.viewer.lineAt("new", 2));
  a.hover("old", 2).click();
  assert.equal(a.review.draft, null);
  const b = await setup(t, reduced);
  const { viewer, select, hover, review, type, get } = b;
  select(viewer.lineAt("old", 72), viewer.lineAt("old", 80));
  hover("old", 80).click();
  assert.equal(review.draft, null);
  select(viewer.lineAt("old", 80), viewer.lineAt("new", 79));
  hover("new", 79).click();
  assert.equal(review.draft, null);
  select(viewer.lineAt("old", 71), viewer.lineAt("old", 72));
  hover("old", 71).click();
  assert.equal(review.draft.excerpt, "gone\ncontext\n");
  type("skip");
  get("cancel").click();
  assert.equal(review.draft, null);
});

test("a host marker survives a layout switch without new tab stops, raw views remain inert", async (t) => {
  const { viewer, env } = await setup(t);
  const marker = env.doc.createElement("span");
  viewer.setMarkers([{ side: "old", line: 3, element: marker }]);
  assert.ok(viewer.lineAt("old", 3).contains(marker));
  viewer.setView("unified");
  assert.ok(viewer.lineAt("old", 3).contains(marker));
  viewer.setMarkers([]);
  assert.ok(!viewer.lineAt("old", 3).contains(marker));
  const raw = env.container();
  const h = mount(raw, { oldName: "a", newName: "b", oldText: "old", newText: "new" }, { controls: false });
  assert.equal(raw.byTag("button").length, 0);
  assert.equal(h.focusLine("old", 1), false);
  h.dispose();
  const css = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
  assert.match(css("../viewer.css"), /\.gr-action\s*\{[^}]*position: absolute/);
  assert.match(css("../../internal/report/page.css"), /\.ribbon-editor\s*\{[^}]*position: fixed/);
});

test("keyboard focus reveals the line under a sticky header and scrolling leaves it there", async (t) => {
  const { root, env, viewer } = await setup(t);
  const [action] = root.byClass("gr-action");
  env.doc.rectOf = (node) => {
    if (node.hasClass("ribbon-header")) return { height: 100 };
    if (node === action) return { top: 20, bottom: 40 };
  };
  env.doc.activeElement = action;
  action.fire("focus");
  assert.ok(action.scrolled.length, "the native tab target must be visible");
  const row = viewer.lineAt("old", 3);
  const before = viewer.locate(action);
  root.byClass("gr-viewer")[0].fire("pointerover", { target: row });
  assert.deepEqual(viewer.locate(action), before, "a stationary pointer after scroll cannot steal keyboard focus");
});

test("a range ending at the start of the next row excludes that untouched row", async (t) => {
  const { viewer, hover, env, review } = await setup(t);
  const text = (line) => viewer.lineAt("new", line).byClass("gr-text")[0];
  const range = { startContainer: text(1), endContainer: text(3), endOffset: 0 };
  env.doc.selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => range };
  hover("new", 1).click();
  assert.equal(review.draft.last, 2);
});

test("token selections keep exact comment ranges", async (t) => {
  const names = { oldName: "a.js", newName: "a.js" };
  const changed = 'const msg = "keep green pear";\r\n';
  const context = "let café = 2;\r\n";
  const last = "const result = 3;";
  const record = {
    ...names, original: 'const msg = "keep red apple";\r\n' + context + last,
    edits: [[0, 1, changed]],
  };
  const { viewer, hover, env, review, get, type } = await setup(t, record, reportPrism);
  // A real range points at text inside a span. Supply the two browser
  // links that the small fake DOM omits while walking up to the line.
  function leaf(line, role) {
    const span = viewer.lineAt("new", line).byClass("gr-syntax-" + role)[0];
    assert.ok(span, role);
    const text = span.children[0];
    text.parentElement = span;
    span.parentElement = span.parent;
    span.previousSibling = span.parent.children[span.parent.children.indexOf(span) - 1];
    return text;
  }
  for (const [view, endRole, end] of [["split", "keyword", 2], ["unified", "literal", 3]]) {
    viewer.setView(view);
    const range = { startContainer: leaf(1, "string"), endContainer: leaf(3, endRole), endOffset: 0 };
    assert.deepEqual(viewer.locate(range.startContainer), { side: "new", line: 1 });
    env.doc.selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => range };
    const action = hover("new", 1);
    action.click();
    assert.equal(review.draft.side, "new");
    assert.equal(review.draft.first, 1);
    assert.equal(review.draft.last, end);
    const excerpt = changed + context + (end === 3 ? last : "");
    assert.equal(viewer.rangeText("new", 1, end), excerpt);
    assert.equal(review.draft.excerpt, excerpt);
    type(view);
    get("save").click();
    assert.equal(action.focused, 1);
    env.doc.selection = { isCollapsed: true };
  }
  const markdown = formatReview({ scope: { title: "Work", left: "a".repeat(40) }, files: [names] }, review.list());
  assert.ok(markdown.includes("### New lines 1–2\n\n```\n" + changed + context + "```"));
  assert.ok(markdown.includes("### New lines 1–3\n\n```\n" + changed + context + last + "\n```\n\n*No newline at end of file.*"));
  assert.ok(!markdown.includes("gr-syntax"));
});

test("whitespace excerpts copy exact rows from the selected side", async (t) => {
  const { viewer, hover, get, type, review } = await setup(t, {
    reason: "whitespace filtering shows only changed lines",
    excerpts: [
      { oldStart: 2, oldCount: 1, newStart: 2, newCount: 1, original: "old\r\n", edits: [[0, 1, "new\r\n"]] },
      { oldStart: 4, oldCount: 1, newStart: 4, newCount: 1, original: "last", edits: [[0, 1, "last!"]] },
    ],
  });
  assert.equal(viewer.lineAt("old", 3), null);
  assert.equal(viewer.lineAt("new", 3), null);
  for (const [side, line, excerpt] of [["old", 2, "old\r\n"], ["new", 2, "new\r\n"], ["new", 4, "last!"]]) {
    hover(side, line).click();
    assert.equal(review.draft.side, side);
    assert.equal(review.draft.first, line);
    assert.equal(review.draft.excerpt, excerpt);
    type(side + " text");
    get("save").click();
  }
  const markdown = formatReview({ scope: { title: "Work", left: "a".repeat(40) }, files: [{ oldName: "before", newName: "after" }] }, review.list());
  assert.ok(markdown.includes("### Old line 2\n\n```\nold\r\n```"));
  assert.ok(markdown.includes("### New line 2\n\n```\nnew\r\n```"));
  assert.ok(markdown.includes("### New line 4\n\n```\nlast!\n```\n\n*No newline at end of file.*"));
});

test("one omitted line still breaks an otherwise consecutive Unified range", async (t) => {
  const [a, b] = reduced.excerpts;
  const { viewer, select, hover, review, get } = await setup(t, {
    ...reduced, excerpts: [a, { ...b, oldStart: 74, newStart: 73 }],
  });
  const button = hover("old", 74);
  select(viewer.lineAt("old", 72), viewer.lineAt("old", 74));
  let attempts = 0;
  const begin = review.begin;
  review.begin = (...args) => { attempts++; return begin(...args); };
  button.click();
  assert.equal(attempts, 0, "the viewer must exclude a range across even one omitted line");
  assert.equal(review.draft, null);
  assert.equal(get("editor"), undefined);
  assert.equal(get("invalid").getAttribute("role"), "alert");
});

test("an unavailable excerpt cannot open an editor", async (t) => {
  const { viewer, hover, get } = await setup(t);
  viewer.setView("unified");
  viewer.rangeText = () => null;
  hover("new", 2).click();
  assert.equal(get("editor"), undefined);
  assert.ok(get("invalid"));
});

test("a failed side switch preserves the original draft and warning", async (t) => {
  const { viewer, hover, review, get, type, warns } = await setup(t);
  viewer.setView("unified");
  hover("new", 2).click();
  type("keep me");
  const original = review.draft;
  viewer.rangeText = () => null;
  get("old-side").click();
  assert.equal(review.draft, original);
  assert.equal(get("new-side").getAttribute("aria-pressed"), "true");
  assert.equal(get("draft").value, "keep me");
  assert.equal(warns(), true);
  get("save").click();
  assert.deepEqual(review.list(), [{ ...original, id: 1 }]);
});

test("hovering, opening and resizing preserve measured split positions and band paths", async (t) => {
  const { env, root, hover, get } = await setup(t);
  const rect = (top, width, height, left = 0) => ({ top, bottom: top + height, left, right: left + width, width, height });
  const shift = (e) => parseFloat(e.style.transform?.slice(11)) || 0;
  env.doc.rectOf = (node) => {
    const top = 100 - env.win.scrollY;
    if (node.hasClass("gr-side")) return rect(top + shift(node), 350, (node.children.length - 1) * 20);
    if (node.hasClass("gr-body")) return rect(top, 770, parseFloat(node.style.height) || 100);
    if (node.hasClass("gr-gap")) return rect(top, 70, 100, 350);
    if (node.hasClass("gr-bands")) return env.doc.rectOf(node.parent);
    if (node.hasClass("gr-line") || node.hasClass("gr-end")) {
      const row = node.parent.children.indexOf(node);
      return rect(top + shift(node.parent) + row * 20, 350, node.hasClass("gr-end") ? 0 : 20);
    }
  };
  function positions() {
    env.win.fire("resize");
    env.flush();
    return {
      rows: root.byClass("gr-line").map((row) => row.getBoundingClientRect().top),
      paths: root.byClass("gr-bands")[0].children.map((path) => path.getAttribute("d")),
    };
  }
  const before = positions();
  const nodes = [...root.byClass("gr-line"), ...root.byClass("gr-bands")[0].children];
  assert.equal(before.paths.length, 3);
  assert.match(before.paths[0], /^M350 /);
  assert.equal(before.paths[2], "M770 20.5H420");
  assert.equal(before.rows[1] - before.rows[0], 20);
  const action = hover("old", 2);
  assert.deepEqual(positions(), before);
  action.click();
  assert.deepEqual(positions(), before);
  env.resize(get("comparison"), 770);
  assert.deepEqual(positions(), before);
  const after = [...root.byClass("gr-line"), ...root.byClass("gr-bands")[0].children];
  nodes.forEach((node, i) => assert.equal(after[i], node));
});
