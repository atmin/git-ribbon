import { test } from "node:test";
import assert from "node:assert/strict";
import { mountTimeline } from "../ribbon-history.js";
import { fakeDom } from "./fake-dom.js";

const entries = [
  { id: "x:2", day: "2026-02-01", label: "<img src=bad>", subject: "<script>alert(1)</script>" },
  { id: "x:1", day: "2026-02-01", label: "second", subject: "Same date" },
];

function setZoom(container, level) {
  const menu = container.byTag("select")[0];
  menu.value = level;
  menu.fire("change");
}

test("the zoom controls change one scale at a time and work independently", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const a = env.container();
  const b = env.container();
  const calls = [];
  mountTimeline(a, { entries, range: null }, { onSelect: (range) => calls.push(range) });
  mountTimeline(b, { entries, range: null });
  const button = (label) => a.byTag("button").find((node) => node.getAttribute("aria-label") === label);
  const minus = button("Zoom out");
  const plus = button("Zoom in");
  const menu = a.byTag("select")[0];
  assert.equal(plus.disabled, true);
  assert.equal(minus.disabled, false);
  assert.equal(menu.getAttribute("aria-label"), "Timeline zoom");
  assert.deepEqual(menu.children.map((option) => option.textContent), ["Months", "Days", "Commits"]);
  minus.click();
  assert.equal(menu.value, "Days");
  env.doc.activeElement = minus;
  minus.click();
  assert.equal(menu.focused, 1);
  assert.equal(menu.value, "Months");
  assert.equal(minus.disabled, true);
  plus.fire("click", { detail: 0 });
  assert.equal(menu.value, "Days");
  setZoom(a, "Commits");
  assert.equal(plus.disabled, true);
  assert.equal(b.byTag("select")[0].value, "Commits");
  assert.deepEqual(calls, []);
});

test("timeline keeps host order, treats labels as text and emits an opaque range", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  const selections = [];
  const handle = mountTimeline(container, { entries, range: null }, { onSelect: (range) => selections.push(range) });
  const marks = () => container.byClass("gr-timeline-mark");
  assert.deepEqual(marks().map((mark) => mark.textContent), ["", ""]);
  for (const [index, mark] of marks().entries()) {
    for (const value of Object.values(entries[index])) assert.ok(mark.getAttribute("aria-label").includes(value));
  }
  assert.equal(container.byTag("img").length, 0);
  assert.equal(container.byClass("gr-timeline-day").length, 1);
  assert.equal(marks()[0].getAttribute("aria-pressed"), "false");
  marks()[0].click();
  assert.deepEqual(selections, [{ first: "x:2", last: "x:2" }]);
  assert.equal(marks()[0].getAttribute("aria-pressed"), "false");

  handle.update({ entries: entries.slice(0, 1), range: selections[0] });
  assert.equal(marks().length, 1);
  assert.equal(marks()[0].getAttribute("aria-pressed"), "true");
  assert.equal(selections.length, 1);
});

test("the selected run connects endpoints and shows inspection separately", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  const items = Array.from({ length: 5 }, (_, i) => ({
    id: String(i), label: String(i), subject: "", day: i < 3 ? "2026-02-01" : "2026-02-02",
  }));
  mountTimeline(container, { entries: items, range: { first: "1", last: "3" }, focus: "2" });
  const marks = container.byClass("gr-timeline-mark");
  assert.deepEqual(marks.map((mark) => mark.getAttribute("data-range")), [null, "start", "inside", "end", null]);
  assert.deepEqual(marks.map((mark) => mark.getAttribute("aria-current")), [null, null, "true", null, null]);
  assert.equal(container.byTag("select")[0].value, "Commits");
  setZoom(container, "Days");
  assert.equal(container.byTag("select")[0].value, "Days");
  const [first, last] = container.byClass("gr-timeline-bucket");
  assert.equal(first.getAttribute("aria-pressed"), "mixed");
  assert.equal(first.byClass("gr-timeline-count")[0].textContent, "3");
  assert.equal(last.getAttribute("aria-pressed"), "mixed");
  assert.equal(last.byClass("gr-timeline-count")[0].textContent, "2");
  assert.equal(container.byClass("gr-timeline-selected-dates")[0].textContent, "1–2 Feb 2026");
});

