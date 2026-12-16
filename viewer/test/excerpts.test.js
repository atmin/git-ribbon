// Excerpt offsets are positions in the file, independent of how many rows the host supplies.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mount, maxBytes, maxLines, wordBudget } from "../viewer.js";
import { fakeDom } from "./fake-dom.js";

function setup(t) {
  const env = fakeDom();
  t.after(() => env.restore());
  return env;
}

function record() {
  return {
    oldName: "old.txt",
    newName: "new.txt",
    reason: "the original is larger than the limit",
    excerpts: [
      { oldStart: 97, oldCount: 4, newStart: 97, newCount: 5, original: "one\nold word\nthree\r\nfour\n", edits: [[1, 1, "new word\nextra\n"], [1, 1, "last\n"]] },
      { oldStart: 120, oldCount: 2, newStart: 121, newCount: 1, original: "gone\nend", edits: [[0, 1, ""]] },
    ],
  };
}

test("excerpts show labeled Unified rows with both original numbers and explicit gaps", (t) => {
  const env = setup(t);
  const c = env.container(1400);
  const h = mount(c, record());
  assert.equal(h.view, "unified");
  assert.equal(h.setView("split"), "unified");
  assert.equal(c.byClass("gr-button")[0].disabled, true);
  assert.equal(c.byClass("gr-split").length, 0);
  assert.equal(env.live().length, 0);
  assert.match(c.byClass("gr-reduced")[0].textContent, /Reduced context.*the original is larger than the limit/);
  const gaps = c.byClass("gr-omitted");
  assert.equal(gaps.length, 2);
  assert.match(gaps[0].textContent, /1–96/);
  assert.match(gaps[1].textContent, /101–119.*102–120/);
  for (const gap of gaps) assert.equal(h.locate(gap), null);
  const rows = c.byClass("gr-urow");
  assert.deepEqual(rows.map((row) => row.byClass("gr-num").map((n) => n.getAttribute("data-n"))), [
    ["97", "97"], ["98", ""], ["", "98"], ["", "99"], ["99", "100"], ["100", ""], ["", "101"], ["120", ""], ["121", "121"],
  ]);
  assert.equal(h.lineAt("old", 99), h.lineAt("new", 100));
  assert.deepEqual(h.locate(rows[4]), { side: "new", line: 100, oldLine: 99 });
  assert.deepEqual(h.locate(rows[7].byClass("gr-text")[0]), { side: "old", line: 120 });
  assert.deepEqual(h.locate(rows[3]), { side: "new", line: 99 });
  for (const line of [1, 96, 101, 119, 122, 98.5, "98"]) assert.equal(h.lineAt("old", line), null);
  assert.equal(h.lineAt("new", 120), null);
  assert.equal(rows[1].textContent, "old word");
  assert.ok(rows[1].byClass("gr-word-del").length);
  assert.equal(c.byClass("gr-eof").length, 1);
});

test("omitted lines separate outlines", (t) => {
  const env = setup(t);
  const c = env.container();
  const h = mount(c, record());
  const locations = (name) => c.byClass(name).map((row) => h.locate(row));
  assert.deepEqual(locations("gr-first"), [
    { side: "old", line: 98 }, { side: "old", line: 100 }, { side: "old", line: 120 },
  ]);
  assert.deepEqual(locations("gr-last"), [
    { side: "new", line: 99 }, { side: "new", line: 101 }, { side: "old", line: 120 },
  ]);
  for (const row of [...c.byClass("gr-reduced"), ...c.byClass("gr-omitted"), ...c.byClass("gr-same")]) {
    assert.equal(row.getAttribute("data-block"), null);
    assert.ok(!row.classes.some((name) => name.startsWith("gr-block-")));
  }
  assert.ok(h.goTo(1));
  assert.deepEqual(locations("gr-active"), [{ side: "old", line: 100 }, { side: "new", line: 101 }]);
  assert.ok(h.goTo(2));
  assert.deepEqual(locations("gr-active"), [{ side: "old", line: 120 }]);
  assert.ok(h.lineAt("old", 120).hasClass("gr-block-del"));
  assert.equal(c.byClass("gr-anchor").length, 0);
});

test("jumps and callbacks follow edits across gaps even when the changed rows touch on screen", (t) => {
  const env = setup(t);
  const c = env.container(400);
  const calls = [];
  const h = mount(c, record(), { controls: false, onActiveChange: (i, n) => calls.push([i, n]) });
  assert.equal(h.changes, 3);
  assert.equal(h.active, -1);
  assert.equal(h.goTo(3), false);
  assert.ok(h.goTo(2));
  assert.equal(h.active, 2);
  assert.equal(h.lineAt("old", 120).scrolled.length, 1);
  assert.deepEqual(c.byClass("gr-active").map((row) => h.locate(row)), [{ side: "old", line: 120 }]);
  assert.ok(h.goTo(1));
  assert.equal(h.lineAt("old", 100).scrolled.length, 1);
  assert.ok(h.goTo(0));
  assert.equal(c.byClass("gr-active").length, 3);
  assert.deepEqual(calls, [[2, 3], [1, 3], [0, 3]]);
  h.dispose();
  assert.equal(h.lineAt("old", 100), null);
  assert.equal(h.goTo(0), false);
  assert.equal(c.children.length, 0);
});

