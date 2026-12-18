// Tests of optional folds in a prepared comparison, in both views, with source anchors.
import { test } from "node:test";
import assert from "node:assert/strict";
import { foldRuns, mount, preparedLines } from "../viewer.js";
import { fakeDom } from "./fake-dom.js";

function withDom(fn) {
  const env = fakeDom();
  try {
    return fn(env);
  } finally {
    env.restore();
  }
}

const text = (n) => Array.from({ length: n }, (_, i) => `l${i + 1}\n`).join("");
const prep = (original, edits) => ({ oldName: "a.txt", newName: "b.txt", original, edits });
// HUNDRED changes line 50, so lines 1-46 and 54-100 are hidden by a fold, and three lines of context stay around it.
const hundred = () => prep(text(100), [[49, 1, "X\n"]]);
// Insert three lines, remove two and replace one. The gaps hide old lines 4–23 and 32–52.
const separated = () => prep(text(56), [[0, 0, "A\nB\nC\n"], [26, 2, ""], [27, 1, "last\n"]]);
const urows = (root) => root.byClass("gr-urow");
const folds = (root) => root.byClass("gr-fold");
const labels = (root) => root.byClass("gr-fold-button").map((b) => b.textContent);
const nums = (root, cls) => root.byClass(cls).filter((r) => r.hasClass("gr-line")).map((r) => Number(r.byClass("gr-num")[0].getAttribute("data-n")));

// lay puts every row, fold row included, in a column of fixed height rows, so a test can read where a row sits.
// A Split body starts 5 px below the page top, as in scroll.test.js, and its columns follow their transforms.
function lay(env, lh = 20) {
  const kinds = ["gr-urow", "gr-line", "gr-fold"];
  const rect = (top, width, height, left = 0) => ({ top, bottom: top + height, left, right: left + width, width, height });
  const shift = (e) => Number(e.style.transform?.match(/translateY\((.*)px\)/)?.[1] ?? 0);
  const base = () => 5 - env.win.scrollY;
  const column = (e) => e.children.filter((k) => k.hasClass("gr-line")).length * lh;
  const grid = (body) => {
    let top = base();
    const boxes = new Map();
    const old = body.byClass("gr-old-side");
    const next = body.byClass("gr-new-side");
    const buttons = folds(body);
    const tracks = body.style.gridTemplateRows?.split(" auto ");
    for (let i = 0; i < old.length; i++) {
      for (const side of [old[i], next[i]]) boxes.set(side, rect(top + shift(side), 100, column(side)));
      top += parseFloat(tracks?.[i]) || Math.max(column(old[i]), column(next[i]));
      if (buttons[i]) {
        boxes.set(buttons[i], rect(top, 230, lh));
        top += lh;
      }
    }
    boxes.set(body, rect(base(), 230, parseFloat(body.style.height) || top - base()));
    return boxes;
  };
  const tailTop = (e) => env.doc.rectOf(e.closest(".gr-split").byClass("gr-body")[0]).bottom + lh;
  env.doc.rectOf = (e) => {
    if (e.hasClass("gr-side") && e.closest(".gr-tail")) return rect(tailTop(e), 100, column(e));
    if (e.hasClass("gr-body") || e.hasClass("gr-side") || (e.hasClass("gr-fold") && e.closest(".gr-body"))) {
      return grid(e.closest(".gr-body")).get(e);
    }
    if (e.hasClass("gr-gap")) return rect(base(), 30, 100, 117);
    if (e.tag === "svg") return env.doc.rectOf(e.parent);
    if (!kinds.some((k) => e.hasClass(k))) return null;
    const rows = e.parent.children.filter((k) => k.nodeType === 1 && kinds.some((c) => k.hasClass(c)));
    if (e.hasClass("gr-fold") && e.parent.hasClass("gr-split")) {
      return rect(e.hasClass("gr-fold-start") ? base() - lh : tailTop(e) - lh, 230, lh);
    }
    const top = e.hasClass("gr-line") ? env.doc.rectOf(e.parent).top + rows.indexOf(e) * lh : rows.indexOf(e) * lh - env.win.scrollY;
    return rect(top, 100, lh);
  };
}
const middle = (row) => {
  const r = row.getBoundingClientRect();
  return (r.top + r.bottom) / 2;
};

