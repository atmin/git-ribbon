// Tests of mount: the responsive raw comparison in a host element, on a fake DOM and without a browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { diffRows, fits, maxBytes, maxLines, mount, splitMinWidth, viewFor } from "../viewer.js";
import { fakeDom } from "./fake-dom.js";

// withDom runs fn(env) with the fake globals, then removes them.
function withDom(fn) {
  const env = fakeDom();
  try {
    return fn(env);
  } finally {
    env.restore();
  }
}

const cmp = (oldText = "a\nb\nc\n", newText = "a\nB\nc\n") => ({ oldName: "old.txt", newName: "new.txt", oldText, newText });
const buttons = (root) => root.byTag("button");
const label = (b) => b.textContent;
const isSplit = (root) => root.byClass("gr-split").length === 1;
const isUnified = (root) => root.byClass("gr-diff").length === 1;

test("viewFor requires enough width and both sides within the text limits", () => {
  assert.equal(splitMinWidth, 720);
  assert.equal(maxBytes, 1 << 20);
  assert.equal(maxLines, 10000);
  assert.equal(viewFor({ fits: true, width: 720 }), "split");
  assert.equal(viewFor({ fits: true, width: 719 }), "unified");
  assert.equal(viewFor({ fits: true, width: 900, choice: "unified" }), "unified");
  assert.equal(viewFor({ fits: false, width: 900 }), "unified");
});

test("fits counts lines and UTF-8 bytes, inclusive", () => {
  assert.deepEqual(fits(""), { lines: 1, linesFit: true, bytesFit: true });
  assert.equal(fits("\n".repeat(9999)).linesFit, true);
  assert.equal(fits("\n".repeat(10000)).linesFit, false);
  assert.equal(fits("x".repeat(maxBytes)).bytesFit, true);
  assert.equal(fits("x".repeat(maxBytes + 1)).bytesFit, false);
  assert.equal(fits("é".repeat(maxBytes / 2)).bytesFit, true);
  assert.equal(fits("é".repeat(maxBytes / 2) + "x").bytesFit, false);
});

test("719 pixels show Unified and 720 pixels show both sides", () => {
  withDom((env) => {
    const narrow = env.container(719);
    const a = mount(narrow, cmp());
    assert.equal(a.view, "unified");
    assert.ok(isUnified(narrow) && !isSplit(narrow));
    const wide = env.container(720);
    const b = mount(wide, cmp());
    assert.equal(b.view, "split");
    assert.ok(isSplit(wide) && !isUnified(wide));
    env.resize(narrow, 720);
    assert.equal(a.view, "split");
    assert.ok(isSplit(narrow));
    env.resize(narrow, 719);
    assert.equal(a.view, "unified");
    assert.ok(isUnified(narrow) && !isSplit(narrow));
  });
});

test("the first width is the content width, like the observer, at the padded 720 pixel boundary", () => {
  withDom((env) => {
    const padded = (clientWidth, left, right) => {
      const c = env.container(clientWidth);
      env.win.getComputedStyle = () => ({ paddingLeft: `${left}px`, paddingRight: `${right}px` });
      return c;
    };
    const wide = padded(760, 20, 20);
    const a = mount(wide, cmp());
    assert.equal(a.view, "split");
    const narrow = padded(759, 20, 20);
    const b = mount(narrow, cmp());
    assert.equal(b.view, "unified");
    assert.ok(buttons(narrow)[0].disabled);
    env.resize(narrow, 720);
    assert.equal(b.view, "split");
    env.win.getComputedStyle = () => ({ paddingLeft: "", paddingRight: "bad" });
    assert.equal(mount(env.container(720), cmp()).view, "split");
    delete env.win.getComputedStyle;
    assert.equal(mount(env.container(720), cmp()).view, "split");
  });
});

