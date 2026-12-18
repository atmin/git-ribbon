import { test } from "node:test";
import assert from "node:assert/strict";
import { reportMarkdown } from "../../internal/report/markdown.js";
import { splitLines } from "../viewer.js";

// Validate the partition even for invisible delimiters. The renderer must
// be able to intersect any word mark with the original source ranges.
function project(source) {
  const lines = splitLines(source);
  const rows = reportMarkdown(Object.freeze(lines));
  assert.equal(rows.length, lines.length);
  return rows.map(({ block, tokens, cells }, i) => {
    const line = lines[i];
    let end = 0;
    const parts = tokens.map(({ kind, from, to }) => {
      assert.equal(from, end);
      assert.ok(to > from && to <= line.length);
      end = to;
      return [kind, line.slice(from, to)];
    });
    assert.equal(end, line.length);
    return { block, parts, cells };
  });
}

test("blocks keep a row per line and preserve the original structural markers", () => {
  const rows = project("# One\n###### Six\n\nText\n> Quote\n- Item\n12. Next\n+ [ ] Open\n* [X] Done");
  assert.deepEqual(rows.map((row) => row.block), ["h1", "h6", "paragraph", "paragraph", "quote", "list", "list", "task", "done"]);
  assert.deepEqual(rows[1].parts, [["marker", "###### "], ["text", "Six"], ["break", "\n"]]);
  assert.deepEqual(rows[2].parts, [["break", "\n"]]);
  assert.deepEqual(rows[8].parts, [["marker", "* [X] "], ["text", "Done"]]);
  assert.deepEqual(reportMarkdown([]), []);
});

test("emphasis and code use line offsets through Unicode, CRLF and a missing final newline", () => {
  const rows = project("🌱 **café** _а́_ `a*b`\r\n__café__ *end*");
  assert.deepEqual(rows[0].parts, [
    ["text", "🌱 "], ["syntax", "**"], ["strong", "café"], ["syntax", "**"], ["text", " "],
    ["syntax", "_"], ["em", "а́"], ["syntax", "_"], ["text", " "],
    ["syntax", "`"], ["code", "a*b"], ["syntax", "`"], ["break", "\r\n"],
  ]);
  assert.deepEqual(rows[1].parts, [
    ["syntax", "__"], ["strong", "café"], ["syntax", "__"], ["text", " "],
    ["syntax", "*"], ["em", "end"], ["syntax", "*"],
  ]);
  assert.deepEqual(project("**x**\n__x__").map(({ parts }) => parts[0][1]), ["**", "__"]);
});

test("inert links and images keep their labels and visible destinations even when only the URL changes", () => {
  for (const url of ["https://example.org/a", "https://example.org/b", "javascript:alert(1)", "../a.md#x"]) {
    const [{ parts }] = project("[read](" + url + ") ![chart](https://example.org/a.png)");
    assert.deepEqual(parts.filter(([kind]) => kind !== "syntax"), [
      ["link", "read"], ["destination", url], ["text", " "], ["image", "chart"], ["destination", "https://example.org/a.png"],
    ]);
  }
});

test("unsupported, incomplete and escaped syntax and raw HTML stay literal", () => {
  for (const source of [
    "[]()", "[x](a(b(c)))", "* * *", "- - -", "####### hi", "#not-a-heading", "    **indented**", "long_variable_name", "\\*escaped*", "**incomplete", "***x***",
    "a **nested *item***", "`missing **end**", "[a](broken", "[**bad**](not closed", "[a [b]](nested)",
    "~~**not supported**~~", "<script>**a**</script>", '<img alt="*hi*" onerror="bad">', "<!-- *x* -->",
  ]) {
    const [row] = project(source);
    assert.deepEqual(row.parts, [["text", source]], source);
  }
});

test("underscores adjacent to supplementary Unicode letters stay literal", () => {
  for (const source of ["𝔘_foo_", "_foo_𝔘", "𝔘__foo__", "__foo__𝔘"]) {
    assert.deepEqual(project(source)[0].parts, [["text", source]]);
  }
  assert.deepEqual(project("🌱_foo_🌱")[0].parts[2], ["em", "foo"]);
});