test("foldRuns hides an edge only when three lines or more stay hidden after three of context", () => {
  const runs = (original, edits) => foldRuns(preparedLines(prep(original, edits)));
  const shape = (list) => list.map((r) => [r.key, r.hidden, r.old, r.new]);
  assert.deepEqual(runs(text(12), [[11, 1, "X\n"]]).map((r) => r.key), ["start"]);
  assert.deepEqual(shape(runs(text(12), [[11, 1, "X\n"]])), [["start", 8, { from: 0, to: 8 }, { from: 0, to: 8 }]]);
  assert.deepEqual(shape(runs(text(12), [[0, 1, "X\n"]])), [["end", 8, { from: 4, to: 12 }, { from: 4, to: 12 }]]);
  // The sides number their lines differently after an insertion.
  assert.deepEqual(shape(runs(text(12), [[0, 1, "a\nb\nc\n"]])), [["end", 8, { from: 4, to: 12 }, { from: 6, to: 14 }]]);
  assert.deepEqual(runs(text(13), [[6, 1, "X\n"]]).map((r) => [r.key, r.hidden]), [["start", 3], ["end", 3]]);
  assert.deepEqual(runs(text(11), [[5, 1, "X\n"]]), [], "two hidden lines are shown");
  assert.deepEqual(runs(text(40), []), [], "no change leaves nothing to anchor a fold");
});

test("foldRuns leaves three lines beside each change and hides at least twenty between changes", () => {
  const gap = (count) => foldRuns(preparedLines(prep(text(count + 2), [[0, 1, "A\n"], [count, 1, "B\n"]])));
  assert.deepEqual(gap(25), []);
  assert.deepEqual(gap(26).map((run) => [run.hidden, run.old]), [[20, { from: 4, to: 24 }]]);
  const runs = foldRuns(preparedLines(separated()));
  assert.deepEqual(runs.map(({ hidden, ops, old, new: now }) => [hidden, ops, old, now]), [
    [20, { from: 6, to: 26 }, { from: 3, to: 23 }, { from: 6, to: 26 }],
    [21, { from: 34, to: 55 }, { from: 31, to: 52 }, { from: 32, to: 53 }],
  ]);
  assert.equal(new Set(runs.map((r) => r.key)).size, 2);
});

test("the middle folds keep line numbers, the active change and independent state across views and mounts", () => {
  withDom((env) => {
    const expanded = new Set();
    const c = env.container(1000);
    const h = mount(c, separated(), { fold: { expanded } });
    assert.deepEqual(labels(c), ["Show 20 unchanged lines", "Show 21 unchanged lines"]);
    assert.deepEqual(nums(c, "gr-old"), [1, 2, 3, 24, 25, 26, 27, 28, 29, 30, 31, 53, 54, 55, 56]);
    assert.deepEqual(nums(c, "gr-new"), [1, 2, 3, 4, 5, 6, 27, 28, 29, 30, 31, 32, 54, 55, 56, 57]);
    assert.ok(h.goTo(1));
    c.byClass("gr-fold-button")[1].click();
    assert.deepEqual(labels(c), ["Show 20 unchanged lines", "Hide 21 unchanged lines"]);
    assert.equal(h.active, 1);
    assert.ok(h.lineAt("old", 27).hasClass("gr-active"));
    h.setView("unified");
    assert.deepEqual(labels(c), ["Show 20 unchanged lines", "Hide 21 unchanged lines"]);
    assert.equal(h.lineAt("new", 26), null);
    assert.equal(h.lineAt("old", 24), h.lineAt("new", 27));
    assert.equal(h.lineAt("old", 32), h.lineAt("new", 33));
    assert.ok(h.lineAt("old", 27).hasClass("gr-active"));
    assert.ok(h.goTo(2));
    assert.ok(h.lineAt("new", 57).hasClass("gr-active"));
    h.dispose();
    const g = mount(c, separated(), { fold: { expanded } });
    assert.deepEqual(g.folds.map((f) => f.expanded), [false, true]);
  });
});

