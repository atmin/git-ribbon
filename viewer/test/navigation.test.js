// The report owns navigation. The viewer reports changes without knowing about other files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { createReview } from "../../internal/report/comments.js";
import { mountFiles } from "../ribbon-reader.js";
import { startReport } from "../../internal/report/page.js";
import { mount } from "../viewer.js";
import { reportMarkdown } from "../ribbon-markdown.js";
import { fakeDom } from "./fake-dom.js";

// A kind of "image" or "binary" for an ordinal makes it an image comparison or a binary summary. An image mounts
// a double that owns one tools element, so a test sees where the tools sit. A missing image fails to mount.
function setup(t, counts = [2, 0, 1, 0, 2], missing = -1, kinds = {}, paths = []) {
  const env = fakeDom();
  const { doc } = env;
  const root = env.container();
  const records = {};
  const reads = [];
  const tools = new Set();
  const review = createReview();
  const images = {
    inflate: async () => ({}),
    async mount(_, info) {
      if (info.ordinal === missing) throw new Error("damaged");
      const toolbar = doc.createElement("div");
      toolbar.append(doc.createElement("button"));
      const body = doc.createElement("p");
      return {
        changes: 1,
        attach(area, host) {
          area.append(body);
          host.append(toolbar);
          tools.add(toolbar);
        },
        dispose() {
          body.remove();
          toolbar.remove();
          tools.delete(toolbar);
        },
      };
    },
  };
  const files = counts.map((changes, ordinal) => {
    const name = paths[ordinal] ?? "lib/file-" + ordinal + ".txt";
    const names = { oldName: name, newName: name };
    const kind = kinds[ordinal];
    if (changes && !kind) {
      const original = "line\n".repeat(changes * 4);
      const edits = Array.from({ length: changes }, (_, i) => [i ? 3 : 1, 1, "new\n"]);
      records[ordinal] = gzipSync(JSON.stringify({ ...names, original, edits })).toString("base64");
    }
    const side = { size: 1, ...(kind === "image" && { format: "png", width: 1, height: 1 }) };
    return {
      ...names, ordinal, changes, kind: kind === "image" ? "image" : changes ? "full" : "summary",
      status: "M", oldMode: "100644", newMode: "100644",
      counts: changes && !kind ? { additions: changes, removals: changes } : null,
      reason: changes ? undefined : "binary content",
      ...(kind && { binary: { old: side, new: side } }),
    };
  });
  delete records[missing];
  const scope = { title: "Commit abc1234", subject: "Update lines", right: "abc1234" + "0".repeat(33) };
  const index = Buffer.from(JSON.stringify({ scope, files })).toString("base64");
  doc.getElementById = (id) => {
    if (id === "ribbon") return root;
    if (id === "ribbon-index") return { textContent: index };
    reads.push(id);
    return { textContent: records[id.slice("ribbon-file-".length)] };
  };
  const page = startReport(doc, mountFiles, (area, record, options) => {
    area.clientWidth = 1000;
    assert.equal(options.controls, false);
    assert.equal(options.keys, false);
    return mount(area, record, { ...options, formatter: reportMarkdown });
  }, review, images, { filesOpen: false });
  t.after(() => {
    page.dispose();
    env.restore();
  });
  const get = (name) => root.byClass("ribbon-" + name)[0];
  const button = (label) => root.byTag("button").find((b) => b.getAttribute("aria-label") === label);
  const key = (key, extra = {}) => doc.fire("keydown", { key, ...extra }).defaultPrevented;
  const state = () => [get("picker").value, get("counter").textContent];
  return { env, page, root, get, button, key, state, reads, tools, review };
}

