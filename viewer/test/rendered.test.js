import { test } from "node:test";
import assert from "node:assert/strict";
import { mount, maxBytes } from "../viewer.js";
import { fakeDom } from "./fake-dom.js";

function fixture(t) {
  const env = fakeDom();
  t.after(() => env.restore());
  return { ...env, root: env.container() };
}

const comparison = (original, after) => ({
  oldName: "before", newName: "after", original, edits: [[0, original.split(/(?<=\n)/).length, after]],
});

// Each fixture describes the spans of one source line. The stub supplies
// ranges only and has no dependency on the formatter in the report.
function row(block, ...parts) {
  let to = 0;
  const tokens = parts.map(([kind, text]) => {
    const from = to;
    to += text.length;
    return { kind, from, to };
  });
  return { block, tokens };
}

function literal(line, block = "paragraph") {
  const body = line.replace(/\r?\n$/, "");
  const parts = body ? [["text", body]] : [];
  if (line.length > body.length) parts.push(["break", line.slice(body.length)]);
  return row(block, ...parts);
}

const bold = (line) => row("h2", ["marker", "## "], ["syntax", "**"], ["strong", line.slice(5, -4)],
  ["syntax", "**"], ["break", "\r\n"]);

test("both layouts intersect source word marks with formatted spans and keep source coordinates for actions", (t) => {
  const { root, doc, resize } = fixture(t);
  const old = "## **Small red fox**\r\n";
  const next = "## **Small blue fox**\r\n";
  const lines = [];
  const actions = [];
  const h = mount(root, comparison(old + "last", next + "last"), {
    formatter(side) {
      lines.push(side);
      return [bold(side[0]), literal(side[1])];
    },
    rendered: true, onLineAction: (ranges) => actions.push(ranges),
  });
  const marker = doc.createElement("button");
  h.setMarkers([{ side: "new", line: 2, element: marker }]);
  assert.equal(h.rendered, true);
  assert.equal(h.renderError, "");
  h.activate(0);
  for (const width of [720, 719, 900]) {
    resize(root, width);
    assert.equal(h.view, width >= 720 ? "split" : "unified");
    assert.equal(h.changes, 1);
    assert.equal(h.active, 0);
    for (const [side, kind, color] of [["old", "del", "red"], ["new", "add", "blue"]]) {
      const first = h.lineAt(side, 1);
      const [heading] = first.byClass("gr-text");
      assert.equal(heading.getAttribute("role"), "heading");
      assert.equal(heading.getAttribute("aria-level"), "2");
      assert.equal(heading.textContent, "Small " + color + " fox");
      const [mark] = heading.byTag("strong")[0].byClass("gr-word-" + kind);
      assert.equal(mark.textContent, color);
      assert.deepEqual(h.locate(mark), { side, line: 1 });
      assert.equal(h.rangeText(side, 1, 2), (side === "old" ? old : next) + "last");
      const last = h.lineAt(side, 2);
      assert.equal(last.byClass("gr-eof").length, 1);
      const range = { startContainer: mark, endContainer: last.byClass("gr-text")[0], endOffset: 3 };
      doc.selection = { rangeCount: 1, isCollapsed: false, getRangeAt: () => range };
      assert.ok(h.focusLine(side, 1));
      first.byClass("gr-action")[0].click();
      assert.deepEqual(actions.at(-1).map((r) => [r.side, r.first, r.last]), [[side, 1, 2]]);
    }
    assert.ok(h.lineAt("new", 2).contains(marker));
    assert.equal(h.setRendered(false), false);
    assert.equal(h.lineAt("old", 1).byClass("gr-text")[0].textContent, old.slice(0, -1));
    assert.equal(h.setRendered(true), true);
    assert.equal(h.active, 0);
    assert.ok(h.lineAt("new", 2).contains(marker));
  }
  assert.deepEqual(lines, [[old, "last"], [next, "last"]]);
  h.dispose();
  assert.equal(h.setRendered(true), false);
});

