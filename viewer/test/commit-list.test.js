import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeDom } from "./fake-dom.js";
import { mountCommitList } from "../ribbon-history.js";

const entries = Array.from({ length: 64 }, (_, i) => ({
  id: "version/" + i, label: "v" + i, day: "2025-02-01",
  committer: i === 2 ? "<b> Commiter" : undefined,
  subject: i === 2 ? "<img src=outside>" : "Change " + i,
  ...(i === 3 ? { additions: 0, removals: 5 } : {}),
}));
const range = { first: entries[2].id, last: entries[61].id };

test("the list renders the selected slice with only known counts", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  const calls = [];
  const visible = [];
  const list = mountCommitList(container, { entries, range }, {
    onInspect: (id) => calls.push(id), onVisible: (ids) => visible.push(ids),
  });
  const root = container.byClass("gr-commit-list")[0];
  const rows = () => container.byTag("button");
  const row = rows()[0];
  assert.equal(rows().length, 60);
  assert.match(row.textContent, /v2.*2025-02-01.*<b> Commiter.*<img src=outside>/);
  assert.equal(row.byTag("img").length, 0);
  assert.equal(row.byClass("gr-commit-totals").length, 0);
  assert.match(rows()[1].textContent, /\+0.*−5/);
  root.scrollTop = 34;
  env.doc.rectOf = (node) => {
    if (node === root) return { top: 0, bottom: 80 };
    const top = rows().indexOf(node) * 40 - root.scrollTop;
    return { top, bottom: top + 40 };
  };
  env.flush();
  assert.deepEqual(visible, [[entries[2].id, entries[3].id, entries[4].id]]);
  root.scrollTop = 80;
  root.fire("scroll");
  env.flush();
  assert.deepEqual(visible.at(-1), [entries[4].id, entries[5].id]);

  row.click();
  row.fire("keydown", { key: "ArrowDown" });
  assert.deepEqual(calls, [entries[2].id, entries[3].id]);
  assert.equal(rows()[1].focused, 1);
  env.doc.activeElement = rows()[1];
  root.scrollTop = 37;
  const changed = entries.map((entry, i) => i === 3 ? { ...entry, additions: 4 } : entry);
  list.update({ entries: changed, range, focus: entries[3].id });
  assert.equal(rows()[1], env.doc.activeElement);
  assert.equal(root.scrollTop, 37);
  assert.equal(rows()[1].getAttribute("aria-current"), "true");
  assert.match(rows()[1].textContent, /\+4.*−5/);
  assert.equal(calls.length, 2);
});

test("disposing a list cancels notifications and leaves a second list attached", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const left = env.container();
  const right = env.container();
  const a = mountCommitList(left, { entries, range }, { onVisible: () => assert.fail("disposed list notified") });
  const b = mountCommitList(right, { entries, range: null });
  const old = left.byTag("button")[0];
  a.dispose();
  a.dispose();
  a.update({ entries, range });
  env.flush();
  assert.equal(left.children.length, 0);
  assert.equal(old.listenerCount(), 0);
  assert.equal(env.frames.size, 0);
  assert.equal(env.live().length, 1);
  b.update({ entries, range });
  assert.equal(right.byTag("button").length, 60);
  b.dispose();
  assert.equal(env.live().length, 0);
});

test("the list holds its visible row across range changes and reveals inspection when shown", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  const model = { entries, range };
  const list = mountCommitList(container, model);
  const root = container.byClass("gr-commit-list")[0];
  const rows = () => container.byTag("button");
  let height = 80;
  env.doc.rectOf = (node) => {
    if (node === root) return { top: 0, bottom: height };
    const top = rows().indexOf(node) * 40 - root.scrollTop;
    return { top, bottom: top + 40 };
  };
  root.scrollTop = 90;
  env.doc.activeElement = rows()[2];
  const wider = { entries, range: { ...range, first: entries[0].id } };
  list.update(wider);
  assert.equal(rows()[4].focused, 1);
  assert.equal(root.scrollTop, 170);

  height = 0;
  list.update({ ...wider, focus: entries[20].id });
  env.flush();
  assert.equal(root.scrollTop, 170);
  height = 80;
  env.resize(root, 280);
  env.flush();
  assert.equal(root.scrollTop, 760);
  assert.equal(rows()[20].getAttribute("aria-current"), "true");
  list.dispose();
});

test("host terms label one list while Git labels and keyboard inspection stay intact", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const versions = env.container();
  const git = env.container();
  const inspected = [];
  const host = mountCommitList(versions, { entries, range }, {
    terms: { entry: "version", entries: "versions", item: "document", items: "documents" },
    onInspect: (id) => inspected.push(id),
  });
  const defaults = mountCommitList(git, { entries, range });
  t.after(() => { host.dispose(); defaults.dispose(); });
  assert.equal(versions.byTag("ul")[0].getAttribute("aria-label"), "Selected versions");
  assert.equal(git.byTag("ul")[0].getAttribute("aria-label"), "Selected commits");

  const [first, second] = versions.byTag("button");
  assert.match(first.textContent, /<img src=outside>/);
  assert.equal(first.byTag("img").length, 0);
  first.fire("keydown", { key: "ArrowDown" });
  assert.deepEqual(inspected, [entries[3].id]);
  assert.equal(second.focused, 1);
  assert.equal(git.byTag("button")[1].focused, 0);
});

test("details follow the inspected row and remain mounted during a count refresh", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container();
  const details = env.doc.createElement("section");
  const action = env.doc.createElement("button");
  details.append(action);
  const list = mountCommitList(container, { entries, range }, { details });
  t.after(list.dispose);
  const focus = entries[3].id;
  list.update({ entries, range, focus });
  const selected = container.byClass("gr-commit-row")[1];
  assert.equal(details.parent, selected.parent);
  env.doc.activeElement = action;
  let removed = 0;
  const remove = details.remove.bind(details);
  details.remove = () => { removed++; remove(); };
  list.update({ entries: entries.map(entry => ({ ...entry, additions: 4 })), range, focus });
  assert.equal(removed, 0);
  assert.equal(details.parent, selected.parent);
  list.update({ entries, range, focus: null });
  assert.ok(details.parent === container.byClass("gr-commit-list")[0]);
});

test("a narrow sidebar shows the inspected row with the start of its details", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const container = env.container(180);
  const details = env.doc.createElement("section");
  const list = mountCommitList(container, { entries, range }, { details });
  t.after(list.dispose);
  const root = container.byClass("gr-commit-list")[0];
  const rows = container.byClass("gr-commit-row");
  root.scrollTop = 0;
  env.doc.rectOf = node => {
    if (node === root) return { top: 0, bottom: 120 };
    const index = rows.findIndex(row => row === node || row.parent === node);
    const top = index * 40 - root.scrollTop;
    return { top, bottom: top + (node.contains?.(details) ? 250 : 40) };
  };
  list.update({ entries, range, focus: entries[32].id });
  assert.equal(root.scrollTop, 1200);
});