test("Rendered starts on, survives other files and layout changes, and resets on a new report", async (t) => {
  const open = () => setup(t, [2, 1, 1, 1], -1, { 3: "image" }, ["a.MD", "b.js", "c.Markdown", "image.md"]);
  const { get, page, key, button, state, env } = open();
  const first = await page.ready;
  const toggle = button("Rendered");
  assert.ok(first.rendered);
  assert.ok(!toggle.hidden);
  key("ArrowDown");
  toggle.click();
  assert.equal(first.rendered, false);
  assert.deepEqual(state(), ["0", "2 / 5"]);
  key("ArrowRight");
  assert.equal((await page.ready).rendered, false);
  assert.ok(toggle.hidden);
  key("ArrowRight");
  const third = await page.ready;
  assert.equal(third.rendered, false);
  assert.equal(toggle.getAttribute("aria-pressed"), "false");
  toggle.click();
  for (const width of [719, 720]) {
    env.resize(get("comparison"), width);
    assert.equal(third.view, width === 719 ? "unified" : "split");
    assert.equal(third.rendered, true);
    assert.equal(toggle.getAttribute("aria-pressed"), "true");
  }
  key("ArrowRight");
  await page.ready;
  assert.ok(toggle.hidden);
  key("ArrowLeft");
  await page.ready;
  toggle.click();
  assert.equal((await page.ready).rendered, false);
  page.dispose();
  assert.ok((await open().page.ready).rendered);
});

test("the header, arrows and picker agree across files and skip summaries only for changes", async (t) => {
  const { page, get, button, key, state, root } = setup(t);
  await page.ready;
  const previous = button("Previous change");
  const next = button("Next change");
  assert.deepEqual(state(), ["0", "1 / 5"]);
  assert.equal(get("scope").textContent, "abc1234");
  assert.equal(get("subject").textContent, "Update lines");
  assert.equal(get("ordinal").textContent, "1 / 5");
  assert.equal(get("status").textContent, "Modified");
  assert.equal(get("added").textContent, "+2");
  assert.equal(get("removed").textContent, "−2");
  assert.match(get("picker").byTag("option")[0].textContent, /1.*lib\/file-0\.txt.*Modified.*\+2.*−2/);
  assert.equal(root.byClass("gr-controls").length, 0);
  assert.equal(root.byClass("gr-focus").length, 0);
  assert.equal(previous.disabled, true);
  assert.equal(next.disabled, false);
  key("ArrowUp");
  key("ArrowLeft");
  assert.deepEqual(state(), ["0", "1 / 5"]);
  next.click();
  assert.deepEqual(state(), ["0", "2 / 5"]);
  assert.ok(key("ArrowDown"));
  await page.ready;
  assert.deepEqual(state(), ["2", "3 / 5"]);
  previous.click();
  await page.ready;
  assert.deepEqual(state(), ["0", "2 / 5"]);
  key("ArrowRight");
  await page.ready;
  assert.deepEqual(state(), ["1", "5 changes"]);
  assert.doesNotMatch(get("bar").textContent, /counts unavailable/i);
  assert.equal(previous.disabled || next.disabled, false);
  key("ArrowRight");
  await page.ready;
  assert.deepEqual(state(), ["2", "3 / 5"]);
  next.click();
  await page.ready;
  assert.deepEqual(state(), ["4", "4 / 5"]);
  key("ArrowDown");
  assert.equal(next.disabled, true);
  key("ArrowDown");
  key("ArrowRight");
  assert.deepEqual(state(), ["4", "5 / 5"]);
  key("ArrowLeft");
  await page.ready;
  assert.deepEqual(state(), ["3", "5 changes"]);
  key("ArrowUp");
  await page.ready;
  assert.deepEqual(state(), ["2", "3 / 5"]);
});

test("a run of keys during loading uses the latest target, even within a pending file", async (t) => {
  const { page, key, state, reads, root } = setup(t);
  for (let i = 0; i < 4; i++) key("ArrowDown");
  await page.ready;
  assert.deepEqual(state(), ["4", "5 / 5"]);
  assert.equal(root.byClass("gr-viewer").length, 1);
  assert.equal(root.byClass("gr-active")[0].getAttribute("data-block"), "1");
  assert.deepEqual(reads, ["ribbon-file-0", "ribbon-file-2", "ribbon-file-4"]);
  key("ArrowUp");
  key("ArrowUp");
  key("ArrowUp");
  key("ArrowDown");
  await page.ready;
  assert.deepEqual(state(), ["2", "3 / 5"]);
});

test("summaries at the ends have no current change and never wrap", async (t) => {
  const { page, key, button, state } = setup(t, [0, 1, 0]);
  await page.ready;
  assert.deepEqual(state(), ["0", "1 change"]);
  assert.ok(button("Previous change").disabled);
  assert.ok(button("Side by side").disabled);
  key("ArrowDown");
  await page.ready;
  assert.deepEqual(state(), ["1", "1 / 1"]);
  key("ArrowRight");
  await page.ready;
  assert.deepEqual(state(), ["2", "1 change"]);
  assert.ok(button("Next change").disabled);
  key("ArrowUp");
  await page.ready;
  assert.deepEqual(state(), ["1", "1 / 1"]);
});

