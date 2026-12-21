// The report carries its own tokenizer. These tests run without a DOM or a network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { reportPrism } from "../../internal/report/prism.js";
import { maxBytes, maxLines, mount, splitLines, syntaxRuns, wordRuns } from "../viewer.js";
import { fakeDom } from "./fake-dom.js";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

test("the pinned tokenizer has the Prism license and is safe inside an inline module", () => {
  const source = readFileSync(new URL("../../internal/report/prism.js", import.meta.url), "utf8");
  assert.equal(sha256(source), "bac9ff47267f687b8f78c28d62cbfba4d9628ca65d169c9b38223843bd420f46");
  const notice = source.match(/\/\*\n(MIT LICENSE\n[\s\S]*?)\*\//);
  assert.ok(notice);
  assert.equal(sha256(notice[1]), "2b947f0901a7ffcf08a89957da9783c0e9c6e72cb6ce8e959f501ab5409e4d2b");
  assert.doesNotMatch(source, /<!--|<\/?script|<\/?style|\r/i);
  assert.equal(source.split("\\x3c!--").length - 1, 3);
  // Keep the inline asset within TestWrite's restrictions.
  for (const bad of [
    "unsafe-inline", "unsafe-eval", " src=", " href=", "@import", "url(", "\nimport ", "import(", "innerHTML", "eval(",
    "global.Prism", "globalThis", "module.exports", "document.", "window.", "Worker", "addEventListener", "postMessage",
    ".hooks", ".plugins", ".highlight", ".stringify", "getLanguage", "currentScript",
  ]) assert.ok(!source.includes(bad), bad);
});

test("loading the tokenizer leaves a host's Prism alone", async () => {
  assert.equal(Object.hasOwn(globalThis, "Prism"), false, "the initial import left no global Prism");
  const host = Object.freeze({ languages: Object.freeze({}) });
  Object.defineProperty(globalThis, "Prism", { value: host, configurable: true });
  try {
    const before = Reflect.ownKeys(globalThis);
    const local = await import("../../internal/report/prism.js?host");
    assert.deepEqual(Reflect.ownKeys(globalThis), before);
    assert.equal(globalThis.Prism, host);
    assert.deepEqual(Object.keys(local), ["reportPrism"]);
    assert.deepEqual(Object.keys(local.reportPrism).sort(), ["languages", "tokenize"]);
    assert.notEqual(local.reportPrism.languages, host.languages);
    assert.notEqual(local.reportPrism.languages, reportPrism.languages);
  } finally {
    delete globalThis.Prism;
  }
});

function tokenText(value, types) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((part) => tokenText(part, types)).join("");
  assert.equal(typeof value.type, "string");
  types.add(value.type);
  return tokenText(value.content, types);
}

test("each shipped grammar tokenizes without a DOM", () => {
  for (const [name, source, kind] of [
    ["markup", '<p title="café">hi</p>', "attr-name"],
    ["clike", "/* hello */\r\n", "comment"],
    ["javascript", "const f = () => 1;\n", "keyword"],
    ["bash", 'echo "$HOME"\n', "string"],
    ["shell-session", "$ echo hi\nhi\n", "command"],
    ["go", "package main\n", "keyword"],
    ["python", "def add(x):\n\treturn x + 1", "function"],
    ["json", '{"a": false}', "property"],
    ["yaml", "key: true\n", "key"],
    ["markdown", "# Hello\n\n**word**", "title"],
    ["css", ".name { color: red }", "selector"],
    ["diff", "-old\n+new\n", "inserted-sign"],
    ["sql", "SELECT 1;", "keyword"],
    ["toml", '[settings]\nuser = "x"\n', "table"],
    ["typescript", "interface Pet { name: string }", "class-name"],
    ["jsx", '<Panel title="Hello" />', "tag"],
    ["tsx", "const panel: JSX.Element = <Panel />;", "tag"],
    ["rust", "fn main() {}", "keyword"],
  ]) {
    const grammar = reportPrism.languages[name];
    assert.ok(grammar, name);
    const types = new Set();
    assert.equal(tokenText(reportPrism.tokenize(source, grammar), types), source, name);
    assert.ok(types.has(kind), name + " should have a " + kind + " token");
  }
});