test("paging shows the month of the visible marks between its arrows", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  const items = Array.from({ length: 3 }, (_, i) => ({
    id: String(i), label: String(i), subject: "", day: `2026-0${i + 1}-01`,
  }));
  const handle = mountTimeline(container, { entries: items, range: null });
  const viewport = container.byClass("gr-timeline-scroll")[0];
  const pager = container.byClass("gr-timeline-pager")[0];
  const marks = container.byClass("gr-timeline-mark");
  viewport.clientWidth = 100;
  viewport.scrollWidth = 300;
  viewport.scrollLeft = 0;
  env.doc.rectOf = (node) => {
    const index = marks.indexOf(node);
    const left = index * 100 - viewport.scrollLeft;
    return index < 0 ? { left: 0, right: 100 } : { left, right: left + 100 };
  };
  viewport.fire("scroll");
  const [previous, trackViewport, next] = pager.children;
  const [period] = container.byClass("gr-timeline-period");
  assert.equal(trackViewport, viewport);
  assert.equal(period.textContent, "Jan 2026");
  assert.equal(previous.disabled, true);
  assert.equal(next.disabled, false);
  next.click();
  assert.equal(viewport.scrollLeft, 80);
  assert.equal(period.textContent, "Feb 2026");
  handle.dispose();
});

test("zoom anchors inspection and locating centers a range that fits", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  const items = Array.from({ length: 10 }, (_, i) => ({
    id: String(i), label: String(i), subject: "", day: "2026-02-" + String(i + 1).padStart(2, "0"),
  }));
  mountTimeline(container, { entries: items, range: { first: "3", last: "5" }, focus: "4" });
  const viewport = container.byClass("gr-timeline-scroll")[0];
  viewport.scrollLeft = 0;
  env.doc.rectOf = (node) => {
    const marks = [...container.byClass("gr-timeline-mark"), ...container.byClass("gr-timeline-bucket")];
    const i = marks.indexOf(node);
    const width = marks[0]?.hasClass("gr-timeline-mark") ? 100 : 200;
    const left = i * width - viewport.scrollLeft;
    return i < 0 ? { left: 0, right: 650 } : { left, right: left + width };
  };
  container.byClass("gr-timeline-locate")[0].click();
  assert.equal(viewport.scrollLeft, 125);
  setZoom(container, "Days");
  assert.equal(viewport.scrollLeft, 575);
});

test("zoom cancels a preview and anchors a partly visible or offscreen selection", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const items = Array.from({ length: 10 }, (_, i) => ({
    id: String(i), day: "2026-02-0" + (Math.floor(i / 2) + 1), label: String(i),
  }));
  for (const [range, expectedScroll] of [
    [{ first: "1", last: "4" }, 75],
    [{ first: "8", last: "9" }, 100],
  ]) {
    const container = env.container();
    const calls = [];
    mountTimeline(container, { entries: items, range }, { onSelect: (selection) => calls.push(selection) });
    const viewport = container.byClass("gr-timeline-scroll")[0];
    const dots = container.byClass("gr-timeline-mark");
    viewport.scrollLeft = 100;
    env.doc.rectOf = (node) => {
      const bucket = container.byClass("gr-timeline-bucket").indexOf(node);
      const dot = dots.indexOf(node);
      const width = bucket < 0 ? 50 : 100;
      const left = Math.max(dot, bucket) * width - viewport.scrollLeft;
      return dot < 0 && bucket < 0 ? { left: 0, right: 80 } : { left, right: left + width };
    };
    viewport.fire("pointerdown", { pointerId: 7, pointerType: "touch", target: dots[3], clientX: 55 });
    viewport.fire("pointermove", { pointerId: 7, pointerType: "touch", target: dots[2], clientX: 30 });
    setZoom(container, "Days");
    viewport.fire("pointerup", { pointerId: 7, pointerType: "touch", clientX: 30 });
    assert.equal(viewport.scrollLeft, expectedScroll);
    assert.deepEqual(calls, []);
    assert.equal(env.frames.size, 0);
  }
});

test("timeline instances update and dispose independently", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const first = env.container();
  const second = env.container();
  const a = mountTimeline(first, { entries, range: null });
  const calls = [];
  const b = mountTimeline(second, { entries, range: null }, { onSelect: (range) => calls.push(range) });
  const oldMark = first.byClass("gr-timeline-mark")[0];
  const viewport = second.byClass("gr-timeline-scroll")[0];
  viewport.scrollLeft = 17;
  b.update({ entries, range: { first: "x:1", last: "x:1" }, focus: "x:1" });
  assert.equal(viewport.scrollLeft, 17);
  assert.equal(second.byClass("gr-timeline-mark")[1].getAttribute("aria-current"), "true");
  a.dispose();
  a.dispose();
  a.update({ entries, range: null });
  assert.equal(first.children.length, 0);
  assert.equal(oldMark.listenerCount(), 0);
  second.byClass("gr-timeline-mark")[1].click();
  assert.deepEqual(calls, [{ first: "x:1", last: "x:1" }]);
  b.dispose();
});