test("a report of summaries alone keeps file navigation", async (t) => {
  const { page, key, button, state } = setup(t, [0, 0]);
  await page.ready;
  assert.ok(button("Previous change").disabled && button("Next change").disabled);
  key("ArrowRight");
  await page.ready;
  assert.deepEqual(state(), ["1", "0 changes"]);
});

test("plain arrows work after a pointer choice, but controls and selections keep their own keys", async (t) => {
  const { page, env, key, state, get, button } = setup(t);
  await page.ready;
  for (const extra of [
    { shiftKey: true }, { altKey: true }, { metaKey: true }, { ctrlKey: true }, { isComposing: true },
    { target: get("picker") }, { target: button("Next change") }, { target: env.doc.createElement("textarea") },
    { target: { isContentEditable: true } },
  ]) assert.equal(key("ArrowDown", extra), false);
  key("ArrowDown", { defaultPrevented: true });
  assert.equal(key("Enter"), false);
  env.doc.selection = { isCollapsed: false };
  assert.equal(key("ArrowDown"), false);
  assert.deepEqual(state(), ["0", "1 / 5"]);
  env.doc.selection = { isCollapsed: true };
  const picker = get("picker");
  picker.fire("pointerdown");
  picker.value = "2";
  picker.fire("change");
  await page.ready;
  assert.equal(get("comparison").focused, 1);
  assert.equal(key("ArrowUp", { target: get("comparison") }), true);
  await page.ready;
  assert.deepEqual(state(), ["0", "2 / 5"]);
  button("Next change").fire("click", { detail: 1 });
  assert.equal(get("comparison").focused, 2);
  page.dispose();
  assert.equal(env.doc.listenerCount(), 0);
  assert.equal(env.win.listenerCount(), 0);
  assert.equal(env.frames.size, 0);
});

test("the host reflects view changes from its controls and available width", async (t) => {
  const { page, env, get, button, key, state } = setup(t);
  await page.ready;
  const split = button("Side by side");
  const unified = button("Unified");
  assert.equal(split.getAttribute("aria-pressed"), "true");
  key("ArrowDown");
  unified.click();
  assert.equal(unified.getAttribute("aria-pressed"), "true");
  assert.equal(get("comparison").byClass("gr-unified").length, 1);
  assert.deepEqual(state(), ["0", "2 / 5"]);
  key("ArrowDown");
  await page.ready;
  assert.equal(get("comparison").byClass("gr-unified").length, 1);
  split.click();
  env.resize(get("comparison"), 719);
  assert.ok(split.disabled);
  assert.equal(unified.getAttribute("aria-pressed"), "true");
  env.resize(get("comparison"), 720);
  assert.equal(split.disabled, false);
  assert.equal(split.getAttribute("aria-pressed"), "true");
  assert.deepEqual(state(), ["2", "3 / 5"]);
});

