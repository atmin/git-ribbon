// Tests of the linked scrolling of the split view, on a fake DOM with a fake layout and without a browser. The cases
// are ported from memcore (internal/wiki/js/compare.test.js at 2de07e8).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bandPath,
  changeBlocks,
  keyStep,
  mount,
  nextBlock,
  shouldFocus,
  splitDestination,
  splitGeometry,
  splitLayout,
  splitLines,
  splitOffsets,
  splitPositions,
  splitSelection,
} from "../viewer.js";
import { FakeEl, fakeDom } from "./fake-dom.js";

const SIX = ["a\nb\nc\nd\ne\n", "A\nb\nC\nd\nE\n"]; // three blocks, at the lines 0, 2 and 4.
const LONG = [
  "p0\np1\np2\np3\np4\npivot\nd0\nd1\nd2\nd3\nd4\ne0\ne1\ne2\ne3\ne4\n",
  "p0\np1\np2\np3\np4\na0\na1\na2\na3\na4\na5\npivot\ne0\ne1\ne2\ne3\ne4\n",
];

// The fake layout follows the top, gap width, body height, line heights
// and attachment in env. Tests can fire observers and font events after
// changing these values. Scrolling a panel also moves the comparison.
function withEnv(fn) {
  const env = fakeDom();
  Object.assign(env, { top: 5, gap: 30, height: 100, lh: 20, lineReads: 0, attached: true, scroller: null, headerHeight: 0 });
  const shift = (e) => Number(e.style.transform?.match(/translateY\((.*)px\)/)?.[1] ?? 0);
  const rect = (top, width, height, left = 17.25) => ({ top, bottom: top + height, left, right: left + width, width, height });
  env.doc.rectOf = (e) => {
    if (e === env.scroller) return rect(env.scrollerTop, 850, e.clientHeight);
    if (!env.attached) return rect(0, 0, 0);
    const top = env.top - env.win.scrollY - (env.scroller?.scrollTop ?? 0);
    const idx = Number(e.getAttribute("data-index"));
    const lh = env.newLineHeight && e.closest(".gr-new-side") ? env.newLineHeight : env.lh;
    if (e.hasClass("gr-side")) return rect(top + shift(e), 100, (e.children.length - 1) * lh);
    if (e.hasClass("gr-body")) return rect(top, 200 + env.gap, parseFloat(e.style.height) || env.height);
    if (e.hasClass("gr-gap")) return rect(top, env.gap, env.height, 117.25);
    if (e.tag === "svg") return env.doc.rectOf(e.parent);
    if (e.hasClass("gr-line")) {
      env.lineReads++;
      return rect(top + shift(e.parent) + idx * lh, 100, lh);
    }
    if (e.hasClass("gr-end")) return rect(top + shift(e.parent) + idx * lh, 100, 0);
    return rect(0, 0, 0);
  };
  env.fireGeometry = (node) => {
    const hit = env.observers.filter((o) => o.live && o.targets.includes(node));
    for (const o of hit) o.cb([{ target: node, contentRect: { width: 10, height: 10 } }], o);
    env.flush();
    return hit.length;
  };
  env.fontEvent = () => {
    [...env.doc.fonts.handlers].forEach((f) => f());
    env.flush();
  };
  // makeScroller returns an element that scrolls by itself, with its viewport top in env.scrollerTop.
  env.makeScroller = (clientHeight, scrollerTop) => {
    env.scrollerTop = scrollerTop;
    env.scroller = Object.assign(new FakeEl("section", env.doc), {
      clientHeight,
      clientTop: 0,
      scrollTop: 0,
      scrollBy(_x, y) {
        this.scrollTop += y;
        this.fire("scroll");
      },
    });
    return env.scroller;
  };
  try {
    return fn(env);
  } finally {
    env.restore();
  }
}

// open mounts a comparison in a wide container and returns the elements that the tests use.
function open(env, [o, n] = SIX, options = {}, width = 1000) {
  const container = env.container(width);
  const handle = mount(container, { oldName: "old.txt", newName: "new.txt", oldText: o, newText: n }, { controls: false, ...options });
  env.flush();
  const root = container.children[0];
  return {
    container,
    handle,
    paths: () => root.byClass("gr-band"),
    fills: () => root.byClass("gr-fill"),
    markers: () => root.byClass("gr-anchor"),
    rows: (side) => root.byClass(`gr-${side}`).filter((e) => e.hasClass("gr-line")),
    columns: () => [...root.byClass("gr-old-side"), ...root.byClass("gr-new-side")],
    focus: () => root.byClass("gr-split")[0],
    active: () => root.byClass("gr-line").filter((r) => r.hasClass("gr-active")).map((r) => (r.hasClass("gr-old") ? "old" : "new") + r.getAttribute("data-index")).sort(),
    activeBands: () => root.byTag("path").filter((p) => p.hasClass("gr-active")).map((p) => p.getAttribute("data-block")),
    body: () => root.byClass("gr-body")[0],
    isSplit: () => root.byClass("gr-split").length === 1,
  };
}

const marks = (n, h = 20) => Array.from({ length: n + 1 }, (_, i) => ({ top: i * h, bottom: i === n ? i * h : (i + 1) * h }));
const lines = (text) => splitLines(text);

test("the geometry of the bands and the shared distance is that of memcore", () => {
  assert.equal(bandPath({ old: { top: 20, bottom: 40 }, new: { top: 20, bottom: 40 } }, 30), "M0 20C15 20 15 20 30 20L30 40C15 40 15 40 0 40Z");
  assert.equal(bandPath({ old: { top: 20, bottom: 40 }, new: { top: 20, bottom: 60 } }, 30, [10, -5]), "M0 30C15 30 15 15 30 15L30 55C15 55 15 50 0 50Z");
  const blocks = changeBlocks(lines("a\nb\nc\n"), lines("a\nB\nB2\nc\n"));
  const layout = splitLayout(blocks, [marks(3), marks(4)], [60, 80]);
  assert.equal(layout.height, 80);
  assert.deepEqual(splitPositions(layout, 0), [0, 0]);
  assert.deepEqual(splitPositions(layout, 80), [60, 80]);
  assert.deepEqual(splitPositions(layout, 30), [30, 30]);
  assert.deepEqual(splitPositions(layout, 60), [40, 60]);
  assert.deepEqual(splitOffsets(layout, 0, 40), [0, 0]);
  assert.deepEqual(splitOffsets(layout, 40, 80), [20, 0], "the shorter column stops at its end");
  assert.equal(splitDestination(layout, 0, 40), 20);
  assert.equal(splitDestination(layout, 5, 40), null);
  assert.equal(splitSelection(layout, 1, 70, 40), 40);
  assert.equal(splitSelection(layout, 0, 1000, 40), 40);
});

