// The shared record fixture roundtrip.json is also read by internal/gitdiff/prepare_test.go, which checks that Git
// and the Go reader produce exactly these records. Here the viewer rebuilds both sides from them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { preparedLines } from "../viewer.js";

const fixture = JSON.parse(readFileSync(new URL("./roundtrip.json", import.meta.url), "utf8"));

test("the fixture has the cases that matter", () => {
  const names = fixture.cases.map((c) => c.name);
  assert.equal(new Set(names).size, names.length, "names are unique");
  for (const word of ["crlf", "no final newline", "repeated", "two runs", "two hunks", "addition", "emptied"]) {
    assert.ok(names.some((n) => n.includes(word)), `a case about ${word}`);
  }
});

for (const c of fixture.cases) {
  test(`both sides are rebuilt byte for byte: ${c.name}`, () => {
    assert.deepEqual(Object.keys(c.record).sort(), ["edits", "newName", "oldName", "original"], "only the contract keys");
    assert.equal(c.record.original, c.old, "the original is the old side");
    const p = preparedLines(c.record);
    assert.equal(p.oldLines.join(""), c.old);
    assert.equal(p.newLines.join(""), c.new);
    // The new side is never stored whole: only the inserted text is.
    const stored = c.record.edits.map((e) => e[2]).join("");
    assert.ok(stored.length <= c.new.length);
    assert.ok(!("newText" in c.record) && !("oldText" in c.record));
  });
}