test("line actions reject a selection across a hidden run and accept the same text after expansion", () => {
  for (const width of [500, 1000]) {
    withDom((env) => {
      const c = env.container(width);
      const calls = [];
      const h = mount(c, separated(), { fold: true, onLineAction: (choices) => calls.push(choices) });
      function select(side, first, last) {
        const row = h.lineAt(side, first);
        const node = (line) => ({ parentElement: h.lineAt(side, line).byClass("gr-text")[0] });
        const range = { startContainer: node(first), endContainer: node(last), endOffset: 1 };
        env.doc.selection = { rangeCount: 1, isCollapsed: false, getRangeAt: () => range };
        c.byClass("gr-viewer")[0].fire("pointermove", { target: row });
        row.byClass("gr-action")[0].click();
        return calls.pop().map(({ side, first, last }) => [side, first, last]);
      }
      assert.deepEqual(select("new", 6, 27), []);
      assert.deepEqual(select("old", 3, 24), []);
      c.byClass("gr-fold-button")[0].click();
      const both = [["new", 6, 27], ["old", 3, 24]];
      assert.deepEqual(select("new", 6, 27), width === 500 ? both : [both[0]]);
      assert.deepEqual(select("old", 3, 24), width === 500 ? both : [both[1]]);
      assert.deepEqual(select("old", 31, 53), []);
    });
  }
});

test("reveal opens every intersecting run in one redraw, even between visible endpoints", () => {
  for (const width of [500, 1000]) {
    withDom((env) => {
      const c = env.container(width);
      const h = mount(c, separated(), { fold: true });
      const content = c.byClass("gr-content")[0];
      let redraws = 0;
      const replace = content.replaceChildren.bind(content);
      content.replaceChildren = (...nodes) => { redraws++; replace(...nodes); };
      assert.equal(h.reveal("new", 6, 58), false);
      assert.equal(h.reveal("old", 24, 3), false);
      assert.equal(h.reveal("new", 6, 6.5), false);
      assert.equal(h.reveal("new", 1, 6), true);
      assert.equal(redraws, 0);
      assert.ok(h.reveal("new", 6, 54));
      assert.ok(h.lineAt("old", 4));
      assert.ok(h.lineAt("new", 53));
      assert.equal(redraws, 1);
      assert.ok(h.reveal("old", 4, 52));
      assert.equal(redraws, 1);
    });
  }
});

test("without the option nothing folds, and raw input and excerpts ignore it", () => {
  withDom((env) => {
    const c = env.container(500);
    mount(c, hundred());
    assert.equal(urows(c).length, 101);
    assert.equal(folds(c).length, 0);
    const raw = env.container(500);
    mount(raw, { oldName: "a", newName: "b", oldText: text(100), newText: text(100).replace("l50\n", "X\n") }, { fold: true });
    assert.equal(folds(raw).length, 0);
    const cut = env.container(500);
    mount(cut, { oldName: "a", newName: "b", reason: "large", excerpts: [{ oldStart: 1, newStart: 1, oldCount: 12, newCount: 12, original: text(12), edits: [[6, 1, "X\n"]] }] }, { fold: true });
    assert.equal(folds(cut).length, 0);
  });
});