test("disposal returns an optional host caption to its original container", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  const home = env.container();
  const caption = env.container();
  Object.defineProperty(caption, "parentElement", { get: () => caption.parent });
  home.append(caption);
  const timeline = mountTimeline(container, { entries, range: null }, { caption });
  assert.ok(container.contains(caption));
  assert.equal(home.contains(caption), false);
  timeline.dispose();
  assert.ok(home.contains(caption));
});

test("day labels select only the contiguous run in host order", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  const calls = [];
  const after = { id: "after", day: "2026-02-02", label: "after", subject: "" };
  const again = { ...entries[0], id: "again" };
  mountTimeline(container, { entries: [...entries, after, again], range: null }, { onSelect: (range) => calls.push(range) });
  const labels = container.byClass("gr-timeline-day");
  assert.deepEqual(labels.map((label) => label.getAttribute("aria-label")), ["Select 2 on 2026-02-01", "Select 1 on 2026-02-02", "Select 1 on 2026-02-01"]);
  labels[0].click();
  labels[2].click();
  assert.deepEqual(calls, [{ first: "x:2", last: "x:1" }, { first: "again", last: "again" }]);
});

test("dragging backward previews one range, and Shift extends its anchor", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  const dates = ["2026-02-26", "2026-02-27", "2026-02-28", "2026-03-01"];
  const items = dates.map((day, i) => ({ id: String(i), day, subject: "", label: String(i) }));
  const calls = [];
  let model = { entries: items, range: null };
  const handle = mountTimeline(container, model, { onSelect(range) {
    calls.push(range);
    model = { ...model, range };
    handle.update(model);
  } });
  const marks = () => container.byClass("gr-timeline-mark");
  const viewport = container.byClass("gr-timeline-scroll")[0];
  env.doc.rectOf = (node) => {
    const index = marks().indexOf(node);
    return index < 0 ? { left: 0, right: 400 } : { left: index * 100, right: (index + 1) * 100 };
  };
  const pointer = (kind, x, target) => viewport.fire(kind, { pointerId: 5, clientX: x, target });
  pointer("pointerdown", 350, marks()[3]);
  pointer("pointermove", 150, marks()[1]);
  assert.deepEqual(calls, []);
  assert.equal(marks()[2].getAttribute("aria-pressed"), "true");
  pointer("pointercancel", 150, marks()[1]);
  assert.equal(marks()[2].getAttribute("aria-pressed"), "false");
  assert.equal(env.frames.size, 0);
  pointer("pointerdown", 350, marks()[3]);
  pointer("pointermove", 150, marks()[1]);
  pointer("pointerup", 150, marks()[1]);
  assert.deepEqual(calls, [{ first: "1", last: "3" }]);
  marks()[1].fire("click", { shiftKey: true });
  assert.equal(calls.length, 2);
  marks()[1].fire("keydown", { key: "ArrowLeft", shiftKey: true });
  assert.deepEqual(calls.at(-1), { first: "0", last: "3" });
  marks()[0].fire("keydown", { key: "ArrowRight" });
  assert.deepEqual(calls.at(-1), { first: "1", last: "1" });
});

