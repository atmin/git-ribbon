import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeDom } from "./fake-dom.js";
import { mount } from "../viewer.js";
import { mountCommitList, mountTimeline } from "../ribbon-history.js";
import { mountExample } from "../testdata/host/example.js";

function setup(t, omitted = []) {
  const env = fakeDom();
  const ui = Object.fromEntries(["timeline", "commits", "panel", "diff", "files", "all", "pin", "rangeLabel", "marks"].map(
    (name) => [name, omitted.includes(name) ? null : env.container(600)],
  ));
  if (ui.panel) {
    ui.panel.scrollTop = 0;
    if (ui.diff) ui.panel.append(ui.diff);
  }
  const example = mountExample(ui, { mount, mountCommitList, mountTimeline });
  t.after(() => {
    example.dispose();
    env.restore();
  });
  return { ui, env, example };
}

test("the combined range restores its file and offset after multiple inspections", (t) => {
  const { ui, env } = setup(t);
  const files = () => ui.files.byTag("button");
  const rows = () => ui.commits.byClass("gr-commit-row");
  const patch = () => ui.diff.byClass("gr-diff")[0]?.textContent ?? ui.diff.textContent;
  assert.equal(rows().length, 4);
  assert.match(patch(), /-Status: draft.*\+Status: published/s);
  files().find((node) => node.textContent === "rules.txt").click();
  env.resize(ui.diff, 900);
  ui.diff.byTag("button").find((node) => node.textContent === "Unified").click();
  ui.panel.scrollTop = 55;
  rows()[1].click();
  assert.match(patch(), /Status: draft.*Status: retained/s);
  rows()[2].click();
  assert.match(patch(), /previous version is unavailable/i);
  ui.all.click();
  assert.equal(ui.panel.scrollTop, 55);
  assert.ok(patch().includes("Target: published"));
  assert.equal(ui.diff.byClass("gr-diff").length, 1);
  assert.doesNotMatch(ui.diff.textContent, /unavailable/i);
  assert.equal(files().find((node) => node.textContent === "rules.txt").getAttribute("aria-current"), "true");
  assert.equal(rows().length, 4);
});

test("timeline selection changes the range and the host can pin a different baseline", (t) => {
  const { ui } = setup(t);
  const defs = ui.timeline.byClass("gr-timeline-mark");
  const patch = () => ui.diff.byClass("gr-diff")[0].textContent;
  defs.find((node) => node.getAttribute("aria-label").startsWith("Published,")).click();
  assert.equal(ui.commits.byClass("gr-commit-row").length, 1);
  assert.match(patch(), /-Status: retained.*\+Status: published/s);
  ui.pin.click();
  assert.match(patch(), /-Status: draft.*\+Status: published/s);
  assert.equal(ui.pin.getAttribute("aria-pressed"), "true");
  ui.commits.byClass("gr-commit-row")[0].click();
  assert.match(patch(), /-Status: retained.*\+Status: published/s);
  ui.all.click();
  assert.match(patch(), /-Status: draft.*\+Status: published/s);
});

test("the host updates and clears optional highlights without changing the displayed comparison", (t) => {
  const { ui } = setup(t);
  const [dot] = ui.timeline.byClass("gr-timeline-mark").filter((node) => node.getAttribute("data-touched") !== null);
  const retained = ui.timeline.byClass("gr-timeline-mark").find((node) => node.getAttribute("aria-label").startsWith("Retained,"));
  assert.match(dot?.getAttribute("aria-label") ?? "", /Approved.*guide\.txt/);
  assert.equal(retained.getAttribute("data-touched"), "");
  assert.match(ui.commits.textContent, /Guide editors/);
  ui.files.byTag("button").find((node) => node.textContent === "rules.txt").click();
  assert.match(dot.getAttribute("aria-label"), /rules\.txt/);
  assert.equal(retained.getAttribute("data-touched"), null);
  const comparison = ui.diff.byClass("gr-diff")[0];
  ui.marks.click();
  assert.equal(ui.marks.getAttribute("aria-pressed"), "false");
  assert.equal(dot.getAttribute("data-touched"), null);
  assert.equal(ui.diff.byClass("gr-diff")[0], comparison);
  ui.marks.click();
  assert.equal(dot.getAttribute("data-touched"), "");
  ui.files.byTag("button").find((node) => node.textContent === "guide.txt").click();
  assert.equal(retained.getAttribute("data-touched"), "");
});

for (const [component, absent] of [
  ["timeline", ["commits", "diff"]],
  ["list", ["timeline", "diff"]],
  ["viewer", ["timeline", "commits"]],
]) {
  test("the example can mount only the " + component, (t) => {
    const { ui, env, example } = setup(t, absent);
    if (ui.timeline) assert.ok(ui.timeline.byClass("gr-timeline").length);
    if (ui.commits) assert.ok(ui.commits.byClass("gr-commit-list").length);
    if (ui.diff) assert.ok(ui.diff.byClass("gr-viewer").length);
    example.dispose();
    example.dispose();
    for (const node of Object.values(ui).filter(Boolean)) assert.equal(node.listenerCount(), 0);
    assert.equal(env.live().length, 0);
  });
}