test("Unified folds each long edge with a counted button, keeps file numbers and expands and collapses it", () => {
  withDom((env) => {
    const c = env.container(500);
    const h = mount(c, hundred(), { fold: true });
    assert.equal(h.view, "unified");
    assert.deepEqual(labels(c), ["Show 46 unchanged lines", "Show 47 unchanged lines"]);
    const rows = urows(c);
    assert.equal(rows.length, 3 + 2 + 3, "no hidden row exists in the document");
    assert.deepEqual(rows.map((r) => r.getAttribute("data-old")), ["47", "48", "49", "50", null, "51", "52", "53"]);
    assert.deepEqual(rows.map((r) => r.getAttribute("data-new")), ["47", "48", "49", null, "50", "51", "52", "53"]);
    assert.equal(folds(c)[0], c.byClass("gr-unified")[0].children[0], "the leading fold comes first");
    assert.equal(folds(c)[1], c.byClass("gr-unified")[0].children.at(-1), "the trailing fold comes last");
    assert.equal(h.lineAt("new", 10), null);
    assert.equal(h.lineAt("new", 47), rows[0]);
    assert.deepEqual(h.locate(rows[0].byClass("gr-text")[0]), { side: "new", line: 47, oldLine: 47 });
    assert.deepEqual(h.folds, [{ key: "start", lines: 46, expanded: false }, { key: "end", lines: 47, expanded: false }]);

    // The other edge stays folded.
    c.byClass("gr-fold-button")[0].click();
    assert.equal(urows(c).length, 49 + 2 + 3, "the leading lines, the changed pair and its context are shown, the trailing run is still folded");
    assert.deepEqual(labels(c), ["Hide 46 unchanged lines", "Show 47 unchanged lines"]);
    assert.equal(c.byClass("gr-fold-button")[0].getAttribute("aria-expanded"), "true");
    assert.equal(h.lineAt("new", 1).getAttribute("data-new"), "1");
    assert.equal(c.byClass("gr-unified")[0].children[0], folds(c)[0], "the collapse button stays at the start");
    c.byClass("gr-fold-button")[0].click();
    assert.deepEqual(labels(c), ["Show 46 unchanged lines", "Show 47 unchanged lines"]);
    assert.equal(urows(c).length, 8);
    c.byClass("gr-fold-button")[1].click();
    assert.equal(urows(c).length, 8 - 3 + 50, "the trailing lines 51-100 follow the changed pair");
    const children = c.byClass("gr-unified")[0].children;
    assert.equal(children[children.indexOf(folds(c)[1]) + 1], h.lineAt("new", 54), "the collapse button precedes the revealed lines");
    assert.deepEqual(h.folds.map((f) => f.expanded), [false, true]);
  });
});

test("Split folds both columns together with the same line numbers and addresses", () => {
  withDom((env) => {
    const c = env.container(1000);
    const h = mount(c, hundred(), { fold: true });
    assert.equal(h.view, "split");
    assert.equal(folds(c).length, 2, "one full-width row for each edge, with one button");
    assert.equal(c.byClass("gr-fold-button").length, 2);
    assert.equal(c.byClass("gr-side").some((side) => side.byClass("gr-fold").length > 0), false, "no fold row inside a column");
    const split = c.byClass("gr-split")[0];
    const at = (e) => split.children.indexOf(e);
    assert.equal(at(folds(c)[0]), at(c.byClass("gr-body")[0]) - 1, "the leading fold comes before the body");
    assert.equal(at(folds(c)[1]), at(c.byClass("gr-body")[0]) + 1, "the trailing fold comes after the body");
    assert.deepEqual(nums(c, "gr-old"), [47, 48, 49, 50, 51, 52, 53]);
    assert.deepEqual(nums(c, "gr-new"), [47, 48, 49, 50, 51, 52, 53]);
    assert.equal(h.lineAt("old", 5), null);
    assert.equal(h.lineAt("old", 47).getAttribute("data-index"), "46");
    assert.deepEqual(h.locate(h.lineAt("new", 51).byClass("gr-text")[0]), { side: "new", line: 51 });
    assert.equal(c.byClass("gr-old-end")[0].getAttribute("data-index"), "100", "the end marker keeps the address after the last line");
    assert.equal(c.byClass("gr-old-side")[0].children.at(-1), c.byClass("gr-old-end")[0]);

    c.byClass("gr-fold-button")[0].click();
    assert.deepEqual(nums(c, "gr-old").slice(0, 3), [1, 2, 3]);
    assert.equal(nums(c, "gr-new").length, 7 + 46, "both columns expand together");
    assert.deepEqual(labels(c), ["Hide 46 unchanged lines", "Show 47 unchanged lines"], "the trailing edge is independent");
    assert.equal(c.byClass("gr-fold-button")[0].focused, 1);
    assert.ok(h.goTo(0));
    assert.deepEqual(c.byClass("gr-active").filter((r) => r.hasClass("gr-line")).map((r) => r.getAttribute("data-index")), ["49", "49"]);
  });
});

