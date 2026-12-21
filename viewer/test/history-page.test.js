import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { mountHistoryPage } from "../../internal/report/history.js";
import { mountTimeline, mountCommitList } from "../ribbon-history.js";
import { mount } from "../viewer.js";
import { fakeDom } from "./fake-dom.js";

const packed = JSON.parse(readFileSync(new URL("./packed.json", import.meta.url), "utf8"));
const initial = ["2", "3", "4"].map((id) => ({
  id: "c" + id, committer: "<i> Committer " + id, unix: Date.UTC(2025, 2, Number(id), 12) / 1000, subject: "<tag> version " + id,
}));
const initialPage = { tip: "c4", repository: "fixture <repo>", entries: initial, next: "earlier", hasEarlier: true };
const backPage = { tip: "c4", entries: [{ id: "c1", unix: initial[0].unix - 86400, subject: "Boundary", committer: "Older committer" }],
  boundary: "c1", hasEarlier: true };

function setup(t, overrides = {}) {
  const env = fakeDom();
  env.win.matchMedia = () => ({ matches: !!overrides.compact });
  const container = env.container(overrides.compact ? 390 : 1100);
  env.doc.getElementById = (id) => id === "history-app" ? container : null;
  const calls = [];
  let selectRange, visible;
  const request = async (route, args, signal) => {
    calls.push({ route, args, signal });
    if (overrides[route]) return overrides[route](args, signal);
    if (route === "commits") return args?.cursor ? backPage : initialPage;
    if (route === "comparison") return { key: "key", index: packed.Index, empty: false, counts: { additions: 2, removals: 1 } };
    if (route === "file") return packed.Records[args.ordinal];
    if (route === "counts") return args.ids.split(",").map((id) => ({ id }));
    if (route === "touches") return [];
    assert.fail("Unexpected request " + route);
  };
  const page = mountHistoryPage(env.doc, {
    request,
    mount: overrides.mount ?? mount,
    mountTimeline(container, model, options) {
      selectRange = options.onSelect;
      return mountTimeline(container, model, options);
    },
    mountCommitList(container, model, options) {
      visible = options.onVisible;
      return mountCommitList(container, model, options);
    },
  });
  const ui = {};
  function visit(node) {
    const key = node.getAttribute?.("data-part");
    if (key) {
      ui[key] = node;
      node.clientWidth = 600;
    }
    for (const child of node.children ?? []) visit(child);
  }
  visit(container);
  Object.assign(ui["diff-scroll"], { scrollTop: 0, clientTop: 0, clientHeight: 400, scrollBy(_x, y) { this.scrollTop += y; } });
  t.after(() => { page.dispose(); env.restore(); });
  return { ui, env, page, calls, select: (range) => selectRange(range), visible: (ids) => visible(ids) };
}

function activePath(ui) {
  return ui.diff.byClass("ribbon-header")[0]?.byClass("ribbon-path")[0]?.getAttribute("title");
}

