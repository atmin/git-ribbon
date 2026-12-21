import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createGitHistoryData } from "../../internal/report/history-load.js";
import { mountHistoryInspector } from "../ribbon-inspector.js";
import { fakeDom } from "./fake-dom.js";

const packed = JSON.parse(readFileSync(new URL("./packed.json", import.meta.url), "utf8"));

function parts(container) {
  const values = {};
  function visit(node) {
    const key = node.getAttribute?.("data-part");
    if (key) values[key] = node;
    for (const child of node.children ?? []) visit(child);
  }
  visit(container);
  return values;
}

test("constructed inspectors own their controls, layout and focus", async (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const doc = env.doc;
  const page = env.container(1300);
  const toolbar = doc.createElement("button");
  const a = env.container(1100);
  const b = env.container(390);
  page.append(toolbar, a, b);
  const request = async (route, args) => {
    if (route === "commits") return { tip: "t", entries: [{ id: "t", unix: 0, subject: "<Latest>" }] };
    if (route === "comparison") return { key: "test", empty: false, index: packed.Index };
    if (route === "file") return packed.Records[args.ordinal];
    if (route === "counts") return [];
    if (route === "details") return { id: args.id, message: "Body" };
    assert.fail(route);
  };
  const host = mountHistoryInspector(a, createGitHistoryData(doc, request), {
    terms: { entry: "version", entries: "versions", item: "document", items: "documents" },
  });
  const git = mountHistoryInspector(b, createGitHistoryData(doc, request));
  t.after(() => { host.dispose(); git.dispose(); });
  await Promise.all([host.ready, git.ready]);
  const l = parts(a), r = parts(b);
  assert.notEqual(l["scope-details"].getAttribute("id"), r["scope-details"].getAttribute("id"));
  assert.equal(l["scope-details-toggle"].getAttribute("aria-controls"), l["scope-details"].getAttribute("id"));
  assert.match(l["show-files"].getAttribute("aria-label"), /^Documents/);
  assert.match(r["show-files"].getAttribute("aria-label"), /^Files/);
  assert.equal(l["previous-commit"].getAttribute("aria-label"), "Previous version");
  assert.equal(r["previous-commit"].getAttribute("aria-label"), "Previous commit");
  assert.equal(l["scope-title"].textContent, "<Latest>");
  assert.equal(l["sidebar-tabs"].hidden, false);
  assert.equal(r["sidebar-tabs"].hidden, true);

  l["scope-details-toggle"].click();
  r["scope-details-toggle"].click();
  assert.equal(l["scope-details"].hidden, false);
  assert.equal(r["scope-details"].hidden, false);
  l["history-app"].fire("keydown", { key: "Escape", target: l["details-close"] });
  assert.equal(l["scope-details"].hidden, true);
  assert.equal(l["scope-details-toggle"].focused, 1);
  assert.equal(r["scope-details"].hidden, false);
  assert.equal(toolbar.focused, 0);
  l["show-commits"].click();
  assert.equal(l["commits-divider"].hidden, false);
  env.resize(l.layout, 390);
  assert.equal(l["commits-divider"].hidden, true);

  host.dispose();
  assert.equal(a.children.length, 0);
  assert.equal(l["history-app"].listenerCount(), 0);
  assert.equal(r["scope-details"].hidden, false);
  assert.equal(page.children[0], toolbar);
});