test("extra lines after a changed last line leave matching space in the opposite pane", () => {
  const before = "before\n".repeat(4);
  const after = "after\n".repeat(5);
  const old = lines(before + after + "last");
  const newer = lines(before + "middle\n".repeat(10) + after + "last\nextra\nmore\n");
  const add = splitLayout(changeBlocks(old, newer), [marks(10), marks(22)], [200, 440]);
  const del = splitLayout(changeBlocks(newer, old), [marks(22), marks(10)], [440, 200]);
  // The shorter pane pauses at the middle change, then follows the longer pane to the end.
  for (const [start, shift] of [[0, 0], [80, 60], [140, 120], [280, 200], [320, 200]]) {
    assert.deepEqual(splitOffsets(add, start, start + 120), [shift, 0]);
    assert.deepEqual(splitOffsets(del, start, start + 120), [0, shift]);
  }
});

test("a change with an empty side anchors at the line index, even at the end of the text", () => {
  const blocks = changeBlocks(lines("a\n"), lines("a\nb\n"));
  assert.deepEqual(blocks.map((b) => [b.kind, b.old, b.new]), [["add", { from: 1, to: 1 }, { from: 1, to: 2 }]]);
  const layout = splitLayout(blocks, [marks(1), marks(2)], [20, 40]);
  assert.deepEqual(layout.blocks[0].old, { top: 20, bottom: 20 });
  assert.deepEqual(layout.blocks[0].new, { top: 20, bottom: 40 });
  // Lone empty sides, in either direction.
  for (const [old, newer, sizes, side] of [
    [[], lines("a\nb\nc\n"), [0, 60], [marks(0), marks(3)]],
    [lines("a\nb\n"), [], [40, 0], [marks(2), marks(0)]],
  ].map(([o, n, s, m]) => [o, n, s, m])) {
    const empty = splitLayout(changeBlocks(old, newer), side, sizes);
    assert.equal(empty.height, Math.max(...sizes));
    assert.deepEqual(splitPositions(empty, empty.height / 2), sizes.map((h) => h / 2));
    assert.deepEqual(splitPositions(empty, empty.height), sizes);
  }
});

// These coordinates are relative to the whole body. Only the gap takes
// ribbon fills. Each nonempty end overlaps the row background by half a pixel.
const bodyBox = { width: 230, height: 80, gapLeft: 100, gapRight: 130 };

test("one perimeter and only the opposite pane marker", () => {
  const small = lines("a\nb\nc\n");
  const large = lines("a\nB\nC\nc\n");
  const add = splitLayout(changeBlocks(small, large), [marks(3), marks(4)], [60, 80]);
  const del = splitLayout(changeBlocks(large, small), [marks(4), marks(3)], [80, 60]);
  for (const layout of [add, del]) {
    assert.deepEqual(layout.blocks[0].paired, [40, 40]);
    assert.equal(splitDestination(layout, 0, 40), 20);
  }
  const added = splitGeometry(add.blocks[0], bodyBox, [7, 3]);
  assert.deepEqual(added, {
    fills: [
      { kind: "change", d: "M100 27C115 27 115 23 130 23H130.5V63H130C115 63 115 47 100 47H99.5V27Z" },
      { kind: "add", d: "M100 47C115 47 115 43 130 43H130.5V63H130C115 63 115 47 100 47Z" },
    ],
    outline: "M100 27.5C115 27.5 115 23.5 130 23.5H229.5V62.5H130C115 62.5 115 46.5 100 46.5H0.5V27.5Z",
    marker: { kind: "add", d: "M0 47.5H100" },
  });
  const removed = splitGeometry(del.blocks[0], bodyBox, [3, 7]);
  assert.deepEqual(removed, {
    fills: [
      { kind: "change", d: "M100 23C115 23 115 27 130 27H130.5V47H130C115 47 115 63 100 63H99.5V23Z" },
      { kind: "del", d: "M100 43C115 43 115 47 130 47C115 47 115 63 100 63H99.5V43Z" },
    ],
    outline: "M100 23.5C115 23.5 115 27.5 130 27.5H229.5V46.5H130C115 46.5 115 62.5 100 62.5H0.5V23.5Z",
    marker: { kind: "del", d: "M230 47.5H130" },
  });
  for (const [layout, shifts, before] of [[add, [7, 3], added], [del, [3, 7], removed]]) {
    const active = splitGeometry(layout.blocks[0], bodyBox, shifts, 2);
    assert.deepEqual(active.fills, before.fills);
    assert.deepEqual(active.marker, before.marker);
    assert.equal(active.outline, layout === add
      ? "M100 28C115 28 115 24 130 24H229V62H130C115 62 115 46 100 46H1V28Z"
      : "M100 24C115 24 115 28 130 28H229V46H130C115 46 115 62 100 62H1V24Z");
    assert.equal(splitDestination(layout, 0, 40), 20);
  }
});

test("wrapped pairs have no tail or marker and the outline stays inside all four edges", () => {
  const blocks = changeBlocks(lines("a\nb\n"), lines("A\nB\n"));
  const layout = splitLayout(blocks, [marks(2), marks(2, 40)], [40, 80]);
  const box = { width: 231, height: 80, gapLeft: 100.25, gapRight: 130.75 };
  assert.deepEqual(layout.blocks[0].paired, [40, 80]);
  const normal = splitGeometry(layout.blocks[0], box);
  assert.equal(normal.marker, null);
  assert.deepEqual(normal.fills, [{
    kind: "change",
    d: "M100.25 0C115.5 0 115.5 0 130.75 0H131.25V80H130.75C115.5 80 115.5 40 100.25 40H99.75V0Z",
  }]);
  assert.equal(normal.outline, "M100.25 0.5C115.5 0.5 115.5 0.5 130.75 0.5H230.5V79.5H130.75C115.5 79.5 115.5 39.5 100.25 39.5H0.5V0.5Z");
  const active = splitGeometry(layout.blocks[0], box, [0, 0], 2);
  assert.equal(active.outline, "M100.25 1C115.5 1 115.5 1 130.75 1H230V79H130.75C115.5 79 115.5 39 100.25 39H1V1Z");
});

