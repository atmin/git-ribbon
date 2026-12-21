// Produce the private report tokenizer from a verified Prism 1.30.0 package.
// See DEVELOPMENT.md for the archive digest and reproduction commands.
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

if (process.argv.length !== 3) throw new Error("usage: node scripts/prepare-prism.cjs PACKAGE_DIR");
const read = (file) => readFileSync(join(process.argv[2], file), "utf8");
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const names = [
  "core", "markup", "clike", "javascript", "bash", "shell-session", "go", "python",
  "json", "yaml", "markdown", "css", "diff", "sql", "toml", "typescript", "jsx", "tsx", "rust",
];
const license = read("LICENSE");
const parts = Object.fromEntries(names.map((name) => [name, read("components/prism-" + name + ".min.js")]));
const joined = () => names.map((name) => parts[name] + "\n").join("");
const input = joined();
if (Buffer.byteLength(input) !== 45854 || sha256(input) !== "e00f203101b6aa2c7d35af81f53f0f0ee545466a4b207e69904cf5ed4ee62556") {
  throw new Error("unexpected Prism 1.30.0 components");
}
if (sha256(license) !== "2b947f0901a7ffcf08a89957da9783c0e9c6e72cb6ce8e959f501ab5409e4d2b") {
  throw new Error("unexpected Prism 1.30.0 license");
}

// Each boundary must match exactly once in the pinned minified component.
function boundary(source, marker) {
  const offset = source.indexOf(marker);
  if (offset < 0 || offset !== source.lastIndexOf(marker)) throw new Error("expected one " + marker);
  return offset;
}

function section(source, from, until) {
  const start = boundary(source, from);
  const end = boundary(source, until);
  if (end <= start) throw new Error("unexpected order of " + from + " and " + until);
  return source.slice(start, end);
}

// Keep only the grammar utilities, registry, tokenizer, token constructor
// and matching/list functions. The original host and renderer stay out.
const { core, markup, markdown, jsx } = parts;
parts.core = [
  "const Prism = (() => {",
  "var t=0,r={},a={util:{" + section(core, "type:function(", ",getLanguage:") + "},",
  section(core, "languages:{", ",plugins:") + ",",
  section(core, "tokenize:function(", ",hooks:") + "};",
  section(core, "function i(e,n,t,r){this.type=", "if(e.Prism=a,"),
  "return a;",
  "})();",
].join("\n");

// Drop the entity tooltip and both Markdown hooks, including the code
// block renderer and autoloader. Keep the grammar aliases.
parts.markup = markup.replace(section(markup, 'Prism.hooks.add("wrap"', 'Object.defineProperty(Prism.languages.markup.tag,"addInlined"'), "");
parts.markdown = markdown.replace(section(markdown, ',n.hooks.add("after-tokenize"', ";n.languages.md=n.languages.markdown"), "");

// Keep the plain-text classification from Prism's JSX postprocessor.
const jsxHook = section(jsx, ';t.hooks.add("after-tokenize"', "}(Prism);");
parts.jsx = jsx.replace(jsxHook, ";classifyJSXText=g;");
// Replace each text token in place. The viewer already joins neighboring
// text runs, so the walker can avoid repeated array splices.
const jsxMerge = section(parts.jsx, "var r=s(o);", "}o.content&&");
parts.jsx = parts.jsx.replace(jsxMerge, "n[a]=s(o)");

// A literal HTML comment opener affects the parser of an inline script,
// even inside a regular expression. Escape only its first character.
if (parts.markup.split("<!--").length !== 4) throw new Error("expected three markup comment patterns");
parts.markup = parts.markup.replaceAll("<!--", "\\x3c!--");

const output = [
  "// Generated from Prism 1.30.0 by scripts/prepare-prism.cjs.",
  "/*\n" + license + "*/",
  "export const reportPrism = (() => {",
  "let classifyJSXText;",
  joined() + [
    "function tokenize(text, grammar) {",
    "  const tokens = Prism.tokenize(text, grammar);",
    "  if (grammar === Prism.languages.jsx || grammar === Prism.languages.tsx) classifyJSXText(tokens);",
    "  return tokens;",
    "}",
    "return { languages: Prism.languages, tokenize };",
  ].join("\n"),
  "})();",
  "",
].join("\n");
if (/<!--|<\/?script|<\/?style|innerHTML|\.hooks|\.highlight|\.plugins/i.test(output)) {
  throw new Error("unexpected inline markup or rendering code");
}
for (const bad of [
  "global.Prism", "globalThis", "module.exports", "document.", "window.", "Worker", "addEventListener", "postMessage",
  ".stringify", "getLanguage", "currentScript",
]) {
  if (output.includes(bad)) throw new Error("unexpected host or rendering code: " + bad);
}
process.stdout.write(output);