test("rangeText preserves line ends and refuses selections across omitted lines", (t) => {
  const env = setup(t);
  const h = mount(env.container(), record());
  assert.equal(h.rangeText("new", 98, 100), "new word\nextra\nthree\r\n");
  assert.equal(h.rangeText("old", 120, 121), "gone\nend");
  assert.equal(h.rangeText("new", 121, 121), "end");
  assert.equal(h.rangeText("new", 101, 121), null);
  assert.equal(h.rangeText("old", 100, 120), null);
  assert.equal(h.rangeText("old", 119, 120), null);
  assert.equal(h.rangeText("old", 119, 119), null);
  assert.equal(h.rangeText("new", 97, 122), null);
  for (const args of [["other", 97, 99], ["new", 98, 97], ["old", 98.5, 99], ["old", "98", 99]]) {
    assert.equal(h.rangeText(...args), null);
  }
  h.dispose();
  assert.equal(h.rangeText("old", 97, 98), null);
  const full = mount(env.container(), { oldName: "a", newName: "b", original: "a\nb", edits: [[1, 1, "B\n"]] });
  for (const choice of ["split", "unified"]) {
    full.setView(choice);
    assert.equal(full.rangeText("old", 1, 2), "a\nb");
    assert.equal(full.rangeText("new", 2, 2), "B\n");
    assert.equal(full.rangeText("old", 0, 1), null);
    assert.equal(full.rangeText("new", 1, 3), null);
  }
});

test("empty sides and distant lines need no hidden rows or addresses", (t) => {
  const env = setup(t);
  const c = env.container();
  const far = 2_000_000_000;
  const h = mount(c, {
    ...record(), reason: "<script>reason</script>",
    excerpts: [
      { oldStart: 1, newStart: 1, oldCount: 0, newCount: 1, original: "", edits: [[0, 0, "<b>source</b>\n"]] },
      { oldStart: far, newStart: far + 1, oldCount: 1, newCount: 0, original: "old", edits: [[0, 1, ""]] },
    ],
  });
  assert.equal(c.byClass("gr-urow").length, 2);
  assert.equal(c.byClass("gr-omitted").length, 1);
  assert.equal(c.byTag("script").length + c.byTag("b").length, 0);
  assert.equal(h.rangeText("old", 1, far), null);
  assert.equal(h.rangeText("old", far, far), "old");
  assert.equal(h.lineAt("new", far + 1), null);
  assert.equal(h.lineAt("old", 1), null);
  assert.equal(h.lineAt("old", far).getAttribute("data-old"), String(far));
  for (const n of c.byClass("gr-num")) assert.equal(n.style.width, "10ch", "long numbers keep both gutters aligned");
  assert.equal(h.changes, 2);
});

test("the excerpts share the word budget", (t) => {
  const env = setup(t);
  const c = env.container();
  const long = "x ".repeat(wordBudget);
  mount(c, {
    ...record(),
    excerpts: [
      { oldStart: 1, newStart: 1, oldCount: 1, newCount: 1, original: long + "\n", edits: [[0, 1, "first\n"]] },
      { oldStart: 9, newStart: 9, oldCount: 1, newCount: 1, original: "old\n", edits: [[0, 1, "new\n"]] },
    ],
  });
  assert.equal(c.byClass("gr-word").length, 0);
});

test("bad offsets, counts, mixed inputs and oversized excerpts fail before drawing", (t) => {
  const env = setup(t);
  const [a, b] = record().excerpts;
  const bad = [
    { original: "" }, { edits: [] }, { newText: "" }, { oldText: "" }, { reason: null }, { reason: "" },
    { excerpts: [] }, { excerpts: {} }, { excerpts: [null] },
  ];
  for (const change of [
    { oldStart: 0 }, { newStart: 98 }, { oldCount: -1 }, { oldCount: 5 }, { newCount: 4 },
    { oldStart: 97.5 }, { newCount: "5" }, { oldStart: Number.MAX_SAFE_INTEGER, newStart: Number.MAX_SAFE_INTEGER },
    { edits: [], newCount: 4 }, { edits: [[0, 0, "x\n"], [0, 1, ""]] },
    { original: "one\nold word\nthree\r\nfour" }, { edits: [[1, 1, "a\nb\n"], [1, 1, "last"]] },
    { original: "x".repeat(maxBytes) + "\nx\nx\nx\n" },
    { original: "a\n".repeat(maxLines), oldCount: maxLines, newCount: maxLines + 1 },
  ]) bad.push({ excerpts: [{ ...a, ...change }, b] });
  for (const change of [{ oldStart: 101, newStart: 102 }, { oldStart: 99, newStart: 100 }, { newStart: 120 }]) {
    bad.push({ excerpts: [a, { ...b, ...change }] });
  }
  for (const change of bad) {
    const c = env.container();
    assert.throws(() => mount(c, { ...record(), ...change }), /TypeError|RangeError/);
    assert.equal(c.children.length, 0);
    assert.equal(env.live().length, 0);
  }
});
