import { test } from "node:test";
import assert from "node:assert/strict";
import { createReview } from "../../internal/report/comments.js";
import { mount } from "../viewer.js";
import { fakeDom } from "./fake-dom.js";

const point = (ordinal, side, line, order) => ({ ordinal, side, line, order });
const first = point(0, "new", 1, 0);

function add(review, text, at = first) {
  assert.ok(review.begin(at, at, () => "line\n"));
  review.write(text);
  return review.save();
}

test("deleted lines and context keep their original numbers and exact text after unloading", (t) => {
  const env = fakeDom();
  t.after(() => env.restore());
  const viewer = mount(env.container(), {
    oldName: "before", newName: "after", reason: "large file",
    excerpts: [
      { oldStart: 71, oldCount: 2, newStart: 71, newCount: 1, original: "gone\r\ncontext\r\n", edits: [[0, 1, ""]] },
      { oldStart: 80, oldCount: 1, newStart: 79, newCount: 1, original: "old", edits: [[0, 1, "last"]] },
    ],
  });
  const review = createReview();
  const start = point(4, "old", 71, 1);
  const end = point(4, "old", 72, 2);
  assert.equal(review.begin(start, point(4, "old", 80, 4), viewer.rangeText), false, "gap");
  assert.ok(review.begin({ ...start, node: viewer.lineAt("old", 71) }, end, viewer.rangeText));
  const text = "  First\n\n</script>  \n";
  review.write(text);
  const { id } = review.save();
  const context = point(4, "new", 71, 2);
  assert.ok(review.begin(context, context, viewer.rangeText));
  review.write("keep");
  review.save();
  const last = point(4, "new", 79, 5);
  assert.ok(review.begin(last, last, viewer.rangeText));
  review.write("end");
  viewer.dispose();
  review.save();
  const comments = review.list();
  assert.deepEqual(comments[0], { id, ordinal: 4, side: "old", first: 71, last: 72, order: 1, excerpt: "gone\r\ncontext\r\n", text });
  assert.equal(comments[1].excerpt, "context\r\n");
  assert.equal(comments[2].excerpt, "last");
});

test("one continuous range must belong to one file and one side", () => {
  const review = createReview();
  const old = point(1, "old", 7, 3);
  for (const [from, to] of [
    [old, { ...old, side: "new" }], [old, { ...old, ordinal: 2 }], [old, { ...old, line: 6 }],
    [old, { ...old, line: 7.5 }], [{ ...old, order: -1 }, old], [null, old], [old, null],
  ]) assert.equal(review.begin(from, to, () => "x"), false);
  for (const invalid of [{ side: "both" }, { ordinal: -1 }, { line: 0 }, { order: NaN }, { line: "1" }]) {
    const at = { ...old, ...invalid };
    assert.equal(review.begin(at, at, () => "x"), false);
  }
  assert.equal(review.begin(first, first, () => null), false);
  assert.equal(review.draft, null);
  assert.equal(review.dirty, false);
});

test("source order breaks ties by old side then creation, even after edits and deletions", () => {
  const review = createReview();
  const later = add(review, "later", point(1, "old", 1, 0));
  const newer = add(review, "new", point(0, "new", 20, 33));
  const a = add(review, "old", point(0, "old", 33, 33));
  const b = add(review, "second", point(0, "old", 33, 33));
  const before = add(review, "earlier", point(0, "old", 28, 28));
  assert.ok(review.edit(a.id));
  review.write("revised");
  assert.deepEqual(review.save(), { ...a, text: "revised" });
  assert.deepEqual(review.list().map((c) => c.id), [before.id, a.id, b.id, newer.id, later.id]);
  assert.ok(review.remove(before.id));
  assert.equal(review.edit(before.id), false);
  assert.equal(review.remove(before.id), false);
  assert.notEqual(add(review, "replacement").id, before.id);
  assert.equal(review.count, 5);
});

test("empty, cancelled and unsaved drafts protect only the work that could be lost", () => {
  const review = createReview();
  assert.equal(review.canCopy, false);
  assert.equal(review.snapshot(), null);
  assert.ok(review.begin(first, first, () => "x"));
  assert.equal(review.dirty, false);
  review.write("  ");
  assert.equal(review.save(), null);
  review.write("mine");
  assert.equal(review.dirty, true);
  assert.equal(review.begin(first, first, () => "y"), false);
  assert.equal(review.draft.text, "mine");
  review.cancel();
  assert.equal(review.dirty, false);
  assert.equal(review.count, 0);

  const saved = add(review, "original");
  assert.equal(review.dirty, true);
  assert.ok(review.acknowledge(review.snapshot()));
  assert.ok(review.edit(saved.id));
  assert.equal(review.canCopy, false);
  assert.equal(review.snapshot(), null);
  assert.equal(review.dirty, false);
  review.write("pending");
  assert.equal(review.dirty, true);
  assert.equal(review.edit(saved.id), false);
  assert.equal(review.remove(saved.id), false);
  review.cancel();
  assert.equal(review.dirty, false);
  assert.deepEqual(review.list(), [saved]);
  assert.equal(review.canCopy, true);
  assert.equal(createReview().count, 0, "reloading starts a fresh tab");
});