test("a format switch keeps the top pinned and ignores scroll clamping during Split measurement", (t) => {
  const { root, doc, win, flush } = fixture(t);
  const c = { oldName: "old", newName: "new", original: "line\n".repeat(10), edits: [[6, 1, "first\n"], [2, 1, "last\n"]] };
  const rect = (top, height, width = 300, left = 0) => ({ top, bottom: top + height, left, right: left + width, width, height });
  win.innerHeight = 100;
  doc.rectOf = (node) => {
    const height = root.byClass("gr-rendered").length ? 30 : 20;
    // The browser can clamp the scroll when layout first reads the new body.
    if (node.hasClass("gr-bands")) win.scrollY = Math.min(win.scrollY, 10 * height - win.innerHeight);
    const top = -win.scrollY;
    if (node.hasClass("gr-line")) return rect(top + Number(node.getAttribute("data-index")) * height, height);
    if (node.hasClass("gr-gap")) return rect(top, 10 * height, 50, 300);
    return rect(top, 10 * height, node.hasClass("gr-side") ? 300 : 650);
  };
  const active = [];
  const h = mount(root, c, { trackScroll: true, onActiveChange: (i) => active.push(i),
    formatter: (lines) => lines.map((line) => literal(line)) });
  flush();
  h.activate(0);
  h.setRendered(true);
  flush();
  assert.equal(win.scrollY, 0);
  win.scrollY = 160;
  h.activate(0);
  h.setRendered(false);
  win.fire("scroll");
  flush();
  assert.ok(win.scrollY <= 100);
  assert.equal(h.active, 0);
  assert.deepEqual(active, [0]);
  win.scrollBy(0, 100 - win.scrollY);
  flush();
  assert.equal(h.active, 1, "an actual scroll still tracks the last edit");
});

test("one pixel of delayed rounding keeps a Markdown jump but small scrolls accumulate", (t) => {
  const { root, doc, win, flush } = fixture(t);
  const c = { oldName: "old", newName: "new", original: "one\nkeep\ntwo\n", edits: [[0, 1, "a\n"], [1, 1, "b\n"]] };
  // Rounding moves the top of a short section just past the sticky header.
  doc.rectOf = (node) => {
    const row = node.hasClass("gr-urow");
    const top = 296.5 - win.scrollY + (row ? node.parent.children.indexOf(node) * 20 : 0);
    const height = row ? 20 : 100;
    return { top, bottom: top + height, height };
  };
  const h = mount(root, c, { trackScroll: true, view: "unified", rendered: true,
    formatter: (lines) => lines.map((line) => literal(line)) });
  for (const [rendered, start, step] of [[true, 0, 1], [false, 1, -1]]) {
    h.setRendered(rendered);
    win.scrollY = 296 + start;
    h.activate(start);
    win.scrollBy(0, step);
    flush();
    assert.equal(h.active, start, "the delayed correction cannot override a jump");
    win.scrollBy(0, step);
    flush();
    assert.equal(h.active, 1 - start, "two single-pixel steps still move the selection");
  }
});

test("a host coordinating Markdown reflow gets one layout switch outside the resize callback", (t) => {
  const { root, resize, flush, frames, live } = fixture(t);
  const c = comparison("old", "new");
  const h = mount(root, c, {
    rendered: true, trackScroll: true, ownsScroll: () => false,
    formatter: (lines) => lines.map((line) => literal(line)),
  });
  flush();
  resize(root, 700);
  resize(root, 610);
  assert.equal(h.view, "split", "a redraw inside ResizeObserver can resize its own container");
  assert.equal(frames.size, 1);
  resize(root, 740);
  flush();
  assert.equal(h.view, "split", "the latest width wins");
  resize(root, 650);
  flush();
  assert.equal(h.view, "unified");
  resize(root, 750);
  assert.equal(h.view, "unified");
  h.dispose();
  assert.equal(frames.size, 0);
  assert.equal(live().length, 0);
});

test("folding never hides context from the formatter or changes the address of a formatted row", (t) => {
  const { root } = fixture(t);
  const original = "~~~\n" + "raw\n".repeat(12) + "before\n~~~\n";
  let calls = 0;
  const h = mount(root, { oldName: "old", newName: "new", original, edits: [[13, 1, "after\n"]] }, {
    fold: true, rendered: true, formatter(lines) {
      calls++;
      assert.equal(lines.length, 15);
      return lines.map((line) => literal(line, line === "~~~\n" ? "fence" : "code"));
    },
  });
  for (const view of ["split", "unified"]) {
    h.setView(view);
    assert.equal(h.lineAt("new", 1), null);
    assert.equal(h.lineAt("new", 14).byClass("gr-md-code").length, 1);
    assert.ok(h.reveal("new", 1));
    assert.equal(h.lineAt("new", 1).byClass("gr-md-fence").length, 1);
    assert.ok(h.rangeText("new", 1, 14).endsWith("after\n"));
    root.byClass("gr-fold-button")[0].click();
  }
  assert.equal(calls, 2);
});