test("scroll changes the counter in both views without feeding back a jump or measuring every row", async (t) => {
  const { page, env, get, button, state, key } = setup(t, [100]);
  env.win.innerHeight = 200;
  let reads = 0;
  env.doc.rectOf = (e) => {
    const top = 40 - env.win.scrollY;
    const rect = (y, height, width = 300, left = 0) => ({ top: y, bottom: y + height, height, width, left, right: left + width });
    if (e.hasClass("ribbon-header")) return rect(0, 40);
    if (e.hasClass("gr-line") || e.hasClass("gr-end")) {
      reads++;
      return rect(top + Number(e.getAttribute("data-index")) * 20, 20);
    }
    if (e.hasClass("gr-urow")) {
      reads++;
      return rect(top + e.parent.children.indexOf(e) * 20, 20);
    }
    if (e.hasClass("gr-unified")) return rect(top, 10000);
    if (e.hasClass("gr-side")) return rect(top, 8000, 350);
    if (e.hasClass("gr-gap")) return rect(top, 8000, 70, 350);
    if (e.hasClass("gr-body") || e.hasClass("gr-bands")) return rect(top, 8000, 770);
    return rect(0, 0);
  };
  await page.ready;
  env.flush();
  assert.deepEqual(state(), ["0", "1 / 100"]);
  key("ArrowDown");
  env.flush();
  assert.deepEqual(state(), ["0", "2 / 100"]);
  reads = 0;
  env.win.scrollY = 3950; // the center is line 202, the 51st change.
  for (let i = 0; i < 20; i++) env.win.fire("scroll");
  env.flush();
  assert.equal(reads, 0);
  assert.deepEqual(state(), ["0", "51 / 100"]);
  assert.equal(env.win.scrollY, 3950);
  // Both columns still have zero offset. Selection alone changes the inset.
  const bands = get("comparison").byClass("gr-band");
  assert.match(bands[1].getAttribute("d"), /H769\.5V/);
  assert.match(bands[50].getAttribute("d"), /H769V/);
  button("Unified").click();
  env.flush();
  assert.deepEqual(state(), ["0", "51 / 100"]);
  assert.ok(Math.abs(env.win.scrollY - 4950) <= 20, "the same line stays in place in Unified");
  reads = 0;
  env.win.scrollY = 5950;
  for (let i = 0; i < 20; i++) env.win.fire("scroll");
  env.flush();
  assert.ok(reads < 25, "only a binary search of the changed rows is needed");
  assert.equal(env.win.scrollY, 5950);
  assert.deepEqual(state(), ["0", "61 / 100"]);
  button("Side by side").click();
  env.flush();
  assert.ok(Math.abs(env.win.scrollY - 4750) <= 20, "the same line stays in place in split");
  assert.deepEqual(state(), ["0", "61 / 100"]);
  assert.equal(get("comparison").byClass("gr-active")[0].getAttribute("data-block"), "60");
});

test("keyboard activation returns focus before a change button becomes disabled", async (t) => {
  const { page, env, get, button, state } = setup(t, [2]);
  await page.ready;
  const area = get("comparison");
  for (const [label, expected] of [["Next change", "2 / 2"], ["Previous change", "1 / 2"]]) {
    const control = button(label);
    env.doc.activeElement = control;
    const before = area.focused;
    control.fire("click", { detail: 0 }); // Native Enter activation.
    assert.equal(state()[1], expected);
    assert.ok(control.disabled);
    assert.equal(area.focused, before + 1);
    assert.deepEqual(area.focusOptions, { preventScroll: true });
  }
});

test("the counter has a quiet accessible name and the comparison owns the arrow shortcuts", async (t) => {
  const { page, get } = setup(t, [2]);
  await page.ready;
  const counter = get("counter");
  assert.equal(counter.getAttribute("aria-live"), null);
  assert.match(counter.getAttribute("aria-label"), /Change 1 of 2/);
  assert.equal(get("picker").getAttribute("aria-keyshortcuts"), null);
  const keys = get("comparison").getAttribute("aria-keyshortcuts").split(" ");
  assert.deepEqual(keys.sort(), ["ArrowDown", "ArrowLeft", "ArrowRight", "ArrowUp"]);
});

test("a failed pending file has no current change and can be passed in either direction", async (t) => {
  const { page, key, button, state, get } = setup(t, [2, 3, 2], 1);
  await page.ready;
  for (let i = 0; i < 3; i++) key("ArrowDown");
  assert.equal(await page.ready, null);
  assert.deepEqual(state(), ["1", "7 changes"]);
  assert.match(get("comparison").textContent, /damaged/);
  assert.equal(button("Previous change").disabled || button("Next change").disabled, false);
  key("ArrowDown");
  await page.ready;
  assert.deepEqual(state(), ["2", "6 / 7"]);
  key("ArrowUp");
  key("ArrowUp");
  key("ArrowUp");
  key("ArrowUp");
  await page.ready;
  assert.deepEqual(state(), ["0", "2 / 7"]);
  assert.doesNotMatch(get("comparison").textContent, /damaged/);
});

test("moving back into a Unified file selects and scrolls to the last change", async (t) => {
  const { page, key, button, state, get } = setup(t, [3, 0, 1]);
  await page.ready;
  button("Unified").click();
  key("ArrowRight");
  key("ArrowRight");
  await page.ready;
  key("ArrowUp");
  await page.ready;
  assert.deepEqual(state(), ["0", "3 / 4"]);
  const [row] = get("comparison").byClass("gr-active");
  assert.ok(row.hasClass("gr-urow"));
  assert.equal(row.getAttribute("data-block"), "2");
  assert.equal(row.scrolled.length, 1);
});