test("raw Unified is the patch of memcore with three lines of context", () => {
  withDom((env) => {
    const c = env.container(400);
    const text = (n) => Array.from({ length: n }, (_, i) => `line ${i}\n`).join("");
    const input = cmp(text(20), text(20).replace("line 10\n", "changed\n"));
    mount(c, input);
    const got = c.byClass("gr-diff")[0].byTag("span").map((s) => s.textContent).join("");
    const want = diffRows("old.txt", "new.txt", input.oldText, input.newText).map((r) => r.text + "\n").join("");
    assert.equal(got, want);
  });
});

test("size limits are inclusive and a larger side falls back to Unified without an observer", () => {
  withDom((env) => {
    const sets = [
      ["x".repeat(maxBytes - 1) + "\n", "y" + "x".repeat(maxBytes - 2) + "\n", true],
      ["x".repeat(maxBytes), "y" + "x".repeat(maxBytes - 1), true],
      ["x".repeat(maxBytes + 1), "x".repeat(maxBytes), false],
      ["\n".repeat(9999), "y\n" + "\n".repeat(9998), true],
      ["\n".repeat(10000), "y\n" + "\n".repeat(9999), false],
    ];
    for (const [oldText, newText, fit] of sets) {
      const c = env.container(1200);
      const h = mount(c, cmp(oldText, newText));
      assert.equal(h.view, fit ? "split" : "unified");
      assert.equal(isSplit(c), fit);
      assert.equal(env.watching(c).length, fit ? 1 : 0);
      if (!fit) assert.ok(buttons(c).find((b) => label(b) === "Side by side").disabled);
    }
  });
});

test("a larger new side also falls back", () => {
  withDom((env) => {
    const c = env.container(1200);
    mount(c, cmp("a\n", "x".repeat(maxBytes + 1)));
    assert.ok(isUnified(c) && env.observers.length === 0);
  });
});

test("the viewer has its own view buttons, and a host option removes them", () => {
  withDom((env) => {
    const c = env.container(1000);
    const h = mount(c, cmp());
    const [side, uni] = buttons(c);
    assert.deepEqual(buttons(c).map(label), ["Side by side", "Unified"]);
    assert.ok(buttons(c).every((b) => b.getAttribute("type") === "button"));
    assert.deepEqual(buttons(c).map((b) => b.getAttribute("aria-pressed")), ["true", "false"]);
    uni.click();
    assert.equal(h.view, "unified");
    assert.deepEqual(buttons(c).map((b) => b.getAttribute("aria-pressed")), ["false", "true"]);
    assert.ok(isUnified(c));
    side.click();
    assert.equal(h.view, "split");
    assert.ok(isSplit(c));

    const bare = env.container(1000);
    const g = mount(bare, cmp(), { controls: false });
    assert.deepEqual(buttons(bare), []);
    g.setView("unified");
    assert.ok(isUnified(bare));
    assert.equal(g.view, "unified");
  });
});

test("setView keeps the choice when the width forbids Split", () => {
  withDom((env) => {
    const c = env.container(500);
    const h = mount(c, cmp());
    assert.ok(buttons(c)[0].disabled);
    assert.equal(h.setView("split"), "unified");
    env.resize(c, 800);
    assert.equal(h.view, "split");
    assert.ok(!buttons(c)[0].disabled);
    h.setView("unified");
    env.resize(c, 1200);
    assert.equal(h.view, "unified");
    assert.throws(() => h.setView("diagonal"), RangeError);
  });
});

test("an initial view option is honored", () => {
  withDom((env) => {
    const c = env.container(1000);
    assert.equal(mount(c, cmp(), { view: "unified" }).view, "unified");
  });
});

test("line actions position rows before the first scroll measurement", () => {
  const input = { oldName: "a", newName: "a", original: "a\n", edits: [[0, 1, "b\n"]] };
  for (const view of ["split", "unified"]) {
    withDom((env) => {
      const c = env.container();
      let annotated;
      Object.defineProperty(env.win, "scrollY", {
        get() {
          annotated ??= c.children[0].hasClass("gr-annotated");
          return 0;
        },
      });
      const h = mount(c, input, { view, trackScroll: true, onLineAction() {} });
      assert.equal(annotated, true, view);
      h.dispose();
    });
  }
});