test("format-only edits, wrapped lines and blank lines offer one keyboard button at the original edit", (t) => {
  const { root } = fixture(t);
  const c = { oldName: "a", newName: "b", original: "one\nkeep\n*a*\nkeep\nline wrap\nkeep\n",
    edits: [[0, 1, "two\n"], [1, 1, "_a_\n"], [1, 1, "line\nwrap\n"], [1, 0, "\n"]] };
  const formatter = (lines) => lines.map((line) => /^[*_]/.test(line)
    ? row("paragraph", ["syntax", "*"], ["em", "a"], ["syntax", "*"], ["break", "\n"]) : literal(line));
  const indices = [];
  const h = mount(root, c, { formatter, rendered: true, onViewMarkup: (index) => indices.push(index) });
  for (const view of ["split", "unified"]) {
    h.setView(view);
    assert.equal(h.changes, 4);
    assert.equal(h.lineAt("new", 3).byTag("em")[0].textContent, "a");
    const buttons = root.byClass("gr-markup");
    assert.equal(buttons.length, 3);
    for (const button of buttons) {
      assert.equal(button.tag, "button");
      assert.equal(button.getAttribute("aria-label"), "View markup");
      button.click();
    }
    assert.deepEqual(indices.splice(0), [1, 2, 3]);
    h.setRendered(false);
    assert.equal(root.byClass("gr-markup").length, 0);
    assert.equal(h.lineAt("new", 3).byClass("gr-text")[0].textContent, "_a_");
    h.setRendered(true);
  }
});

test("structural context stays addressable while changed fences and table separators stay visible", (t) => {
  const { root } = fixture(t);
  const c = { oldName: "a", newName: "b", original: "```js\n```\n---|---\n```\n---|---\n",
    edits: [[3, 2, "~~~\n---|--:\n"]] };
  const formatter = (lines) => lines.map((line) => line.includes("|") ? {
    ...row("separator", ["marker", line.slice(0, 4)], ["marker", line.slice(4, 7)], ["break", "\n"]),
    cells: [{ from: 0, to: 4, align: "left" }, { from: 4, to: 7, align: "left" }],
  } : row("fence", ["marker", line.slice(0, -1)], ["break", "\n"]));
  const h = mount(root, c, { formatter, rendered: true });
  for (const view of ["split", "unified"]) {
    h.setView(view);
    const text = (line) => h.lineAt("new", line).byClass("gr-text")[0].textContent;
    assert.deepEqual([1, 2, 3, 4, 5].map(text), ["js", "", "", "~~~", "---|--:"]);
    assert.equal(h.rangeText("new", 1, 3), "```js\n```\n---|---\n");
    assert.equal(h.lineAt("new", 3).byClass("gr-md-rule").length, 1);
  }
});

test("table cells, links, images and code stay inert and keep destination-only marks", (t) => {
  const { root } = fixture(t);
  const line = (path) => "[label](" + path + ")|<img>";
  const h = mount(root, comparison(line("old"), line("new")), {
    rendered: true, formatter([source]) {
      const r = row("table", ["syntax", "["], ["link", "label"], ["syntax", "]("], ["destination", "old"],
        ["syntax", ")|"], ["code", "<img>"]);
      return [{ ...r, cells: [{ from: 0, to: 13, align: "left" }, { from: 13, to: source.length, align: "right" }] }];
    },
  });
  for (const view of ["split", "unified"]) {
    h.setView(view);
    assert.equal(root.byClass("gr-cell").length, 4);
    const [label, code] = h.lineAt("new", 1).byClass("gr-cell");
    assert.equal(label.textContent, "label (new)");
    assert.equal(label.byClass("gr-word-add")[0].textContent, "new");
    assert.equal(code.byTag("code")[0].textContent, "<img>");
    assert.ok(code.hasClass("gr-align-right"));
    for (const tag of ["img", "a", "script"]) assert.equal(root.byTag(tag).length, 0);
    assert.equal(root.byClass("gr-markup").length, 0);
  }
});

test("a link and its displayed plain text offer View markup at the same edit", (t) => {
  const { root } = fixture(t);
  const c = comparison("[Read](u)", "Read (u)");
  const formatter = ([line]) => [line.startsWith("[")
    ? row("paragraph", ["syntax", "["], ["link", "Read"], ["syntax", "]("], ["destination", "u"], ["syntax", ")"])
    : literal(line)];
  const h = mount(root, c, { rendered: true, formatter });
  for (const view of ["split", "unified"]) {
    h.setView(view);
    assert.deepEqual(root.byClass("gr-text").map((el) => el.textContent), ["Read (u)", "Read (u)"]);
    assert.equal(root.byClass("gr-markup").length, 1);
  }
});