test("zoom retains selected IDs through leap day, gaps and earlier entries", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  const entry = (id, day) => ({ id, day, label: id, subject: "" });
  const leap = Array.from({ length: 4 }, (_, i) => entry(String(i), "2024-02-29"));
  const later = [entry("march", "2024-03-01"), entry("may", "2024-05-01"), entry("then", "2024-02-29")];
  const model = { entries: [...leap, ...later], range: { first: "0", last: "3" }, hasEarlier: true };
  const calls = [];
  const handle = mountTimeline(container, model, { onSelect: (range) => calls.push(range) });
  const buckets = () => container.byClass("gr-timeline-bucket");
  setZoom(container, "Days");
  assert.equal(buckets()[0].byClass("gr-timeline-count")[0].textContent, "4");
  assert.match(buckets()[0].getAttribute("aria-label"), /incomplete/i);
  assert.equal(container.byClass("gr-timeline-break")[0].getAttribute("title"), "60 days");
  assert.equal(buckets().filter((node) => /2024-02-29/.test(node.getAttribute("aria-label"))).length, 2);
  const prepended = [entry("older", leap[0].day), entry("old", leap[0].day), ...model.entries];
  handle.update({ ...model, entries: prepended, hasEarlier: false });
  assert.equal(buckets()[0].style["--timeline-fraction"], "0.6666666666666666turn");
  assert.doesNotMatch(buckets()[0].getAttribute("aria-label"), /incomplete/i);
  setZoom(container, "Months");
  assert.match(buckets()[0].textContent, /Feb.*6/);
  assert.equal(container.byClass("gr-timeline-empty")[0].getAttribute("title"), "2024-04");
  handle.update({ ...model, entries: prepended, hasEarlier: true });
  assert.match(buckets()[0].getAttribute("aria-label"), /incomplete/i);
  assert.deepEqual(calls, []);
  buckets()[0].click();
  assert.deepEqual(calls, [{ first: "older", last: "3" }]);
});

test("circles keep their totals while the arc tracks selection and preview", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  const items = Array.from({ length: 13 }, (_, i) => ({
    id: String(i), day: i < 12 ? "2026-02-01" : "2026-03-01", label: String(i),
  }));
  const model = { entries: items, range: null, hasEarlier: true };
  const handle = mountTimeline(container, model);
  setZoom(container, "Days");
  const [first, last] = container.byClass("gr-timeline-bucket");
  const total = first.byClass("gr-timeline-count")[0];
  const viewport = container.byClass("gr-timeline-scroll")[0];
  for (const n of [0, 1, 4, 11, 12]) {
    const range = n ? { first: "0", last: String(n - 1) } : null;
    handle.update({ ...model, range, focus: n ? "0" : undefined });
    assert.equal(first.byClass("gr-timeline-count")[0], total);
    assert.equal(total.textContent, "12");
    assert.equal(first.style["--timeline-fraction"], n / 12 + "turn");
    assert.equal(first.getAttribute("aria-pressed"), n === 12 ? "true" : n ? "mixed" : "false");
    assert.equal(first.getAttribute("aria-current"), n ? "true" : null);
    assert.equal(first.getAttribute("data-range"), n ? "single" : null);
    assert.match(first.getAttribute("title"), new RegExp("12 commits, " + n + " selected"));
    assert.match(first.getAttribute("aria-label"), /history may be incomplete/i);
  }
  assert.equal(last.byClass("gr-timeline-count")[0].textContent, "1");
  first.fire("focus");
  const readout = container.byClass("gr-timeline-focus-count")[0];
  assert.equal(readout.hidden, false);
  assert.equal(readout.textContent, "12 of 12 selected");
  first.fire("blur");
  assert.equal(readout.hidden, true);
  env.doc.rectOf = (node) => node === first ? { left: 0, right: 100 } : node === last
    ? { left: 100, right: 200 } : { left: 0, right: 200 };
  viewport.fire("pointerdown", { pointerId: 7, target: last, clientX: 150 });
  viewport.fire("pointermove", { pointerId: 7, target: first, clientX: 50 });
  assert.equal(last.style["--timeline-fraction"], "1turn");
  viewport.fire("pointercancel", { pointerId: 7 });
  assert.equal(last.style["--timeline-fraction"], "0turn");
  setZoom(container, "Months");
  assert.equal(container.byClass("gr-timeline-bucket")[0].byClass("gr-timeline-count")[0].textContent, "12");
});

test("large groups abbreviate only the visual total", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  const items = Array.from({ length: 1040 }, (_, i) => ({ id: String(i), day: "2026-02-01" }));
  mountTimeline(container, { entries: items, range: null });
  setZoom(container, "Months");
  const [bucket] = container.byClass("gr-timeline-bucket");
  assert.match(bucket.textContent, /1k/i);
  assert.match(bucket.getAttribute("aria-label"), /1040 commits/);
});