test("marker-only hosts position rows on demand and raw input has no actions", () => {
  withDom((env) => {
    const c = env.container();
    const h = mount(c, { oldName: "a", newName: "a", original: "a\n", edits: [[0, 1, "b\n"]] });
    const annotated = () => c.children[0].hasClass("gr-annotated");
    assert.equal(annotated(), false);
    h.setMarkers([{ side: "new", line: 1, element: env.doc.createElement("button") }]);
    assert.equal(annotated(), true);
    h.setMarkers([]);
    assert.equal(annotated(), false);
    h.dispose();
    const raw = mount(c, cmp(), { onLineAction() {} });
    assert.equal(annotated(), false);
    raw.dispose();
  });
});

test("two mounts keep separate state", () => {
  withDom((env) => {
    const c1 = env.container(1000);
    const c2 = env.container(1000);
    const h1 = mount(c1, cmp("a\n", "b\n"));
    const h2 = mount(c2, cmp("x\n", "y\n"));
    h1.setView("unified");
    assert.ok(isUnified(c1) && isSplit(c2));
    env.resize(c2, 300);
    assert.ok(isUnified(c2));
    assert.equal(h1.view, "unified");
    h1.dispose();
    assert.equal(c1.children.length, 0);
    assert.equal(c2.children.length, 1);
    assert.equal(env.watching(c1).length, 0);
    assert.equal(env.watching(c2).length, 1);
  });
});

test("split rows keep source selectable and draw signs and numbers from data attributes", () => {
  withDom((env) => {
    const c = env.container(1000);
    mount(c, cmp("one\ntwo\nthree", "one\n2\nthree\nfour\n"));
    const rows = c.byClass("gr-line");
    assert.equal(rows.length, 3 + 4);
    for (const row of rows) {
      const [num, sign, text] = row.children;
      assert.ok(num.hasClass("gr-num") && sign.hasClass("gr-sign") && text.hasClass("gr-text"));
      assert.equal(num.textContent, "");
      assert.equal(sign.textContent, "");
      assert.match(num.getAttribute("data-n"), /^\d+$/);
      assert.match(sign.getAttribute("data-sign"), /^[ +-]$/);
    }
    const oldSide = c.byClass("gr-old-side")[0];
    const newSide = c.byClass("gr-new-side")[0];
    assert.deepEqual(oldSide.byClass("gr-text").map((e) => e.textContent), ["one", "two", "three"]);
    assert.deepEqual(newSide.byClass("gr-text").map((e) => e.textContent), ["one", "2", "three", "four"]);
    assert.deepEqual(newSide.byClass("gr-sign").map((e) => e.getAttribute("data-sign")), [" ", "+", "+", "+"]);
    assert.equal(oldSide.byClass("gr-eof").length, 1);
    assert.deepEqual(c.byClass("gr-name").map((e) => e.textContent), ["old.txt", "new.txt"]);
  });
});

test("changed lines carry word marks in text", () => {
  withDom((env) => {
    const c = env.container(1000);
    mount(c, cmp("let alpha = 1;\n", "let beta = 1;\n"));
    assert.deepEqual(c.byClass("gr-word-del").map((e) => e.textContent), ["alpha"]);
    assert.deepEqual(c.byClass("gr-word-add").map((e) => e.textContent), ["beta"]);
    assert.equal(c.byClass("gr-old-side")[0].byClass("gr-text")[0].textContent, "let alpha = 1;");
  });
});