test("pure changes taper at the anchor without outlining an empty pane", () => {
  const two = lines("a\nb\n");
  const box = { ...bodyBox, height: 40 };
  const add = splitLayout(changeBlocks([], two), [marks(0), marks(2)], [0, 40]);
  const del = splitLayout(changeBlocks(two, []), [marks(2), marks(0)], [40, 0]);
  for (const layout of [add, del]) assert.deepEqual(layout.blocks[0].paired, [0, 0]);
  assert.deepEqual(splitGeometry(add.blocks[0], box), {
    fills: [{ kind: "add", d: "M100 0C115 0 115 0 130 0H130.5V40H130C115 40 115 0 100 0Z" }],
    outline: "M100.5 0.5C115 0.5 115 0.5 130 0.5H229.5V39.5H130C115 39.5 115 0.5 100.5 0.5Z",
    marker: { kind: "add", d: "M0 0.5H100" },
  });
  assert.deepEqual(splitGeometry(del.blocks[0], box, [0, 0], 2), {
    fills: [{ kind: "del", d: "M100 0C115 0 115 0 130 0C115 0 115 40 100 40H99.5V0Z" }],
    outline: "M100 1C115 1 115 1 129 1C115 1 115 39 100 39H1V1Z",
    marker: { kind: "del", d: "M230 0.5H130" },
  });
  const middle = splitLayout(changeBlocks(lines("a\nc\n"), lines("a\nb\nc\n")), [marks(2), marks(3)], [40, 60]);
  assert.deepEqual(middle.blocks[0].paired, [20, 20]);
  const shifted = splitGeometry(middle.blocks[0], bodyBox, [10, 2]);
  assert.equal(shifted.marker.d, "M0 30.5H100");
  assert.equal(shifted.outline, "M100.5 30C115 30 115 22.5 130 22.5H229.5V41.5H130C115 41.5 115 30 100.5 30Z");
});

test("an extra row at the end reserves the last pixel for the clamped marker", () => {
  const one = lines("a\n");
  const two = lines("A\nB\n");
  const box = { ...bodyBox, height: 40 };
  // A wrapped pair can end anywhere in the last pixel. Its outline
  // should meet the marker without a gap even at a fractional boundary.
  for (const anchor of [40, 39.25]) {
    const add = splitLayout(changeBlocks(one, two), [marks(1, anchor), marks(2)], [anchor, 40]);
    const del = splitLayout(changeBlocks(two, one), [marks(2), marks(1, anchor)], [40, anchor]);
    for (const stroke of [1, 2]) {
      const inset = stroke / 2;
      const a = splitGeometry(add.blocks[0], box, [0, 0], stroke);
      const d = splitGeometry(del.blocks[0], box, [0, 0], stroke);
      assert.equal(a.marker.d, "M0 39.5H100");
      assert.equal(d.marker.d, "M230 39.5H130");
      assert.ok(a.outline.includes(`100 ${39 - inset}H${inset}V`));
      assert.ok(d.outline.includes(`H${230 - inset}V${39 - inset}H130`));
      assert.equal(a.fills[1].kind, "add");
      assert.equal(d.fills[1].kind, "del");
    }
  }
});

test("pure additions and removals at EOF taper just above the clamped marker", () => {
  const one = lines("a\n");
  const two = lines("a\nb\n");
  const box = { ...bodyBox, height: 40 };
  const add = splitLayout(changeBlocks(one, two), [marks(1), marks(2)], [20, 40]);
  const del = splitLayout(changeBlocks(two, one), [marks(2), marks(1)], [40, 20]);
  for (const stroke of [1, 2]) {
    const a = splitGeometry(add.blocks[0], box, [20, 0], stroke);
    const d = splitGeometry(del.blocks[0], box, [0, 20], stroke);
    assert.equal(a.marker.d, "M0 39.5H100");
    assert.equal(d.marker.d, "M230 39.5H130");
    assert.equal(a.outline, stroke === 1
      ? "M100.5 38.5C115 38.5 115 20.5 130 20.5H229.5V39.5H130C115 39.5 115 38.5 100.5 38.5Z"
      : "M101 38C115 38 115 21 130 21H229V39H130C115 39 115 38 101 38Z");
    assert.equal(d.outline, stroke === 1
      ? "M100 20.5C115 20.5 115 38.5 129.5 38.5C115 38.5 115 39.5 100 39.5H0.5V20.5Z"
      : "M100 21C115 21 115 38 129 38C115 38 115 39 100 39H1V21Z");
  }
});

test("a split column ends with a marker, and an insertion after the last line gets a band", () => {
  withEnv((env) => {
    const c = open(env, ["a\n", "a\nb\n"]);
    for (const side of ["old", "new"]) {
      const marker = c.container.byClass(`gr-${side}-end`);
      assert.equal(marker.length, 1);
      assert.equal(marker[0].getAttribute("aria-hidden"), "true");
    }
    assert.equal(c.paths().length, 1);
    assert.ok(c.paths()[0].hasClass("gr-band-add"));
    assert.equal(c.paths()[0].getAttribute("d"), "M100.5 20C115 20 115 20.5 130 20.5H229.5V39.5H130C115 39.5 115 20 100.5 20Z");
    assert.equal(c.markers()[0].getAttribute("d"), "M0 20.5H100");
    const middle = open(env, ["a\nc\n", "a\nb\nc\n"]);
    assert.equal(middle.paths()[0].getAttribute("d"), c.paths()[0].getAttribute("d"));
    const removal = open(env, ["a\nb\nc\n", "a\nc\n"]);
    assert.ok(removal.paths()[0].hasClass("gr-band-del"));
    assert.equal(removal.paths()[0].getAttribute("d"), "M100 20.5C115 20.5 115 20 129.5 20C115 20 115 39.5 100 39.5H0.5V20.5Z");
    assert.equal(removal.markers()[0].getAttribute("d"), "M230 20.5H130");
  });
});

test("one inert SVG covers both panes with a gap fill and one exterior stroke", () => {
  withEnv((env) => {
    const c = open(env, ["a\nb\nc\n", "a\nB\nc\n"]);
    const [svg] = c.container.byTag("svg");
    assert.equal(svg.ns, "http://www.w3.org/2000/svg");
    assert.ok(svg.parent === c.body());
    assert.ok(svg.hasClass("gr-bands"));
    assert.equal(svg.getAttribute("aria-hidden"), "true");
    assert.equal(svg.getAttribute("viewBox"), "0 0 230 100");
    assert.equal(svg.getAttribute("width"), null);
    assert.equal(svg.getAttribute("style"), null);
    const [fill] = c.fills();
    const [outline] = c.paths();
    assert.deepEqual(svg.children, [fill, outline]);
    for (const path of svg.children) {
      assert.equal(path.ns, svg.ns);
      assert.equal(path.getAttribute("data-block"), "0");
    }
    assert.ok(fill.hasClass("gr-fill-change"));
    assert.equal(fill.getAttribute("d"), "M100 20C115 20 115 20 130 20H130.5V40H130C115 40 115 40 100 40H99.5V20Z");
    assert.ok(outline.hasClass("gr-band-change"));
    assert.equal(outline.getAttribute("d"), "M100 20.5C115 20.5 115 20.5 130 20.5H229.5V39.5H130C115 39.5 115 39.5 100 39.5H0.5V20.5Z");
  });
});

