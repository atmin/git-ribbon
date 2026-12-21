// Tests of prepared input: the viewer shows edits that a host supplies and never compares the lines again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { diffRows, mount, preparedLines, wordBudget } from "../viewer.js";
import { fakeDom } from "./fake-dom.js";

function withDom(fn) {
  const env = fakeDom();
  try {
    return fn(env);
  } finally {
    env.restore();
  }
}

// prep builds a prepared comparison. An edit is [keep, remove, inserted text]; the lines after the last edit are kept.
const prep = (original, edits) => ({ oldName: "a.txt", newName: "b.txt", original, edits });
// The raw algorithm keeps the first x here. The supplied edits remove the first two lines and keep the last x.
const repeated = () => prep("x\ny\nx\n", [[0, 2, ""]]);

const rows = (root, cls) => root.byClass(cls);
const urows = (root) => root.byClass("gr-urow");
const kindOf = (row) => ["add", "del", "same"].find((k) => row.hasClass(`gr-${k}`));
const num = (row, i) => row.byClass("gr-num")[i].getAttribute("data-n");

test("preparedLines rebuilds both sides from the edits", () => {
  const p = preparedLines(repeated());
  assert.deepEqual(p.oldLines, ["x\n", "y\n", "x\n"]);
  assert.deepEqual(p.newLines, ["x\n"]);
  assert.deepEqual(p.blocks.map((b) => [b.kind, b.old, b.new]), [["del", { from: 0, to: 2 }, { from: 0, to: 0 }]]);
  assert.deepEqual(p.ops.map((o) => o.kind), ["-", "-", " "]);
});

test("a prepared change differs from the raw match in both views", () => {
  withDom((env) => {
    const wide = env.container(1000);
    const h = mount(wide, repeated());
    assert.equal(h.view, "split");
    assert.equal(h.changes, 1);
    const old = rows(wide, "gr-old").filter((r) => r.hasClass("gr-line"));
    assert.deepEqual(old.map((r) => r.hasClass("gr-del")), [true, true, false]);
    const fresh = rows(wide, "gr-new").filter((r) => r.hasClass("gr-line"));
    assert.deepEqual(fresh.map((r) => r.hasClass("gr-same")), [true]);

    h.setView("unified");
    const u = urows(wide);
    assert.deepEqual(u.map(kindOf), ["del", "del", "same"]);
    assert.deepEqual(u.map((r) => [r.getAttribute("data-old"), r.getAttribute("data-new")]), [["1", null], ["2", null], ["3", "1"]]);
    assert.equal(wide.byClass("gr-diff").length, 0, "the raw patch is not drawn");
    // The raw algorithm would keep the first x instead.
    assert.equal(diffRows("a", "b", "x\ny\nx\n", "x\n")[3].kind, "same");
    assert.equal(h.changes, 1);
  });
});

test("Unified shows every line with both numbers, drawn from data attributes", () => {
  withDom((env) => {
    const c = env.container(500);
    const lines = Array.from({ length: 30 }, (_, i) => `l${i + 1}\n`).join("");
    const h = mount(c, prep(lines, [[14, 1, "new\n"]]));
    assert.equal(h.view, "unified");
    const u = urows(c);
    assert.equal(u.length, 31);
    assert.equal(kindOf(u[14]), "del");
    assert.equal(kindOf(u[15]), "add");
    assert.deepEqual([num(u[0], 0), num(u[0], 1)], ["1", "1"]);
    assert.deepEqual([num(u[14], 0), num(u[14], 1)], ["15", ""]);
    assert.deepEqual([num(u[15], 0), num(u[15], 1)], ["", "15"]);
    assert.deepEqual([num(u[30], 0), num(u[30], 1)], ["30", "30"]);
    for (const r of u) assert.equal(r.byClass("gr-text")[0].textContent.includes("\n"), false);
    assert.equal(u[0].textContent, "l1", "numbers and signs add no text to a copy");
  });
});

