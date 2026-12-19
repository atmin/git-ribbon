import { test } from "node:test";
import assert from "node:assert/strict";
import { mountTimeline } from "../ribbon-history.js";
import { fakeDom } from "./fake-dom.js";

const entries = [
  { id: "x:2", day: "2026-02-01", label: "<img src=bad>", subject: "<script>alert(1)</script>" },
  { id: "x:1", day: "2026-02-01", label: "second", subject: "Same date" },
];

test("timeline keeps host order, treats labels as text and emits an opaque range", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  const selections = [];
  const handle = mountTimeline(container, { entries, range: null }, { onSelect: (range) => selections.push(range) });
  const marks = () => container.byClass("gr-timeline-mark");
  assert.deepEqual(marks().map((mark) => mark.textContent), entries.map((entry) => entry.label));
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

test("day labels select only the contiguous run in host order", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  const calls = [];
  const after = { id: "after", day: "2026-02-02", label: "after", subject: "" };
  const again = { ...entries[0], id: "again" };
  mountTimeline(container, { entries: [...entries, after, again], range: null }, { onSelect: (range) => calls.push(range) });
  const labels = container.byClass("gr-timeline-day");
  assert.deepEqual(labels.map((label) => label.textContent), [entries[0].day, after.day, again.day]);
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
  const zoom = (label) => container.byTag("button").find((node) => node.textContent === label).click();
  const buckets = () => container.byClass("gr-timeline-bucket");
  zoom("Days");
  assert.match(buckets()[0].textContent, /2024-02-29.*4/);
  assert.match(buckets()[0].getAttribute("aria-label"), /incomplete/i);
  assert.match(container.byClass("gr-timeline-break")[0].textContent, /60 days/);
  assert.equal(buckets().filter((node) => /2024-02-29/.test(node.textContent)).length, 2);
  const prepended = [entry("older", leap[0].day), entry("old", leap[0].day), ...model.entries];
  handle.update({ ...model, entries: prepended, hasEarlier: false });
  assert.match(buckets()[0].textContent, /4\/6/);
  assert.doesNotMatch(buckets()[0].getAttribute("aria-label"), /incomplete/i);
  zoom("Months");
  assert.match(buckets()[0].textContent, /2024-02.*4\/6/);
  assert.equal(container.byClass("gr-timeline-empty")[0].textContent, "2024-04");
  handle.update({ ...model, entries: prepended, hasEarlier: true });
  assert.match(buckets()[0].getAttribute("aria-label"), /incomplete/i);
  assert.deepEqual(calls, []);
  buckets()[0].click();
  assert.deepEqual(calls, [{ first: "older", last: "3" }]);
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
  const zoom = (label) => container.byTag("button").find((node) => node.textContent === label).click();
  zoom("Days");
  zoom("Commits");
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