test("selection replaces only the perimeter", () => {
  withEnv((env) => {
    env.height = 80;
    const c = open(env, ["a\nb\nc\nd\n", "A\nx\nb\nD\n"]);
    const [first, last] = c.paths();
    const [add, del] = c.markers();
    const [base, green, other, red] = c.fills();
    const paths = c.container.byTag("path");
    assert.deepEqual(paths, [base, green, first, add, other, red, last, del]);
    assert.deepEqual(c.fills().map((p) => p.classes), [
      ["gr-fill", "gr-fill-change"], ["gr-fill", "gr-fill-add"],
      ["gr-fill", "gr-fill-change"], ["gr-fill", "gr-fill-del"],
    ]);
    assert.ok(add.hasClass("gr-anchor-add"));
    assert.ok(del.hasClass("gr-anchor-del"));
    assert.equal(add.getAttribute("d"), "M0 20.5H100");
    assert.equal(del.getAttribute("d"), "M230 79.5H130");
    const stable = () => [...c.fills(), ...c.markers()].map((p) => [p.classes, p.getAttribute("d")]);
    const before = stable();
    const normal = first.getAttribute("d");
    assert.match(normal, /^M100 0\.5C/);
    c.handle.goTo(0);
    assert.equal(first.getAttribute("d"), "M100 1C115 1 115 1 130 1H229V39H130C115 39 115 19 100 19H1V1Z");
    assert.deepEqual(c.activeBands(), ["0"]);
    assert.deepEqual(stable(), before);
    c.handle.goTo(1);
    assert.equal(last.getAttribute("d"), "M100 41C115 41 115 61 130 61H229V78H130C115 78 115 79 100 79H1V41Z");
    assert.equal(first.getAttribute("d"), normal);
    assert.deepEqual(c.activeBands(), ["1"]);
    assert.deepEqual(stable(), before);
    assert.equal(env.win.scrollY, 0);
    paths.forEach((path, i) => assert.equal(c.container.byTag("path")[i], path));
  });
});

test("the first mount waits for the attach, then draws from the first observed size", () => {
  withEnv((env) => {
    env.attached = false;
    const c = open(env, SIX);
    assert.equal(c.paths().length, 0, "a box with no size has no band");
    assert.equal(c.container.byTag("svg")[0].getAttribute("viewBox"), null);
    env.attached = true;
    assert.ok(env.fireGeometry(c.columns()[0]) >= 1);
    assert.equal(c.paths().length, 3);
    assert.equal(c.container.byTag("svg")[0].getAttribute("viewBox"), "0 0 230 100");
    // The comparison is in its container before it is measured.
    assert.equal(c.container.children[0].byClass("gr-split").length, 1);
  });
});

test("wrapping, late fonts, gap width and hiding re-measure the bands", () => {
  withEnv((env) => {
    const c = open(env, ["a\nb\nc\n", "a\nB\nc\n"]);
    const [path] = c.paths();
    const [fill] = c.fills();
    const original = path.getAttribute("d");
    env.lh = 30;
    assert.ok(env.fireGeometry(c.columns()[0]) >= 1, "the old column is observed");
    assert.match(path.getAttribute("d"), /^M100 30\.5C.*H229\.5V59\.5H130/);
    env.newLineHeight = 40;
    assert.ok(env.fireGeometry(c.columns()[1]) >= 1, "the new column is observed");
    assert.match(path.getAttribute("d"), /^M100 30\.5C115 30\.5 115 40\.5 130 40\.5H229\.5V79\.5H130/);
    assert.equal(c.markers().length, 0, "a wrapped pair has no opposite line");
    env.newLineHeight = env.lh = 20;
    assert.equal(env.doc.fonts.handlers.size, 1);
    env.fontEvent();
    assert.equal(path.getAttribute("d"), original);
    env.gap = 50.5;
    assert.ok(env.fireGeometry(c.container.byClass("gr-gap")[0]) >= 1, "the gap is observed");
    assert.equal(c.container.byTag("svg")[0].getAttribute("viewBox"), "0 0 250.5 100");
    assert.equal(path.getAttribute("d"), "M100 20.5C125.25 20.5 125.25 20.5 150.5 20.5H250V39.5H150.5C125.25 39.5 125.25 39.5 100 39.5H0.5V20.5Z");
    assert.equal(fill.getAttribute("d"), "M100 20C125.25 20 125.25 20 150.5 20H151V40H150.5C125.25 40 125.25 40 100 40H99.5V20Z");
    assert.equal(c.paths()[0], path);
    assert.equal(c.fills()[0], fill);
    env.height = 0;
    env.fireGeometry(c.columns()[0]);
    assert.equal(c.container.byTag("path").length, 0);
    env.gap = 30;
    env.height = 100;
    env.fireGeometry(c.columns()[0]);
    assert.equal(c.paths().length, 1);
    // A window resize measures too.
    env.newLineHeight = env.lh = 30;
    env.win.fire("resize");
    env.flush();
    assert.match(c.paths()[0].getAttribute("d"), /^M100 30\.5C.*H229\.5V59\.5H130/);
  });
});

test("many triggers in one frame measure once, and a disposed view measures nothing", () => {
  withEnv((env) => {
    const c = open(env, SIX);
    env.lineReads = 0;
    env.win.fire("resize");
    env.win.fire("resize");
    env.doc.fonts.handlers.forEach((f) => f());
    assert.equal(env.frames.size, 1);
    env.flush();
    const once = env.lineReads;
    assert.ok(once > 0 && once <= 12, `read ${once} rows`);
    env.win.fire("resize");
    assert.equal(env.frames.size, 1);
    c.handle.dispose();
    assert.equal(env.frames.size, 0, "the queued frame is canceled");
    env.flush();
    assert.equal(env.lineReads, once);
  });
});