test("a copy acknowledges only the exact saved revision, never an unsaved edit", () => {
  const review = createReview();
  const a = add(review, "one");
  const pending = review.snapshot();
  assert.equal(review.dirty, true, "showing a manual copy cannot acknowledge it");
  assert.throws(() => { pending.comments[0].text = "overwrite"; }, TypeError);
  assert.ok(review.edit(a.id));
  review.write("two");
  assert.ok(review.acknowledge(pending));
  assert.equal(review.dirty, true);
  review.save();
  assert.equal(pending.comments[0].text, "one");
  assert.equal(review.acknowledge(pending), false);
  assert.equal(review.dirty, true);
  const current = review.snapshot();
  assert.ok(review.acknowledge(current));
  assert.equal(review.dirty, false);
  assert.equal(review.acknowledge(pending), false);
  assert.equal(review.dirty, false);
});

const note = (review, ordinal, text) => {
  assert.ok(review.beginFile(ordinal));
  review.write(text);
  return review.save();
};

test("a file comment has only a file target, shares the draft rules and sorts before its line comments", () => {
  const review = createReview();
  for (const bad of [-1, 1.5, "0", NaN, undefined, null]) assert.equal(review.beginFile(bad), false);
  assert.equal(review.draft, null);
  assert.ok(review.beginFile(2));
  assert.deepEqual(review.draft, { id: null, ordinal: 2, file: true, text: "" });
  assert.equal(review.dirty, false);
  assert.equal(review.beginFile(2), false);
  assert.equal(review.begin(first, first, () => "x"), false);
  assert.equal(review.switchSide(point(2, "new", 1, 0), point(2, "new", 1, 0), () => "x"), false);
  review.write("  ");
  assert.equal(review.save(), null);
  review.write("mine");
  assert.equal(review.dirty, true);
  review.cancel();
  assert.deepEqual([review.count, review.dirty], [0, false]);

  const a = note(review, 2, "one");
  assert.deepEqual(a, { id: a.id, ordinal: 2, file: true, text: "one" });
  assert.throws(() => { a.text = "changed"; }, TypeError);
  const line = add(review, "line", point(2, "old", 1, 0));
  const b = note(review, 2, "one");
  const earlier = add(review, "earlier", point(1, "new", 9, 9));
  const later = note(review, 3, "later");
  assert.deepEqual(review.list().map((c) => c.id), [earlier.id, a.id, b.id, line.id, later.id]);
  // Editing and unloading change neither the order nor the target. A deleted ID is never reused.
  assert.ok(review.edit(a.id));
  assert.equal(review.switchSide(point(2, "new", 1, 0), point(2, "new", 1, 0), () => "x"), false);
  review.write("revised");
  assert.deepEqual(review.save(), { ...a, text: "revised" });
  assert.ok(review.remove(b.id));
  assert.notEqual(note(review, 2, "again").id, b.id);
  assert.deepEqual(review.list().map((c) => c.text), ["earlier", "revised", "again", "line", "later"]);
});

test("a copy of file comments is acknowledged only while its saved revision is current", () => {
  const review = createReview();
  const a = note(review, 0, "file");
  const stale = review.snapshot();
  assert.ok(review.edit(a.id));
  review.write("edited");
  assert.equal(review.snapshot(), null);
  review.save();
  assert.equal(review.acknowledge(stale), false);
  assert.equal(review.dirty, true);
  assert.ok(review.acknowledge(review.snapshot()));
  assert.equal(review.dirty, false);
});

test("deletion invalidates a pending copy and removing the last comment clears the warning", () => {
  const review = createReview();
  const a = add(review, "first");
  const b = add(review, "second");
  const pending = review.snapshot();
  review.acknowledge(pending);
  review.remove(a.id);
  assert.equal(review.acknowledge(pending), false);
  assert.equal(review.dirty, true);
  const one = review.snapshot();
  review.remove(b.id);
  assert.equal(review.acknowledge(one), false);
  assert.equal(review.dirty, false);
  assert.equal(review.canCopy, false);
  assert.equal(review.snapshot(), null);
  add(review, "again");
  assert.equal(review.acknowledge(one), false);
  assert.equal(review.dirty, true);
});