test("an image takes the header in place of the text views, counts as one change and returns to text", async (t) => {
  const { page, get, button, key, state, tools } = setup(t, [2, 1, 0, 1, 2], -1, { 1: "image", 2: "binary", 3: "image" });
  await page.ready;
  button("Unified").click();
  assert.deepEqual([get("views").hidden, get("slot").hidden, state()], [false, true, ["0", "1 / 6"]]);
  key("ArrowDown");
  key("ArrowDown");
  await page.ready;
  assert.deepEqual([get("views").hidden, get("slot").hidden, get("slot").children.length, tools.size, state()], [true, false, 1, 1, ["1", "3 / 6"]]);
  assert.equal(get("comparison").byClass("gr-viewer").length, 0);
  assert.deepEqual([button("Previous change").disabled, button("Next change").disabled], [false, false]);

  key("ArrowRight");
  await page.ready;
  assert.deepEqual([get("views").hidden, get("slot").hidden, tools.size, state()], [true, true, 0, ["2", "6 changes"]]);
  key("ArrowDown");
  await page.ready;
  assert.deepEqual([get("slot").children.length, tools.size, state()], [1, 1, ["3", "4 / 6"]]);
  key("ArrowUp");
  key("ArrowUp");
  await page.ready;
  assert.deepEqual([get("views").hidden, get("slot").hidden, tools.size, state()], [false, true, 0, ["0", "2 / 6"]]);
  assert.equal(button("Unified").getAttribute("aria-pressed"), "true");
  assert.equal(get("comparison").byClass("gr-viewer").length, 1);
});

test("image files never wrap, keep the reserved total when damaged and ignore a late mount", async (t) => {
  const { page, get, button, key, state, tools } = setup(t, [1, 1, 1], 1, { 0: "image", 1: "image", 2: "image" });
  await page.ready;
  assert.deepEqual([button("Previous change").disabled, state()], [true, ["0", "1 / 3"]]);
  key("ArrowDown");
  assert.equal(await page.ready, null);
  assert.deepEqual([state(), tools.size, get("slot").hidden], [["1", "3 changes"], 0, true]);
  assert.match(get("comparison").textContent, /preview.*damaged/);
  assert.deepEqual([button("Previous change").disabled, button("Next change").disabled], [false, false]);
  key("ArrowDown");
  await page.ready;
  key("ArrowDown");
  await page.ready;
  assert.deepEqual([state(), button("Next change").disabled, tools.size], [["2", "3 / 3"], true, 1]);
  key("ArrowUp");
  key("ArrowUp");
  await page.ready;
  assert.deepEqual([state(), tools.size], [["0", "1 / 3"], 1]);
  key("ArrowDown");
  key("ArrowUp");
  await page.ready;
  assert.deepEqual([state(), get("slot").children.length, tools.size], [["0", "1 / 3"], 1, 1]);
});

test("a pointer click in the image tools returns focus to the comparison but keyboard activation keeps it", async (t) => {
  const { page, env, get } = setup(t, [1, 1], -1, { 0: "image" });
  await page.ready;
  const [slot, area] = [get("slot"), get("comparison")];
  env.doc.activeElement = slot.byTag("button")[0];
  slot.fire("click", { detail: 0 });
  assert.equal(area.focused, 0);
  slot.fire("click", { detail: 1 });
  assert.deepEqual([area.focused, area.focusOptions], [1, { preventScroll: true }]);
  env.doc.activeElement = area;
  slot.fire("click", { detail: 1 });
  assert.equal(area.focused, 1);
});

test("image ranges keep pointer focus and arrow keys while the page keeps the file comment", async (t) => {
  const { page, env, get, button, key, state, review } = setup(t, [1, 1], -1, { 0: "image" });
  await page.ready;
  const range = env.doc.createElement("input");
  range.type = "range";
  get("slot").append(range);
  env.doc.activeElement = range;
  get("slot").fire("click", { target: range, detail: 1 });
  assert.equal(get("comparison").focused, 0);
  for (const name of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]) {
    assert.equal(key(name, { target: range }), false);
  }
  assert.deepEqual(state(), ["0", "1 / 2"]);
  button("File comment").click();
  get("draft").value = "Check transparency";
  get("draft").fire("input");
  assert.equal(key("ArrowRight", { target: range }), false);
  get("save").click();
  assert.deepEqual([review.list()[0].ordinal, review.list()[0].file], [0, true]);
  key("ArrowRight", { target: get("comparison") });
  await page.ready;
  assert.deepEqual([state(), get("comparison").byClass("gr-viewer").length], [["1", "2 / 2"], 1]);
});