test("table padding edits still offer source when cell text is unchanged", (t) => {
  const { root } = fixture(t);
  const c = comparison("a|b", " a | b ");
  const formatter = ([line]) => {
    const [a, b] = line.split("|");
    return [{ ...row("table", ["text", a], ["syntax", "|"], ["text", b]), cells: [
      { from: 0, to: a.length + 1, align: "left" }, { from: a.length + 1, to: line.length, align: "right" },
    ] }];
  };
  const h = mount(root, c, { rendered: true, formatter });
  assert.equal(root.byClass("gr-markup").length, 1);
  root.byClass("gr-markup")[0].click();
  assert.equal(h.rendered, false);
  assert.equal(h.active, 0);
});

test("exceptions and malformed ranges fall back to source on both sides", (t) => {
  const { root } = fixture(t);
  for (const wrong of [
    () => { throw Error("failed"); }, () => null, () => [], () => [row("constructor", ["text", "new"])],
    () => [row("paragraph", ["<img>", "new"])], () => [row("paragraph", ["text", "ne"])],
    () => [row("paragraph", ["break", "new"])], () => [{ block: "paragraph", tokens: [{ kind: "text", from: 1, to: 3 }] }],
    () => [{ ...literal("new", "table"), cells: [{ from: 0, to: 3, align: "url" }] }],
    () => [row("paragraph")], () => [row("paragraph", ["text", ""], ["text", "new"])],
  ]) {
    const h = mount(root, comparison("old", "new"), { rendered: true, formatter: ([source]) =>
      source === "old" ? [literal(source)] : wrong() });
    assert.equal(h.rendered, false);
    assert.ok(h.renderError);
    assert.equal(h.setRendered(true), false);
    assert.deepEqual(root.byClass("gr-text").map((e) => e.textContent), ["old", "new"]);
    h.dispose();
  }
});

test("a formatter can handle an empty side but cannot exceed either token budget", (t) => {
  const { root } = fixture(t);
  const formatter = (lines) => lines.map((line) => row("paragraph",
    ...line.split("").map((c) => [c === "\n" ? "break" : "text", c])));
  for (const [size, count, fits] of [[511, 64, true], [512, 1, false], [511, 65, false]]) {
    const text = ("x".repeat(size) + "\n").repeat(count);
    const h = mount(root, { oldName: "", newName: "file", original: "", edits: [[0, 0, text]] },
      { rendered: true, formatter });
    assert.equal(h.rendered, fits);
    assert.equal(h.rangeText("new", 1, count), text);
    h.dispose();
  }
});

test("the viewer never formats raw input, excerpts or oversized sides", (t) => {
  const { root } = fixture(t);
  let calls = 0;
  for (const input of [
    { oldText: "old", newText: "new" }, { original: "old", edits: [[0, 1, "x".repeat(maxBytes + 1)]] },
    { reason: "large", excerpts: [{ oldStart: 1, newStart: 1, oldCount: 1, newCount: 1, original: "a", edits: [[0, 1, "b"]] }] },
  ]) {
    const h = mount(root, { oldName: "old", newName: "new", ...input }, { rendered: true, formatter() { calls++; } });
    h.setView("unified");
    assert.equal(h.setRendered(true), false);
    assert.equal(h.renderError, "");
    h.dispose();
  }
  assert.equal(calls, 0);
});

