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