test("a GIF button can hand focus to its seek slider before becoming unavailable", async (t) => {
  const { page, env, get, key, state } = setup(t, [1, 1], -1, { 0: "image" });
  await page.ready;
  const slot = get("slot");
  const range = env.doc.createElement("input");
  range.type = "range";
  slot.append(range);
  env.doc.activeElement = range;
  slot.fire("click", { target: slot.byTag("button")[0], detail: 1 });
  assert.equal(get("comparison").focused, 0);
  assert.equal(key("ArrowRight", { target: range }), false);
  assert.deepEqual(state(), ["0", "1 / 2"]);
  get("next-file").click();
  await page.ready;
  assert.equal(get("comparison").focused, 1);
});

test("file buttons appear only for binary entries, stop at the ends and keep their keys and focus", async (t) => {
  const { page, env, get, button, key, state, root } = setup(t, [1, 0, 1, 1], -1, { 0: "image", 1: "binary", 2: "image" });
  await page.ready;
  const [prev, next, area] = [button("Previous file"), button("Next file"), get("comparison")];
  assert.deepEqual([get("filenav").hidden, prev.disabled, next.disabled, prev.getAttribute("aria-keyshortcuts"), next.getAttribute("aria-keyshortcuts")],
    [false, true, false, "ArrowLeft", "ArrowRight"]);
  assert.equal(root.byTag("button").filter((b) => b.getAttribute("aria-label") === "Next file").length, 1);
  next.click();
  next.click();
  await page.ready;
  assert.deepEqual([state()[0], prev.disabled, next.disabled], ["2", false, false]);
  key("ArrowLeft");
  await page.ready;
  assert.equal(state()[0], "1");
  // Keyboard activation keeps its focus unless the button goes away, so a text file hands it to the comparison.
  next.click();
  next.click();
  await page.ready;
  assert.deepEqual([state()[0], get("filenav").hidden, next.disabled], ["3", true, true]);
  env.doc.activeElement = prev;
  key("ArrowLeft");
  await page.ready;
  assert.deepEqual([state()[0], get("filenav").hidden], ["2", false]);
  env.doc.activeElement = next;
  next.fire("click", { detail: 0 });
  await page.ready;
  assert.deepEqual([state()[0], get("filenav").hidden, area.focused > 0], ["3", true, true]);
});

test("a focused file button at the end hands focus on before it is disabled", async (t) => {
  const { page, env, get, button } = setup(t, [1, 1], -1, { 0: "image", 1: "image" });
  await page.ready;
  const [next, area] = [button("Next file"), get("comparison")];
  env.doc.activeElement = next;
  next.fire("click", { detail: 0 });
  await page.ready;
  assert.deepEqual([next.disabled, area.focused, button("Previous file").disabled], [true, 1, false]);
});

test("hiding a focused text or image control first returns focus to the comparison", async (t) => {
  const { page, env, get, button, key, tools } = setup(t, [1, 1], -1, { 1: "image" });
  await page.ready;
  const area = get("comparison");
  env.doc.activeElement = button("Unified");
  key("ArrowRight");
  await page.ready;
  assert.deepEqual([area.focused, area.focusOptions], [1, { preventScroll: true }]);
  env.doc.activeElement = [...tools][0].byTag("button")[0];
  key("ArrowLeft");
  await page.ready;
  assert.equal(area.focused, 2);
});

