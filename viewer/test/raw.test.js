// Tests of the raw text comparison. The shared cases come from memcore (see viewer/doc.go).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { changeBlocks, diffOps, diffRows, splitLines, traceBudget, wordBudget, wordRuns } from "../viewer.js";

const shared = JSON.parse(readFileSync(new URL("./diff-cases.json", import.meta.url), "utf8"));

// unifiedText joins the rows as a patch.
const unifiedText = (rows) => rows.map((r) => r.text + "\n").join("");

test("diffRows matches the Unified patch on each shared case", () => {
  assert.ok(shared.cases.length > 0);
  const [oldName, newName] = shared.names;
  for (const c of shared.cases) assert.equal(unifiedText(diffRows(oldName, newName, c.old, c.new)), c.want, c.name);
});

test("diffRows gives each line its kind", () => {
  const rows = diffRows("a", "b", "x\ny", "x\n--- z\n");
  assert.deepEqual(rows.map((r) => r.kind), ["file", "file", "hunk", "same", "del", "note", "add"]);
  assert.equal(rows[6].text, "+--- z");
});

test("empty input gives no operations and no rows", () => {
  assert.deepEqual(diffOps([], []), []);
  assert.deepEqual(diffRows("a", "b", "", ""), []);
  assert.deepEqual(changeBlocks([], []), []);
  assert.deepEqual(splitLines(""), []);
});

test("splitLines keeps each newline", () => {
  assert.deepEqual(splitLines("a\nb"), ["a\n", "b"]);
  assert.deepEqual(splitLines("a\n\n"), ["a\n", "\n"]);
  assert.deepEqual(splitLines("a\r\nb\r\n"), ["a\r\n", "b\r\n"]);
});

test("repeated lines keep the removal before the addition", () => {
  const ops = diffOps(splitLines("a\nb\na\n"), splitLines("b\na\nb\n"));
  assert.deepEqual(ops.map((o) => o.kind + o.text.trim()), ["-a", " b", " a", "+b"]);
  const ties = diffOps(splitLines("x\ny\nx\ny\n"), splitLines("y\nx\ny\nx\n"));
  assert.deepEqual(ties.map((o) => o.kind), ["-", " ", " ", " ", "+"]);
});

// budgetCase builds 2,100 lines x<i> against 2,100 lines y<i>, with one kept line at the start, one in the middle
// and one at the end.
function budgetCase() {
  const a = ["start\n"];
  const b = ["start\n"];
  for (let i = 0; i < 2100; i++) {
    if (i === 1050) {
      a.push("middle\n");
      b.push("middle\n");
    }
    a.push(`x${i}\n`);
    b.push(`y${i}\n`);
  }
  a.push("end\n");
  b.push("end\n");
  return { a, b };
}

test("diffOps past the trace budget removes and then adds every line between the common ends", () => {
  assert.equal(traceBudget, 1 << 22);
  const { a, b } = budgetCase();
  const ops = diffOps(a, b);
  const mid = a.length - 2;
  assert.deepEqual(ops[0], { kind: " ", text: "start\n" });
  assert.deepEqual(ops.slice(1, 1 + mid), a.slice(1, -1).map((text) => ({ kind: "-", text })));
  assert.deepEqual(ops.slice(1 + mid, 1 + 2 * mid), b.slice(1, -1).map((text) => ({ kind: "+", text })));
  assert.deepEqual(ops[ops.length - 1], { kind: " ", text: "end\n" });
  assert.equal(ops.length, 2 + 2 * mid);
});

test("wordRuns marks changed words and joins back to each line", () => {
  const r = wordRuns("let total = 1;", "let total = 22;");
  assert.equal(r.old.map((x) => x.text).join(""), "let total = 1;");
  assert.equal(r.new.map((x) => x.text).join(""), "let total = 22;");
  assert.deepEqual(r.new.filter((x) => x.changed).map((x) => x.text), ["22"]);
  assert.equal(r.tokens, 16);
});

test("wordRuns gives up before comparing when the tokens pass the budget", () => {
  assert.equal(wordBudget, 4096);
  assert.equal(wordRuns("a b", "a c", 4), null);
  assert.notEqual(wordRuns("a b", "a c", 6), null);
  const long = "w ".repeat(wordBudget);
  assert.equal(wordRuns(long, long + "x"), null);
});

test("changeBlocks groups runs, pairs lines and shares the word budget", () => {
  const a = ["one\n", "two\n", "three\n", "four\n"];
  const b = ["one\n", "2\n", "three\n", "four\n", "five\n"];
  const blocks = changeBlocks(a, b);
  assert.deepEqual(blocks.map((x) => x.kind), ["change", "add"]);
  assert.deepEqual(blocks[0].old, { from: 1, to: 2 });
  assert.deepEqual(blocks[0].new, { from: 1, to: 2 });
  assert.deepEqual(blocks[1].new, { from: 4, to: 5 });
  assert.equal(blocks[0].pairs.length, 1);
  assert.notEqual(blocks[0].pairs[0].oldRuns, null);

  // The first pair past the budget ends the word work of the later pairs, even a small one.
  const x = ["aaa bbb\n", "c\n"];
  const y = ["aaa ccc\n", "d\n"];
  const spent = changeBlocks(x, y, 3);
  assert.deepEqual(spent[0].pairs.map((p) => p.oldRuns), [null, null]);
});