test("a small change in a 10,000-line comparison measures only its boundaries, and scrolling reads no rows", () => {
  withEnv((env) => {
    const kept = "same\n".repeat(4999);
    env.height = 10000 * env.lh;
    env.win.innerHeight = 600;
    const c = open(env, [kept + "old\n" + kept, kept + "new\n" + kept]);
    assert.equal(c.paths().length, 1);
    assert.ok(env.lineReads <= 4, `read ${env.lineReads} rows`);
    env.lineReads = 0;
    env.fontEvent();
    assert.ok(env.lineReads <= 4, `read ${env.lineReads} rows after fonts loaded`);
    env.lineReads = 0;
    for (let y = 0; y < 100000; y += 1000) {
      env.win.scrollY = y;
      env.win.fire("scroll");
      env.flush();
    }
    assert.equal(env.lineReads, 0, "a scroll moves two columns and the bands");
  });
});

test("scrolling keeps the perimeter and marker attached", () => {
  for (const panel of [false, true]) withEnv((env) => {
    env.height = 340;
    env.win.innerHeight = 120;
    const scroller = panel ? env.makeScroller(120, 0) : null;
    const c = open(env, LONG, { scroller });
    const [addition, removal] = c.paths();
    const [green, red] = c.markers();
    const paths = c.container.byTag("path");
    const scroll = (y) => {
      if (panel) scroller.scrollTop = y + env.top;
      else env.win.scrollY = y + env.top;
      (scroller || env.win).fire("scroll");
      env.flush();
    };
    assert.equal(c.body().style.height, "440px");
    assert.equal(c.container.byTag("svg")[0].getAttribute("viewBox"), "0 0 230 440");
    const reads = env.lineReads;
    scroll(120);
    assert.equal(addition.getAttribute("d"), "M100.5 180C115 180 115 100.5 130 100.5H229.5V219.5H130C115 219.5 115 180 100.5 180Z");
    assert.equal(green.getAttribute("d"), "M0 180.5H100");
    assert.equal(c.fills()[0].getAttribute("d"), "M100 180C115 180 115 100 130 100H130.5V220H130C115 220 115 180 100 180Z");
    const oldInsertion = c.rows("old")[5];
    assert.equal(oldInsertion.getBoundingClientRect().top, 60);
    scroll(220);
    assert.equal(removal.getAttribute("d"), "M100 240.5C115 240.5 115 280 129.5 280C115 280 115 339.5 100 339.5H0.5V240.5Z");
    assert.equal(red.getAttribute("d"), "M230 280.5H130");
    assert.equal(c.rows("new")[12].getBoundingClientRect().top, 60);
    scroll(120);
    assert.equal(oldInsertion.getBoundingClientRect().top, 60, "the reverse scroll returns to the same point");
    assert.equal(green.getAttribute("d"), "M0 180.5H100");
    paths.forEach((path, i) => assert.equal(c.container.byTag("path")[i], path));
    assert.equal(env.lineReads, reads + 3, "only the test reads rows during a scroll");
    scroll(320);
    assert.equal(c.rows("old").at(-1).getBoundingClientRect().bottom, 120);
    assert.equal(c.rows("new").at(-1).getBoundingClientRect().bottom, 120);
  });
});

test("appended lines scroll the old pane up to one viewport past its end", () => {
  for (const panel of [false, true]) withEnv((env) => {
    env.top = 20;
    env.win.innerHeight = 120;
    const scroller = panel ? env.makeScroller(100, 20) : null;
    const old = "same\n".repeat(10);
    const c = open(env, [old, old + "extra\n".repeat(12)], { scroller, stickyInset: 20 });
    const last = c.rows("old").at(-1);
    const firstAdded = c.rows("new")[10];
    for (const start of [100, 160, 200, 340, 140]) {
      if (panel) scroller.scrollTop = start;
      else env.win.scrollY = start;
      (scroller || env.win).fire("scroll");
      env.flush();
      const top = firstAdded.getBoundingClientRect().top;
      assert.equal(top, 220 - start);
      assert.equal(last.getBoundingClientRect().bottom, Math.max(20, top));
      assert.equal(c.markers()[0].getAttribute("d"), `M0 ${Math.max(start, 200) + 0.5}H100`);
    }
  });
});

test("rounded row edges at fractional zoom keep the shorter pane scrolling to the end", () => {
  for (const error of [-0.0001, 0.0001]) withEnv((env) => {
    env.win.innerHeight = 100;
    const rectOf = env.doc.rectOf;
    env.doc.rectOf = (node) => {
      const box = rectOf(node);
      if (node.hasClass("gr-end")) box.top += error;
      if (node.hasClass("gr-line")) box.bottom -= error;
      return box;
    };
    const text = "same\n".repeat(12);
    const add = open(env, ["same\n".repeat(10), text]);
    const del = open(env, [text, "same\n".repeat(2)]);
    env.win.scrollBy(0, env.top + 140);
    env.flush();
    assert.equal(add.columns()[0].getBoundingClientRect().bottom, 60);
    assert.equal(del.columns()[1].getBoundingClientRect().bottom, 0);
  });
});

test("a scroll back and forth over long one-sided changes returns each column to its place", () => {
  withEnv((env) => {
    env.height = 2000;
    env.win.innerHeight = 200;
    const kept = (n, tag) => Array.from({ length: n }, (_, i) => `${tag}${i}\n`).join("");
    const insert = kept(50, "ins");
    const c = open(env, [kept(10, "k") + "x\n" + kept(10, "m"), kept(10, "k") + insert + "x\n" + kept(10, "m")]);
    const seen = [];
    for (const y of [0, 150, 400, 900, 400, 150, 0]) {
      env.win.scrollY = y;
      env.win.fire("scroll");
      env.flush();
      seen.push(c.rows("old")[0].getBoundingClientRect().top + "/" + c.rows("new")[0].getBoundingClientRect().top);
    }
    assert.deepEqual(seen.slice(0, 3), seen.slice(4).reverse().slice(0, 3));
    assert.equal(seen[0], seen[6]);
  });
});

test("keyboard destinations use the centered distance in the active scroll container", () => {
  for (const usePanel of [false, true]) {
    withEnv((env) => {
      env.height = 340;
      env.win.innerHeight = 140;
      env.top = 70;
      const options = { stickyInset: 20 };
      if (usePanel) options.scroller = env.makeScroller(110, 30);
      const host = env.scroller || env.win;
      const viewportTop = usePanel ? env.scrollerTop : 20;
      const center = (viewportTop + env.win.innerHeight) / 2;
      const c = open(env, LONG, options);
      for (const [key, block, at] of [["ArrowDown", 0, 160], ["ArrowDown", 1, 290], ["ArrowUp", 0, 160]]) {
        c.focus().fire("keydown", { key });
        env.flush();
        assert.equal(host.scrollY ?? host.scrollTop, env.top + at - center);
        assert.deepEqual(c.activeBands(), [String(block)]);
      }
      if (usePanel) assert.equal(env.win.scrollY, 0, "the page stays put when a panel scrolls");
    });
  }
});