test("File comment exists exactly for binary entries and blocks every route but the image tools while editing", async (t) => {
  const { page, env, get, button, key, state, tools, review } = setup(t, [1, 1, 0, 0], -1, { 1: "image", 2: "binary" });
  await page.ready;
  assert.equal(get("filenav").hidden, true, "text files keep their header");
  key("ArrowRight");
  await page.ready;
  const fileComment = button("File comment");
  assert.equal(get("filenav").hidden, false);
  fileComment.click();
  assert.deepEqual([review.draft.ordinal, review.draft.file], [1, true]);
  assert.equal(get("editor").getAttribute("aria-label"), "Add file comment");
  assert.deepEqual([get("draft").focused, get("save").disabled, get("comments").disabled, fileComment.disabled], [1, true, true, true]);
  for (const label of ["Previous change", "Next change", "Previous file", "Next file"]) assert.equal(button(label).disabled, true, label);
  assert.equal(get("picker").disabled, true);
  for (const name of ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp"]) key(name);
  assert.equal(state()[0], "1");

  // The image tools and the typed text are untouched by the editor.
  const [playback] = [...tools][0].byTag("button");
  get("draft").value = "keep";
  get("draft").fire("input");
  playback.click();
  assert.deepEqual([playback.disabled, review.draft.text, get("save").disabled], [false, "keep", false]);
  env.doc.fire("keydown", { key: "Escape", target: get("draft") });
  assert.deepEqual([get("editor"), review.count, fileComment.focused], [undefined, 0, 1]);

  fileComment.click();
  get("draft").value = "whole file";
  get("draft").fire("input");
  env.doc.fire("keydown", { key: "Enter", ctrlKey: true, target: get("draft") });
  assert.deepEqual([get("editor"), review.count, fileComment.focused, get("count").textContent], [undefined, 1, 2, "1"]);
  key("ArrowRight");
  await page.ready;
  assert.deepEqual([state()[0], get("filenav").hidden, button("File comment").disabled], ["2", false, false]);
  key("ArrowRight");
  await page.ready;
  assert.deepEqual([state()[0], get("filenav").hidden], ["3", true]);
});

test("a file comment can start while the preview loads and stays through a failed load", async (t) => {
  const { page, get, button, key, state, review } = setup(t, [1, 1, 0], 1, { 1: "image", 2: "binary" });
  await page.ready;
  key("ArrowRight");
  button("File comment").click();
  assert.equal(review.draft.file, true);
  assert.equal(await page.ready, null);
  assert.deepEqual([state(), get("filenav").hidden, button("Next change").disabled, review.draft.ordinal], [["1", "2 changes"], false, true, 1]);
  assert.match(get("comparison").textContent, /preview.*damaged/);
  get("draft").value = "damaged image";
  get("draft").fire("input");
  get("save").click();
  assert.deepEqual([review.list().map((c) => c.text), button("Next file").disabled, button("File comment").focused], [["damaged image"], false, 1]);
  key("ArrowRight");
  await page.ready;
  assert.equal(button("File comment").disabled, false, "a binary summary takes file comments too");
});

test("a report with nothing to comment on says so, and the File comment label is not a hideable caption", async (t) => {
  const none = setup(t, [0, 0]);
  await none.page.ready;
  none.get("comments").click();
  assert.equal(none.get("no-comments").textContent, "No files in this review support comments.");
  const { page, button, get } = setup(t, [0], -1, { 0: "binary" });
  await page.ready;
  const label = button("File comment");
  assert.deepEqual([label.byClass("ribbon-caption").length, label.byClass("ribbon-file-label")[0].textContent], [0, "File comment"]);
  const css = readFileSync(new URL("../../internal/report/page.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /\.ribbon-file-label[^{]*\{[^}]*display:\s*none/);
  assert.equal(get("filenav").hidden, false);
});

test("a binary-only report names its target, and disposal releases an open file draft", async (t) => {
  const { page, env, root, get, button, review } = setup(t, [0], -1, { 0: "binary" });
  await page.ready;
  get("comments").click();
  assert.equal(get("no-comments").textContent, "Use File comment to add a comment on a binary file.");
  get("close-comments").click();
  button("File comment").click();
  get("draft").value = "unsaved";
  get("draft").fire("input");
  assert.equal(env.win.fire("beforeunload").defaultPrevented, true);
  page.dispose();
  assert.deepEqual([root.children.length, env.doc.listenerCount(), env.win.fire("beforeunload").defaultPrevented, review.draft.text], [0, 0, false, "unsaved"]);
});

test("repeated Previous updates the target of an earlier file while it loads", async (t) => {
  const { page, key, state } = setup(t, [3, 1]);
  await page.ready;
  key("ArrowRight");
  await page.ready;
  key("ArrowUp");
  key("ArrowUp");
  const viewer = await page.ready;
  assert.equal(viewer.active, 1);
  assert.deepEqual(state(), ["0", "2 / 4"]);
});