test("expansion survives a change of view and a remount that shares the remembered state", () => {
  withDom((env) => {
    const expanded = new Set();
    const c = env.container(1000);
    const h = mount(c, hundred(), { fold: { expanded } });
    c.byClass("gr-fold-button")[0].click();
    assert.deepEqual([...expanded], ["start"]);
    h.setView("unified");
    assert.equal(urows(c).length, 100 + 1 - 47, "the same edge is open in Unified");
    h.dispose();
    const again = env.container(500);
    const g = mount(again, hundred(), { fold: { expanded } });
    assert.deepEqual(g.folds.map((f) => f.expanded), [true, false]);
    again.byClass("gr-fold-button")[1].click();
    assert.deepEqual([...expanded].sort(), ["end", "start"]);
    again.byClass("gr-fold-button")[0].click();
    assert.deepEqual([...expanded], ["end"]);
  });
});

test("a large file adds only a few elements for folded context", () => {
  withDom((env) => {
    const c = env.container(500);
    mount(c, prep(text(9000), [[4499, 1, "X\n"]]), { fold: true });
    assert.equal(urows(c).length, 8);
    const s = env.container(1000);
    mount(s, prep(text(9000), [[4499, 1, "X\n"]]), { fold: true });
    assert.equal(s.byClass("gr-line").length, 14);
    assert.equal(s.all().length < 120, true, `${s.all().length} elements`);
  });
});

test("reveal opens the fold of a hidden line and reports whether the line exists", () => {
  withDom((env) => {
    for (const width of [500, 1000]) {
      const c = env.container(width);
      const h = mount(c, hundred(), { fold: true });
      assert.equal(h.lineAt("new", 80), null);
      assert.equal(h.reveal("new", 50), true, "a shown line needs no change");
      assert.deepEqual(h.folds.map((f) => f.expanded), [false, false]);
      assert.equal(h.reveal("new", 80), true);
      assert.deepEqual(h.folds.map((f) => f.expanded), [false, true]);
      assert.ok(h.lineAt("new", 80));
      assert.equal(h.reveal("old", 100), true);
      assert.equal(h.reveal("old", 101), false);
      assert.equal(h.reveal("old", 0), false);
      assert.equal(h.reveal("side", 1), false);
      assert.equal(h.reveal("old", 1.5), false);
    }
  });
});

test("range text is the same for hidden, folded and expanded lines", () => {
  withDom((env) => {
    for (const width of [500, 1000]) {
      const c = env.container(width);
      const h = mount(c, hundred(), { fold: true });
      assert.equal(h.rangeText("new", 5, 6), "l5\nl6\n");
      assert.equal(h.rangeText("old", 50, 50), "l50\n");
      assert.equal(h.rangeText("new", 50, 50), "X\n");
      assert.equal(h.rangeText("new", 101, 101), null);
      h.reveal("new", 5);
      assert.equal(h.rangeText("new", 5, 6), "l5\nl6\n");
    }
  });
});

test("line actions on a folded view name the file lines", () => {
  withDom((env) => {
    for (const width of [500, 1000]) {
      const c = env.container(width);
      const calls = [];
      mount(c, hundred(), { fold: true, onLineAction: (choices) => calls.push(choices) });
      const buttons = c.byClass("gr-action");
      assert.ok(buttons.length >= 1);
      buttons[0].click();
      assert.equal(calls.length, 1);
      assert.ok(calls[0].length > 0 && calls[0].every((x) => x.first === 47 && x.last === 47), JSON.stringify(calls[0]));
    }
  });
});