test("the comparison centers on the area below the sticky inset of a scrolling panel", () => {
  withEnv((env) => {
    env.height = 340;
    env.win.innerHeight = 140;
    env.top = 70;
    const inset = { value: 52 };
    const panel = env.makeScroller(100, 27);
    const c = open(env, LONG, { scroller: panel, stickyInset: () => inset.value });
    const insertion = c.rows("old")[5];
    let center = (52 + 27 + 100) / 2;
    for (const distance of [160, 170, 160]) {
      panel.scrollTop = env.top + distance - center;
      panel.fire("scroll");
      env.flush();
      assert.equal(insertion.getBoundingClientRect().top, center);
    }
    panel.scrollTop = 20;
    c.focus().fire("keydown", { key: "ArrowDown" });
    env.flush();
    assert.equal(panel.scrollTop, env.top + 160 - center);
    assert.equal(insertion.getBoundingClientRect().top, center);
    assert.equal(env.win.scrollY, 0);
    // The inset is read when it is needed, so a header that grows is respected.
    inset.value = 60;
    center = (60 + 27 + 100) / 2;
    c.handle.goTo(0);
    env.flush();
    assert.equal(insertion.getBoundingClientRect().top, center);
  });
});

test("a find selection stays visible once, then lets the reader scroll away", () => {
  withEnv((env) => {
    env.height = 340;
    env.win.innerHeight = 120;
    const c = open(env, LONG);
    const end = c.rows("old")[14];
    const node = { parentElement: end };
    const range = { startContainer: node, endContainer: node, getBoundingClientRect: () => end.getBoundingClientRect() };
    env.doc.selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => range };
    env.win.scrollY = 225;
    assert.equal(end.getBoundingClientRect().top, 60, "the native find puts its text in view");
    env.doc.fire("selectionchange");
    env.win.fire("scroll");
    env.flush();
    assert.ok(end.getBoundingClientRect().bottom <= env.win.innerHeight);
    assert.equal(env.win.scrollY, 325);
    assert.equal(env.doc.selection.getRangeAt(0), range, "the native selection is unchanged");
    env.win.scrollY = 25;
    env.win.fire("scroll");
    env.flush();
    assert.equal(env.win.scrollY, 25);
    assert.ok(end.getBoundingClientRect().top > env.win.innerHeight);
  });
});

test("a find selection in a scrolling panel scrolls the panel", () => {
  withEnv((env) => {
    env.height = 340;
    env.win.innerHeight = 400;
    const panel = env.makeScroller(120, 0);
    const c = open(env, LONG, { scroller: panel });
    const end = c.rows("old")[14];
    const node = { parentElement: end };
    const range = { startContainer: node, endContainer: node, getBoundingClientRect: () => end.getBoundingClientRect() };
    env.doc.selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => range };
    panel.scrollTop = 225;
    env.doc.fire("selectionchange");
    panel.fire("scroll");
    env.flush();
    assert.ok(end.getBoundingClientRect().bottom <= 120);
    assert.equal(env.win.scrollY, 0);
    assert.equal(panel.scrollTop, 325);
  });
});

test("pointer selection remains native while alignment continues", () => {
  withEnv((env) => {
    env.height = 340;
    env.win.innerHeight = 120;
    const c = open(env, LONG);
    const node = { parentElement: c.rows("old")[14] };
    const range = { startContainer: node, endContainer: node, getBoundingClientRect: () => node.parentElement.getBoundingClientRect() };
    c.focus().fire("pointerdown", { pointerId: 3, isPrimary: true });
    env.doc.selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => range };
    env.doc.fire("selectionchange");
    env.win.fire("pointerup", { pointerId: 3 });
    env.doc.fire("selectionchange");
    env.win.scrollY = 225;
    env.win.fire("scroll");
    env.flush();
    assert.equal(env.win.scrollY, 225, "a native selection does not cause a second scroll");
    assert.ok(node.parentElement.getBoundingClientRect().top > env.win.innerHeight, "alignment still moves the column");
  });
});

test("keys and focus belong to the viewer by default", () => {
  withEnv((env) => {
    const c = open(env);
    const f = c.focus();
    assert.equal(f.getAttribute("tabindex"), "0");
    assert.equal(f.getAttribute("role"), "group");
    assert.ok(f.getAttribute("aria-label").length > 0);
    assert.deepEqual(c.active(), []);
    const steps = [["ArrowDown", 0], ["ArrowDown", 1], ["ArrowDown", 2], ["ArrowDown", 2], ["ArrowUp", 1], ["ArrowUp", 0], ["ArrowUp", 0]];
    for (const [key, block] of steps) {
      assert.equal(f.fire("keydown", { key }).defaultPrevented, true, key);
      assert.deepEqual(c.active(), [`new${block * 2}`, `old${block * 2}`]);
      assert.deepEqual(c.activeBands(), [String(block)]);
    }
    // Without a measured layout the active row scrolls into view, nearest.
    assert.ok(c.rows("old")[0].scrolled.length >= 1);
    assert.ok(c.rows("old")[0].scrolled.every((o) => o.block === "nearest"));
    // A click on the comparison focuses it, and leaves a selection alone.
    const row = c.rows("old")[0];
    assert.equal(f.fire("click", { target: row }).defaultPrevented, false);
    assert.equal(f.focused, 1);
    env.doc.selection = { isCollapsed: false };
    f.fire("click", { target: row });
    assert.equal(f.focused, 1);
    env.doc.selection = { isCollapsed: true };
    f.fire("click", { target: row, button: 2 });
    assert.equal(f.focused, 1);
    // Keys with a modifier, a selection, composition or another target keep their default.
    const quiet = (ev) => assert.equal(f.fire("keydown", ev).defaultPrevented, false, JSON.stringify(Object.keys(ev)));
    for (const mod of ["ctrlKey", "metaKey", "altKey", "shiftKey"]) quiet({ key: "ArrowDown", [mod]: true });
    quiet({ key: "ArrowDown", isComposing: true });
    quiet({ key: "ArrowDown", target: new FakeEl("button", env.doc) });
    quiet({ key: "ArrowLeft" });
    quiet({ key: "Tab" });
    env.doc.selection = { isCollapsed: false };
    quiet({ key: "ArrowDown" });
  });
});