test("escaped markup patterns still recognize comments and internal subsets", () => {
  for (const [source, kind] of [
    ["<!-- <b> -->", "comment"],
    ["<!DOCTYPE html [<!-- internal -->]>", "doctype"],
  ]) {
    const tokens = reportPrism.tokenize(source, reportPrism.languages.markup);
    assert.equal(tokens.length, 1);
    assert.equal(tokens[0].type, kind);
    const types = new Set();
    assert.equal(tokenText(tokens, types), source);
    assert.ok(types.has("comment"));
  }
});

// The viewer receives token text and fixed color roles only. Each row
// includes any original line terminator so concatenation remains exact.
const run = (text, role = null) => ({ text, role });
const token = (type, content, alias) => ({ type, content, alias });

function checked(name, text, prism = reportPrism) {
  const rows = syntaxRuns(name, text, prism);
  assert.ok(rows, name);
  assert.deepEqual(rows.map((line) => line.map((part) => part.text).join("")), splitLines(text), name);
  for (const line of rows) {
    for (let i = 1; i < line.length; i++) assert.notEqual(line[i - 1].role, line[i].role);
  }
  return rows;
}

test("a rename can change the language", () => {
  const source = "echo hello\n";
  assert.deepEqual(checked("old.SH", source), [[run("echo", "keyword"), run(" hello\n")]]);
  assert.deepEqual(checked("new.js", source), [[run(source)]]);
  assert.equal(syntaxRuns("new.txt", source, reportPrism), null);
  for (const [extensions, grammar, text, part] of [
    ["sh bash zsh", "bash", "echo hello", run("echo", "keyword")],
    ["go", "go", "package test", run("package", "keyword")],
    ["py", "python", "def add(): pass", run("add", "function")],
    ["rs", "rust", "fn main() {}", run("main", "function")],
    ["js mjs cjs", "javascript", "const f = () => 1", run("f", "function")],
    ["ts", "typescript", "interface Pet {}", run("Pet", "keyword")],
    ["json", "json", '{"a":1}', run('"a"', "function")],
    ["yaml yml", "yaml", "key: true", run("key", "function")],
    ["toml", "toml", "key = 1", run("key", "function")],
    ["html xml svg", "markup", '<p id="a"/>', run("id", "function")],
    ["css", "css", ".name { color: red }", run(".name", "function")],
    ["md", "markdown", "# Hello", run("# Hello", "keyword")],
    ["sql", "sql", "SELECT 1", run("SELECT", "keyword")],
    ["diff patch", "diff", "-old\n+new\n", run("-old\n")],
  ]) {
    for (const ext of extensions.split(" ")) {
      const file = "folder.py/.config." + ext.toUpperCase();
      const prism = { languages: { [grammar]: reportPrism.languages[grammar] }, tokenize: reportPrism.tokenize };
      const rows = checked(file, text, prism);
      assert.ok(rows[0].some((r) => r.text === part.text && r.role === part.role), file);
    }
  }
});

test("JSX and TSX color tags, attributes and code together", () => {
  for (const [file, grammar, declaration, keywords] of [
    ["Panel.JSX", "jsx", "const title", ["const"]],
    ["Panel.TSX", "tsx", "const title: string", ["const", "string"]],
  ]) {
    const source = declaration + ' = "Hello";\r\n<Panel title={title} count={2} />;\r\n';
    const prism = { languages: { [grammar]: reportPrism.languages[grammar] }, tokenize: reportPrism.tokenize };
    const [code, jsx] = checked(file, source, prism);
    assert.deepEqual(code.filter(({ role }) => role === "keyword").map(({ text }) => text), keywords);
    assert.ok(jsx.some(({ text, role }) => text.includes("Panel") && role === "keyword"));
    assert.deepEqual(jsx.filter(({ role }) => role === "function"), [run("title", "function"), run("count", "function")]);
    assert.ok(jsx.some(({ text, role }) => text === "2" && role === "literal"));
  }
});

test("JSX and TSX leave child text plain and color expressions", () => {
  const source = "<p>Return for 20 people {n + 1}</p>";
  for (const file of ["a.jsx", "a.tsx"]) {
    const [row] = checked(file, source);
    assert.ok(row.some(({ text, role }) => role === null && text.includes("Return for 20 people ")), file);
    assert.deepEqual(row.filter(({ role }) => role === "literal"), [run("1", "literal")], file);
  }
});