test("host highlights are passive, bounded by the selection and aggregate within a bucket", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const items = Array.from({ length: 12 }, (_, i) => ({
    id: "host/" + i, day: "2026-02-01", label: String(i),
  }));
  const left = env.container();
  const right = env.container();
  const calls = [];
  const model = { entries: items, range: { first: "host/0", last: "host/3" }, focus: "host/2", hasEarlier: true };
  const timeline = mountTimeline(left, model, { onSelect: (range) => calls.push(range) });
  mountTimeline(right, model);
  const dots = left.byClass("gr-timeline-mark");
  const label = "<img src=outside>";
  const highlights = { ids: ["host/0", "host/0", "host/3", "host/7", "absent"], label };
  const viewport = left.byClass("gr-timeline-scroll")[0];
  viewport.scrollLeft = 13;
  timeline.update({ ...model, highlights });
  assert.equal(left.byClass("gr-timeline-mark")[0], dots[0]);
  assert.equal(viewport.scrollLeft, 13);
  assert.deepEqual(dots.flatMap((dot, i) => dot.getAttribute("data-touched") !== null ? [i] : []), [0, 3]);
  assert.match(dots[3].getAttribute("aria-label"), /<img src=outside>/);
  assert.equal(right.byClass("gr-timeline-mark")[0].getAttribute("data-touched") !== null, false);
  setZoom(left, "Days");
  const [bucket] = left.byClass("gr-timeline-bucket");
  assert.equal(bucket.getAttribute("data-touched") !== null, true);
  assert.equal(bucket.byClass("gr-timeline-count")[0].textContent, "12");
  assert.equal(bucket.style["--timeline-fraction"], 4 / 12 + "turn");
  assert.equal(bucket.getAttribute("aria-current"), "true");
  assert.match(bucket.getAttribute("title"), /12 commits, 4 selected.*incomplete.*2 .*<img src=outside>/i);
  bucket.fire("focus");
  assert.equal(left.byClass("gr-timeline-focus-count")[0].textContent, "4 of 12 selected · 2 touched");
  assert.equal(bucket.byTag("img").length, 0);
  assert.deepEqual(calls, []);
  const older = { ...items[0], id: "older" };
  timeline.update({ ...model, entries: [older, ...items], highlights });
  const [expanded] = left.byClass("gr-timeline-bucket");
  assert.equal(expanded.byClass("gr-timeline-count")[0].textContent, "13");
  assert.match(expanded.getAttribute("aria-label"), /13 commits, 4 selected.*2 .*<img src=outside>/);
  timeline.update({ ...model, entries: [older, ...items] });
  timeline.update({ ...model, entries: [older, ...items] });
  assert.equal(expanded.getAttribute("data-touched") !== null, false);
  assert.doesNotMatch(expanded.getAttribute("title"), /<img src=outside>/);
});

test("drag preview hides highlights and cancellation restores the newest matching IDs", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  const calls = [];
  const model = { entries, range: { first: "x:2", last: "x:1" },
    highlights: { ids: ["x:2"], label: "sample" } };
  const timeline = mountTimeline(container, model, { onSelect: (range) => calls.push(range) });
  const [first, last] = container.byClass("gr-timeline-mark");
  const [viewport] = container.byClass("gr-timeline-scroll");
  env.doc.rectOf = (node) => node === first ? { left: 0, right: 100 } : node === last
    ? { left: 100, right: 200 } : { left: 0, right: 200 };
  const pointer = (kind, clientX, target) => viewport.fire(kind, { pointerId: 7, clientX, target });
  pointer("pointerdown", 50, first);
  pointer("pointermove", 58, first);
  assert.equal(first.getAttribute("data-touched"), null);
  pointer("pointermove", 150, last);
  assert.equal(first.getAttribute("data-touched") !== null, false);
  timeline.update({ ...model, highlights: { ids: ["x:1"], label: "new path" } });
  assert.equal(last.getAttribute("data-touched") !== null, false);
  pointer("pointercancel", 150, last);
  assert.equal(first.getAttribute("data-touched") !== null, false);
  assert.equal(last.getAttribute("data-touched") !== null, true);
  assert.match(last.getAttribute("aria-label"), /new path/);
  first.click();
  assert.equal(last.getAttribute("data-touched") !== null, false);
  assert.deepEqual(calls, [{ first: "x:2", last: "x:2" }]);
});