test("anchor reports a source line and restore returns to it, opening a fold that hides it", () => {
  withDom((env) => {
    lay(env);
    const expanded = new Set(["start", "end"]);
    const c = env.container(500);
    const h = mount(c, hundred(), { fold: { expanded } });
    env.win.scrollY = 300;
    const anchor = h.anchor();
    assert.ok(anchor && (anchor.side === "old" || anchor.side === "new"));
    assert.equal(typeof anchor.line, "number");
    assert.equal(middle(h.lineAt(anchor.side, anchor.line)) - 400, anchor.offset);
    env.win.scrollY += 137;
    assert.equal(h.restore(anchor), true);
    assert.equal(middle(h.lineAt(anchor.side, anchor.line)) - 400, anchor.offset);

    // A fresh mount with every fold closed hides that line until the restore.
    const fresh = env.container(500);
    env.win.scrollY = 0;
    const g = mount(fresh, hundred(), { fold: true });
    assert.equal(g.lineAt(anchor.side, anchor.line), null);
    assert.equal(g.restore(anchor), true);
    assert.ok(g.lineAt(anchor.side, anchor.line));
    assert.equal(middle(g.lineAt(anchor.side, anchor.line)) - 400, anchor.offset);
    assert.equal(g.restore({ side: "new", line: 9999, offset: 0 }), false);
    assert.equal(g.restore({ side: "left", line: 1, offset: 0 }), false);
    assert.equal(g.restore(null), false);
  });
});

test("clicking a fold keeps its button in place and shows the extra lines below it", () => {
  for (const width of [500, 1000]) {
    withDom((env) => {
      lay(env);
      const c = env.container(width);
      const h = mount(c, hundred(), { fold: true, trackScroll: true });
      env.flush();
      for (const [index, first] of [[0, 1], [1, 54]]) {
        const button = () => c.byClass("gr-fold-button")[index];
        const before = middle(folds(c)[index]);
        button().click();
        env.flush();
        assert.equal(middle(folds(c)[index]), before, h.view + " expand");
        assert.equal(button().focused, 1);
        for (const side of ["old", "new"]) assert.equal(middle(h.lineAt(side, first)), before + 20);
        button().click();
        env.flush();
        assert.equal(middle(folds(c)[index]), before, h.view + " collapse");
        assert.equal(button().focused, 1);
        assert.equal(h.lineAt("new", first), null);
      }
    });
  }
});

test("folds separate unequal changes and keep their positions, ribbons and navigation", () => {
  for (const width of [500, 1000]) {
    withDom((env) => {
      lay(env);
      env.win.innerHeight = 200;
      const c = env.container(width);
      const h = mount(c, prep(text(98), [[0, 0, "added\n".repeat(45)], [26, 45, ""], [26, 1, "last\n"]]),
        { fold: true, trackScroll: true });
      env.flush();
      assert.equal(folds(c).length, 2);
      assert.equal(c.byClass("gr-fold-button").length, 2);
      if (h.view === "split") {
        assert.ok(folds(c).every((row) => !row.closest(".gr-side")));
        assert.equal(c.byClass("gr-band").length, 3);
      }
      for (const [i, old, next] of [[0, 4, 49], [1, 75, 75]]) {
        assert.ok(h.goTo(i));
        env.flush();
        const row = () => folds(c)[i];
        const button = () => c.byClass("gr-fold-button")[i];
        env.win.scrollBy(0, middle(row()) - 90);
        env.flush();
        const before = middle(row());
        assert.equal(before, 90);
        for (const [side, first] of [["old", old], ["new", next]]) {
          assert.ok(middle(h.lineAt(side, first - 1)) < before);
          assert.ok(middle(h.lineAt(side, first + 20)) > before);
        }
        button().click();
        env.flush();
        assert.equal(middle(row()), before);
        assert.equal(button().focused, 1);
        assert.equal(middle(h.lineAt("old", old)), before + 20);
        assert.equal(middle(h.lineAt("new", next)), before + 20);
        const anchor = h.anchor();
        env.win.scrollBy(0, 100);
        assert.ok(h.restore(anchor));
        env.flush();
        assert.equal(middle(h.lineAt(anchor.side, anchor.line)), 100 + anchor.offset);
        button().click();
        env.flush();
        assert.equal(middle(row()), before);
      }
      assert.ok(h.goTo(2));
      env.flush();
      assert.ok(h.lineAt("new", 98).hasClass("gr-active"));
      if (h.view === "split") {
        assert.ok(middle(h.lineAt("new", 98)) < 200);
        assert.ok(c.byClass("gr-band")[2].hasClass("gr-active"));
      }
    });
  }
});