test("one outline spans old and new Unified rows", () => {
  withDom((env) => {
    const c = env.container(719);
    const h = mount(c, prep("old 1\nold 2\nkept\nnext\nremoved\n", [[0, 2, "new\n"], [1, 0, "added\n"], [1, 1, ""]]));
    assert.equal(h.changes, 3);
    const edges = () => urows(c).map((row) => [
      row.getAttribute("data-block"), row.classes.find((name) => name.startsWith("gr-block-")),
      row.hasClass("gr-first"), row.hasClass("gr-last"),
    ]);
    const expected = [
      ["0", "gr-block-change", true, false],
      ["0", "gr-block-change", false, false],
      ["0", "gr-block-change", false, true],
      [null, undefined, false, false],
      ["1", "gr-block-add", true, true],
      [null, undefined, false, false],
      ["2", "gr-block-del", true, true],
    ];
    assert.deepEqual(edges(), expected);
    assert.deepEqual(urows(c).map(kindOf), ["del", "del", "add", "same", "add", "same", "del"]);
    assert.equal(c.byClass("gr-anchor").length, 0);
    const marker = env.doc.createElement("button");
    const old = h.lineAt("old", 2);
    h.setMarkers([{ side: "old", line: 2, element: marker }]);
    assert.ok(old.contains(marker));
    assert.ok(h.goTo(0));
    const selected = () => c.byClass("gr-active").map((row) => h.locate(row));
    assert.deepEqual(selected(), [{ side: "old", line: 1 }, { side: "old", line: 2 }, { side: "new", line: 1 }]);
    assert.ok(h.goTo(1));
    assert.deepEqual(selected(), [{ side: "new", line: 3 }]);
    assert.equal(h.lineAt("old", 2), old);
    assert.deepEqual(edges(), expected);
    env.resize(c, 720);
    assert.equal(h.view, "split");
    assert.ok(h.goTo(2));
    env.resize(c, 719);
    assert.equal(h.view, "unified");
    assert.deepEqual(selected(), [{ side: "old", line: 5 }]);
    assert.deepEqual(edges(), expected);
    assert.ok(h.lineAt("old", 2).contains(marker));
    assert.equal(h.rangeText("old", 1, 2), "old 1\nold 2\n");
  });
});

test("goTo, active callbacks and line lookup work in both views", () => {
  withDom((env) => {
    const calls = [];
    const c = env.container(1000);
    const h = mount(c, prep("a\nb\nc\nd\ne\nf\ng\nh\n", [[1, 1, "B\n"], [3, 1, ""]]), { onActiveChange: (i, n) => calls.push([i, n]) });
    assert.equal(h.changes, 2);
    assert.equal(h.active, -1);
    assert.equal(h.goTo(2), false);
    assert.equal(h.goTo(-1), false);
    assert.equal(h.goTo(1.5), false);
    assert.equal(h.goTo(1), true);
    assert.deepEqual(calls, [[1, 2]]);
    assert.equal(h.active, 1);
    const split = h.lineAt("old", 5);
    assert.equal(split.getAttribute("data-index"), "4");
    assert.equal(h.lineAt("old", 0), null);
    assert.equal(h.lineAt("old", 9), null);
    assert.equal(h.lineAt("side", 1), null);
    assert.deepEqual(h.locate(split.byClass("gr-text")[0]), { side: "old", line: 5 });

    h.setView("unified");
    assert.deepEqual(calls, [[1, 2]], "a view change is not a navigation");
    assert.equal(h.active, 1);
    const active = urows(c).filter((r) => r.hasClass("gr-active"));
    assert.deepEqual(active.map((r) => r.getAttribute("data-old")), ["6"], "the active change survives the view change");
    assert.equal(h.goTo(0), true);
    assert.deepEqual(calls.at(-1), [0, 2]);
    const jumped = urows(c)[1];
    assert.equal(jumped.getAttribute("data-old"), "2");
    assert.equal(jumped.scrolled.length, 1, "Unified scrolls the first row of the change into view");
    assert.deepEqual(urows(c).filter((r) => r.hasClass("gr-active")).map((r) => r.getAttribute("data-old") || "+" + r.getAttribute("data-new")), ["2", "+2"]);

    // Context rows answer to both numbers; other rows answer to their own side.
    assert.equal(h.lineAt("old", 1), h.lineAt("new", 1));
    assert.equal(h.lineAt("old", 2).getAttribute("data-old"), "2");
    assert.equal(h.lineAt("new", 2).getAttribute("data-new"), "2");
    assert.notEqual(h.lineAt("old", 2), h.lineAt("new", 2));
    assert.equal(h.lineAt("new", 8), null, "the new side has seven lines");
    assert.equal(h.lineAt("new", 7).getAttribute("data-old"), "8");
    // A context row is on both sides: locate names the new line and adds oldLine.
    assert.deepEqual(h.locate(h.lineAt("old", 1).byClass("gr-text")[0]), { side: "new", line: 1, oldLine: 1 });
    assert.deepEqual(h.locate(h.lineAt("old", 2)), { side: "old", line: 2 });
    assert.deepEqual(h.locate(h.lineAt("new", 2)), { side: "new", line: 2 });
    assert.equal(h.locate(c), null);

    h.dispose();
    assert.equal(h.goTo(0), false);
    assert.equal(calls.length, 2);
  });
});

