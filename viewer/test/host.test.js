import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mount } from "../viewer.js";
import { mountHost } from "../testdata/host/host.js";
import { fakeDom } from "./fake-dom.js";

const shared = JSON.parse(readFileSync(new URL("./diff-cases.json", import.meta.url), "utf8"));

function setup(t) {
  const env = fakeDom();
  const { doc, win } = env;
  win.innerHeight = 220;
  const bar = env.container();
  const review = env.container();
  const history = env.container();
  const panel = Object.assign(env.container(), {
    clientTop: 0, clientHeight: 120, scrollTop: 0,
    scrollBy(_x, y) {
      this.scrollTop += y;
      this.fire("scroll");
    },
  });
  panel.append(history);
  const toggle = doc.createElement("button");
  doc.getElementById = (id) => ({ bar, review, history, panel, toggle })[id];
  const rect = (top, height, width = 300, left = 0) => ({ top, bottom: top + height, left, right: left + width, width, height });
  doc.rectOf = (e) => {
    if (e === bar) return rect(0, 52);
    if (e === panel) return rect(64, panel.clientHeight);
    const top = panel.contains(e) ? 64 - panel.scrollTop : 100 - win.scrollY;
    if (e.hasClass("gr-side")) return rect(top, (e.children.length - 1) * 20);
    if (e.hasClass("gr-body")) return rect(top, parseFloat(e.style.height) || 400, 770);
    if (e.hasClass("gr-bands")) return doc.rectOf(e.parent);
    if (e.hasClass("gr-gap")) return rect(top, 400, 70, 350);
    if (e.hasClass("gr-line") || e.hasClass("gr-end")) return rect(top + Number(e.getAttribute("data-index")) * 20, 20);
    return rect(0, 0);
  };
  const host = mountHost(doc, mount);
  env.flush();
  t.after(() => {
    host.dispose();
    env.restore();
  });
  return { env, host, review, panel, history, toggle };
}

test("both raw mounts have only the local view controls and Review reproduces the wiki patch", (t) => {
  const { review, history, env } = setup(t);
  for (const root of [review, history]) {
    assert.equal(root.byClass("gr-split").length, 1);
    assert.deepEqual(root.byTag("button").map((b) => b.textContent), ["Side by side", "Unified"]);
    assert.equal(root.byClass("gr-action").length + root.byClass("gr-marker").length, 0);
    assert.equal(root.byClass("gr-band").length, 2);
    assert.ok(root.byClass("gr-band").every((path) => path.getAttribute("d").startsWith("M350")));
  }
  env.resize(review, 719);
  const expected = shared.cases.find((c) => c.name === "two hunks");
  assert.equal(review.byClass("gr-diff")[0].textContent, expected.want);
  assert.equal(history.byClass("gr-split").length, 1);
  env.resize(review, 720);
  assert.equal(review.byClass("gr-split").length, 1);
  history.byTag("button")[1].click();
  assert.ok(history.byClass("gr-diff")[0].textContent.includes("+a5\n pivot\n-d0\n"));
  assert.equal(review.byClass("gr-split").length, 1);
});

test("focused arrows move only the page or the History panel and leave text selection alone", (t) => {
  const { env, review, history, panel } = setup(t);
  const key = (root) => root.byClass("gr-focus")[0].fire("keydown", { key: "ArrowDown" }).defaultPrevented;
  assert.equal(env.doc.fire("keydown", { key: "ArrowDown" }).defaultPrevented, false);
  assert.ok(key(review));
  assert.ok(key(review));
  env.flush();
  const y = env.win.scrollY;
  assert.ok(y > 0);
  assert.equal(panel.scrollTop, 0);
  assert.equal(history.byClass("gr-active").length, 0);
  const before = review.byClass("gr-active");
  assert.ok(key(history));
  env.flush();
  assert.ok(panel.scrollTop > 0);
  assert.equal(env.win.scrollY, y);
  assert.deepEqual(review.byClass("gr-active"), before);
  env.doc.selection = { isCollapsed: false };
  assert.equal(key(review), false);
  assert.equal(key(history), false);
});

test("closing and reopening the panel releases the old mount and keeps Review active", (t) => {
  const { env, host, panel, history, review, toggle } = setup(t);
  const [previous] = history.byClass("gr-viewer");
  toggle.click();
  assert.ok(panel.hidden);
  assert.equal(previous.listenerCount(), 0);
  assert.equal(panel.listenerCount(), 0);
  assert.equal(env.watching(history).length, 0);
  assert.equal(review.byClass("gr-viewer").length, 1);
  toggle.click();
  assert.equal(panel.hidden, false);
  assert.equal(history.byClass("gr-viewer").length, 1);
  assert.notEqual(history.byClass("gr-viewer")[0], previous);
  assert.equal(env.watching(history).length, 1);
  host.dispose();
  for (const node of [env.win, env.doc, toggle, panel, review]) assert.equal(node.listenerCount(), 0);
  assert.equal(env.live().length, 0);
  assert.equal(env.frames.size, 0);
});

test("a host without a formatter keeps the exact prepared source even for Markdown names", (t) => {
  const env = fakeDom();
  t.after(() => env.restore());
  const root = env.container();
  const h = mount(root, { oldName: "old.md", newName: "new.md", original: "# Old\n", edits: [[0, 1, "# New\n"]] });
  for (const view of ["split", "unified"]) {
    h.setView(view);
    assert.equal(h.setRendered(true), false);
    assert.equal(h.rendered, false);
    assert.equal(h.renderError, "");
    assert.deepEqual(root.byClass("gr-text").map((e) => e.textContent), ["# Old", "# New"]);
    assert.deepEqual(root.byTag("button").map((e) => e.textContent), ["Side by side", "Unified"]);
  }
  h.dispose();
});