test("a native drag across the divider keeps both ends in the starting pane in either direction", (t) => {
  const { root, doc, win } = fixture(t);
  const formatter = (side) => side.map((line) => literal(line));
  const h = mount(root, comparison("old\nleft", "new\nright"), { formatter });
  for (const rendered of [true, false]) {
    h.setRendered(rendered);
    const split = root.byClass("gr-split")[0];
    for (const side of ["old", "new"]) {
      const old = side === "old";
      const other = old ? "new" : "old";
      for (const first of [1, 2]) {
        const last = 3 - first;
        const text = (name, number) => h.lineAt(name, number).byClass("gr-text")[0];
        const from = text(side, first);
        const to = text(side, last);
        const top = 20 * last;
        const left = old ? 50 : 550;
        doc.rectOf = (node) => ({ left, right: left + 300, top, bottom: top + 20 });
        const anchorNode = from.children[0];
        const focusNode = text(other, last).children[0];
        const offset = old ? to.textContent.length : 0;
        const point = (x, y) => {
          assert.ok(left <= x && x < left + 300);
          assert.equal(y, top + 10);
          return to.children[0];
        };
        doc.caretPositionFromPoint = old ? (x, y) => ({ offsetNode: point(x, y), offset }) : undefined;
        doc.caretRangeFromPoint = old ? undefined : (x, y) => ({ startContainer: point(x, y), startOffset: offset });
        let result;
        doc.selection = { anchorNode, focusNode, rangeCount: 1, isCollapsed: false,
          getRangeAt: () => ({}), extend: (node, end) => { result = [node, end]; } };
        split.fire("pointerdown", { isPrimary: true, target: from, pointerId: 7 });
        const event = { pointerId: 7, clientX: old ? 650 : 100, clientY: top + 10 };
        win.fire("pointermove", event);
        win.fire("pointerup", event);
        assert.equal(result?.[0], to.children[0]);
        assert.equal(result?.[1], offset);
        result = null;
        doc.fire("selectionchange");
        assert.equal(result, null, "Find and other selections stay native");
      }
    }
  }
  h.dispose();
  assert.equal(win.listenerCount(), 0);
  assert.equal(doc.listenerCount(), 0);
});

test("a vertical drag into another file stops at the first or last line of the starting pane", (t) => {
  const { root, doc, win } = fixture(t);
  const h = mount(root, comparison("old\none\ntwo", "new\nthree\nfour"));
  const other = mount(root, comparison("old", "new"));
  const [split] = root.byClass("gr-split");
  doc.rectOf = (node) => {
    const top = 100 + 20 * Number(node.closest(".gr-line").getAttribute("data-index"));
    return { left: 30, right: 330, top, bottom: top + 20 };
  };
  for (const side of ["old", "new"]) {
    for (const up of [false, true]) {
      const anchor = h.lineAt(side, 2).byClass("gr-text")[0];
      const edge = h.lineAt(side, up ? 1 : 3).byClass("gr-text")[0];
      edge.childNodes = edge.children;
      const outside = other.lineAt(side, 1).byClass("gr-text")[0];
      const result = [];
      doc.caretPositionFromPoint = () => ({ offsetNode: outside, offset: 0 });
      doc.selection = {
        anchorNode: anchor, focusNode: edge, rangeCount: 1, isCollapsed: false, getRangeAt: () => ({}),
        extend(node, offset) {
          result.push([node, offset]);
          this.focusNode = node;
          this.focusOffset = offset;
        },
      };
      split.fire("pointerdown", { isPrimary: true, target: anchor, pointerId: 7 });
      const event = { pointerId: 7, clientX: 75, clientY: up ? 70 : 190 };
      win.fire("pointermove", event);
      assert.equal(result.length, 0, "a native endpoint inside the pane stays untouched");
      doc.selection.focusNode = outside;
      doc.fire("selectionchange");
      win.fire("pointerup", event);
      assert.equal(result.length, 1);
      assert.equal(result[0][0], edge);
      assert.equal(result[0][1], up ? 0 : edge.childNodes.length);
      doc.selection.focusNode = outside;
      doc.fire("selectionchange");
      assert.equal(result.length, 1, "other selections after release stay untouched");
    }
  }
});

test("dragging across an expanded end fold excludes the opposite pane only during that selection", (t) => {
  const { root, doc, win } = fixture(t);
  const c = { oldName: "a", newName: "b", original: "one\n" + "tail\n".repeat(12), edits: [[0, 1, "two\n"]] };
  const h = mount(root, c, { fold: true, formatter: (lines) => lines.map((line) => literal(line)) });
  for (const rendered of [true, false]) {
    h.setRendered(rendered);
    h.reveal("new", 12);
    const split = root.byClass("gr-split")[0];
    for (const side of ["old", "new"]) {
      const first = h.lineAt(side, 1).byClass("gr-text")[0];
      const last = h.lineAt(side, 11).byClass("gr-text")[0];
      split.fire("pointerdown", { isPrimary: true, target: first, pointerId: 7 });
      assert.ok(!split.hasClass("gr-select-" + (side === "old" ? "new" : "old")));
      const range = { startContainer: first, endContainer: last };
      doc.selection = { rangeCount: 1, isCollapsed: false, getRangeAt: () => range };
      doc.fire("selectionchange");
      win.fire("pointerup", { pointerId: 7 });
      assert.ok(split.hasClass("gr-select-" + side));
    }
    doc.selection = { isCollapsed: true };
    doc.fire("selectionchange");
    assert.ok(!split.hasClass("gr-select-new"));
  }
});
