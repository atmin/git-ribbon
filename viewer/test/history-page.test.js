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
  id: "c" + id, unix: Date.UTC(2025, 2, Number(id), 12) / 1000, subject: "<tag> version " + id,
}));
const initialPage = { tip: "c4", entries: initial, next: "earlier", hasEarlier: true };
const backPage = { tip: "c4", entries: [{ id: "c1", unix: initial[0].unix - 86400, subject: "Boundary" }],
  boundary: "c1", hasEarlier: true };

function setup(t, overrides = {}) {
  const env = fakeDom();
  env.win.matchMedia = () => ({ matches: !!overrides.compact });
  const ids = [
    "history-app", "comparison", "timeline", "commit-list", "file-list", "sidebar", "layout", "show-commits", "show-files", "all-commits", "extent",
    "pinned-tip", "history-notice", "load-earlier", "retry-counts", "scope-title", "net-counts", "file-title",
    "file-meta", "previous-file", "next-file", "diff-scroll", "diff", "retry-file", "toggle-rendered",
  ];
  const ui = Object.fromEntries(ids.map((id) => [id, env.container(600)]));
  ui["diff-scroll"].scrollTop = 0;
  ui["diff-scroll"].append(ui.diff);
  env.doc.getElementById = (id) => ui[id];
  const calls = [];
  let selectRange, visible;
  const request = async (route, args, signal) => {
    calls.push({ route, args, signal });
    if (overrides[route]) return overrides[route](args, signal);
    if (route === "commits") return args?.cursor ? backPage : initialPage;
    if (route === "comparison") return { key: "key", index: packed.Index, empty: false, counts: { additions: 2, removals: 1 } };
    if (route === "file") return packed.Records[args.ordinal];
    if (route === "counts") return args.ids.split(",").map((id) => ({ id }));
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
  t.after(() => { page.dispose(); env.restore(); });
  return { ui, env, page, calls, select: (range) => selectRange(range), visible: (ids) => visible(ids) };
}

async function until(condition) {
  for (let attempt = 0; attempt < 100 && !condition(); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  assert.ok(condition(), "The expected history state did not appear");
}

test("range and row selections restore the same file and line after successive inspections", async (t) => {
  const anchor = { side: "new", line: 700, offset: 19 };
  const restores = [];
  const { ui, calls, page, select } = setup(t, {
    mount(container, record, options) {
      const handle = mount(container, record, options);
      handle.anchor = () => ({ ...anchor, offset: ui["scope-title"].textContent ? 40 : anchor.offset });
      handle.restore = (anchor) => (restores.push(anchor), true);
      return handle;
    },
  });
  await page.ready;
  await until(() => ui["file-title"].textContent === "café.txt");
  select({ first: "c2", last: "c4" });
  await until(() => ui["file-title"].textContent === "café.txt");
  assert.equal(ui["commit-list"].byClass("gr-commit-row").length, 3);
  assert.equal(ui["commit-list"].byTag("tag").length, 0);
  ui["show-files"].click();
  ui["file-list"].byTag("button")[2].click();
  await until(() => ui.diff.textContent.includes("now"));
  ui["show-commits"].click();
  ui["commit-list"].byTag("button")[0].click();
  await until(() => ui.diff.textContent.includes("new 世界"));
  ui["commit-list"].byTag("button")[1].click();
  await until(() => ui.diff.textContent.includes("new 世界"));
  ui["all-commits"].click();
  await until(() => ui.diff.textContent.includes("now"));
  assert.deepEqual(restores, [anchor]);
  assert.equal(ui["file-title"].textContent, "long.txt");
  assert.equal(ui["show-commits"].focused, 1);
  assert.deepEqual(calls.filter(({ route }) => route === "comparison").map(({ args }) => args), [
    { first: "c4", last: "c4" }, { first: "c2", last: "c4" }, { first: "c2", last: "c2" },
    { first: "c3", last: "c3" }, { first: "c2", last: "c4" },
  ]);
  assert.equal(ui.diff.byClass("gr-action").length, 0);
});

test("earlier pages preserve selection, and a stale page can be retried", async (t) => {
  let retry = false;
  const { ui, page, calls, select } = setup(t, {
    commits: (args) => !args?.cursor ? initialPage : retry ? backPage : { ...backPage, tip: "stale" },
  });
  await page.ready;
  select({ first: "c2", last: "c4" });
  ui["load-earlier"].click();
  await until(() => ui["history-notice"].textContent.includes("Could not"));
  assert.match(ui.extent.textContent, /3 commits loaded/);
  retry = true;
  ui["load-earlier"].click();
  await until(() => ui["load-earlier"].hidden === true);
  assert.match(ui.extent.textContent, /4 commits loaded/);
  assert.match(ui["history-notice"].textContent, /Earlier commits are unavailable/i);
  assert.equal(ui["commit-list"].byTag("button").length, 3);
  assert.deepEqual(ui.timeline.byClass("gr-timeline-mark").map((node) => node.getAttribute("aria-pressed")),
    ["false", "true", "true", "true"]);
  assert.equal(calls.filter(({ route }) => route === "comparison").length, 2);
});

test("visible count requests settle even when a row has no totals", async (t) => {
  let finish;
  const { page, select, visible, calls, ui } = setup(t, {
    counts: () => new Promise((resolve) => { finish = resolve; }),
  });
  await page.ready;
  select({ first: "c2", last: "c4" });
  visible(["c2", "c3"]);
  visible(["c2", "c3"]);
  assert.equal(calls.filter(({ route }) => route === "counts").length, 1);
  finish([{ id: "c2", additions: 0, removals: 2 }, { id: "c3" }]);
  await until(() => ui["commit-list"].textContent.includes("−2"));
  visible(["c2", "c3"]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.filter(({ route }) => route === "counts").length, 1);
  assert.equal(ui["commit-list"].byTag("button")[1].byClass("gr-commit-totals").length, 0);
  assert.equal(ui["retry-counts"].hidden, true);
});

test("compact selection closes the sidebar and keeps empty changes and unavailable parents readable", async (t) => {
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
  ui["show-files"].click();
  assert.equal(ui.sidebar.hidden, false);
  assert.equal(ui.comparison.inert, true);
  ui["history-app"].fire("keydown", { key: "Escape", target: ui["show-files"] });
  assert.equal(ui.sidebar.hidden, true);
  assert.equal(ui.comparison.inert, false);
  ui["show-files"].click();
  select({ first: "c2", last: "c4" });
  assert.equal(ui.sidebar.hidden, true);
  ui["show-commits"].click();
  assert.equal(ui.sidebar.hidden, false);
  ui["commit-list"].byTag("button")[0].click();
  await until(() => ui.diff.textContent.includes("first parent is unavailable"));
  assert.equal(ui.sidebar.hidden, true);
  assert.equal(ui["show-commits"].focused, 1);
  assert.equal(ui["commit-list"].byTag("button").length, 3);
});

test("failed totals wait for explicit retry and closing the sidebar cancels pending work", async (t) => {
  const finishes = [];
  const { page, select, visible, calls, ui } = setup(t, {
    counts: (_, signal) => new Promise((resolve, reject) => finishes.push({ resolve, reject, signal })),
  });
  await page.ready;
  select({ first: "c2", last: "c4" });
  visible(["c2"]);
  ui["show-commits"].click();
  assert.ok(finishes[0].signal.aborted);
  ui["show-commits"].click();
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

test("inspecting a one-commit range keeps its combined file separate", async (t) => {
  const { page, ui } = setup(t);
  await page.ready;
  await until(() => ui.diff.textContent.includes("new 世界"));
  ui["next-file"].click();
  await until(() => ui["file-title"].textContent === "a.bin");
  ui["commit-list"].byTag("button")[0].click();
  await until(() => ui.diff.textContent.includes("new 世界"));
  ui["next-file"].click();
  ui["next-file"].click();
  await until(() => ui.diff.textContent.includes("now"));
  ui["all-commits"].click();
  await until(() => ui.diff.textContent.includes("binary content"));
  assert.equal(ui["file-title"].textContent, "a.bin");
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
  await until(() => !ui["toggle-rendered"].hidden);
  assert.equal(ui["toggle-rendered"].getAttribute("aria-pressed"), "true");
  ui["toggle-rendered"].click();
  assert.equal(ui["toggle-rendered"].getAttribute("aria-pressed"), "false");
  assert.match(ui.diff.textContent, /## New/);
  ui["toggle-rendered"].click();
  assert.equal(ui["toggle-rendered"].getAttribute("aria-pressed"), "true");
  assert.doesNotMatch(ui.diff.textContent, /## New/);
});

test("the selected file shows its status and both modes for a mode change", async (t) => {
  const name = "tool  name";
  const files = [{ ordinal: 0, oldName: name, newName: name, oldMode: "100644", newMode: "100755",
    status: "M", kind: "summary", changes: 0, reason: "only the file mode changed" }];
  const index = Buffer.from(JSON.stringify({ scope: { title: "Test" }, files })).toString("base64");
  const { page, ui } = setup(t, { comparison: () => ({ key: "key", index, empty: false }) });
  await page.ready;
  await until(() => ui["file-title"].textContent === name);
  assert.equal(ui["file-meta"].textContent, "Modified · 100644 to 100755");
});