test("folded highlights are copied and a deferred prepend cannot restore marks for an emitted range", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  const calls = [];
  const model = { entries, range: { first: "x:2", last: "x:1" } };
  const timeline = mountTimeline(container, model, { onSelect: (range) => calls.push(range) });
  const highlights = { ids: ["x:2"], label: "original" };
  timeline.setVisible(false);
  timeline.update({ ...model, highlights });
  highlights.ids[0] = "x:1";
  highlights.label = "changed";
  timeline.setVisible(true);
  const [first, last] = container.byClass("gr-timeline-mark");
  assert.match(first.getAttribute("title"), /original/);
  assert.equal(last.getAttribute("data-touched"), null);

  const [viewport] = container.byClass("gr-timeline-scroll");
  env.doc.rectOf = (node) => node === first ? { left: 0, right: 100 } : node === last
    ? { left: 100, right: 200 } : { left: 0, right: 200 };
  viewport.fire("pointerdown", { pointerId: 7, clientX: 50, target: first });
  const earlier = { ...entries[0], id: "earlier" };
  timeline.update({ ...model, entries: [earlier, ...entries], highlights });
  viewport.fire("pointerup", { pointerId: 7, clientX: 50, target: first });
  assert.deepEqual(calls, [{ first: "x:2", last: "x:2" }]);
  assert.equal(container.byClass("gr-timeline-mark").length, 3);
  assert.ok(container.byClass("gr-timeline-mark").every((dot) => dot.getAttribute("data-touched") === null));
});

test("prepending into the host array keeps mark IDs and viewport identity", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  const items = [...entries];
  const calls = [];
  const timeline = mountTimeline(container, { entries: items, range: null }, { onSelect: (range) => calls.push(range) });
  const marks = () => container.byClass("gr-timeline-mark");
  const viewport = container.byClass("gr-timeline-scroll")[0];
  viewport.scrollLeft = 0;
  env.doc.rectOf = (node) => {
    const index = marks().indexOf(node);
    const left = index * 100 - viewport.scrollLeft;
    return index < 0 ? { left: 0, right: 100 } : { left, right: left + 100 };
  };
  items.unshift({ ...items[0], id: "prepended", label: "earlier" });
  timeline.update({ entries: items, range: null });
  assert.equal(viewport.scrollLeft, 100);
  marks()[1].click();
  assert.deepEqual(calls, [{ first: "x:2", last: "x:2" }]);
});

test("zooming out and in preserves the visible slot inside a group", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  mountTimeline(container, { entries, range: null });
  const viewport = container.byClass("gr-timeline-scroll")[0];
  viewport.scrollLeft = 115;
  env.doc.rectOf = (node) => {
    const marks = [...container.byClass("gr-timeline-mark"), ...container.byClass("gr-timeline-bucket")];
    const index = marks.indexOf(node);
    const left = index * 100 - viewport.scrollLeft;
    return index < 0 ? { left: 0, right: 100 } : { left, right: left + 100 };
  };
  setZoom(container, "Days");
  setZoom(container, "Commits");
  assert.equal(viewport.scrollLeft, 115);
});

test("Escape suppresses the cancelled click and a gap is never an endpoint", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  const calls = [];
  const items = [{ ...entries[0], day: "2026-02-01" }, { ...entries[1], day: "2026-03-01" }];
  mountTimeline(container, { entries: items, range: null }, { onSelect: (range) => calls.push(range) });
  const viewport = container.byClass("gr-timeline-scroll")[0];
  const [first, last] = container.byClass("gr-timeline-mark");
  env.doc.rectOf = (node) => node === first ? { left: 0, right: 100 } : node === last
    ? { left: 200, right: 300 } : { left: 0, right: 300 };
  const pointer = (kind, x, target) => viewport.fire(kind, { pointerId: 5, clientX: x, target });
  pointer("pointerdown", 50, first);
  viewport.fire("keydown", { key: "Escape" });
  pointer("pointerup", 50, first);
  first.fire("click", { detail: 1 });
  assert.deepEqual(calls, []);
  pointer("pointerdown", 50, first);
  pointer("pointermove", 150, viewport);
  pointer("pointerup", 150, viewport);
  assert.deepEqual(calls, [{ first: "x:2", last: "x:2" }]);
});

test("a touch in the panning strip can start beside a retargeted mark", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  const calls = [];
  mountTimeline(container, { entries, range: null }, { onSelect: (range) => calls.push(range) });
  const viewport = container.byClass("gr-timeline-scroll")[0];
  const mark = container.byClass("gr-timeline-mark")[0];
  const track = container.byClass("gr-timeline-track")[0];
  env.doc.rectOf = (node) => node === track ? { top: 5, bottom: 40 } : undefined;
  viewport.scrollLeft = 100;
  const pointer = (kind, x) => viewport.fire(kind, {
    clientX: x, clientY: 44, pointerId: 7, pointerType: "touch", target: mark,
  });
  pointer("pointerdown", 50);
  pointer("pointermove", 90);
  pointer("pointerup", 90);
  assert.equal(viewport.scrollLeft, 60);
  assert.deepEqual(calls, []);
});