test("raw Unified is unchanged and has no change targets", () => {
  withDom((env) => {
    const c = env.container(500);
    const h = mount(c, { oldName: "a", newName: "b", oldText: "a\nb\n", newText: "a\nc\n" });
    assert.equal(h.view, "unified");
    assert.equal(c.byClass("gr-diff").length, 1);
    assert.equal(urows(c).length, 0);
    assert.equal(c.byClass("gr-first").length + c.byClass("gr-last").length, 0);
    assert.equal(h.goTo(0), false);
    assert.equal(h.changes, 0);
    assert.equal(h.lineAt("old", 1), null);
    assert.equal(h.locate(c.byClass("gr-row")[0]), null);
  });
});

test("malformed prepared input is rejected before anything is drawn", () => {
  withDom((env) => {
    const bad = [
      [prep("a\n", null), TypeError],
      [{ oldName: "a", newName: "b", edits: [] }, TypeError],
      [prep(7, []), TypeError],
      [prep("a\n", [1]), TypeError],
      [prep("a\n", [[0, 1]]), TypeError],
      [prep("a\n", [[0, 1, "", 0]]), TypeError],
      [prep("a\n", [[0, 1, 5]]), TypeError],
      [prep("a\n", [["0", 1, ""]]), TypeError],
      [prep("a\n", [[0.5, 1, ""]]), RangeError],
      [prep("a\n", [[-1, 1, ""]]), RangeError],
      [prep("a\n", [[0, -1, "x\n"]]), RangeError],
      [prep("a\n", [[0, 0, ""]]), RangeError],
      [prep("a\n", [[2, 0, "x\n"]]), RangeError],
      [prep("a\nb\n", [[0, 3, ""]]), RangeError],
      [prep("a\nb\nc\n", [[0, 1, "x\n"], [0, 1, "y\n"]]), RangeError],
      [prep("a\nb\n", [[1, 1, "x\n"], [1, 1, "y\n"]]), RangeError],
      [prep("a\nb\n", [[0, 1, "x"]]), RangeError],
      [prep("a", [[1, 0, "b\n"]]), RangeError],
    ];
    for (const [input, kind] of bad) {
      const c = env.container(1000);
      assert.throws(() => mount(c, input), kind, JSON.stringify(input));
      assert.equal(c.children.length, 0);
      assert.equal(env.live().length, 0);
    }
    assert.doesNotThrow(() => mount(env.container(1000), prep("a\nb\nc\n", [[0, 1, "x\n"], [1, 1, "y\n"]])));
  });
});