for (const following of ["middle", "end"]) test(`Split keeps the reading line after a long deletion before a ${following} fold`, () => {
  withDom((env) => {
    lay(env);
    env.win.innerHeight = 640;
    const c = env.container(1000);
    const edits = [[0, 0, "added\n".repeat(45)], [26, 45, ""], [1, 1, "foo\n"]];
    if (following === "middle") edits.push([26, 1, "last\n"]);
    const h = mount(c, prep(text(130), edits), { fold: true, trackScroll: true, view: "unified" });
    const anchor = { side: "new", line: 73, offset: 0 };
    h.activate(2);
    assert.ok(h.restore(anchor));
    env.flush();
    assert.deepEqual(h.anchor(), anchor);
    h.setView("split");
    env.flush();
    assert.equal(middle(h.lineAt("new", 73)), 320);
    assert.deepEqual(h.anchor(), anchor);
    assert.ok(middle(h.lineAt("new", 76)) < middle(folds(c)[1]));
  });
});

test("Split uses linked distances between folds only while the columns need to scroll", () => {
  withDom((env) => {
    lay(env);
    const c = env.container(1000);
    // Both sides show eight lines before the fold. The linked distance includes both edits.
    const h = mount(c, prep(text(32), [[0, 0, "added\n".repeat(4)], [1, 4, ""], [26, 1, "last\n"]]),
      { fold: true, trackScroll: true });
    const foldTop = () => folds(c)[0].getBoundingClientRect().top + env.win.scrollY;
    env.flush();
    assert.equal(foldTop(), 5 + 8 * 20);
    env.win.innerHeight = 120;
    env.win.fire("resize");
    env.flush();
    assert.equal(foldTop(), 5 + 12 * 20);
    assert.ok(h.goTo(2));
    env.flush();
    const band = c.byClass("gr-band")[2];
    assert.match(band.getAttribute("d"), /^M\d+ 321C/);
    assert.equal(middle(h.lineAt("old", 32)), 110);
    env.win.innerHeight = 800;
    env.win.fire("resize");
    env.flush();
    assert.equal(foldTop(), 5 + 8 * 20);
    assert.match(band.getAttribute("d"), /^M\d+ 241C/);
  });
});

test("Split keeps the expanded tail outside linked scrolling with correct actions, markers and anchors", () => {
  withDom((env) => {
    lay(env);
    const c = env.container(1000);
    const calls = [];
    const h = mount(c, prep(text(100), [[49, 1, "X\n".repeat(60)]]),
      { fold: true, onLineAction: (choices) => calls.push(choices) });
    env.flush();
    const height = () => c.byClass("gr-body")[0].getBoundingClientRect().height;
    const before = height();
    c.byClass("gr-fold-button")[1].click();
    env.flush();
    assert.equal(height(), before);
    assert.equal(folds(c).length, 2);
    const first = h.lineAt("new", 113);
    assert.equal(middle(first), middle(h.lineAt("old", 54)));
    assert.deepEqual(h.locate(first), { side: "new", line: 113 });
    assert.equal(h.rangeText("new", 112, 114), "l53\nl54\nl55\n");
    const marker = env.doc.createElement("span");
    h.setMarkers([{ side: "new", line: 113, element: marker }]);
    assert.ok(first.contains(marker));
    const range = { startContainer: h.lineAt("new", 112), endContainer: h.lineAt("new", 114) };
    env.doc.selection = { rangeCount: 1, isCollapsed: false, getRangeAt: () => range };
    assert.ok(h.focusLine("new", 113));
    first.byClass("gr-action")[0].click();
    assert.deepEqual(calls[0].map(({ side, first, last }) => [side, first, last]), [["new", 112, 114]]);
    assert.ok(h.restore({ side: "new", line: 132, offset: 10 }));
    assert.equal(middle(h.lineAt("new", 132)), 410);
  });
});