test("only the final extension or a complete shebang executable selects a grammar", () => {
  const seen = [];
  const languages = Object.fromEntries(["bash", "go", "python", "javascript"].map((name) => [name, { name }]));
  const prism = { languages, tokenize(text, grammar) { seen.push([text, grammar.name]); return [text]; } };
  for (const file of ["go", ".go", "dir/.go", "dir.go/noext", "a.go/", "a.go.", "a.go ", "a.go\n", "a.tsx.txt", "a.toString", "a.__proto__", "a.constructor"]) {
    assert.equal(syntaxRuns(file, "plain", prism), null, file);
  }
  const boundary = "#!" + " ".repeat(250) + "node";
  for (const script of [
    "#!/usr/bin/nodejs", "#!/bin/python3.12", "#!/everything/bash/run", "#!env node", "#!/usr/bin/env -S node",
    " #!/bin/sh", "plain\n#!/bin/sh", "#!\nnode", "#!/usr/bin/env\r\nnode", "#!/bin/SH",
    "#!" + " ".repeat(255) + "node", boundary + "js", boundary + "1\n",
  ]) assert.equal(syntaxRuns("script", script, prism), null, script);
  assert.deepEqual(seen, []);
  for (const [file, text, name] of [
    ["script", "#!/bin/sh\ntrue", "bash"],
    ["unknown.txt", "#! /usr/local/bin/bash -e\n", "bash"],
    ["check", "#!/usr/bin/env zsh\n", "bash"],
    [".py", "#!python\n", "python"],
    ["script.", "#!/usr/bin/env\tpython3 -u\r\n", "python"],
    ["lib.js/check", "#!/usr/bin/node --trace-warnings", "javascript"],
    ["script", boundary, "javascript"],
    ["script", boundary + "\nx", "javascript"],
    ["script", boundary + "\r\nx", "javascript"],
    ["script", boundary + " --trace-warnings", "javascript"],
    ["script", boundary + "\targ", "javascript"],
    ["script.go", "#!/bin/bash", "go"],
  ]) {
    checked(file, text, prism);
    assert.deepEqual(seen.splice(0), [[text, name]]);
  }
});

test("tokens reconstruct the source", () => {
  const source = "/* α\r\n\tβ */ const s = `first\nend`;\r\n";
  const seen = [];
  const prism = {
    languages: reportPrism.languages,
    tokenize(text, grammar) {
      seen.push(text);
      return reportPrism.tokenize(text, grammar);
    },
  };
  assert.deepEqual(checked("a.js", source, prism), [
    [run("/* α\r\n", "comment")],
    [run("\tβ */", "comment"), run(" "), run("const", "keyword"), run(" s = "), run("`first\n", "string")],
    [run("end`", "string"), run(";\r\n")],
  ]);
  assert.deepEqual(seen, [source], "the whole side is tokenized once");
  for (const text of ["", "\n", "\n\n", "x", "x\n", "x\r\n", "\t", "🌿\u0301", "</script><img src=x onerror=alert(1)>"]) {
    checked("a.js", text);
  }
  const split = { languages: { go: {} }, tokenize: () => ["a\r", "\nb", "\n", "c"] };
  assert.deepEqual(checked("a.go", "a\r\nb\nc", split), [[run("a\r\n")], [run("b\n")], [run("c")]]);
});

test("nested types take precedence over aliases in order, then inherit their parent", () => {
  const tokens = [
    token("comment", [
      "a", token("unmapped", "b"), token("number", "c", "keyword"),
      token("unmapped", "d", ["unknown", "string", "function"]), token("unknown", "e", "string"),
      token("unmapped", "f", ["constructor"]),
    ]),
    token('"><img src=x>', "g", ["__proto__", "toString"]), "h",
  ];
  const prism = { languages: { go: {} }, tokenize: () => tokens };
  assert.deepEqual(checked("a.go", "abcdefgh", prism), [[
    run("ab", "comment"), run("c", "literal"), run("de", "string"), run("f", "comment"), run("gh"),
  ]]);
  for (const [role, names] of [
    ["keyword", "keyword class-name builtin tag atrule title"],
    ["function", "function function-variable property attr-name selector key"],
    ["string", "string char attr-value url regex"],
    ["literal", "number boolean constant symbol"],
    ["comment", "comment prolog doctype"],
  ]) {
    const kinds = names.split(" ");
    prism.tokenize = () => kinds.map((kind) => token(kind, kind));
    const text = kinds.join("");
    assert.deepEqual(checked("a.go", text, prism), [[run(text, role)]]);
  }
});