test("earlier history responds to leftward scrolling, touch and keyboard on a fitting track", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  let requests = 0;
  const model = { entries, range: null, hasEarlier: true, canLoadEarlier: true };
  const timeline = mountTimeline(container, model, { onEarlier: () => requests++ });
  const viewport = container.byClass("gr-timeline-scroll")[0];
  const earlier = container.byClass("gr-timeline-pager")[0].children[0];
  Object.assign(viewport, { clientWidth: 100, scrollWidth: 500, scrollLeft: 220 });
  viewport.fire("scroll");
  assert.equal(requests, 0);
  viewport.scrollLeft = 25;
  viewport.fire("scroll");
  viewport.fire("scroll");
  assert.equal(requests, 1);
  Object.assign(viewport, { scrollWidth: 100, scrollLeft: 0 });
  timeline.update(model);
  assert.equal(earlier.disabled, false);
  assert.equal(requests, 1, "an update does not request the next page");
  earlier.click();
  container.byClass("gr-timeline-mark")[0].fire("keydown", { key: "ArrowLeft" });
  const drag = (kind, x) => viewport.fire(kind, { clientX: x, pointerId: 7, pointerType: "touch" });
  drag("pointerdown", 10);
  drag("pointermove", 40);
  drag("pointerup", 40);
  assert.equal(requests, 4);
  Object.assign(viewport, { scrollLeft: 0 });
  viewport.fire("wheel", { deltaX: -20 });
  timeline.update(model);
  viewport.fire("wheel", { deltaX: -20 });
  assert.equal(requests, 5, "inertia on a fitting bucket requests only one page");
  timeline.update({ ...model, canLoadEarlier: false });
  assert.equal(earlier.disabled, true, "an unavailable parent does not provide a page");
});

test("paging stays available at every scale without requests on reflow", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  let requests = 0;
  const calls = [];
  const model = { entries, range: { first: "x:1", last: "x:1" }, hasEarlier: true, canLoadEarlier: true };
  const handle = mountTimeline(container, model, { onEarlier: () => requests++, onSelect: (range) => calls.push(range) });
  const [viewport] = container.byClass("gr-timeline-scroll");
  const [pageLeft, , pageRight] = container.byClass("gr-timeline-pager")[0].children;
  for (const [i, level] of ["Commits", "Days", "Months"].entries()) {
    Object.assign(viewport, { clientWidth: 100, scrollWidth: 300, scrollLeft: 100 });
    setZoom(container, level);
    viewport.scrollLeft = 100;
    viewport.fire("scroll");
    assert.equal(pageRight.disabled, false);
    assert.equal(requests, i);
    Object.assign(viewport, { clientWidth: 300, scrollLeft: 0 });
    viewport.fire("scroll");
    assert.equal(pageRight.disabled, true);
    assert.equal(requests, i);
    pageLeft.click();
    assert.equal(requests, i + 1);
  }
  assert.deepEqual(calls, []);
});

test("a prepend waits for a drag to finish and retains the selected marks", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  const selections = [];
  const model = { entries, range: null, canLoadEarlier: true };
  const timeline = mountTimeline(container, model, { onSelect: (range) => {
    selections.push(range);
    timeline.update({ ...model, entries: [older, ...entries], range });
  } });
  const older = { ...entries[0], id: "older" };
  const marks = () => container.byClass("gr-timeline-mark");
  const viewport = container.byClass("gr-timeline-scroll")[0];
  const first = marks()[0];
  env.doc.rectOf = (node) => {
    const index = marks().indexOf(node);
    return index < 0 ? { left: 0, right: 200 } : { left: index * 100, right: (index + 1) * 100 };
  };
  const pointer = (kind, clientX, target) => viewport.fire(kind, { pointerId: 7, clientX, target });
  pointer("pointerdown", 50, first);
  timeline.update({ ...model, entries: [older, ...entries] });
  assert.equal(marks()[0], first);
  pointer("pointermove", 150, marks()[1]);
  pointer("pointerup", 150, marks()[1]);
  assert.deepEqual(selections, [{ first: "x:2", last: "x:1" }]);
  assert.equal(marks().length, 3);
  assert.deepEqual(marks().map(mark => mark.getAttribute("aria-pressed")), ["false", "true", "true"]);
});

