// The report carries its own tokenizer. These tests run without a DOM or a network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { reportPrism } from "../../internal/report/prism.js";

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

test("the pinned tokenizer has the Prism license and is safe inside an inline module", () => {
  const source = readFileSync(new URL("../../internal/report/prism.js", import.meta.url), "utf8");
  assert.equal(sha256(source), "841bc83e972ea9037ce1a76e1dbf5046f19019db0241c36845d9b565ed730bd1");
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