test("inserted and deleted Diff tokens keep all nested text neutral", () => {
  const text = "-old\n+new\n< before\n> after\n";
  const tokens = reportPrism.tokenize(text, reportPrism.languages.diff);
  assert.deepEqual(tokens.map((part) => part.type), ["deleted-sign", "inserted-sign", "deleted-arrow", "inserted-arrow"]);
  const expected = splitLines(text).map((line) => [run(line)]);
  assert.deepEqual(checked("a.patch", text), expected);
  // A host can provide more detailed nested tokens under the same aliases.
  const nested = tokens.map(({ type, alias }, i) => token(type, [token("keyword", splitLines(text)[i])], alias));
  const prism = { languages: { diff: {} }, tokenize: () => nested };
  assert.deepEqual(checked("a.diff", text, prism), expected);
  for (const name of ["deleted", "inserted"]) {
    prism.tokenize = () => [token("string", [token(name, [token("number", "1")])])];
    assert.deepEqual(checked("a.diff", "1", prism), [[run("1")]]);
  }
});

test("missing and inherited grammars never reach the tokenizer", () => {
  let calls = 0;
  const tokenize = () => { calls++; return ["x"]; };
  const inherited = Object.create({ javascript: {} });
  for (const languages of [null, {}, inherited, { javascript: null }, { javascript: "js" }, { javascript: [] }, { javascript: tokenize }]) {
    assert.equal(syntaxRuns("a.js", "x", { languages, tokenize }), null);
  }
  assert.equal(syntaxRuns("a.js", "x"), null);
  assert.equal(syntaxRuns("a.js", "x", { languages: { javascript: {} } }), null);
  assert.equal(syntaxRuns("a.js", "x", { get languages() { throw new Error("broken"); }, tokenize }), null);
  assert.equal(syntaxRuns("a.js", "x", { languages: { get javascript() { throw new Error("broken"); } }, tokenize }), null);
  assert.equal(calls, 0);
});

test("invalid token streams, exceptions and text mismatches drop all syntax for the side", () => {
  const text = "a\r\nb\n";
  const cycle = token("string", []);
  cycle.content.push(cycle);
  for (const stream of [
    null, {}, text, [], [null], [1], [{ content: text }], [token(1, text)], [token("string", 3)],
    [token("keyword", text, {})], [token("string", text, ["keyword", 3])], [cycle],
    ["a\nb\n"], ["a\r\nb"], [text + "\n"], [token("string", "a\r\n"), "B\n"],
    [{ type: "string", get content() { throw new Error("bad token"); } }],
  ]) {
    assert.equal(syntaxRuns("a.go", text, { languages: { go: {} }, tokenize: () => stream }), null);
  }
  const broken = { languages: { go: {} }, tokenize() { throw new Error("broken"); } };
  assert.equal(syntaxRuns("a.go", text, broken), null);
});

test("check both size limits before tokenization", () => {
  const sizes = [];
  const prism = { languages: { go: {} }, tokenize(text) { sizes.push(text.length); return [text]; } };
  const bytes = "é".repeat((256 << 10) / 2);
  const lines = "\n".repeat(maxLines - 1) + "x";
  checked("a.go", bytes, prism);
  checked("a.go", lines, prism);
  assert.equal(syntaxRuns("a.go", bytes + "x", prism), null);
  assert.equal(syntaxRuns("a.go", lines + "\n", prism), null);
  assert.deepEqual(sizes, [bytes.length, lines.length]);
});