test("newline-only changes and empty sides", () => {
  withDom((env) => {
    // "a" gains a final newline: one removed and one added line that differ only by the newline.
    const c = env.container(1000);
    const h = mount(c, prep("a", [[0, 1, "a\n"]]));
    assert.equal(h.changes, 1);
    assert.equal(c.byClass("gr-eof").length, 1, "only the old side lacks a final newline");
    h.setView("unified");
    assert.deepEqual(urows(c).map(kindOf), ["del", "add"]);
    assert.equal(c.byClass("gr-eof").length, 1);
    assert.equal(urows(c)[0].byClass("gr-eof").length, 1);

    // A line that loses its final newline.
    const d = env.container(500);
    mount(d, prep("a\nb\n", [[1, 1, "b"]]));
    assert.equal(urows(d)[2].byClass("gr-eof").length, 1);
    assert.equal(urows(d)[1].byClass("gr-eof").length, 0);

    // An addition to an empty file and a deletion that empties a file.
    const e = env.container(500);
    const added = mount(e, prep("", [[0, 0, "a\nb\n"]]));
    assert.deepEqual(urows(e).map(kindOf), ["add", "add"]);
    assert.deepEqual(urows(e).map((r) => r.getAttribute("data-old")), [null, null]);
    assert.equal(added.changes, 1);
    const f = env.container(500);
    mount(f, prep("a\nb\n", [[0, 2, ""]]));
    assert.deepEqual(urows(f).map(kindOf), ["del", "del"]);
    const split = env.container(1000);
    const gone = mount(split, prep("a\n", [[0, 1, ""]]));
    assert.equal(gone.lineAt("new", 1), null);
    assert.equal(gone.lineAt("old", 1).hasClass("gr-del"), true);
    // Both sides empty, and an unchanged file.
    const g = env.container(500);
    assert.equal(mount(g, prep("", [])).changes, 0);
    assert.equal(urows(g).length, 0);
    const k = env.container(500);
    mount(k, prep("a\nb\n", []));
    assert.deepEqual(urows(k).map(kindOf), ["same", "same"]);
  });
});

test("a changed phrase has one mark in prepared Split and Unified", () => {
  withDom((env) => {
    function check(old, next, removed, added) {
      const h = mount(env.container(), prep(old, [[0, 1, next]]));
      for (const view of ["split", "unified"]) {
        h.setView(view);
        for (const [side, kind, line, expected] of [["old", "del", old, removed], ["new", "add", next, added]]) {
          const [text] = h.lineAt(side, 1).byClass("gr-text");
          assert.equal(text.textContent, line.endsWith("\n") ? line.slice(0, -1) : line);
          assert.equal(h.rangeText(side, 1, 1), line);
          assert.deepEqual(text.byClass("gr-word-" + kind).map((mark) => mark.textContent), expected, view + " " + JSON.stringify(line));
        }
      }
      h.dispose();
    }
    const a = "café   θεός\t水\u00a0α\u2003fin";
    const b = "crème   κόσμος\t雨\u00a0β\u2003début";
    check("  " + a + "!\r\n", "  " + b + "!\r\n", [a], [b]);
    check("old name", "new label", ["old name"], ["new label"]);
    check("old name\n", "new label", ["old name"], ["new label"]);
    check("old name", "new label\n", ["old name"], ["new label"]);
    check("old name\r\n", "new label\n", ["old name\r"], ["new label"]);
    check("old name\n", "new label\r\n", ["old name"], ["new label\r"]);
    check("same  word\n", "same\tword\n", ["  "], ["\t"]);
    for (const gap of [", ", " kept ", " \u0301", "\f", "\v", "\r", "\u2028", "\u2029", "\ufeff"]) {
      check("left" + gap + "right\n", "up" + gap + "down\n", ["left", "right"], ["up", "down"]);
    }
  });
});

test("painting a phrase respects the shared word budget", () => {
  withDom((env) => {
    const long = "x ".repeat(wordBudget);
    const old = long + "\nold name\n";
    const next = "short\nnew label\n";
    const c = env.container();
    const h = mount(c, prep(old, [[0, 2, next]]));
    for (const view of ["split", "unified"]) {
      h.setView(view);
      assert.equal(c.byClass("gr-word").length, 0);
      assert.equal(h.rangeText("old", 1, 2), old);
      assert.equal(h.rangeText("new", 1, 2), next);
    }
  });
});