async function until(condition) {
  for (let attempt = 0; attempt < 100 && !condition(); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  assert.ok(condition(), "The expected history state did not appear");
}

test("the title and selectable details remain available with the timeline folded", async (t) => {
  const request = Promise.withResolvers();
  const { ui, env, page, calls, select } = setup(t, { details: () => request.promise });
  await page.ready;
  assert.equal(env.doc.title, "fixture <repo> · Git Ribbon");
  assert.equal(ui["scope-title"].textContent, "<tag> version 4");
  assert.equal(ui["scope-title"].byTag("tag").length, 0);
  assert.match(ui["commit-list"].textContent, /<i> Committer 4/);
  assert.equal(calls.some(({ route }) => route === "details"), false);
  const toggle = ui["toggle-timeline"];
  Object.assign(ui.timeline.byClass("gr-timeline-scroll")[0], { scrollLeft: 21, clientWidth: 100, scrollWidth: 300 });
  toggle.click();
  assert.equal(ui.timeline.hidden, true);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(ui["scope-title"].textContent, "<tag> version 4");
  assert.equal(ui["all-commits"].hidden, true);
  assert.equal(ui["scope-details-toggle"], undefined);
  assert.equal(ui["details-locate"], undefined);
  assert.equal(ui["scope-title"].tag, "span");
  ui["show-commits"].click();
  assert.equal(ui["scope-details"].hidden, false);
  assert.equal(ui["scope-details"].parent, ui["commit-list"].byClass("gr-commit-row")[0].parent);
  request.resolve({ id: "c4", parents: ["c3", "side"], message: "literal <em>\n\nBody\n", author: { name: "Author", email: "author@example.invalid",
    date: "2025-03-04T09:00:00+02:00" }, committer: { name: "Committer" } });
  await until(() => ui["details-text"].textContent.includes("literal <em>\n\nBody"));
  assert.match(ui["details-text"].textContent, /fixture <repo>.*Pinned tip.*c4/s);
  assert.match(ui["details-text"].textContent, /author@example.invalid.*09:00:00\+02:00/s);
  assert.equal(ui["details-text"].byTag("em").length, 0);
  assert.match(ui["details-text"].textContent, /c3.*side/s);
  let copied;
  env.win.navigator = { clipboard: { writeText: async (value) => { copied = value; } } };
  ui["details-copy-id"].click();
  await until(() => copied === "c4");
  const selection = { range: null, removeAllRanges() {}, addRange(range) { this.range = range; } };
  env.doc.getSelection = () => selection;
  env.doc.createRange = () => ({ selectNodeContents(node) { this.node = node; } });
  env.win.navigator.clipboard.writeText = async () => { throw new Error("blocked"); };
  ui["details-copy-id"].click();
  await until(() => selection.range?.node.textContent === "c4");
  ui["details-copy"].click();
  await until(() => selection.range?.node === ui["details-text"]);
  const escape = ui["history-app"].fire("keydown", { key: "Escape", target: ui["details-copy"] });
  assert.equal(escape.defaultPrevented, true);
  assert.equal(ui["scope-details"].hidden, true);
  assert.equal(ui["toggle-sidebar"].focused, 1);
  assert.equal(ui.timeline.hidden, true);
  toggle.click();
  assert.equal(ui.timeline.byClass("gr-timeline-scroll")[0].scrollLeft, 21);

  select({ first: "c2", last: "c4" });
  assert.match(ui["scope-title"].textContent, /^3 commits/);
  ui["toggle-sidebar"].click();
  assert.match(ui["details-text"].textContent, /c2.*c4.*first parent/s);
  assert.equal(calls.filter(({ route }) => route === "details").length, 1);
});

test("folding while a page arrives preserves scope and a late detail stays closed", async (t) => {
  const details = Promise.withResolvers();
  const earlier = Promise.withResolvers();
  const { page, ui, calls, select } = setup(t, {
    details: () => details.promise,
    commits: ({ cursor }) => cursor ? earlier.promise : initialPage,
  });
  await page.ready;
  ui["show-commits"].click();
  const pending = calls.find(({ route }) => route === "details");
  ui.timeline.byClass("gr-timeline-pager")[0].children[0].click();
  ui["toggle-timeline"].click();
  earlier.resolve(backPage);
  await until(() => ui["history-notice"].textContent.includes("first parent"));
  select({ first: "c1", last: "c2" });
  assert.equal(pending.signal.aborted, true);
  details.resolve({ id: "c4", message: "Stale detail" });
  await new Promise(setImmediate);
  assert.match(ui["details-text"].textContent, /c1.*c2/s);
  assert.doesNotMatch(ui["details-text"].textContent, /Stale detail/);
  assert.match(ui["scope-title"].textContent, /^2 commits/);
  ui["toggle-timeline"].click();
  assert.equal(ui.timeline.byClass("gr-timeline-mark").length, 4);
  assert.match(ui["commit-list"].textContent, /Older committer/);
});

test("inline details handle failed requests, empty messages, closure and disposal", async (t) => {
  const pending = Promise.withResolvers();
  let response = () => Promise.reject(new Error("offline"));
  const { page, ui, calls } = setup(t, { details: () => response() });
  await page.ready;
  ui["show-commits"].click();
  const details = ui["scope-details"];
  await until(() => !ui["retry-details"].hidden);
  assert.match(ui["details-status"].textContent, /Could not load/);
  response = () => ({ id: "c4", message: "\n" });
  ui["retry-details"].click();
  await until(() => ui["details-text"].textContent.includes("No commit message."));
  ui["show-files"].click();
  assert.equal(details.hidden, true);
  response = () => pending.promise;
  ui["show-commits"].click();
  const first = calls.findLast(({ route }) => route === "details");
  ui["show-files"].click();
  assert.equal(first.signal.aborted, true);
  ui["show-commits"].click();
  const request = calls.findLast(({ route }) => route === "details");
  page.dispose();
  assert.equal(request.signal.aborted, true);
  pending.resolve({ id: "c4", message: "Too late" });
  await new Promise(setImmediate);
  assert.doesNotMatch(ui["details-text"].textContent, /Too late/);
  assert.equal(details.hidden, true);
});

test("range and row selections restore the same file and line after successive inspections", async (t) => {
  const anchor = { side: "new", line: 700, offset: 19 };
  const restores = [];
  const { ui, calls, page, select } = setup(t, {
    mount(container, record, options) {
      const handle = mount(container, record, options);
      handle.anchor = () => ({ ...anchor, offset: ui["scope-title"].textContent.startsWith("<tag>") ? 40 : anchor.offset });
      handle.restore = (anchor) => (restores.push(anchor), true);
      return handle;
    },
  });
  await page.ready;
  await until(() => activePath(ui) === "café.txt");
  select({ first: "c2", last: "c4" });
  await until(() => activePath(ui) === "café.txt");
  assert.equal(ui["commit-list"].byClass("gr-commit-row").length, 3);
  assert.equal(ui["commit-list"].byTag("tag").length, 0);
  ui["show-files"].click();
  ui.diff.byClass("ribbon-leaf")[2].click();
  await until(() => ui.diff.textContent.includes("now"));
  ui["show-commits"].click();
  ui["commit-list"].byClass("gr-commit-row")[0].click();
  await until(() => activePath(ui) === "long.txt");
  ui["show-files"].click();
  ui.diff.byClass("ribbon-leaf")[0].click();
  await until(() => ui.diff.textContent.includes("new 世界"));
  ui["show-commits"].click();
  ui["commit-list"].byClass("gr-commit-row")[1].click();
  await until(() => ui.diff.textContent.includes("new 世界"));
  ui["all-commits"].click();
  await until(() => ui.diff.textContent.includes("now"));
  assert.deepEqual(restores.slice(-1), [anchor]);
  assert.equal(activePath(ui), "long.txt");
  assert.equal(ui["show-commits"].focused, 1);
  assert.deepEqual(calls.filter(({ route }) => route === "comparison").map(({ args }) => args), [
    { first: "c4", last: "c4" }, { first: "c2", last: "c4" }, { first: "c2", last: "c2" },
    { first: "c3", last: "c3" }, { first: "c2", last: "c4" },
  ]);
  assert.equal(ui.diff.byClass("gr-action").length, 0);
});

test("earlier pages preserve selection, and a stale page can be retried", async (t) => {
  let retry = false;
  const { ui, page, env, calls, select } = setup(t, {
    commits: (args) => !args?.cursor ? initialPage : retry ? backPage : { ...backPage, tip: "stale" },
  });
  await page.ready;
  select({ first: "c2", last: "c4" });
  await until(() => ui.diff.byClass("gr-viewer").length === 1);
  ui["diff-scroll"].scrollTop = 73;
  const focused = ui.timeline.byClass("gr-timeline-mark")[1];
  focused.focus();
  env.doc.activeElement = focused;
  const earlier = ui.timeline.byClass("gr-timeline-pager")[0].children[0];
  earlier.click();
  await until(() => ui["history-notice"].textContent.includes("Could not"));
  assert.equal(ui.timeline.byClass("gr-timeline-mark").length, 3);
  assert.equal(ui["retry-history"].hidden, false);
  retry = true;
  ui["retry-history"].click();
  await until(() => ui["retry-history"].hidden === true);
  assert.equal(ui.timeline.byClass("gr-timeline-mark").length, 4);
  assert.equal(ui["diff-scroll"].scrollTop, 73);
  assert.equal(ui.timeline.byClass("gr-timeline-mark")[2].focused, 1);
  assert.match(ui["history-notice"].textContent, /Earlier commits are unavailable/i);
  assert.equal(ui["commit-list"].byClass("gr-commit-row").length, 3);
  assert.deepEqual(ui.timeline.byClass("gr-timeline-mark").map((node) => node.getAttribute("aria-pressed")),
    ["false", "true", "true", "true"]);
  assert.equal(calls.filter(({ route }) => route === "comparison").length, 2);
});

test("manual progress through consecutive cursors stops on a stalled cursor and at the root", async (t) => {
  const pending = Promise.withResolvers();
  let stalled = true;
  const { ui, page, calls } = setup(t, {
    commits: ({ cursor }) => {
      if (!cursor) return initialPage;
      if (cursor === "earlier") return pending.promise;
      assert.equal(cursor, "root");
      const root = { id: "c0", unix: backPage.entries[0].unix - 86400, subject: "Root" };
      return { tip: "c4", entries: [root], ...(stalled && { next: "root" }) };
    },
  });
  await page.ready;
  const earlier = ui.timeline.byClass("gr-timeline-pager")[0].children[0];
  earlier.click();
  earlier.click();
  assert.equal(calls.filter(({ route }) => route === "commits").length, 2);
  pending.resolve({ ...backPage, boundary: undefined, next: "root" });
  await until(() => ui.timeline.byClass("gr-timeline-mark").length === 4);
  assert.equal(ui["history-notice"].textContent, "");
  earlier.click();
  await until(() => !ui["retry-history"].hidden);
  assert.equal(ui.timeline.byClass("gr-timeline-mark").length, 4);
  stalled = false;
  ui["retry-history"].click();
  await until(() => ui.timeline.byClass("gr-timeline-mark").length === 5);
  assert.equal(earlier.disabled, true);
  assert.equal(ui["history-notice"].textContent, "");
  assert.equal(calls.filter(({ route }) => route === "comparison").length, 1);
});

test("two pages in one month update the cluster without following the pager", async (t) => {
  const { ui, page, calls } = setup(t, {
    commits: (args) => args?.cursor ? { ...backPage, boundary: undefined, hasEarlier: false } : initialPage,
  });
  await page.ready;
  const [trackViewport] = ui.timeline.byClass("gr-timeline-scroll");
  Object.assign(trackViewport, { scrollWidth: 100, clientWidth: 100, scrollLeft: 0 });
  const [zoom] = ui.timeline.byTag("select");
  zoom.value = "Months";
  zoom.fire("change");
  const cluster = () => ui.timeline.byClass("gr-timeline-bucket")[0];
  const [earlier, viewport, later] = ui.timeline.byClass("gr-timeline-pager")[0].children;
  assert.equal(viewport, ui.timeline.byClass("gr-timeline-scroll")[0]);
  assert.equal(later.disabled, true);
  assert.match(cluster().getAttribute("aria-label"), /3 commits, 1 selected.*incomplete/i);
  earlier.click();
  await until(() => earlier.disabled);
  await until(() => /4 commits, 1 selected$/.test(cluster().getAttribute("aria-label")));
  assert.equal(calls.filter(({ route }) => route === "comparison").length, 1);
});

test("disposing during an earlier request cancels it and ignores its page", async (t) => {
  const pending = Promise.withResolvers();
  const { ui, page, calls } = setup(t, {
    commits: ({ cursor }) => cursor ? pending.promise : initialPage,
  });
  await page.ready;
  ui.timeline.byClass("gr-timeline-pager")[0].children[0].click();
  const request = calls.find(({ args }) => args.cursor === "earlier");
  assert.equal(request.signal.aborted, false);
  page.dispose();
  assert.equal(request.signal.aborted, true);
  pending.resolve(backPage);
  await pending.promise;
  assert.equal(ui.timeline.children.length, 0);
});

test("visible count requests settle even when a row has no totals", async (t) => {
  let finish;
  const { page, select, visible, calls, ui } = setup(t, {
    counts: () => new Promise((resolve) => { finish = resolve; }),
  });
  await page.ready;
  select({ first: "c2", last: "c4" });
  ui["show-commits"].click();
  visible(["c2", "c3"]);
  visible(["c2", "c3"]);
  assert.equal(calls.filter(({ route }) => route === "counts").length, 1);
  finish([{ id: "c2", additions: 0, removals: 2 }, { id: "c3" }]);
  await until(() => ui["commit-list"].textContent.includes("−2"));
  visible(["c2", "c3"]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.filter(({ route }) => route === "counts").length, 1);
  assert.equal(ui["commit-list"].byClass("gr-commit-row")[1].byClass("gr-commit-totals").length, 0);
  assert.equal(ui["retry-counts"].hidden, true);
});

test("compact selection keeps either bounded panel open and the diff interactive", async (t) => {
  const { page, ui, select } = setup(t, {
    compact: true,
    comparison: (args) => {
      if (args.first === "c2" && args.last === "c2") throw Object.assign(new Error("The first parent is unavailable."), { code: "parent" });
      return { key: "empty", empty: true, counts: { additions: 0, removals: 0 } };
    },
  });
  await page.ready;
  await until(() => ui.diff.textContent.includes("No changes"));
  assert.equal(ui.sidebar.hidden, true);
  ui["toggle-sidebar"].click();
  ui["show-commits"].click();
  assert.equal(ui["history-app"].fire("keydown", { key: "Escape", target: ui["diff-scroll"] }).defaultPrevented, true);
  assert.equal(ui.sidebar.hidden, true, "Escape also closes the navigator when the reader is empty");
  ui["toggle-sidebar"].click();
  ui["show-files"].click();
  assert.equal(ui.sidebar.hidden, true);
  assert.notEqual(ui.comparison.inert, true);
  select({ first: "c2", last: "c4" });
  assert.equal(ui["show-files"].getAttribute("aria-selected"), "true");
  assert.equal(ui.sidebar.hidden, true);
  ui["show-commits"].click();
  assert.equal(ui.sidebar.hidden, false);
  assert.notEqual(ui.comparison.inert, true);
  ui["commit-list"].byClass("gr-commit-row")[0].click();
  await until(() => ui.diff.textContent.includes("first parent is unavailable"));
  assert.equal(ui.sidebar.hidden, false);
  ui["history-app"].fire("keydown", { key: "Escape", target: ui["commit-list"].byClass("gr-commit-row")[0] });
  assert.equal(ui.sidebar.hidden, true);
  assert.equal(ui["toggle-sidebar"].focused, 2);
  assert.equal(ui["commit-list"].byClass("gr-commit-row").length, 3);
});

test("desktop Files stays open on a second click and the toggle remembers the last tab", async (t) => {
  const { page, ui, calls } = setup(t);
  await page.ready;
  await until(() => ui.diff.byClass("ribbon-leaf").length === 3);
  assert.equal(ui["show-files"].getAttribute("aria-selected"), "true");
  assert.equal(ui["sidebar-tabs"].hidden, false);
  assert.equal(ui["files-count"].textContent, "3");
  assert.equal(ui.diff.byClass("ribbon-tree")[0], ui["history-files-panel"]);
  const section = ui.diff.byClass("ribbon-current")[0];
  ui["show-files"].click();
  assert.equal(ui.diff.byClass("ribbon-current")[0], section);
  const event = ui["show-files"].fire("keydown", { key: "ArrowLeft" });
  assert.equal(event.defaultPrevented, true);
  assert.equal(ui["show-commits"].getAttribute("aria-selected"), "true");
  assert.equal(ui["show-commits"].focused, 1);
  assert.equal(ui.diff.byClass("ribbon-current")[0], section);
  ui["toggle-sidebar"].click();
  assert.equal(ui["sidebar-tabs"].hidden, true);
  await until(() => !ui.diff.byClass("ribbon-current").length);
  ui["toggle-sidebar"].click();
  assert.equal(ui["sidebar-tabs"].hidden, false);
  assert.equal(ui["show-commits"].getAttribute("aria-selected"), "true");
  assert.equal(calls.filter(({ route }) => route === "comparison").length, 1);
});

test("the two sidebar widths survive comparison changes, closure and stacking", async (t) => {
  const { page, ui, env, select } = setup(t);
  ui.diff.clientWidth = 1000;
  ui.layout.clientWidth = 1000;
  await page.ready;
  await until(() => ui.diff.byClass("ribbon-leaf").length === 3);
  const width = (divider) => Number(divider.getAttribute("aria-valuenow"));
  const filesDivider = () => ui.diff.byClass("ribbon-divider")[0];
  const commitsDivider = ui["commits-divider"];
  assert.equal(commitsDivider.hidden, true);
  filesDivider().fire("keydown", { key: "ArrowRight", shiftKey: true });
  assert.equal(width(filesDivider()), 257);
  ui["show-commits"].click();
  assert.equal(commitsDivider.hidden, false);
  let captured;
  commitsDivider.setPointerCapture = (id) => captured = id;
  commitsDivider.hasPointerCapture = (id) => captured === id;
  commitsDivider.releasePointerCapture = () => captured = undefined;
  commitsDivider.fire("pointerdown", { pointerId: 7, clientX: 270 });
  commitsDivider.fire("pointermove", { pointerId: 7, clientX: 353 });
  commitsDivider.fire("pointerup", { pointerId: 7, clientX: 353 });
  assert.equal(captured, undefined);
  assert.equal(width(commitsDivider), 353);
  commitsDivider.fire("keydown", { key: "End" });
  assert.equal(width(commitsDivider), 460);
  commitsDivider.fire("dblclick");
  assert.equal(width(commitsDivider), 270);
  commitsDivider.fire("keydown", { key: "ArrowRight", shiftKey: true });
  assert.equal(width(commitsDivider), 302);
  select({ first: "c2", last: "c4" });
  ui["toggle-sidebar"].click();
  assert.equal(commitsDivider.hidden, true);
  ui["toggle-sidebar"].click();
  assert.equal(width(commitsDivider), 302);
  env.doc.activeElement = commitsDivider;
  env.resize(ui.layout, 650);
  assert.equal(commitsDivider.hidden, true);
  assert.equal(ui["show-commits"].focused, 1);
  env.doc.activeElement = ui["show-commits"];
  env.resize(ui.layout, 1000);
  assert.equal(commitsDivider.hidden, false);
  assert.equal(width(commitsDivider), 302);
  ui["show-files"].click();
  await until(() => ui.diff.byClass("ribbon-leaf").length === 3);
  assert.equal(width(filesDivider()), 257);
  assert.equal(ui.layout.style["--history-files-width"], "257px");
  env.doc.activeElement = filesDivider();
  ui.diff.clientWidth = 650;
  env.resize(ui["diff-scroll"], 650);
  assert.equal(filesDivider().hidden, true);
  assert.equal(ui["show-files"].focused, 1);
});

test("the Files width stays during a delayed index and a height-only Commits resize does not anchor", async (t) => {
  const pending = Promise.withResolvers();
  let captures = 0;
  const { page, ui, env, select } = setup(t, {
    comparison: ({ first, last }) => first !== last ? pending.promise : { key: first, index: packed.Index, empty: false },
    mount(container, record, options) {
      const handle = mount(container, record, options);
      handle.anchor = () => (++captures, { side: "new", line: 1, offset: 0 });
      return handle;
    },
  });
  ui.diff.clientWidth = 1000;
  env.resize(ui.layout, 1000);
  await page.ready;
  await until(() => ui.diff.byClass("gr-viewer").length === 1);
  ui.diff.byClass("ribbon-divider")[0].fire("keydown", { key: "ArrowRight", shiftKey: true });
  assert.equal(ui.layout.style["--history-files-width"], "257px");
  select({ first: "c2", last: "c4" });
  assert.match(ui.diff.textContent, /Loading comparison/);
  assert.equal(ui.layout.style["--history-files-width"], "257px");
  ui["show-commits"].click();
  pending.resolve({ key: "combined", index: packed.Index, empty: false });
  await until(() => ui.diff.byClass("gr-viewer").length === 1);
  env.flush();
  env.flush();
  const before = captures;
  env.resize(ui.layout, 1000);
  assert.equal(captures, before);
});

test("closing and reopening the sidebar cancels pending records but keeps the active line and index", async (t) => {
  const pending = [];
  const anchor = { side: "new", line: 2, offset: 3 };
  const restored = [];
  const { page, ui, calls, env } = setup(t, {
    file: ({ ordinal }) => {
      if (ordinal !== 2) return packed.Records[ordinal];
      const task = Promise.withResolvers();
      pending.push(task);
      return task.promise;
    },
    mount(container, record, options) {
      const handle = mount(container, record, options);
      handle.anchor = () => anchor;
      handle.restore = (saved) => (restored.push(saved), true);
      return handle;
    },
  });
  env.doc.rectOf = (node) => {
    const top = node.hasClass("ribbon-section") ? Number(node.getAttribute("data-index")) * 90 : 0;
    return { top, bottom: top + 90, height: 90, width: 900 };
  };
  await page.ready;
  await until(() => ui.diff.byClass("gr-viewer").length === 1);
  env.flush();
  await until(() => pending.length === 1);
  const old = calls.find(({ route, args }) => route === "file" && args.ordinal === 2);
  ui["toggle-sidebar"].click();
  assert.equal(old.signal.aborted, true);
  await until(() => ui.diff.byClass("gr-viewer").length === 1);
  ui["toggle-sidebar"].click();
  pending[0].resolve("invalid old record");
  await until(() => ui.diff.byClass("ribbon-current").length === 1);
  env.flush();
  await until(() => pending.length === 2);
  assert.equal(activePath(ui), "café.txt");
  assert.deepEqual(restored.at(-1), anchor);
  assert.doesNotMatch(ui.diff.textContent, /missing or damaged/);
  assert.equal(calls.filter(({ route }) => route === "comparison").length, 1);
  pending[1].resolve(packed.Records[2]);
});

test("both navigators retain the active viewer and a pending visible file", async (t) => {
  const pending = Promise.withResolvers();
  let reflowing = false;
  const { page, ui, calls, env } = setup(t, {
    file: ({ ordinal }) => ordinal === 2 ? pending.promise : packed.Records[ordinal],
    mount(container, record, options) {
      const handle = mount(container, record, options);
      handle.anchor = () => ({ side: "new", line: 1, offset: 0 });
      handle.restore = () => { reflowing = false; return true; };
      return handle;
    },
  });
  env.doc.rectOf = (node) => {
    const index = node.hasClass("ribbon-section") ? Number(node.getAttribute("data-index")) : 0;
    const top = index === 0 ? 0 : (reflowing ? 800 : 120) + (index - 1) * 150;
    return { top, bottom: top + 150, height: 150, width: 900 };
  };
  await page.ready;
  ui["show-commits"].click();
  await until(() => ui.diff.byClass("ribbon-current")[0]?.byClass("gr-viewer").length === 1);
  const active = ui.diff.byClass("ribbon-current")[0].byClass("gr-viewer")[0];
  env.flush();
  await until(() => calls.some(({ route, args }) => route === "file" && args.ordinal === 2));
  const request = calls.find(({ route, args }) => route === "file" && args.ordinal === 2);
  assert.equal(ui["show-commits"].getAttribute("aria-selected"), "true");
  assert.equal(ui.diff.byClass("ribbon-tree")[0].hidden, true);
  ui["show-files"].click();
  reflowing = true;
  env.flush();
  assert.equal(request.signal.aborted, false, "transient wrapping cannot evict a visible request");
  env.flush();
  assert.equal(ui.diff.byClass("ribbon-current")[0].byClass("gr-viewer")[0], active);
  assert.equal(ui.diff.byClass("ribbon-leaf")[0].getAttribute("aria-current"), "true");
  ui["show-commits"].click();
  assert.equal(ui.diff.byClass("ribbon-current")[0].byClass("gr-viewer")[0], active);
  assert.equal(request.signal.aborted, false);
  pending.resolve(packed.Records[2]);
  await until(() => ui.diff.byClass("ribbon-section")[2]?.byClass("gr-viewer").length === 1);
  assert.equal(calls.filter(({ route, args }) => route === "file" && args.ordinal === 2).length, 1);
  assert.equal(calls.filter(({ route }) => route === "comparison").length, 1);
  ui["toggle-sidebar"].click();
  await until(() => ui.diff.byClass("ribbon-section").length === 0 && ui.diff.byClass("gr-viewer").length === 1);
  assert.equal(activePath(ui), "café.txt");
  ui["toggle-sidebar"].click();
  await until(() => ui.diff.byClass("ribbon-current")[0]?.byClass("gr-viewer").length === 1);
  assert.equal(activePath(ui), "café.txt");
});

test("history Files uses the shared tree, reader and divider without reloading the index on tab switches", async (t) => {
  const names = ["docs/nested/first.txt", "docs/nested/second.txt", "src/third.txt"];
  const files = names.map((name, ordinal) => ({
    ordinal, oldName: name, newName: name, status: "M", oldMode: "100644", newMode: "100644", kind: "full", changes: 1,
  }));
  const index = Buffer.from(JSON.stringify({ scope: { title: "Test" }, files })).toString("base64");
  const { page, ui, calls, env, select } = setup(t, {
    comparison: () => ({ key: "test", index, empty: false }),
    file: ({ ordinal }) => {
      const name = names[ordinal];
      return gzipSync(JSON.stringify({ oldName: name, newName: name, original: "one\ntwo\nthree\n", edits: [[1, 1, "edit " + ordinal + "\n"]] })).toString("base64");
    },
  });
  await page.ready;
  await until(() => ui.diff.textContent.includes("edit 0"));
  const scroller = ui["diff-scroll"];
  Object.assign(scroller, { clientHeight: 300, clientTop: 0, scrollHeight: 1100 });
  env.doc.rectOf = (node) => {
    const section = node.getAttribute("data-index");
    const top = section === null ? 90 : 130 + Number(section) * 220 - scroller.scrollTop;
    const height = node === scroller ? 300 : node.hasClass("ribbon-header") ? 40 : section === null ? 0 : 220;
    return { top, bottom: top + height, width: 900, height };
  };
  ui.diff.clientWidth = 900;
  env.resize(scroller, 900);
  ui["show-files"].click();
  const tree = ui.diff.byClass("ribbon-tree")[0];
  const leaves = tree.byClass("ribbon-leaf");
  assert.equal(leaves.length, 3);
  assert.equal(tree.byClass("ribbon-folder").length, 2);
  assert.notEqual(ui.comparison.inert, true);
  leaves[1].click();
  await until(() => ui.diff.textContent.includes("edit 1"));
  assert.equal(leaves[1].getAttribute("aria-current"), "true");
  assert.equal(scroller.scrollTop, 220);
  assert.equal(scroller.fire("keydown", { key: "ArrowRight" }).defaultPrevented, true);
  assert.equal(leaves[2].getAttribute("aria-current"), "true");
  assert.equal(scroller.fire("keydown", { key: "ArrowLeft" }).defaultPrevented, true);
  assert.equal(leaves[1].getAttribute("aria-current"), "true");
  const otherFolder = tree.byClass("ribbon-folder")[1];
  otherFolder.click();
  assert.equal(otherFolder.getAttribute("aria-expanded"), "false");
  scroller.scrollTop = 448;
  scroller.fire("scroll");
  env.flush();
  assert.equal(leaves[2].getAttribute("aria-current"), "true");
  assert.equal(otherFolder.getAttribute("aria-expanded"), "true");
  const divider = ui.diff.byClass("ribbon-divider")[0];
  const width = Number(divider.getAttribute("aria-valuenow"));
  divider.fire("keydown", { key: "ArrowRight" });
  assert.equal(Number(divider.getAttribute("aria-valuenow")), width + 8);
  ui["show-commits"].click();
  assert.equal(tree.hidden, true);
  env.flush();
  env.flush();
  scroller.scrollTop = 228;
  scroller.fire("scroll");
  env.flush();
  await until(() => activePath(ui) === names[1]);
  const activeSection = ui.diff.byClass("ribbon-current")[0];
  ui["show-files"].click();
  assert.equal(tree.hidden, false);
  assert.equal(leaves[1].getAttribute("aria-current"), "true");
  assert.equal(ui.diff.byClass("ribbon-current")[0], activeSection);
  assert.equal(calls.filter(({ route }) => route === "comparison").length, 1);
  select({ first: "c2", last: "c4" });
  await until(() => ui.diff.byClass("ribbon-leaf").length === 3);
  assert.equal(ui["show-files"].getAttribute("aria-selected"), "true");
  ui.diff.byClass("ribbon-leaf")[2].click();
  await until(() => ui.diff.textContent.includes("edit 2"));
  ui["show-commits"].click();
  ui["commit-list"].byClass("gr-commit-row")[0].click();
  await until(() => ui.diff.textContent.includes("edit 2"));
  ui["show-files"].click();
  assert.equal(ui.diff.byClass("ribbon-leaf")[2].getAttribute("aria-current"), "true");
  ui.diff.clientWidth = 390;
  env.resize(scroller, 390);
  env.flush();
  assert.equal(ui.diff.byClass("ribbon-divider")[0].hidden, true);
  ui["all-commits"].click();
  await until(() => ui.diff.byClass("ribbon-leaf")[2]?.getAttribute("aria-current") === "true");
  assert.equal(ui["show-files"].getAttribute("aria-selected"), "true");
  assert.equal(ui.diff.byClass("ribbon-comments").length, 0);
  page.dispose();
  assert.equal(ui.diff.children.length, 0);
  assert.equal(scroller.listenerCount(), 0);
});

test("failed totals wait for explicit retry and closing the sidebar cancels pending work", async (t) => {
  const finishes = [];
  const { page, select, visible, calls, ui } = setup(t, {
    counts: (_, signal) => new Promise((resolve, reject) => finishes.push({ resolve, reject, signal })),
  });
  await page.ready;
  select({ first: "c2", last: "c4" });
  ui["show-commits"].click();
  visible(["c2"]);
  ui["toggle-sidebar"].click();
  assert.ok(finishes[0].signal.aborted);
  ui["toggle-sidebar"].click();
  assert.equal(finishes.length, 2);
  finishes[0].resolve([{ id: "c2", additions: 70, removals: 0 }]);
  finishes[1].reject(new Error("Network failure"));
  await until(() => !ui["retry-counts"].hidden);
  visible([]);
  visible([]);
  assert.equal(ui["retry-counts"].hidden, false);
  assert.equal(calls.filter(({ route }) => route === "counts").length, 2);
  ui["retry-counts"].click();
  assert.equal(finishes.length, 3);
  finishes[2].resolve([{ id: "c2", additions: 3, removals: 1 }]);
  await until(() => ui["commit-list"].textContent.includes("+3"));
  assert.equal(ui["retry-counts"].hidden, true);
  assert.doesNotMatch(ui["commit-list"].textContent, /\+70/);
});

test("the only row opens commit details while leaving the active file alone", async (t) => {
  const { page, ui, calls } = setup(t, {
    details: ({ id }) => ({ id, message: "Selected commit" }),
  });
  await page.ready;
  ui["show-files"].click();
  await until(() => ui.diff.byClass("ribbon-leaf").length === 3);
  ui.diff.byClass("ribbon-leaf")[1].click();
  await until(() => activePath(ui) === "a.bin");
  ui["show-commits"].click();
  ui["commit-list"].byClass("gr-commit-row")[0].click();
  await until(() => ui["details-text"].textContent.includes("Selected commit"));
  assert.equal(activePath(ui), "a.bin");
  assert.equal(ui["all-commits"].hidden, true);
  assert.equal(calls.filter(({ route }) => route === "comparison").length, 1);
});

test("folded Previous and Next walk a range in order and return to the combined comparison", async (t) => {
  const { page, ui, calls, select } = setup(t, {
    comparison: ({ first, last }) => first === "c2" && last === "c4" ?
      { key: "empty", empty: true, counts: { additions: 0, removals: 0 } } :
      { key: first, empty: false, index: packed.Index },
  });
  await page.ready;
  select({ first: "c2", last: "c4" });
  await until(() => ui.diff.textContent.includes("No changes"));
  ui["toggle-timeline"].click();
  const prev = ui["previous-commit"];
  const next = ui["next-commit"];
  prev.click();
  assert.equal(ui["scope-position"].textContent, "3 of 3");
  assert.equal(next.disabled, true);
  prev.click();
  assert.equal(ui["scope-position"].textContent, "2 of 3");
  prev.click();
  assert.equal(ui["scope-position"].textContent, "1 of 3");
  assert.equal(prev.disabled, true);
  next.click();
  assert.equal(ui["scope-position"].textContent, "2 of 3");
  ui["all-commits"].click();
  next.click();
  assert.equal(ui["scope-position"].textContent, "1 of 3");
  ui["all-commits"].click();
  assert.equal(ui.timeline.hidden, true);
  assert.equal(ui["all-commits"].hidden, true);
  assert.deepEqual(calls.filter(({ route }) => route === "comparison").map(({ args }) => [args.first, args.last]), [
    ["c4", "c4"], ["c2", "c4"], ["c4", "c4"], ["c3", "c3"], ["c2", "c2"], ["c3", "c3"],
    ["c2", "c4"], ["c2", "c2"], ["c2", "c4"],
  ]);
});

test("a folded single selection crosses a page only for its still-current pending step", async (t) => {
  const pending = Promise.withResolvers();
  let attempts = 0;
  const { page, ui, calls, select } = setup(t, {
    commits: ({ cursor }) => !cursor ? initialPage : ++attempts === 1 ? pending.promise : backPage,
  });
  await page.ready;
  const prev = ui["previous-commit"];
  const next = ui["next-commit"];
  assert.equal(next.disabled, true);
  ui["toggle-timeline"].click();
  prev.click();
  prev.click();
  prev.click();
  assert.equal(calls.filter(({ route }) => route === "commits").length, 2);
  assert.equal(prev.disabled, false);
  assert.equal(prev.getAttribute("aria-disabled"), "true");
  pending.reject(new Error("offline"));
  await until(() => !ui["retry-history"].hidden);
  assert.equal(ui["scope-title"].textContent, "<tag> version 2");
  ui["retry-history"].click();
  await until(() => ui["retry-history"].hidden);
  assert.equal(ui["scope-title"].textContent, "<tag> version 2");
  prev.click();
  assert.equal(ui["scope-title"].textContent, "Boundary");
  assert.equal(prev.disabled, true);
  assert.equal(ui.timeline.hidden, true);
  next.click();
  assert.equal(ui["scope-title"].textContent, "<tag> version 2");
  assert.deepEqual(calls.filter(({ route }) => route === "comparison").map(({ args }) => args.first), ["c4", "c3", "c2", "c1", "c2"]);
  select({ first: "c2", last: "c2" });
  assert.equal(calls.filter(({ route }) => route === "comparison").length, 5);
});

test("returning from an inspected-only path restores the combined summary", async (t) => {
  const parsed = JSON.parse(Buffer.from(packed.Index, "base64"));
  const entry = { ...parsed.files[1], ordinal: 0, oldName: "only-in-inspection.bin", newName: "only-in-inspection.bin" };
  const inspectionIndex = Buffer.from(JSON.stringify({ ...parsed, files: [entry] })).toString("base64");
  const { page, ui, select } = setup(t, {
    comparison: ({ first, last }) => ({ key: first, empty: false, index: first === "c2" && last === "c2" ? inspectionIndex : packed.Index }),
  });
  await page.ready;
  select({ first: "c2", last: "c4" });
  ui["show-files"].click();
  await until(() => ui.diff.byClass("ribbon-leaf").length === 3);
  ui.diff.byClass("ribbon-leaf")[1].click();
  await until(() => activePath(ui) === "a.bin");
  ui["next-commit"].click();
  await until(() => activePath(ui) === "only-in-inspection.bin");
  ui["all-commits"].click();
  await until(() => activePath(ui) === "a.bin");
});

test("a pending Previous is discarded when the selected commit changes", async (t) => {
  const pending = Promise.withResolvers();
  const { page, ui, calls, select } = setup(t, { commits: ({ cursor }) => cursor ? pending.promise : initialPage });
  await page.ready;
  select({ first: "c2", last: "c2" });
  ui["previous-commit"].click();
  select({ first: "c3", last: "c3" });
  pending.resolve(backPage);
  await until(() => ui["history-notice"].textContent.includes("first parent"));
  assert.equal(ui["scope-title"].textContent, "<tag> version 3");
  assert.equal(calls.filter(({ route }) => route === "comparison").length, 3);
});

test("active history files mark the outer range and stepping still visits unmarked commits", async (t) => {
  const pending = [];
  const { page, ui, calls, select } = setup(t, {
    touches(args, signal) {
      const request = Promise.withResolvers();
      pending.push({ args, signal, ...request });
      return request.promise;
    },
  });
  const marked = () => ui.timeline.byClass("gr-timeline-mark").filter((dot) => dot.getAttribute("data-touched") !== null);
  await page.ready;
  assert.equal(pending.length, 0);
  select({ first: "c2", last: "c4" });
  await new Promise((done) => setTimeout(done, 75));
  ui["diff-scroll"].fire("scroll");
  await new Promise((done) => setTimeout(done, 75));
  assert.equal(pending.length, 0, "scrolling within the active file delays the lookup");
  await until(() => pending.length === 1);
  assert.deepEqual(pending[0].args, { key: "key", ordinal: 0, first: "c2", last: "c4" });
  pending[0].resolve(["c2", "c4"]);
  await until(() => marked().length === 2);
  ui.diff.byClass("ribbon-leaf")[1].click();
  assert.equal(marked().length, 0);
  await until(() => pending.length === 2);
  assert.equal(pending[1].args.ordinal, 1);
  pending[1].resolve(["c2", "c4"]);
  await until(() => marked().length === 2);
  ui["show-commits"].click();
  ui["toggle-sidebar"].click();
  ui["toggle-sidebar"].click();
  assert.equal(pending.length, 2);
  ui["toggle-timeline"].click();
  ui["previous-commit"].click();
  ui["previous-commit"].click();
  assert.equal(ui["scope-title"].textContent, "<tag> version 3");
  assert.equal(ui.timeline.hidden, true);
  await until(() => activePath(ui) === "a.bin");
  await new Promise((done) => setTimeout(done, 160));
  assert.equal(pending.length, 2);
  ui["toggle-timeline"].click();
  await until(() => pending.length === 3);
  assert.deepEqual(pending[2].args, { key: "key", ordinal: 1, first: "c2", last: "c4" });
  ui["all-commits"].click();
  assert.equal(pending[2].signal.aborted, true);
  await until(() => pending.length === 4);
  pending[3].resolve([]);
  pending[2].resolve(["c3"]);
  await new Promise(setImmediate);
  assert.equal(marked().length, 0);
  assert.deepEqual(calls.filter(({ route }) => route === "comparison").map(({ args }) => args), [
    { first: "c4", last: "c4" }, { first: "c2", last: "c4" },
    { first: "c4", last: "c4" }, { first: "c3", last: "c3" }, { first: "c2", last: "c4" },
  ]);
});

test("scroll, picker and keyboard marks, row inspection, and unavailable comparisons share the same reader", async (t) => {
  const pending = Promise.withResolvers();
  const { page, ui, calls, env, select } = setup(t, {
    comparison: ({ first, last }) => first === "c3" && last === "c3" ? { key: "c3", empty: true } :
      { key: first, index: packed.Index, empty: false },
    touches({ key, ordinal }) {
      if (key === "c4") return pending.promise;
      if (key === "c2" && inspected) throw new Error("metadata offline");
      return [["c2"], ["c3"], ["c4"]][ordinal];
    },
  });
  let inspected = false;
  const scroller = ui["diff-scroll"];
  ui.diff.clientWidth = 1000;
  Object.assign(scroller, { clientHeight: 300, scrollHeight: 1100 });
  env.doc.rectOf = (node) => {
    const section = node.getAttribute("data-index");
    const top = section === null ? 90 : 130 + Number(section) * 220 - scroller.scrollTop;
    const height = node === scroller ? 300 : node.hasClass("ribbon-header") ? 40 : section === null ? 0 : 220;
    return { top, bottom: top + height, width: 900, height };
  };
  const marked = (label) => ui.timeline.byClass("gr-timeline-mark").some((node) =>
    node.getAttribute("data-touched") !== null && node.getAttribute("aria-label").startsWith(label + ","));
  const lookups = () => calls.filter(({ route }) => route === "touches");
  await page.ready;
  select({ first: "c2", last: "c4" });
  await until(() => marked("c2"));
  scroller.scrollTop = 448;
  scroller.fire("scroll");
  env.flush();
  await until(() => marked("c4"));
  const [picker] = ui.diff.byClass("ribbon-picker");
  picker.value = "1";
  picker.fire("change");
  await until(() => marked("c3"));
  assert.equal(scroller.fire("keydown", { key: "ArrowLeft" }).defaultPrevented, true);
  await until(() => marked("c2"));
  assert.deepEqual(lookups().map(({ args }) => args.ordinal), [0, 2, 1, 0]);

  ui["show-commits"].click();
  const rows = ui["commit-list"].byClass("gr-commit-row");
  rows[1].click();
  inspected = true;
  await until(() => ui.diff.textContent.includes("No changes"));
  await new Promise((done) => setTimeout(done, 140));
  assert.equal(lookups().length, 4);
  assert.equal(marked("c2"), false);
  rows[0].click();
  await until(() => lookups().length === 5);
  assert.equal(marked("c2"), false);
  assert.equal(activePath(ui), "café.txt");
  rows[2].click();
  await until(() => lookups().length === 6);
  const last = lookups().at(-1);
  assert.equal(last.args.key, "c4");
  page.dispose();
  assert.equal(last.signal.aborted, true);
  pending.resolve(["c4"]);
  await new Promise(setImmediate);
  assert.equal(ui.timeline.children.length, 0);
});

test("the caption keeps counts, full paths and failures in the existing timeline band", async (t) => {
  const parsed = JSON.parse(Buffer.from(packed.Index, "base64"));
  const path = "long/folder/<em> summary and more.bin";
  parsed.files[1].oldName = parsed.files[1].newName = path;
  const index = Buffer.from(JSON.stringify(parsed)).toString("base64");
  const pending = [];
  const { page, ui, calls, select, env } = setup(t, {
    comparison: () => ({ key: "key", index, empty: false }),
    touches(args) {
      const task = Promise.withResolvers();
      pending.push({ args, ...task });
      return task.promise;
    },
  });
  const caption = ui["touch-caption"];
  const count = ui["touch-count"];
  await page.ready;
  assert.equal(caption.hidden, true);
  select({ first: "c2", last: "c4" });
  await until(() => pending.length === 1);
  const scroller = ui["diff-scroll"];
  scroller.scrollTop = 73;
  env.doc.activeElement = ui["toggle-timeline"];
  assert.equal(count.textContent, "Checking file changes…");
  pending[0].resolve(["c3"]);
  await until(() => count.textContent === "1 of 3 commits");
  assert.equal(scroller.scrollTop, 73);
  assert.equal(env.doc.activeElement, ui["toggle-timeline"]);
  assert.ok(ui.timeline.contains(caption));
  ui["toggle-timeline"].click();
  ui.diff.byClass("ribbon-leaf")[1].click();
  assert.equal(ui.timeline.hidden, true);
  assert.equal(pending.length, 1);
  ui["toggle-timeline"].click();
  await until(() => pending.length === 2);
  pending[1].resolve([]);
  await until(() => count.textContent === "0 of 3 commits");
  assert.equal(ui["touch-path"].textContent, "<em> summary and more.bin");
  assert.match(caption.getAttribute("aria-label"), /^long\/folder\/<em> summary and more.bin/);
  assert.equal(caption.byTag("em").length, 0);
  caption.fire("click", { pointerType: "touch", detail: 1 });
  assert.equal(caption.getAttribute("aria-expanded"), "true");
  ui["history-app"].fire("keydown", { key: "Escape", target: caption });
  assert.equal(caption.getAttribute("aria-expanded"), "false");

  ui.diff.byClass("ribbon-leaf")[2].click();
  await until(() => pending.length === 3);
  pending[2].reject(Object.assign(new Error("budget"), { code: "touch-limit" }));
  await until(() => count.textContent === "Too many changes to highlight. Select a smaller range.");
  assert.match(caption.getAttribute("title"), /Select a smaller range\./);
  const requests = calls.filter(({ route }) => route === "touches").length;
  ui["toggle-timeline"].click();
  ui["toggle-timeline"].click();
  assert.equal(calls.filter(({ route }) => route === "touches").length, requests);
  ui.diff.byClass("ribbon-leaf")[0].click();
  await until(() => pending.length === 4);
  pending[3].reject(new Error("offline"));
  await until(() => count.textContent === "File highlights unavailable.");
  ui.diff.byClass("ribbon-leaf")[1].click();
  await until(() => pending.length === 5);
  ui.diff.byClass("ribbon-leaf")[2].click();
  await until(() => pending.length === 6);
  pending[5].resolve(["c2", "c4"]);
  await until(() => count.textContent === "2 of 3 commits");
  pending[4].resolve(["c3"]);
  await new Promise(setImmediate);
  assert.equal(count.textContent, "2 of 3 commits");
  assert.equal(ui["touch-path"].textContent, "long.txt");
  select({ first: "c4", last: "c4" });
  assert.equal(caption.hidden, true);
});

test("folded Previous joins an in-flight earlier page and steps once when it arrives", async (t) => {
  const pending = Promise.withResolvers();
  const { page, ui, calls, select } = setup(t, { commits: ({ cursor }) => cursor ? pending.promise : initialPage });
  await page.ready;
  select({ first: "c2", last: "c2" });
  ui.timeline.byClass("gr-timeline-pager")[0].children[0].click();
  ui["toggle-timeline"].click();
  ui["previous-commit"].click();
  assert.equal(calls.filter(({ route }) => route === "commits").length, 2);
  pending.resolve(backPage);
  await until(() => ui["scope-title"].textContent === "Boundary");
  assert.equal(ui.timeline.hidden, true);
  assert.deepEqual(calls.filter(({ route }) => route === "comparison").map(({ args }) => args.first), ["c4", "c2", "c1"]);
});

test("the read-only page can switch Markdown between rendered and source views", async (t) => {
  const name = "README.md";
  const files = [{ ordinal: 0, oldName: name, newName: name, status: "M", kind: "full", changes: 1 }];
  const index = Buffer.from(JSON.stringify({ scope: { title: "Test" }, files })).toString("base64");
  const record = gzipSync(JSON.stringify({ oldName: name, newName: name, original: "# Old\n", edits: [[0, 1, "## New\n"]] }));
  const { page, ui } = setup(t, {
    comparison: () => ({ key: "key", index, empty: false }),
    file: () => record.toString("base64"),
  });
  await page.ready;
  const rendered = () => ui.diff.byClass("ribbon-rendered")[0];
  await until(() => rendered()?.getAttribute("aria-pressed") === "true" && !rendered().disabled);
  assert.equal(rendered().getAttribute("aria-pressed"), "true");
  rendered().click();
  assert.equal(rendered().getAttribute("aria-pressed"), "false");
  assert.match(ui.diff.textContent, /## New/);
  rendered().click();
  assert.equal(rendered().getAttribute("aria-pressed"), "true");
  assert.doesNotMatch(ui.diff.textContent, /## New/);
});

test("the selected file shows its status and both modes for a mode change", async (t) => {
  const name = "tool  name";
  const files = [{ ordinal: 0, oldName: name, newName: name, oldMode: "100644", newMode: "100755",
    status: "M", kind: "summary", changes: 0, reason: "only the file mode changed" }];
  const index = Buffer.from(JSON.stringify({ scope: { title: "Test" }, files })).toString("base64");
  const { page, ui } = setup(t, { comparison: () => ({ key: "key", index, empty: false }) });
  await page.ready;
  await until(() => activePath(ui) === name);
  const current = ui.diff.byClass("ribbon-header")[0];
  assert.equal(current.byClass("ribbon-status")[0].textContent, "Modified");
  assert.match(current.byClass("ribbon-mode")[0].textContent, /100644.*100755/);
});

test("the history header owns the active path, picker, totals and view controls across file jumps", async (t) => {
  const oldName = "nested/" + "a very long directory/".repeat(4) + "old guide.md";
  const newName = "nested/" + "a very long directory/".repeat(4) + "new guide.md";
  const text = { ordinal: 0, oldName, newName, kind: "full", status: "R", changes: 1,
    counts: { additions: 2, removals: 1 } };
  const summary = { ordinal: 1, oldName: "summary.bin", newName: "summary.bin",
    kind: "summary", status: "M", changes: 0, reason: "binary content" };
  const packedIndex = Buffer.from(JSON.stringify({ scope: { title: "Test" }, files: [text, summary] })).toString("base64");
  const { page, ui } = setup(t, {
    comparison: () => ({ key: "key", index: packedIndex, empty: false }),
    file: () => gzipSync(JSON.stringify({ oldName, newName, original: "# Old\n", edits: [[0, 1, "## New\n"]] })).toString("base64"),
  });
  await page.ready;
  await until(() => ui.diff.byClass("ribbon-header").length === 1);
  const header = ui.diff.byClass("ribbon-header")[0];
  const area = ui.diff.byClass("ribbon-comparison")[0];
  assert.equal(header.parent, area.parent);
  assert.equal(header.byClass("ribbon-file")[0].hidden, false);
  await until(() => header.byClass("ribbon-rendered")[0].getAttribute("aria-pressed") === "true");
  assert.equal(header.byClass("ribbon-path")[0].getAttribute("title"), newName + " (was " + oldName + ")");
  assert.equal(header.byClass("ribbon-picker")[0].getAttribute("title"), newName + " (was " + oldName + ")");
  assert.equal(header.byClass("ribbon-name")[0].textContent, "new guide.md");
  assert.equal(header.byClass("ribbon-status")[0].textContent, "Renamed");
  assert.equal(header.byClass("ribbon-delta")[0].textContent, "+2−1");
  assert.equal(ui.diff.byClass("ribbon-current")[0].byClass("ribbon-section-head").length, 0);
  assert.equal(ui.diff.byClass("ribbon-views").length, 1);
  ui.diff.byClass("ribbon-picker")[0].value = "1";
  ui.diff.byClass("ribbon-picker")[0].fire("change");
  await until(() => header.byClass("ribbon-path")[0].textContent === summary.newName);
  assert.equal(header.byClass("ribbon-status")[0].textContent, "Modified");
  assert.equal(header.byClass("ribbon-rendered")[0].hidden, true);
  assert.equal(ui.diff.byClass("ribbon-current")[0].byClass("ribbon-section-head").length, 1);
  ui["show-files"].click();
  ui.diff.byClass("ribbon-leaf")[0].click();
  await until(() => header.byClass("ribbon-path")[0].getAttribute("title")?.startsWith(newName));
  assert.equal(ui.diff.byClass("ribbon-header")[0], header);
  assert.equal(header.byClass("ribbon-picker")[0].value, "0");
});

test("a single Git file shows its line counts once", async (t) => {
  const decoded = JSON.parse(Buffer.from(packed.Index, "base64"));
  decoded.files.length = 1;
  const index = Buffer.from(JSON.stringify(decoded)).toString("base64");
  const { page, ui } = setup(t, {
    comparison: () => ({ key: "key", index, empty: false, counts: decoded.files[0].counts }),
  });
  await page.ready;
  await until(() => ui.diff.byClass("ribbon-delta").length > 0);
  assert.equal(ui.diff.byClass("ribbon-delta")[0].textContent, "+1−1");
  assert.equal(ui["net-counts"].textContent, "");
});

test("loading keeps the selected ID and suppresses only a matching subject and tip in the sidebar", async (t) => {
  const request = Promise.withResolvers();
  const { page, ui, env } = setup(t, { details: () => request.promise });
  await page.ready;
  ui["show-commits"].click();
  const before = ui["details-text"].byTag("code")[0];
  const selection = { range: null, removeAllRanges() {}, addRange(range) { this.range = range; } };
  env.doc.getSelection = () => selection;
  env.doc.createRange = () => ({ selectNodeContents(node) { this.node = node; } });
  env.win.navigator = { clipboard: { writeText: async () => { throw Error("blocked"); } } };
  ui["details-copy-id"].click();
  await until(() => selection.range?.node === before);
  const changes = [];
  const original = ui["details-text"].replaceChildren.bind(ui["details-text"]);
  ui["details-text"].replaceChildren = (...nodes) => { changes.push(nodes); original(...nodes); };
  const message = "<tag> version 4\n\nBody line\n";
  request.resolve({ id: "c4", parents: ["c3"], message });
  await until(() => !ui["details-copy"].hidden);
  assert.equal(changes.length, 0);
  assert.ok(ui["details-text"].contains(before));
  assert.equal(ui["scope-details"].getAttribute("data-shows-subject"), "");
  assert.equal(ui["details-text"].textContent.split("c4").length, 2);
  assert.match(ui["details-text"].textContent, /^<tag> version 4\nBody line\n\nfixture/);
  let copied;
  env.win.navigator.clipboard.writeText = async value => { copied = value; };
  ui["details-copy"].click();
  await until(() => copied);
  assert.match(copied, /Pinned tip c4\n\nCommit c4\nParent c3/);
  assert.ok(copied.endsWith(message));
});