test("long identifiers skip only the affected grammars and preserve exact word runs", () => {
  const calls = [];
  const prism = {
    languages: { javascript: {}, typescript: {}, jsx: {}, tsx: {}, markdown: {}, go: {} },
    tokenize(text) { calls.push(text); return [text]; },
  };
  const limit = "x".repeat(4096);
  const ordinary = "const name = 1; ".repeat(1024);
  for (const file of ["a.js", "a.ts", "a.jsx", "a.tsx", "a.md"]) {
    checked(file, limit, prism);
    checked(file, ordinary, prism);
    checked(file, limit + "." + limit, prism);
    assert.deepEqual(calls.splice(0), [limit, ordinary, limit + "." + limit]);
    for (const word of [limit + "x", limit + "9", limit + "_", limit + "$", limit + "λ", "🌿".repeat(2048) + "a"]) {
      assert.equal(syntaxRuns(file, "prefix\n" + word + "\r\nend", prism), null);
    }
    assert.equal(calls.length, 0);
  }
  const old = limit + "$\r\n";
  const next = limit + "_";
  assert.equal(syntaxRuns("script", "#!/usr/bin/env node\n" + old, prism), null);
  checked("a.go", old, prism);
  assert.deepEqual(calls, [old]);
  const words = wordRuns(old, next);
  assert.equal(words.old.map((part) => part.text).join(""), old);
  assert.equal(words.new.map((part) => part.text).join(""), next);
});

function viewerDom(t) {
  const env = fakeDom();
  t.after(() => env.restore());
  return env;
}

test("word marks win across tokens in both prepared layouts", (t) => {
  const env = viewerDom(t);
  const c = env.container();
  const original = 'let first = fn("keep tiny blue end", 2);\r\n';
  const after = 'const second = fn("keep giant green end", 2);\r\n';
  const h = mount(c, { oldName: "before.js", newName: "after.js", original, edits: [[0, 1, after]] }, { prism: reportPrism });
  for (const view of ["split", "unified"]) {
    assert.equal(h.setView(view), view);
    assert.equal(h.changes, 1);
    assert.equal(c.byClass("gr-text").length, 2);
    for (const [side, text, phrases] of [
      ["old", original, ["let first", "tiny blue"]],
      ["new", after, ["const second", "giant green"]],
    ]) {
      const row = h.lineAt(side, 1);
      const words = row.byClass("gr-word");
      assert.deepEqual(words.map((w) => w.textContent), phrases);
      assert.ok(words.every((w) => w.children.length === 1 && w.children[0].nodeType === 3));
      assert.ok(words.every((w) => w.parent.hasClass("gr-text")));
      assert.deepEqual(row.byClass("gr-syntax").map((s) => [s.classes, s.textContent]), [
        [["gr-syntax", "gr-syntax-function"], "fn"],
        [["gr-syntax", "gr-syntax-string"], '"keep '],
        [["gr-syntax", "gr-syntax-string"], ' end"'],
        [["gr-syntax", "gr-syntax-literal"], "2"],
      ]);
      assert.equal(row.byClass("gr-text")[0].textContent, text.slice(0, -1));
      assert.equal(h.rangeText(side, 1, 1), text);
      assert.deepEqual(h.locate(row.byClass("gr-syntax-function")[0]), { side, line: 1 });
    }
  }
});

test("a rename uses each side's grammar and the new grammar for Unified context", (t) => {
  const env = viewerDom(t);
  const calls = [];
  const prism = {
    languages: { javascript: { type: "comment" }, go: { type: "string" } },
    tokenize(text, grammar) { calls.push(text); return [token(grammar.type, text)]; },
  };
  const c = env.container(719);
  const original = "keep old\nsame";
  const record = { oldName: "a.js", newName: "a.go", original, edits: [[0, 1, "keep new\nextra\n"]] };
  const h = mount(c, record, { prism });
  const expected = [original, "keep new\nextra\nsame"];
  assert.deepEqual(calls, expected);
  const parts = (side, line) => h.lineAt(side, line).byClass("gr-syntax").map((s) => [s.classes[1], s.textContent]);
  assert.deepEqual(parts("old", 1), [["gr-syntax-comment", "keep "]]);
  assert.deepEqual(parts("new", 1), [["gr-syntax-string", "keep "]]);
  assert.deepEqual(parts("new", 2), [["gr-syntax-string", "extra"]]);
  assert.deepEqual(parts("old", 2), [["gr-syntax-string", "same"]]);
  assert.equal(h.lineAt("old", 2), h.lineAt("new", 3));
  env.resize(c, 720);
  assert.deepEqual(parts("old", 2), [["gr-syntax-comment", "same"]]);
  assert.deepEqual(parts("new", 3), [["gr-syntax-string", "same"]]);
  const other = mount(env.container(), record, { prism });
  assert.deepEqual(calls, [...expected, ...expected]);
  h.dispose();
  assert.equal(c.children.length, 0);
  assert.equal(h.setView("unified"), "split");
  other.setView("unified");
  other.setView("split");
  assert.deepEqual(calls, [...expected, ...expected]);
  other.dispose();
});