test("a changed phrase has one mark in raw Split", () => {
  withDom((env) => {
    const quote = (phrase) => 'test("' + phrase + '", () => {\n';
    for (const gap of [" ", "\t", "\u00a0"]) {
      const old = "stops" + gap + "after two attempts";
      const next = "skips" + gap + "missing pages";
      const c = env.container();
      const h = mount(c, cmp(quote(old), quote(next)));
      for (const [side, kind, phrase] of [["old", "del", old], ["new", "add", next]]) {
        const [text] = h.lineAt(side, 1).byClass("gr-text");
        assert.equal(h.rangeText(side, 1, 1), null);
        assert.equal(text.textContent, quote(phrase).slice(0, -1));
        assert.deepEqual(text.byClass("gr-word-" + kind).map((mark) => mark.textContent), [phrase]);
      }
      h.setView("unified");
      assert.equal(c.byClass("gr-word").length, 0, "raw Unified keeps its patch");
      h.dispose();
    }
  });
});

test("hostile names and text become text nodes and never markup or attributes", () => {
  withDom((env) => {
    const evil = `<img src=x onerror="alert(1)">"'</script>`;
    const input = { oldName: evil, newName: `" onmouseover="x`, oldText: evil + "\n", newText: evil + "!\n" };
    for (const width of [1000, 300]) {
      const c = env.container(width);
      mount(c, input);
      const root = c.children[0];
      assert.equal(root.byTag("img").length, 0);
      assert.ok(root.textContent.includes(evil));
      const allowed = new Set(["class", "type", "aria-pressed", "aria-hidden", "aria-label", "role", "data-n", "data-sign", "data-index", "data-block", "disabled", "tabindex"]);
      for (const e of root.all()) {
        for (const [k, v] of Object.entries(e.attrs)) {
          assert.ok(allowed.has(k), `attribute ${k}`);
          assert.ok(!v.includes("onerror") && !v.includes("onmouseover"));
        }
      }
    }
  });
});

test("equal texts show a note and no patch rows", () => {
  withDom((env) => {
    const c = env.container(300);
    mount(c, cmp("same\n", "same\n"));
    assert.equal(c.byClass("gr-diff")[0].children.length, 0);
    assert.equal(c.byClass("gr-empty").length, 1);
  });
});

test("dispose removes the viewer, listeners and observers, and is safe to repeat", () => {
  withDom((env) => {
    const c = env.container(1000);
    const h = mount(c, cmp());
    assert.equal(env.watching(c).length, 1);
    assert.ok(c.listenerCount() > 0);
    const root = c.children[0];
    h.dispose();
    assert.equal(c.children.length, 0);
    assert.equal(env.live().length, 0);
    assert.equal(root.listenerCount(), 0);
    h.dispose();
    h.setView("unified");
    env.resize(c, 300);
    assert.equal(c.children.length, 0);
  });
});

const heads = (root) => root.byClass("gr-head");
const names = (root) => root.byClass("gr-name").map((n) => n.textContent);

test("Split labels both names by default", () => {
  withDom((env) => {
    const c = env.container(1000);
    const h = mount(c, cmp());
    assert.deepEqual(names(c), ["old.txt", "new.txt"]);
    h.setView("unified");
    assert.equal(heads(c).length, 0);
    h.setView("split");
    assert.equal(heads(c).length, 1);
  });
});

test("paneHeaders: false omits the Split labels but keeps the view controls", () => {
  withDom((env) => {
    const c = env.container(1000);
    const h = mount(c, cmp(), { paneHeaders: false });
    assert.ok(isSplit(c));
    assert.equal(heads(c).length, 0);
    assert.equal(buttons(c).length, 2);
    h.setView("unified");
    h.setView("split");
    assert.equal(heads(c).length, 0);
  });
});

test("raw Unified keeps its --- and +++ names after opting out of Split labels", () => {
  withDom((env) => {
    const c = env.container(1000);
    const h = mount(c, cmp(), { paneHeaders: false });
    h.setView("unified");
    const got = c.byClass("gr-diff")[0].byTag("span").map((s) => s.textContent).join("");
    assert.match(got, /--- old\.txt/);
    assert.match(got, /\+\+\+ new\.txt/);
  });
});

test("mount rejects input that is not text", () => {
  withDom((env) => {
    assert.throws(() => mount(env.container(), { oldName: "a", newName: "b", oldText: null, newText: "" }), TypeError);
  });
});