test("multiline HTML keeps Markdown literal and resumes after the correct closing delimiter", () => {
  for (const [open, close] of [
    ["<!--", "-->"], ["text <!-- note", "-->"], [" <PrE class='sample'>", "</PRE>"],
    ["<script>", "</script>"], ["<style>", "</style>"], ["<textarea>", "</textarea>"],
  ]) {
    const lines = [open, "# **literal**", "```", close];
    const rows = project(lines.join("\n") + "\n# Heading");
    for (let i = 0; i < lines.length; i++) {
      assert.equal(rows[i].block, "paragraph", open);
      assert.deepEqual(rows[i].parts, [["text", lines[i]], ["break", "\n"]]);
    }
    assert.equal(rows.at(-1).block, "h1", open);
  }
  for (const source of ["```\n<!--\n```", "`<!--`", "<!-- one line -->", "<prefix>", "<scripture>"]) {
    assert.equal(project(source + "\n# Heading").at(-1).block, "h1", source);
  }
});

test("a plain identifier leaves adjacent formatting intact", () => {
  const [{ parts }] = project("file_name **works**");
  assert.deepEqual(parts, [["text", "file_name "], ["syntax", "**"], ["strong", "works"], ["syntax", "**"]]);
});

test("fences keep their source on both edges and cover hidden lines across the whole side", () => {
  const rows = project("````js\r\n" + "a\n".repeat(40) + "```\n# **literal**\n~~~~\n````\n# Back");
  assert.equal(rows[0].block, "fence");
  assert.deepEqual(rows[0].parts, [["marker", "````js"], ["break", "\r\n"]]);
  assert.ok(rows.slice(1, -2).every((row) => row.block === "code"));
  assert.equal(rows[42].parts[0][1], "# **literal**");
  assert.equal(rows.at(-2).block, "fence");
  assert.equal(rows.at(-1).block, "h1");
  assert.deepEqual(project("~~~\n**literal**\n~~~~").map((row) => row.block), ["fence", "code", "fence"]);
});

test("a simple table shares alignment and preserves the separator and every pipe", () => {
  const rows = project("| Name | Size | State |\n| :--- | ---: | :---: |\n**a** | `2` | [ok](page.md)\n\nDone");
  assert.deepEqual(rows.map((row) => row.block), ["header", "separator", "table", "paragraph", "paragraph"]);
  for (const row of rows.slice(0, 3)) {
    assert.deepEqual(row.cells.map((cell) => cell.align), ["left", "right", "center"]);
    assert.equal(row.cells[0].from, 0);
    assert.equal(row.cells[0].to, row.cells[1].from);
    assert.equal(row.cells[1].to, row.cells[2].from);
  }
  assert.ok(rows[1].parts.some(([kind]) => kind === "marker"));
  assert.deepEqual(rows[2].parts.filter(([kind]) => !["text", "syntax", "break"].includes(kind)), [
    ["strong", "a"], ["code", "2"], ["link", "ok"], ["destination", "page.md"],
  ]);
});

test("ambiguous table rows, escaped pipes and uneven column counts stay literal", () => {
  for (const source of ["a | b | c", "a \\| b | c", "`a|b`", "[a|b](c)", "a |"]) {
    const rows = project("a | b\n---|---\n" + source);
    assert.equal(rows[2].block, "paragraph", source);
    assert.deepEqual(rows[2].parts, [["text", source]]);
  }
  assert.equal(project("a | b\n---|---|---")[0].cells, undefined);
});

test("the formatter bounds line length, tokens per row and total tokens without returning a partial side", () => {
  assert.equal(reportMarkdown(["[".repeat(1 << 20)]), null);
  assert.equal(reportMarkdown(["*x* ".repeat(1000)]), null);
  assert.equal(reportMarkdown(Array(9999).fill("a *b* c **d**\n")), null);
  for (const source of ["[".repeat(16000), "_".repeat(16000), "a|".repeat(8000), "[](".repeat(5000)]) {
    assert.deepEqual(project(source)[0].parts, [["text", source]]);
  }
});