test("raw Unified stays a plain patch and raw Split reads only a supplied tokenizer", (t) => {
  const env = viewerDom(t);
  const raw = { oldName: "a.js", newName: "b.js", oldText: "const x = 1;\n", newText: "const x = 2;\n" };
  let reads = 0;
  Object.defineProperty(globalThis, "Prism", { configurable: true, get() { reads++; return reportPrism; } });
  t.after(() => { delete globalThis.Prism; });
  const plain = env.container();
  const base = mount(plain, raw);
  assert.equal(plain.byClass("gr-syntax").length, 0);
  assert.equal(plain.byClass("gr-word").length, 2);
  base.setView("unified");
  const patch = plain.byClass("gr-diff")[0].textContent;
  const c = env.container(719);
  const calls = [];
  const prism = {
    languages: reportPrism.languages,
    tokenize(text, grammar) { calls.push(text); return reportPrism.tokenize(text, grammar); },
  };
  const h = mount(c, raw, { prism });
  assert.equal(c.byClass("gr-diff")[0].textContent, patch);
  assert.deepEqual(calls, []);
  env.resize(c, 720);
  assert.equal(c.byClass("gr-syntax-keyword").length, 2);
  assert.deepEqual(c.byClass("gr-word").map((w) => w.textContent), ["1", "2"]);
  h.setView("unified");
  assert.equal(c.byClass("gr-diff")[0].textContent, patch);
  assert.equal(c.byClass("gr-syntax").length, 0);
  h.setView("split");
  assert.deepEqual(calls, [raw.oldText, raw.newText]);
  assert.equal(reads, 0);
});

test("a bad token stream drops only that side and token names never reach markup", (t) => {
  const env = viewerDom(t);
  const c = env.container();
  const hostile = '"><img src=x onerror=alert(1)>';
  const before = hostile + " old\n";
  const after = hostile + " new\n";
  const files = { oldName: "a.js", newName: "b.js", original: before, edits: [[0, 1, after]] };
  let calls = 0;
  const prism = {
    languages: { javascript: {} },
    tokenize(text) {
      calls++;
      if (text === before) return [token("string", "wrong")];
      return [token(hostile, text, ["constructor", "comment"])];
    },
  };
  const h = mount(c, files, { prism });
  for (const view of ["split", "unified"]) {
    h.setView(view);
    assert.equal(h.lineAt("old", 1).byClass("gr-syntax").length, 0);
    assert.equal(h.lineAt("new", 1).byClass("gr-syntax-comment")[0].textContent, hostile + " ");
    assert.equal(c.byTag("img").length, 0);
    assert.ok(c.all().every((e) => !Object.values(e.attrs).some((value) => value.includes(hostile))));
    assert.deepEqual(c.byClass("gr-word").map((w) => w.textContent), ["old", "new"]);
    assert.equal(h.rangeText("old", 1, 1), before);
    assert.equal(h.rangeText("new", 1, 1), after);
  }
  assert.equal(calls, 2);
});

test("a slow word leaves one side plain without losing text or phrase marks", (t) => {
  const env = viewerDom(t);
  const c = env.container();
  const original = "const " + "x".repeat(4097) + " = 1;\r\n";
  const next = "const name = 1;";
  const calls = [];
  const prism = {
    languages: { javascript: {} },
    tokenize(text) { calls.push(text); return [token("keyword", text)]; },
  };
  const h = mount(c, { oldName: "a.js", newName: "a.js", original, edits: [[0, 1, next]] }, { prism });
  for (const view of ["split", "unified"]) {
    h.setView(view);
    assert.equal(h.lineAt("old", 1).byClass("gr-syntax").length, 0);
    assert.ok(h.lineAt("new", 1).byClass("gr-syntax-keyword").length);
    assert.equal(h.lineAt("old", 1).byClass("gr-text")[0].textContent, original.slice(0, -1));
    assert.equal(h.rangeText("old", 1, 1), original);
    assert.equal(h.rangeText("new", 1, 1), next);
    assert.equal(c.byClass("gr-word-del")[0].textContent, "x".repeat(4097));
    assert.equal(c.byClass("gr-word-add")[0].textContent, "name");
  }
  assert.deepEqual(calls, [next]);
});