test("a host that owns navigation gets no focus target and no key handler", () => {
  withEnv((env) => {
    const seen = [];
    const c = open(env, SIX, { keys: false, onActiveChange: (i, n) => seen.push([i, n]) });
    const f = c.focus();
    assert.equal(f.getAttribute("tabindex"), null);
    assert.equal(f.getAttribute("role"), null);
    assert.equal(f.listeners.get("keydown")?.size ?? 0, 0);
    assert.equal(f.listeners.get("click")?.size ?? 0, 0);
    assert.equal(f.fire("keydown", { key: "ArrowDown" }).defaultPrevented, false);
    assert.deepEqual(c.active(), []);
    // The host still steps through the changes itself.
    assert.equal(c.handle.goTo(1), true);
    assert.deepEqual(c.active(), ["new2", "old2"]);
    assert.deepEqual(seen, [[1, 3]]);
  });
});

test("locate finds the row of a text node in a changed word and excludes foreign hosts", () => {
  withEnv((env) => {
    const c = open(env, ["alpha beta\n", "alpha gamma\n"]);
    const word = c.rows("new")[0].byClass("gr-word")[0];
    const text = word.children[0];
    assert.equal(text.nodeType, 3);
    // The browser gives a Text node a parentElement, and no closest. The fake text has the parent alone.
    Object.defineProperty(text, "parentElement", { get: () => text.parent });
    assert.equal(text.closest, undefined);
    assert.deepEqual(c.handle.locate(text), { side: "new", line: 1 });
    assert.deepEqual(c.handle.locate(word), { side: "new", line: 1 });
    // A text node of another host, even one with the same classes, is not in this comparison.
    const other = open(env, ["alpha beta\n", "alpha gamma\n"]);
    const foreign = other.rows("new")[0].byClass("gr-word")[0].children[0];
    Object.defineProperty(foreign, "parentElement", { get: () => foreign.parent });
    assert.equal(c.handle.locate(foreign), null);
    // A text node with no parent element has no row.
    assert.equal(c.handle.locate({ nodeType: 3, parentElement: null }), null);
  });
});

test("goTo, the active change callback and the line lookup", () => {
  withEnv((env) => {
    const seen = [];
    const c = open(env, SIX, { onActiveChange: (i, n) => seen.push([i, n]) });
    assert.equal(c.handle.changes, 3);
    assert.equal(c.handle.active, -1);
    assert.equal(c.handle.goTo(2), true);
    assert.equal(c.handle.active, 2);
    assert.equal(c.handle.goTo(3), false);
    assert.equal(c.handle.goTo(-1), false);
    assert.equal(c.handle.goTo(1.5), false);
    assert.equal(c.handle.goTo("0"), false);
    c.focus().fire("keydown", { key: "ArrowUp" });
    assert.deepEqual(seen, [[2, 3], [1, 3]]);
    // Side-aware lookup by the original line numbers, one-based.
    assert.equal(c.handle.lineAt("old", 1), c.rows("old")[0]);
    assert.equal(c.handle.lineAt("new", 5), c.rows("new")[4]);
    assert.equal(c.handle.lineAt("old", 0), null);
    assert.equal(c.handle.lineAt("old", 6), null);
    assert.equal(c.handle.lineAt("middle", 1), null);
    assert.deepEqual(c.handle.locate(c.rows("new")[3].children[2]), { side: "new", line: 4 });
    assert.deepEqual(c.handle.locate(c.rows("old")[0]), { side: "old", line: 1 });
    assert.equal(c.handle.locate(c.container), null);
    assert.equal(c.handle.locate(c.container.byClass("gr-end")[0]), null);
    // A comparison with no changes has nothing to go to.
    const same = open(env, ["a\n", "a\n"]);
    assert.equal(same.handle.changes, 0);
    assert.equal(same.handle.goTo(0), false);
  });
});

test("Unified has no linked scrolling, so goTo and the lookup decline", () => {
  withEnv((env) => {
    const c = open(env, SIX, {}, 300);
    assert.equal(c.handle.view, "unified");
    assert.equal(c.handle.goTo(0), false);
    assert.equal(c.handle.lineAt("old", 1), null);
    assert.equal(c.handle.changes, 0);
    assert.equal(env.win.listenerCount(), 0, "no scroll or resize listener");
    assert.equal(env.frames.size, 0);
  });
});

test("the active change survives a switch of view and a reflow", () => {
  withEnv((env) => {
    const c = open(env, SIX);
    c.handle.goTo(1);
    c.handle.setView("unified");
    assert.equal(c.isSplit(), false);
    assert.equal(c.handle.active, 1);
    assert.equal(c.handle.goTo(1), false);
    c.handle.setView("split");
    env.flush();
    assert.deepEqual(c.active(), ["new2", "old2"]);
    assert.deepEqual(c.activeBands(), ["1"]);
    env.resize(c.container, 300);
    env.resize(c.container, 900);
    env.flush();
    assert.deepEqual(c.active(), ["new2", "old2"]);
    assert.deepEqual(c.activeBands(), ["1"]);
    env.lh = 30;
    env.fireGeometry(c.columns()[0]);
    assert.deepEqual(c.activeBands(), ["1"], "a re-measured band keeps the mark");
    assert.equal(c.handle.goTo(0), true);
    assert.deepEqual(c.active(), ["new0", "old0"]);
  });
});

test("a switch of view releases the listeners, observers, fonts and frames of the split view", () => {
  withEnv((env) => {
    const panel = env.makeScroller(100, 0);
    const c = open(env, SIX, { scroller: panel });
    const geometry = env.live().filter((o) => !o.targets.includes(c.container));
    assert.ok(geometry.length >= 1);
    assert.equal(env.doc.fonts.handlers.size, 1);
    assert.ok(env.win.listenerCount() > 0 && panel.listenerCount() > 0 && env.doc.listenerCount() > 0);
    env.win.fire("scroll");
    assert.equal(env.frames.size, 0, "a layout that fits queues no scroll frame");
    env.win.fire("resize");
    assert.equal(env.frames.size, 1);
    c.handle.setView("unified");
    assert.ok(geometry.every((o) => !o.live));
    assert.equal(env.frames.size, 0);
    assert.equal(env.doc.fonts.handlers.size, 0);
    assert.equal(env.win.listenerCount(), 0);
    assert.equal(panel.listenerCount(), 0);
    assert.equal(env.doc.listenerCount(), 0);
    assert.equal(env.live().length, 1, "only the width observer stays");
    c.handle.setView("split");
    assert.equal(env.doc.fonts.handlers.size, 1, "one font handler, not two");
    c.handle.dispose();
    assert.equal(env.live().length, 0);
    assert.equal(env.doc.fonts.handlers.size, 0);
    assert.equal(env.win.listenerCount(), 0);
    assert.equal(panel.listenerCount(), 0);
    assert.equal(env.doc.listenerCount(), 0);
    assert.equal(env.frames.size, 0);
    // A stale callback after the disposer changes nothing and does not throw.
    for (const o of env.observers) o.cb([{ target: c.container, contentRect: { width: 300, height: 100 } }], o);
    env.flush();
    c.handle.dispose();
  });
});