test("prepared text stays inert and words are marked inside paired lines", () => {
  withDom((env) => {
    const c = env.container(1000);
    const hostile = "<img src=x onerror=alert(1)>\n";
    mount(c, prep("old word here\n", [[0, 1, hostile.replace("\n", " word there\n")]]));
    assert.equal(c.byTag("img").length, 0);
    assert.ok(c.textContent.includes("<img src=x onerror=alert(1)> word there"));
    assert.ok(c.byClass("gr-word").length > 0);
  });
});

test("raw and prepared fields cannot be mixed, but unrelated metadata is allowed", () => {
  withDom((env) => {
    const mixed = [
      { ...repeated(), oldText: "x\n" },
      { ...repeated(), newText: "x\n" },
      { oldName: "a", newName: "b", oldText: "a\n", newText: "b\n", edits: [] },
      { oldName: "a", newName: "b", oldText: "a\n", newText: "b\n", original: "a\n" },
    ];
    for (const input of mixed) {
      const c = env.container(1000);
      assert.throws(() => mount(c, input), TypeError);
      assert.equal(c.children.length, 0);
      assert.equal(env.live().length, 0);
    }
    const prepared = mount(env.container(1000), { ...repeated(), id: 7, meta: { any: "thing" } });
    assert.equal(prepared.changes, 1);
    const raw = mount(env.container(500), { oldName: "a", newName: "b", oldText: "a\n", newText: "b\n", id: 7 });
    assert.equal(raw.view, "unified");
  });
});

test("Unified lineAt needs whole numbers like split", () => {
  withDom((env) => {
    const h = mount(env.container(500), prep("a\nb\n", [[1, 1, "c\n"]]));
    assert.equal(h.view, "unified");
    assert.ok(h.lineAt("old", 1));
    for (const bad of ["1", 1.5, NaN, null, true, [1]]) assert.equal(h.lineAt("old", bad), null, String(bad));
    assert.equal(h.lineAt("old", 0), null);
    assert.equal(h.lineAt("new", 4), null);
  });
});

test("the active change stays marked when Unified becomes split", () => {
  withDom((env) => {
    const c = env.container(500);
    const h = mount(c, prep("a\nb\nc\nd\ne\nf\n", [[1, 1, "B\n"], [3, 1, "D\n"]]));
    assert.equal(h.view, "unified");
    assert.equal(h.goTo(1), true);
    assert.equal(urows(c).filter((r) => r.hasClass("gr-active")).length, 2);
    env.resize(c, 1000);
    assert.equal(h.view, "split");
    assert.equal(h.active, 1);
    assert.equal(urows(c).length, 0);
    const marked = rows(c, "gr-active");
    assert.ok(marked.length > 0, "the split view marks the active change");
    assert.equal(h.goTo(0), true);
    assert.ok(rows(c, "gr-active").length > 0);
    assert.notDeepEqual(rows(c, "gr-active"), marked);
  });
});

test("prepared input over a limit gives Unified, with no observer or split work", () => {
  withDom((env) => {
    const many = "x\n".repeat(10000);
    const c = env.container(1000);
    const h = mount(c, prep(many, [[0, 0, "y\n"]]));
    assert.equal(h.view, "unified");
    assert.equal(env.watching(c).length, 0);
    assert.equal(urows(c).length, 10001);
    assert.equal(h.changes, 1);
    assert.equal(h.setView("split"), "unified");
    h.dispose();
    assert.equal(c.children.length, 0);
  });
});

test("numbered and Split views use the host noun for missing newlines", () => {
  withDom((env) => {
    const input = prep("old", [[0, 1, "new"]]);
    for (const [view, width] of [["split", 1000], ["unified", 600]]) {
      for (const item of ["file", "document"]) {
        const c = env.container(width);
        const h = mount(c, input, { view, item });
        assert.deepEqual(c.byClass("gr-eof").map(el => el.textContent), Array(2).fill("No newline at end of " + item));
        h.dispose();
      }
    }
  });
});