test("the 256 KiB syntax limit applies to both sides without losing full comparisons", (t) => {
  const env = viewerDom(t);
  const names = { oldName: "a.go", newName: "b.go" };
  const calls = [];
  const prism = { languages: { go: {} }, tokenize(text) { calls.push(text.length); return [text]; } };
  const at = "é".repeat((256 << 10) / 2);
  const small = "x";
  for (const [oldText, newText] of [[at, small], [at + "x", small], [small, at + "x"]]) {
    const h = mount(env.container(), { ...names, oldText, newText }, { prism });
    assert.equal(h.view, "split");
    h.dispose();
  }
  assert.deepEqual(calls, [at.length, small.length]);
  const c = env.container();
  const original = "old value\n" + ("é".repeat(8191) + "x\n").repeat(32) + "last\n";
  const input = { ...names, original, edits: [[0, 1, "new value\n"], [32, 1, "end\n"]] };
  const actions = [];
  // The viewer draws ribbons only after the browser gives them space.
  env.doc.rectOf = () => ({ top: 0, bottom: 20, left: 0, right: 100, width: 100, height: 20 });
  const h = mount(c, input, { prism, fold: true, onLineAction: (choices) => actions.push(choices) });
  env.flush();
  assert.equal(h.view, "split");
  assert.equal(c.byClass("gr-band").length, 2);
  for (const view of ["split", "unified"]) {
    h.setView(view);
    assert.equal(h.folds[0].lines, 26);
    assert.equal(h.lineAt("old", 5), null);
    assert.equal(c.byClass("gr-word-add")[0].textContent, "new");
    assert.equal(h.rangeText("new", 1, 1), "new value\n");
    h.focusLine("new", 1);
    h.lineAt("new", 1).byClass("gr-action")[0].click();
    assert.equal(actions.at(-1)[0].side, "new");
  }
  assert.deepEqual(calls, [at.length, small.length]);
});

test("oversized comparisons and excerpts skip syntax on both sides", (t) => {
  const env = viewerDom(t);
  let calls = 0;
  const prism = { languages: { go: {} }, tokenize(text) { calls++; return [token("string", text)]; } };
  const names = { oldName: "a.go", newName: "b.go" };
  for (const record of [
    { original: "ok\n", edits: [[0, 1, "x".repeat(maxBytes + 1)]] },
    { oldText: "\n".repeat(maxLines), newText: "ok\n" },
    { reason: "large", excerpts: [
      { oldStart: 20, newStart: 20, oldCount: 1, newCount: 1, original: "a\n", edits: [[0, 1, "b\n"]] },
      { oldStart: 40, newStart: 40, oldCount: 1, newCount: 1, original: "x", edits: [[0, 1, "y"]] },
    ] },
  ]) {
    const c = env.container();
    const h = mount(c, { ...names, ...record }, { prism });
    assert.equal(h.view, "unified");
    assert.equal(c.byClass("gr-syntax").length, 0);
    if (record.excerpts) {
      assert.equal(c.byClass("gr-omitted").length, 2);
      assert.equal(h.rangeText("old", 20, 40), null);
      assert.equal(h.rangeText("new", 40, 40), "y");
    }
    h.dispose();
  }
  assert.equal(calls, 0);
});

test("version labels stay literal while prepared views use each side's syntax path", (t) => {
  const env = fakeDom();
  t.after(env.restore);
  const c = env.container(1000);
  const languages = { markdown: {}, javascript: {} };
  const seen = [];
  const prism = { languages, tokenize(text, grammar) { seen.push(grammar); return [text]; } };
  const h = mount(c, { oldName: "guide.md@v2", newName: "<sample.js@v3>", original: "# Guide",
    edits: [[0, 1, "let guide = 1;"]] }, {
    prism, syntaxPaths: { old: "guide.md", new: "sample.js" }, comparisonLabels: true, paneHeaders: false,
  });
  t.after(h.dispose);
  const names = () => c.byClass("gr-name").map(node => node.textContent);
  assert.deepEqual(names(), ["guide.md@v2", "<sample.js@v3>"]);
  assert.deepEqual(seen, [languages.markdown, languages.javascript]);
  h.setView("unified");
  assert.deepEqual(names(), ["guide.md@v2", "<sample.js@v3>"]);
  assert.deepEqual(seen, [languages.markdown, languages.javascript]);
});