test("scrolling and reflow keep syntax cached within each mount", () => {
  withEnv((env) => {
    env.height = 360;
    env.win.innerHeight = 120;
    const calls = [];
    const prism = {
      languages: { javascript: {} },
      tokenize(text) { calls.push(text); return [{ type: "comment", content: text }]; },
    };
    const texts = LONG.map((text) => "#!/usr/bin/env node\n" + text);
    const c = open(env, texts, { prism });
    assert.deepEqual(calls, texts);
    const row = c.rows("old")[1];
    const part = row.byClass("gr-syntax-comment")[0];
    assert.equal(part.textContent, "p0");
    env.lineReads = 0;
    env.win.scrollBy(0, 90);
    assert.equal(env.frames.size, 1);
    env.flush();
    assert.equal(env.lineReads, 0);
    env.win.fire("resize");
    env.fontEvent();
    assert.equal(c.rows("old")[1], row);
    assert.equal(row.byClass("gr-syntax-comment")[0], part);
    assert.deepEqual(calls, texts);
  });
});

test("scrolling stays proportional to the changes, with one frame for many scroll events", () => {
  withEnv((env) => {
    env.height = 340;
    env.win.innerHeight = 120;
    const c = open(env, LONG);
    env.lineReads = 0;
    for (let i = 0; i < 50; i++) {
      env.win.scrollY = i * 4;
      env.win.fire("scroll");
    }
    assert.equal(env.frames.size, 1);
    env.flush();
    assert.equal(env.lineReads, 0);
    const reads = c.paths().length;
    assert.equal(reads, 2);
  });
});

test("each comparison keeps its own active change and listeners", () => {
  withEnv((env) => {
    const one = open(env);
    const two = open(env, ["x\ny\nz\n", "X\ny\nZ\n"]);
    one.focus().fire("keydown", { key: "ArrowDown" });
    one.focus().fire("keydown", { key: "ArrowDown" });
    two.focus().fire("keydown", { key: "ArrowDown" });
    assert.deepEqual(one.active(), ["new2", "old2"]);
    assert.deepEqual(two.active(), ["new0", "old0"]);
    one.handle.dispose();
    two.handle.goTo(1);
    assert.deepEqual(two.active(), ["new2", "old2"]);
    two.handle.dispose();
    assert.equal(env.win.listenerCount(), 0);
  });
});

test("equal texts and hostile names give no band and no markup", () => {
  withEnv((env) => {
    const same = open(env, ["a\nb\n", "a\nb\n"]);
    assert.equal(same.paths().length, 0);
    same.focus().fire("keydown", { key: "ArrowDown" });
    assert.deepEqual(same.active(), []);
    const c = open(env, ["<script>1</script>\n", "<i>2</i>\n"]);
    for (const e of c.container.all()) assert.ok(["div", "span", "svg", "path"].includes(e.tag), e.tag);
  });
});

test("keyStep, nextBlock and shouldFocus are those of memcore", () => {
  const target = {};
  const key = (k, extra = {}) => ({ key: k, target, currentTarget: target, defaultPrevented: false, ...extra });
  assert.equal(keyStep(key("ArrowDown"), null), 1);
  assert.equal(keyStep(key("ArrowUp"), { isCollapsed: true }), -1);
  assert.equal(keyStep(key("ArrowDown", { target: {} }), null), 0);
  assert.equal(keyStep(key("ArrowDown", { ctrlKey: true }), null), 0);
  assert.equal(keyStep(key("ArrowDown", { isComposing: true }), null), 0);
  assert.equal(keyStep(key("ArrowDown", { defaultPrevented: true }), null), 0);
  assert.equal(keyStep(key("ArrowDown"), { isCollapsed: false }), 0);
  assert.equal(keyStep(key("ArrowLeft"), null), 0);
  assert.equal(nextBlock(0, -1, 1), -1);
  assert.equal(nextBlock(3, -1, 1), 0);
  assert.equal(nextBlock(3, -1, -1), 2);
  assert.equal(nextBlock(3, 2, 1), 2);
  assert.equal(nextBlock(3, 0, -1), 0);
  assert.equal(nextBlock(3, 0, 1), 1);
  const plain = { button: 0, defaultPrevented: false, target: { closest: () => null } };
  assert.equal(shouldFocus(plain, { isCollapsed: true }), true);
  assert.equal(shouldFocus(plain, null), true);
  assert.equal(shouldFocus(plain, { isCollapsed: false }), false);
  assert.equal(shouldFocus({ ...plain, button: 2 }, null), false);
  assert.equal(shouldFocus({ ...plain, defaultPrevented: true }, null), false);
  assert.equal(shouldFocus({ ...plain, shiftKey: true }, null), false);
  assert.equal(shouldFocus({ ...plain, target: { closest: () => ({}) } }, null), false);
});

test("bounded Unified and unaligned Split jumps scroll only the supplied scroller", () => {
  for (const view of ["unified", "split"]) {
    withEnv((env) => {
      const panel = env.makeScroller(150, 100);
      env.top = 320;
      env.height = 40;
      panel.scrollTop = 50;
      env.win.scrollY = 20;
      const container = env.container(1000);
      panel.append(container);
      const rectOf = env.doc.rectOf;
      env.doc.rectOf = (node) => {
        if (node.hasClass("gr-urow")) {
          const top = 260 - panel.scrollTop;
          return { top, bottom: top + 20, height: 20 };
        }
        return rectOf(node);
      };
      const handle = mount(container, {
        oldName: "before", newName: "after", original: "one\ntwo\n",
        edits: [[0, 1, "first\n"]],
      }, { view, controls: false, keys: false, scroller: panel, stickyInset: 140 });
      assert.equal(handle.view, view);
      const target = container.byClass(view === "unified" ? "gr-urow" : "gr-line");
      const outerY = env.win.scrollY;
      const from = panel.scrollTop;
      assert.equal(handle.goTo(0), true);
      assert.equal(panel.scrollTop, from + (view === "unified" ? 25 : 20));
      assert.equal(env.win.scrollY, outerY);
      assert.ok(target.every(row => row.scrolled.length === 0));
      handle.dispose();
    });
  }
});