test("host terms label the timeline and buckets without changing zoom values", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const versions = env.container();
  const git = env.container();
  const items = [...entries, { id: "third", day: "2026-03-01", label: "Third", subject: "March change" }];
  const model = {
    entries: items, range: { first: entries[0].id, last: "third" },
    highlights: { ids: [entries[0].id, "third"], label: "<document>" },
  };
  const host = mountTimeline(versions, model, {
    terms: { entry: "version", entries: "versions", item: "document", items: "documents" },
  });
  const defaults = mountTimeline(git, model);
  t.after(() => { host.dispose(); defaults.dispose(); });

  const select = versions.byTag("select")[0];
  assert.deepEqual(select.children.map((option) => option.textContent), ["Months", "Days", "Versions"]);
  assert.equal(select.value, "Commits");
  assert.match(versions.byClass("gr-timeline-scroll")[0].getAttribute("aria-label"), /^Version timeline/);
  assert.match(git.byClass("gr-timeline-scroll")[0].getAttribute("aria-label"), /^Commit timeline/);
  assert.equal(versions.byClass("gr-timeline-day")[0].getAttribute("aria-label"), "Select 2 versions on 2026-02-01");
  const mark = versions.byClass("gr-timeline-mark")[0];
  assert.match(mark.getAttribute("aria-label"), /<img src=bad>.*Touched <document>/);
  assert.equal(versions.byTag("img").length, 0);

  const zoomIn = versions.byClass("gr-timeline-levels")[0].byTag("button")[1];
  setZoom(versions, "Days");
  const [first, second] = versions.byClass("gr-timeline-bucket");
  assert.equal(first.getAttribute("aria-label"), "2026-02-01, 2 versions, 2 selected, 1 selected version touched <document>");
  assert.equal(second.getAttribute("aria-label"), "2026-03-01, 1 version, 1 selected, 1 selected version touched <document>");
  first.fire("focus");
  assert.equal(versions.byClass("gr-timeline-focus-count")[0].textContent, "2 of 2 versions selected · 1 touched");
  setZoom(versions, "Months");
  assert.match(versions.byClass("gr-timeline-bucket")[0].getAttribute("aria-label"), /2026-02, 2 versions/);
  zoomIn.click();
  env.doc.activeElement = zoomIn;
  zoomIn.click();
  assert.equal(select.focused, 1);
  assert.equal(select.value, "Commits");

  setZoom(git, "Days");
  assert.match(git.byClass("gr-timeline-bucket")[0].getAttribute("aria-label"), /2 commits, 2 selected, 1 selected commit touched/);
  assert.equal(git.byTag("select")[0].children.at(-1).textContent, "Commits");
  assert.equal(select.getAttribute("data-host-terms"), "");
  assert.equal(git.byTag("select")[0].getAttribute("data-host-terms"), null);
});

test("a veto preserves the Shift-click anchor and current highlights", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const root = env.container();
  const all = [...entries, { id: "end", day: "2026-02-02", label: "End", subject: "End" }];
  const events = [];
  const timeline = mountTimeline(root, {
    entries: all, range: { first: entries[0].id, last: entries[0].id },
    highlights: { ids: [entries[0].id], label: "guide" },
  }, {
    allowSelection: (range) => range.first !== "end",
    onSelect: range => events.push(range),
  });
  t.after(timeline.dispose);
  const marks = root.byClass("gr-timeline-mark");
  marks[2].click();
  assert.deepEqual(events, []);
  assert.equal(marks[0].getAttribute("data-touched"), "");
  marks[1].fire("click", { shiftKey: true });
  assert.deepEqual(events, [{ first: entries[0].id, last: entries[1].id }]);
});

test("a vetoed ArrowLeft does not reveal the neighbor or request an earlier page", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const c = env.container();
  let earlier = 0;
  const timeline = mountTimeline(c, { entries, range: null, canLoadEarlier: true }, {
    allowSelection: () => false, onEarlier: () => earlier++,
  });
  t.after(timeline.dispose);
  const viewport = c.byClass("gr-timeline-scroll")[0];
  Object.assign(viewport, { clientWidth: 250, scrollWidth: 400, scrollLeft: 0 });
  const marks = c.byClass("gr-timeline-mark");
  marks[1].fire("keydown", { key: "ArrowLeft" });
  assert.equal(earlier, 0);
  assert.equal(marks[0].focused, 0);
});