test("ownsScroll decides whether a change of layout restores the reading line", () => {
  withDom((env) => {
    lay(env);
    const calls = [];
    for (const owns of [undefined, () => true, () => false]) {
      const c = env.container(1000);
      const h = mount(c, hundred(), { fold: true, trackScroll: true, ...(owns ? { ownsScroll: owns } : {}) });
      const scrollBy = env.win.scrollBy;
      let moved = 0;
      env.win.scrollBy = function (...args) {
        moved++;
        return scrollBy.apply(this, args);
      };
      env.resize(c, 500);
      assert.equal(h.view, "unified");
      calls.push(moved > 0);
      env.win.scrollBy = scrollBy;
      h.dispose();
    }
    assert.deepEqual(calls, [true, true, false]);
  });
});

test("Split restore moves a short section by the row's viewport position and reports an unmeasurable row", () => {
  withDom((env) => {
    lay(env);
    const c = env.container(1000);
    const h = mount(c, hundred(), { fold: true });
    env.flush();
    assert.equal(h.restore({ side: "new", line: 50, offset: -30 }), true);
    assert.equal(middle(h.lineAt("new", 50)) - 400, -30);
    assert.equal(h.restore({ side: "old", line: 80, offset: 10 }), true, "a hidden line opens its fold first");
    assert.equal(middle(h.lineAt("old", 80)) - 400, 10);
  });
  withDom((env) => {
    const c = env.container(1000);
    const h = mount(c, hundred(), { fold: true });
    assert.equal(h.restore({ side: "new", line: 50, offset: 0 }), false, "a row with no box cannot be placed");
  });
});

test("Split restore near the edge of a long section keeps the offset instead of clamping", () => {
  withDom((env) => {
    lay(env);
    const c = env.container(1000);
    const h = mount(c, prep(text(200), [[99, 1, "X\n"]]));
    env.flush();
    // The page can scroll above the section, so line 5 sits at 380 px.
    env.win.scrollY = -285;
    assert.equal(middle(h.lineAt("new", 5)), 380);
    assert.equal(h.restore({ side: "new", line: 5, offset: -20 }), true);
    assert.equal(middle(h.lineAt("new", 5)), 380);
    assert.equal(h.restore({ side: "new", line: 5, offset: 100 }), true);
    assert.equal(middle(h.lineAt("new", 5)), 500);
  });
});

test("reveal accepts a shown excerpt line beyond the dense line count", () => {
  withDom((env) => {
    const c = env.container(500);
    const excerpt = { oldStart: 97, newStart: 97, oldCount: 1, newCount: 1, original: "x\n", edits: [[0, 1, "y\n"]] };
    const h = mount(c, { oldName: "a", newName: "b", reason: "large", excerpts: [excerpt] });
    assert.ok(h.lineAt("new", 97));
    assert.equal(h.reveal("new", 97), true);
    assert.equal(h.reveal("old", 97), true);
    assert.equal(h.reveal("new", 1), false);
  });
});

test("a deleted file in Split still has an anchor on its old side", () => {
  withDom((env) => {
    lay(env);
    const c = env.container(1000);
    const h = mount(c, prep(text(20), [[0, 20, ""]]));
    assert.equal(h.view, "split");
    const anchor = h.anchor();
    assert.equal(anchor?.side, "old");
    assert.equal(middle(h.lineAt("old", anchor.line)) - 400, anchor.offset);
  });
});
