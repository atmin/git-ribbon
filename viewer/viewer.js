// The raw text comparison of the Git Ribbon viewer. The line, word and Unified algorithms are copied from memcore
// (internal/wiki/static/diff.js at revision 2de07e8, see doc.go). This file touches no DOM and imports nothing, so
// node --test loads it as an ES module. A report inlines this source unchanged, exports included.

// diffContext is the count of kept lines around each change.
const diffContext = 3;

// traceBudget is the most cells of saved rounds that diffOps keeps, as in lines.go. Past it, diffOps gives up the
// shortest list, and removes and adds the lines between the common start and end.
export const traceBudget = 1 << 22;

// splitLines splits a text into its lines, each with its newline. The last line has no newline when the text does
// not end with one.
export function splitLines(text) {
  const lines = text.split(/(?<=\n)/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

// replaced returns the change that removes every line of a, then adds every line of b.
function replaced(a, b) {
  return [...a.map((text) => ({ kind: "-", text })), ...b.map((text) => ({ kind: "+", text }))];
}

// shortest returns the shortest list of kept, removed and added lines that turns a into b, by the algorithm of
// Myers, or null when the saved rounds would pass traceBudget.
function shortest(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0 || m === 0) return replaced(a, b);
  const most = n + m;
  const off = most + 1;
  const v = new Array(2 * most + 3).fill(0);
  const trace = [];
  let cells = 0;
  for (let d = 0; d <= most; d++) {
    cells += 2 * d + 3;
    if (cells > traceBudget) return null;
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) return backtrack(trace, a, b);
    }
  }
  return null;
}

// backtrack walks the rounds of shortest back from the ends of a and b, and returns the lines in order.
function backtrack(trace, a, b) {
  let x = a.length;
  let y = b.length;
  const ops = [];
  for (let d = trace.length - 1; d >= 0; d--) {
    const v = trace[d];
    const at = (k) => v[k + d + 1];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      ops.push({ kind: " ", text: a[x] });
    }
    if (d === 0) break;
    if (x === prevX) ops.push({ kind: "+", text: b[prevY] });
    else ops.push({ kind: "-", text: a[prevX] });
    x = prevX;
    y = prevY;
  }
  return ops.reverse();
}

// diffOps returns the kept, removed and added lines that turn the lines a into the lines b. It keeps the common
// start and end, and finds the shortest list between them. Of a removed and an added line at one place, the removed
// line comes first.
export function diffOps(a, b) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const midA = a.slice(start, a.length - end);
  const midB = b.slice(start, b.length - end);
  const mid = shortest(midA, midB) || replaced(midA, midB);
  return [
    ...a.slice(0, start).map((text) => ({ kind: " ", text })),
    ...mid,
    ...a.slice(a.length - end).map((text) => ({ kind: " ", text })),
  ];
}

// wordBudget is the most tokens of changed pairs that changeBlocks compares by words. Past it, the pairs that remain
// keep whole-line marks. The first pair that does not fit also ends the word comparison of the later pairs, even a
// smaller one that would fit.
export const wordBudget = 4096;

// tokensOf splits a line into runs of letters, marks and digits, runs of whitespace, and runs of other characters. The
// marks after whitespace or other characters stay with them, not with the word that follows.
function tokensOf(text) {
  return text.match(/[\p{L}\p{M}\p{N}]+|\s+\p{M}*|[^\p{L}\p{M}\p{N}\s]+\p{M}*/gu) || [];
}

// runsOf joins the tokens into runs { text, changed }, and merges the neighbours of one kind.
function runsOf(tokens, flags) {
  const runs = [];
  tokens.forEach((text, i) => {
    const last = runs[runs.length - 1];
    if (last && last.changed === flags[i]) last.text += text;
    else runs.push({ text, changed: flags[i] });
  });
  return runs;
}

// wordRuns compares the words of two lines, with diffOps on their tokens. It returns { old, new, tokens }: the runs of
// each line, which join back to the line, and the count of tokens of both. It returns null, before the comparison,
// when the tokens pass the budget.
export function wordRuns(oldLine, newLine, budget = wordBudget) {
  const a = tokensOf(oldLine);
  const b = tokensOf(newLine);
  const tokens = a.length + b.length;
  if (tokens > budget) return null;
  const oldFlags = [];
  const newFlags = [];
  for (const op of diffOps(a, b)) {
    if (op.kind !== "+") oldFlags.push(op.kind === "-");
    if (op.kind !== "-") newFlags.push(op.kind === "+");
  }
  return { old: runsOf(a, oldFlags), new: runsOf(b, newFlags), tokens };
}

// changeBlocks groups each uninterrupted run of edits of diffOps into a block { kind, old, new, pairs }. The intervals
// old and new are half-open { from, to } line indices, and one of them is empty for an addition or a removal. A block
// pairs its lines in order, and leaves the excess lines unpaired. A pair has the runs of its words, or null for both
// when the budget of tokens is spent. The budget is shared by all pairs, and a pair past it ends the word work.
export function changeBlocks(a, b, budget = wordBudget) {
  return blocksOf(diffOps(a, b), a, b, budget);
}

// blocksOf groups the edits ops, whoever chose them, into the blocks of changeBlocks. a and b are the lines they join.
function blocksOf(ops, a, b, budget = wordBudget) {
  const blocks = [];
  let o = 0;
  let n = 0;
  let left = budget;
  let spent = false;
  for (let i = 0; i < ops.length; ) {
    if (ops[i].kind === "gap") {
      i++;
      continue;
    }
    if (ops[i].kind === " ") {
      o++;
      n++;
      i++;
      continue;
    }
    const old = { from: o, to: o };
    const now = { from: n, to: n };
    for (; i < ops.length && (ops[i].kind === "-" || ops[i].kind === "+"); i++) {
      if (ops[i].kind === "-") old.to++;
      else now.to++;
    }
    o = old.to;
    n = now.to;
    const kind = old.to === old.from ? "add" : now.to === now.from ? "del" : "change";
    const pairs = [];
    const most = Math.min(old.to - old.from, now.to - now.from);
    for (let k = 0; k < most; k++) {
      const pair = { old: old.from + k, new: now.from + k, oldRuns: null, newRuns: null };
      if (!spent) {
        const r = wordRuns(a[pair.old], b[pair.new], left);
        if (r) {
          left -= r.tokens;
          pair.oldRuns = r.old;
          pair.newRuns = r.new;
        } else {
          spent = true;
        }
      }
      pairs.push(pair);
    }
    blocks.push({ kind, old, new: now, pairs });
  }
  return blocks;
}

// hunkRange writes the lines from+1 to to of a hunk, as the unified format does.
function hunkRange(from, to) {
  if (to - from === 0) return `${from},0`;
  if (to - from === 1) return `${from + 1}`;
  return `${from + 1},${to - from}`;
}

const kinds = { " ": "same", "-": "del", "+": "add" };

// diffRows returns a row { kind, text } for each line of the unified diff from oldText to newText, with 3 kept lines
// around each change, or no row when the texts are equal. The text of a row has no newline. The kinds: file, hunk,
// add, del, same, and note for the line that marks a last line with no newline.
export function diffRows(oldName, newName, oldText, newText) {
  const ops = diffOps(splitLines(oldText), splitLines(newText));
  if (!ops.some((op) => op.kind !== " ")) return [];
  const oldAt = [0];
  const newAt = [0];
  ops.forEach((op, i) => {
    oldAt[i + 1] = oldAt[i] + (op.kind !== "+" ? 1 : 0);
    newAt[i + 1] = newAt[i] + (op.kind !== "-" ? 1 : 0);
  });
  const rows = [
    { kind: "file", text: "--- " + oldName },
    { kind: "file", text: "+++ " + newName },
  ];
  for (let i = 0; i < ops.length; ) {
    while (i < ops.length && ops[i].kind === " ") i++;
    if (i === ops.length) break;
    const start = Math.max(i - diffContext, 0);
    let last = i;
    for (let j = i; j < ops.length && j - last <= 2 * diffContext + 1; j++) {
      if (ops[j].kind !== " ") last = j;
    }
    const end = Math.min(last + diffContext + 1, ops.length);
    rows.push({ kind: "hunk", text: `@@ -${hunkRange(oldAt[start], oldAt[end])} +${hunkRange(newAt[start], newAt[end])} @@` });
    for (const op of ops.slice(start, end)) {
      const ends = op.text.endsWith("\n");
      rows.push({ kind: kinds[op.kind], text: op.kind + (ends ? op.text.slice(0, -1) : op.text) });
      if (!ends) rows.push({ kind: "note", text: "\\ No newline at end of file" });
    }
    i = end;
  }
  return rows;
}

// Prepare a full text record for the shared reader. Keep host-supplied edits intact.
export function prepareTextComparison(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) throw new TypeError("expected a text comparison");
  const { oldName, newName, oldText, newText, original, edits, excerpts } = record;
  if (typeof oldName !== "string" || typeof newName !== "string") throw new TypeError("expected both comparison names");
  if (excerpts !== undefined) throw new TypeError("expected a full comparison");
  if (original !== undefined || edits !== undefined) {
    if (oldText !== undefined || newText !== undefined) throw new TypeError("comparison inputs cannot be mixed");
    if (typeof original !== "string" || !Array.isArray(edits)) throw new TypeError("expected an original and edits");
    return record;
  }
  if (typeof oldText !== "string") throw new TypeError("oldText must be a string");
  if (typeof newText !== "string") throw new TypeError("newText must be a string");
  const changes = [];
  if (oldText !== newText) {
    const ops = diffOps(splitLines(oldText), splitLines(newText));
    let index = 0;
    while (index < ops.length) {
      let keep = 0;
      while (ops[index]?.kind === " ") {
        keep++;
        index++;
      }
      if (index === ops.length) break;
      let remove = 0;
      const inserted = [];
      while (index < ops.length && ops[index].kind !== " ") {
        const op = ops[index++];
        if (op.kind === "-") remove++;
        else inserted.push(op.text);
      }
      changes.push([keep, remove, inserted.join("")]);
    }
  }
  return { oldName, newName, original: oldText, edits: changes };
}

// preparedLines checks a prepared comparison and rebuilds it from its edits, with no line comparison. The input has
// the original text and edits [keep, remove, inserted text] in source order (see doc.go). It returns
// { oldLines, newLines, ops, blocks }: the lines of both sides, the kept, removed and added lines in the order of
// the file, and the blocks of changeBlocks for the same runs. It throws a TypeError for a wrong type and a RangeError
// for a wrong count or position.
export function preparedLines(c) {
  const { oldLines, newLines, ops } = preparedOps(c);
  return { oldLines, newLines, ops, blocks: blocksOf(ops, oldLines, newLines) };
}

function preparedOps(c) {
  if (typeof c.original !== "string") throw new TypeError("original must be a string");
  if (!Array.isArray(c.edits)) throw new TypeError("edits must be an array");
  const oldLines = splitLines(c.original);
  const ops = [];
  const newLines = [];
  let at = 0;
  for (const [i, edit] of c.edits.entries()) {
    if (!Array.isArray(edit) || edit.length !== 3) throw new TypeError(`edit ${i} must be [keep, remove, inserted]`);
    const [keep, remove, inserted] = edit;
    if (typeof keep !== "number" || typeof remove !== "number") throw new TypeError(`edit ${i} counts must be numbers`);
    if (typeof inserted !== "string") throw new TypeError(`edit ${i} inserted text must be a string`);
    if (!Number.isInteger(keep) || !Number.isInteger(remove) || keep < 0 || remove < 0) throw new RangeError(`edit ${i} counts must be whole and not negative`);
    if (remove === 0 && inserted === "") throw new RangeError(`edit ${i} changes nothing`);
    if (i > 0 && keep === 0) throw new RangeError(`edit ${i} touches the run before it`);
    if (keep + remove > oldLines.length - at) throw new RangeError(`edit ${i} passes the end of the original`);
    for (const text of oldLines.slice(at, at + keep)) {
      ops.push({ kind: " ", text });
      newLines.push(text);
    }
    for (const text of oldLines.slice(at + keep, at + keep + remove)) ops.push({ kind: "-", text });
    for (const text of splitLines(inserted)) {
      ops.push({ kind: "+", text });
      newLines.push(text);
    }
    at += keep + remove;
  }
  for (const text of oldLines.slice(at)) {
    ops.push({ kind: " ", text });
    newLines.push(text);
  }
  // Only the last line of a side lacks its newline.
  if (newLines.some((line, i) => i < newLines.length - 1 && !line.endsWith("\n"))) throw new RangeError("a line without a newline is not the last");
  return { oldLines, newLines, ops };
}

// Keep only visible rows in the arrays. A gap breaks a change run and resets the two
// line numbers. All excerpts of the comparison share the same word budget.
function excerptLines(c) {
  if (!Array.isArray(c.excerpts) || typeof c.reason !== "string") throw new TypeError("expected excerpts and a reason");
  if (!c.excerpts.length || !c.reason.trim()) throw new RangeError("excerpts and reason cannot be empty");
  const oldLines = [];
  const newLines = [];
  const ops = [];
  let oldNext = 1;
  let newNext = 1;
  for (const span of c.excerpts) {
    const { oldStart, newStart, oldCount, newCount } = span;
    for (const value of [oldStart, newStart, oldCount, newCount]) {
      if (typeof value !== "number") throw new TypeError("excerpt positions must be numbers");
      if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("invalid excerpt position");
    }
    const gap = oldStart - oldNext;
    if (gap < 0 || gap !== newStart - newNext || (ops.length && !gap)) throw new RangeError("invalid gap between excerpts");
    oldNext = oldStart + oldCount;
    newNext = newStart + newCount;
    if (!Number.isSafeInteger(oldNext) || !Number.isSafeInteger(newNext)) throw new RangeError("excerpt position overflow");
    if (oldLines.length + oldCount > maxLines || newLines.length + newCount > maxLines) throw new RangeError("too many excerpt rows");
    if (gap) {
      if ([oldLines, newLines].some((lines) => lines.length && !lines.at(-1).endsWith("\n"))) {
        throw new RangeError("only the final excerpt can lack a final newline");
      }
      ops.push({ kind: "gap", oldStart, newStart });
    }
    const part = preparedOps(span);
    if (!span.edits.length || part.oldLines.length !== oldCount || part.newLines.length !== newCount) {
      throw new RangeError("excerpt counts must match the supplied edits");
    }
    oldLines.push(...part.oldLines);
    newLines.push(...part.newLines);
    ops.push(...part.ops);
  }
  for (const lines of [oldLines, newLines]) {
    const { linesFit, bytesFit } = fits(lines.join(""));
    if (!linesFit || !bytesFit) throw new RangeError("excerpts exceed the display limits");
  }
  const digits = String(Math.max(oldNext, newNext) - 1).length;
  return { oldLines, newLines, ops, blocks: blocksOf(ops, oldLines, newLines), reason: c.reason, digits };
}

// Full comparisons and excerpts share these per-side limits. Syntax coloring has a lower byte limit.
export const maxBytes = 1 << 20;
export const maxLines = 10000;
const maxSyntaxBytes = 256 << 10;

// splitMinWidth is the least width in pixels that shows both sides.
export const splitMinWidth = 720;

// A side counts one line plus each line feed.
function lineCount(text, limit = Infinity) {
  let lines = 1;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) {
    if (++lines > limit) break;
  }
  return lines;
}

// fits reports the full line count and each limit independently.
export function fits(text) {
  const lines = lineCount(text);
  const bytesFit = text.length <= maxBytes && new TextEncoder().encode(text).byteLength <= maxBytes;
  return { lines, linesFit: lines <= maxLines, bytesFit };
}

// Measure the larger side once for both Split and syntax. Each UTF-16 unit takes at least one byte.
function displayBytes(limit, ...sides) {
  let bytes = 0;
  for (const text of sides) {
    if (text.length > limit || lineCount(text, maxLines) > maxLines) return Infinity;
    bytes = Math.max(bytes, new TextEncoder().encode(text).byteLength);
    if (bytes > limit) break;
  }
  return bytes;
}

// File names and token names can contain arbitrary strings. Neither map
// inherits keys such as constructor or __proto__ from an object prototype.
const syntaxExtensions = new Map(Object.entries({
  sh: "bash", bash: "bash", zsh: "bash", go: "go", py: "python", rs: "rust",
  js: "javascript", mjs: "javascript", cjs: "javascript", ts: "typescript",
  jsx: "jsx", tsx: "tsx",
  json: "json", yaml: "yaml", yml: "yaml", toml: "toml", html: "markup", xml: "markup",
  svg: "markup", css: "css", md: "markdown", sql: "sql", diff: "diff", patch: "diff",
}));

function syntaxLanguage(name, text) {
  const file = name.slice(name.lastIndexOf("/") + 1);
  const dot = file.lastIndexOf(".");
  const known = dot > 0 && syntaxExtensions.get(file.slice(dot + 1).toLowerCase());
  if (known || !text.startsWith("#!")) return known;

  // A cut-off executable might only start with a recognized name.
  const match = /^#![ \t]*(?:\/usr\/bin\/env[ \t]+)?([^ \t\r\n]+)/.exec(text.slice(0, 256));
  if (!match) return null;
  if (match[0].length === 256 && text.length > 256 && !/[ \t\r\n]/.test(text[256])) return null;
  const executable = match[1].slice(match[1].lastIndexOf("/") + 1);
  if (["sh", "bash", "zsh"].includes(executable)) return "bash";
  if (executable === "python" || executable === "python3") return "python";
  return executable === "node" ? "javascript" : null;
}

const syntaxRoles = new Map(Object.entries({
  keyword: "keyword", "class-name": "keyword", builtin: "keyword", tag: "keyword", atrule: "keyword", title: "keyword",
  function: "function", "function-variable": "function", property: "function", "attr-name": "function", selector: "function", key: "function",
  string: "string", char: "string", "attr-value": "string", url: "string", regex: "string",
  number: "literal", boolean: "literal", constant: "literal", symbol: "literal",
  comment: "comment", prolog: "comment", doctype: "comment",
  inserted: "plain", deleted: "plain",
}));

// Traverse the nested stream in source order. Keep LF on the preceding
// line just as splitLines does, even when CR and LF are separate tokens.
function syntaxLines(text, tokens) {
  const rows = [];
  let row = [];
  let offset = 0;
  function append(piece, role) {
    if (!text.startsWith(piece, offset)) return false;
    offset += piece.length;
    for (let start = 0; start < piece.length; ) {
      const lf = piece.indexOf("\n", start);
      const end = lf < 0 ? piece.length : lf + 1;
      const part = piece.slice(start, end);
      const last = row.at(-1);
      if (last && last.role === role) last.text += part;
      else row.push({ text: part, role });
      if (lf >= 0) {
        rows.push(row);
        row = [];
      }
      start = end;
    }
    return true;
  }

  function visit(value, parent) {
    if (typeof value === "string") return append(value, parent === "plain" ? null : parent);
    if (Array.isArray(value)) {
      for (const child of value) if (!visit(child, parent)) return false;
      return true;
    }
    if (!value || typeof value !== "object") return false;
    const { type, alias, content } = value;
    if (typeof type !== "string") return false;
    let role = syntaxRoles.get(type);
    if (alias !== undefined) {
      for (const name of Array.isArray(alias) ? alias : [alias]) {
        if (typeof name !== "string") return false;
        role ??= syntaxRoles.get(name);
      }
    }
    // Diff marks inserted and deleted lines with aliases. No nested
    // token can restore syntax coloring inside one of those lines.
    return visit(content, parent === "plain" ? parent : role ?? parent);
  }

  if (!Array.isArray(tokens) || !visit(tokens, null) || offset !== text.length) return null;
  if (row.length) rows.push(row);
  return rows;
}

// Prism can take quadratic time on a long identifier in these grammars.
// Count consecutive UTF-16 units once, including non-ASCII and dollar signs.
function slowSyntaxInput(language, text) {
  const limit = 4096;
  if (text.length <= limit || !["javascript", "typescript", "jsx", "tsx", "markdown"].includes(language)) return false;
  const part = /[\w$\u0080-\uffff]/;
  let length = 0;
  for (let i = 0; i < text.length; i++) {
    length = part.test(text[i]) ? length + 1 : 0;
    if (length > limit) return true;
  }
  return false;
}

// syntaxRuns returns one array of { text, role } runs per source line.
// A null role uses ordinary text. A null result leaves the whole side plain.
export function syntaxRuns(name, text, prism) {
  if (!prism || typeof name !== "string" || typeof text !== "string") return null;
  if (displayBytes(maxSyntaxBytes, text) > maxSyntaxBytes) return null;
  return tokenize(name, text, prism);
}

function tokenize(name, text, prism) {
  const language = syntaxLanguage(name, text);
  if (!language || slowSyntaxInput(language, text)) return null;
  try {
    const { languages } = prism;
    if (!languages || !Object.hasOwn(languages, language) || typeof prism.tokenize !== "function") return null;
    const grammar = languages[language];
    if (!grammar || typeof grammar !== "object" || Array.isArray(grammar)) return null;
    return syntaxLines(text, prism.tokenize(text, grammar));
  } catch {
    // A host tokenizer can fail on a single input.
    return null;
  }
}

// viewFor returns the view to show: "split" only when both texts fit, the width allows it and the reader chose it.
export function viewFor({ fits, width, choice = "split" }) {
  return fits && width >= splitMinWidth && choice === "split" ? "split" : "unified";
}

// build returns an element of the document doc. Attribute values and string children are plain text, never markup.
function build(doc, tag, attrs, kids) {
  const e = doc.createElement(tag);
  for (const name of Object.keys(attrs || {})) e.setAttribute(name, attrs[name]);
  for (const kid of kids || []) if (kid !== "") e.append(kid);
  return e;
}

// The host supplies ranges, never markup or replacement text. Accept a
// complete partition of each line and keep only the fields we use.
const formatBlocks = new Set(["paragraph", "h1", "h2", "h3", "h4", "h5", "h6", "quote", "list",
  "task", "done", "fence", "code", "header", "separator", "table"]);
const formatTokens = new Set(["text", "break", "marker", "syntax", "strong", "em", "code", "link", "image", "destination"]);

function formatSide(formatter, lines) {
  const rows = formatter(lines.slice());
  if (!Array.isArray(rows) || rows.length !== lines.length) return null;
  let left = 32768;
  const result = [];
  for (let i = 0; i < lines.length; i++) {
    const { block, tokens, cells } = rows[i];
    const line = lines[i];
    if (!formatBlocks.has(block) || !Array.isArray(tokens) || tokens.length > 512 || tokens.length > left) return null;
    left -= tokens.length;
    const end = line.length - (line.endsWith("\r\n") ? 2 : line.endsWith("\n") ? 1 : 0);
    const row = { block, tokens: [] };
    let cursor = 0;
    for (const { from, to, kind } of tokens) {
      if (from !== cursor || !Number.isInteger(to) || to <= from || !formatTokens.has(kind)) return null;
      if (kind === "break" ? from !== end || to !== line.length : to > end) return null;
      if (/[\uD800-\uDBFF]/.test(line[to - 1]) && /[\uDC00-\uDFFF]/.test(line[to])) return null;
      row.tokens.push({ from, to, kind });
      cursor = to;
    }
    if (cursor !== line.length) return null;
    if (["header", "separator", "table"].includes(block)) {
      if (!Array.isArray(cells) || cells.length < 2 || cells.length > 12) return null;
      row.cells = [];
      cursor = 0;
      let index = 0;
      for (const { from, to, align } of cells) {
        if (from !== cursor || !Number.isInteger(to) || to <= from || !["left", "center", "right"].includes(align)) return null;
        while (row.tokens[index]?.to < to) index++;
        if (row.tokens[index++]?.to !== to) return null;
        row.cells.push({ from, to, align });
        cursor = to;
      }
      if (cursor !== end) return null;
    } else if (cells !== undefined) return null;
    result.push(row);
  }
  return result;
}

function visibleToken(block, kind) {
  return kind !== "break" && kind !== "syntax" && !(kind === "marker" && (block === "quote" || /^h[1-6]$/.test(block)));
}

// Keep the original edits and their word runs. Comparing visible text only
// decides whether to offer a shortcut to inspect an edit in source.
function formatComparison(model, formatter, viewMarkup) {
  const old = formatSide(formatter, model.oldLines);
  const next = formatSide(formatter, model.newLines);
  if (!old || !next) return null;
  function visible(lines, rows, { from, to }) {
    const text = [];
    for (let i = from; i < to; i++) {
      const row = rows[i];
      const parts = [];
      let cell = 0;
      for (const token of row.tokens) {
        if (row.cells?.[cell]?.from === token.from) {
          parts.push(" ");
          cell++;
        }
        if (!visibleToken(row.block, token.kind)) continue;
        const value = lines[i].slice(token.from, token.to);
        parts.push(token.kind === "destination" ? " (" + value + ")" : value);
      }
      text.push(parts.join("").replace(/\s+/g, " ").trim());
    }
    return text;
  }
  model.blocks.forEach((block, index) => {
    const a = visible(model.oldLines, old, block.old);
    const b = visible(model.newLines, next, block.new);
    const same = a.findIndex((text, i) => text === b[i]);
    if (same < 0 && a.filter(Boolean).join(" ") !== b.filter(Boolean).join(" ")) return;
    const row = b.length ? next[block.new.from + Math.max(0, same)] : old[block.old.from];
    row.viewMarkup = () => viewMarkup(index);
  });
  return { old, new: next };
}

// Walk the original word runs once, even through hidden delimiters. A
// phrase that spans several tokens keeps the formatting of each part.
function formattedText(doc, line, runs, kind, row, changed) {
  const { block, cells } = row;
  const text = build(doc, "span", { class: "gr-text gr-rendered gr-md-" + block });
  if (/^h[1-6]$/.test(block)) {
    text.setAttribute("role", "heading");
    text.setAttribute("aria-level", block[1]);
  }
  if (!changed && (block === "fence" || block === "separator")) {
    const info = block === "fence" && line.replace(/^ {0,3}(?:`{3,}|~{3,})/, "").trim();
    if (info) text.append(info);
    else text.classList.add("gr-md-rule");
    return text;
  }
  let parent = text;
  let cell = 0;
  const marks = runs?.map((part, i) => part.changed ||
    runs[i - 1]?.changed && runs[i + 1]?.changed && /^[\t\p{Zs}]+$/u.test(part.text));
  let run = 0;
  let end = runs?.[0]?.text.length ?? line.length;
  for (const token of row.tokens) {
    const { from, to } = token;
    if (block !== "separator" && cells?.[cell]?.from === from) {
      parent = build(doc, "span", { class: "gr-cell gr-align-" + cells[cell++].align });
      text.append(parent);
    }
    if (!visibleToken(block, token.kind)) continue;
    const tag = ["strong", "em", "code"].includes(token.kind) ? token.kind : "span";
    let span = parent;
    if (token.kind !== "text") {
      span = build(doc, tag, { class: "gr-inline-" + token.kind });
      if (token.kind === "destination") span.append(" (");
      parent.append(span);
    }
    for (let at = from; at < to;) {
      while (end <= at) end += runs[++run].text.length;
      const stop = Math.min(end, to);
      const slice = line.slice(at, stop);
      span.append(marks?.[run] ? build(doc, "span", { class: "gr-word gr-word-" + kind }, [slice]) : slice);
      at = stop;
    }
    if (token.kind === "destination") span.append(")");
  }
  if (row.viewMarkup) {
    const button = build(doc, "button", { class: "gr-markup", type: "button", "aria-label": "View markup" });
    button.addEventListener("click", row.viewMarkup);
    parent.append(button);
  }
  return text;
}

function lineText(doc, line, runs, kind, syntax, format, changed) {
  if (format) return formattedText(doc, line, runs, kind, format, changed);
  return build(doc, "span", { class: "gr-text" }, textRuns(doc, line, runs, kind, syntax));
}

// Walk both sets of boundaries from left to right, always slicing the
// source. A marked phrase replaces every syntax color under it.
function textRuns(doc, line, runs, kind, syntax) {
  const body = line.endsWith("\n") ? line.slice(0, -1) : line;
  if (!runs && !syntax) return [body];
  const out = [];
  let token = 0;
  let tokenEnd = syntax?.[0]?.text.length;
  let start = 0;
  for (let i = 0; start < body.length; i++) {
    const run = runs?.[i];
    let end = run ? start + run.text.length : body.length;
    if (run?.changed) {
      // Runs alternate. A gap touching the final LF includes it in the same whitespace token.
      while (i + 2 < runs.length) {
        const gap = runs[i + 1].text;
        if (!/^[\t\p{Zs}]+$/u.test(gap)) break;
        end += gap.length + runs[i + 2].text.length;
        i += 2;
      }
      out.push(build(doc, "span", { class: `gr-word gr-word-${kind}` }, [body.slice(start, end)]));
      start = end;
      continue;
    }

    end = Math.min(end, body.length);
    while (start < end) {
      // Skip tokens covered by the preceding phrase. A token can also
      // continue past that phrase, as in a string with one word changed.
      while (syntax && tokenEnd <= start) tokenEnd += syntax[++token].text.length;
      const next = syntax ? Math.min(tokenEnd, end) : end;
      const role = syntax?.[token].role;
      const text = body.slice(start, next);
      out.push(role ? build(doc, "span", { class: `gr-syntax gr-syntax-${role}` }, [text]) : text);
      start = next;
    }
  }
  return out;
}

// splitSide returns the column of one side: a row for each line. info has the kind and the runs of the lines that a
// block changes. The number and the sign are empty elements that the style draws from data attributes, so a copy of
// the source leaves them out.
function splitSide(doc, side, lines, info, syntax, fold, middle, format, item) {
  const sign = side === "old" ? "-" : "+";
  const word = side === "old" ? "del" : "add";
  // A hidden line has no row, so the array has a hole at its index.
  const rows = new Array(lines.length);
  let nextRun = 0;
  for (let i = 0; i < lines.length; i++) {
    const run = fold?.runs[nextRun];
    if (run?.[side].from === i) {
      nextRun++;
      if (!fold.expanded.has(run.key)) {
        i += run.hidden - 1;
        continue;
      }
    }
    const line = lines[i];
    const at = info.get(i);
    const kind = at ? at.kind : "same";
    const label = kind === "chg" ? (side === "old" ? "Changed, old line" : "Changed, new line") : side === "old" ? "Removed line" : "Added line";
    const num = build(doc, "span", { class: "gr-num", "data-n": String(i + 1), "aria-hidden": "true" });
    const mark = kind === "same"
      ? build(doc, "span", { class: "gr-sign", "data-sign": " ", "aria-hidden": "true" })
      : build(doc, "span", { class: "gr-sign", "data-sign": sign, role: "img", "aria-label": label });
    const kids = [num, mark, lineText(doc, line, at?.runs, word, syntax?.[i], format?.[i], !!at)];
    if (!line.endsWith("\n")) kids.push(build(doc, "span", { class: "gr-eof" }, ["No newline at end of " + item]));
    const attrs = { class: `gr-line gr-${side} gr-${kind}`, "data-index": String(i) };
    if (at) attrs["data-block"] = String(at.block);
    rows[i] = build(doc, "div", attrs, kids);
  }
  // The end marker anchors an insertion after the last line. It has no height.
  rows.push(build(doc, "div", { class: `gr-end gr-${side}-end`, "data-index": String(lines.length), "aria-hidden": "true" }));
  // The revealed tail follows the fold button, outside the linked columns.
  // Keep its rows in the same array so all source addresses still work.
  const end = fold?.runs.find((run) => run.key === "end");
  const from = end && fold.expanded.has("end") ? end[side].from : rows.length;
  // Keep the text of one side contiguous for browser selections across expanded folds.
  const columns = [];
  let start = 0;
  for (let i = 0; i <= middle.length; i++) {
    const stop = middle[i]?.[side].from ?? from;
    const column = build(doc, "div", { class: `gr-side gr-${side}-side` }, rows.slice(start, stop).filter(Boolean));
    column.style.gridRow = String(2 * i + 1);
    columns.push(column);
    start = stop;
  }
  const tail = from < rows.length ? build(doc, "div", { class: "gr-side" }, rows.slice(from)) : null;
  return { columns, tail, rows };
}

function comparisonNames(doc, { oldName, newName }) {
  return build(doc, "div", { class: "gr-head" }, [
    build(doc, "span", { class: "gr-name" }, [oldName]),
    build(doc, "span", { class: "gr-name" }, [newName]),
  ]);
}

const SVG_NS = "http://www.w3.org/2000/svg";

// splitView builds the two columns and their shared overlay. Each side
// holds the rows of its column, then its end marker.
function splitView(doc, c, { a, b, blocks }, syntax, fold, paneHeaders, format, item) {
  const oldInfo = new Map();
  const newInfo = new Map();
  blocks.forEach((block, index) => {
    const oldKind = block.kind === "change" ? "del" : block.kind;
    const newKind = block.kind === "change" ? "add" : block.kind;
    for (let i = block.old.from; i < block.old.to; i++) oldInfo.set(i, { kind: oldKind, runs: null, block: index });
    for (let i = block.new.from; i < block.new.to; i++) newInfo.set(i, { kind: newKind, runs: null, block: index });
    for (const pair of block.pairs) {
      const o = oldInfo.get(pair.old);
      const n = newInfo.get(pair.new);
      o.kind = n.kind = "chg";
      o.runs = pair.oldRuns;
      n.runs = pair.newRuns;
    }
  });
  const middle = fold ? fold.runs.filter((r) => r.key !== "start" && r.key !== "end") : [];
  const sides = [
    splitSide(doc, "old", a, oldInfo, syntax?.old, fold, middle, format?.old, item),
    splitSide(doc, "new", b, newInfo, syntax?.new, fold, middle, format?.new, item),
  ];
  const gap = build(doc, "div", { class: "gr-gap", "aria-hidden": "true" });
  gap.style.gridRow = `1 / span ${2 * middle.length + 1}`;
  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "gr-bands");
  svg.setAttribute("aria-hidden", "true");
  const body = build(doc, "div", { class: "gr-body" }, [...sides[0].columns, gap, ...sides[1].columns, svg]);
  // A fold occupies a full grid row between pairs of independently linked columns.
  let block = 0;
  const groups = sides[0].columns.map((column, i) => {
    const run = middle[i];
    const first = block;
    while (block < blocks.length && (!run || blocks[block].old.from < run.old.from)) block++;
    const row = run && foldRow(doc, fold, run);
    if (row) {
      row.style.gridRow = String(2 * i + 2);
      body.append(row);
    }
    return { columns: [column, sides[1].columns[i]], blocks: blocks.slice(first, block), row };
  });
  const edge = (key) => fold?.runs.find((run) => run.key === key);
  const start = edge("start");
  const end = edge("end");
  const tail = sides[0].tail && build(doc, "div", { class: "gr-tail" }, [
    sides[0].tail, build(doc, "div", { class: "gr-gap", "aria-hidden": "true" }), sides[1].tail,
  ]);
  const element = build(doc, "div", { class: "gr-split" }, [
    ...(paneHeaders ? [comparisonNames(doc, c)] : []),
    ...(start ? [foldRow(doc, fold, start)] : []),
    body,
    ...(end ? [foldRow(doc, fold, end)] : []),
    ...(tail ? [tail] : []),
  ]);
  return { element, blocks, groups, sides: sides.map((s) => s.rows), gap, body, svg, tail };
}

// unifiedView returns the raw Unified patch, one row for each line, with three lines of context.
function unifiedView(doc, c) {
  const rows = diffRows(c.oldName, c.newName, c.oldText, c.newText);
  const pre = build(doc, "pre", { class: "gr-diff" }, rows.map((row) => build(doc, "span", { class: `gr-row gr-${row.kind}` }, [row.text + "\n"])));
  return rows.length ? pre : build(doc, "div", { class: "gr-plain" }, [pre, build(doc, "p", { class: "gr-empty" }, ["No differences."])]);
}

// rawLines returns the lines and change blocks of two raw texts, found by the line comparison.
function rawLines(oldText, newText) {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  return { a, b, blocks: changeBlocks(a, b) };
}

// A gap is a label outside the addressable rows. Show both ranges once the line numbers differ.
function omittedLines(oldNext, newNext, oldStart, newStart) {
  const range = (first, next) => first + 1 === next ? `line ${first}` : `lines ${first}–${next - 1}`;
  if (oldNext === newNext) return `Omitted ${range(oldNext, oldStart)}`;
  return `Omitted old ${range(oldNext, oldStart)} and new ${range(newNext, newStart)}`;
}

// Keep context beside each change. Inside the file, hide only longer gaps.
const foldContext = 3;
const edgeMinimum = 3;
const middleMinimum = 20;

// A run holds half-open intervals in the operations and the zero-based lines of each side.
// The first hidden old line identifies an interior run in either view.
export function foldRuns(model) {
  const { ops } = model;
  const runs = [];
  let o = 0;
  let n = 0;
  for (let i = 0; i < ops.length;) {
    if (ops[i].kind !== " ") {
      if (ops[i].kind !== "+") o++;
      if (ops[i].kind !== "-") n++;
      i++;
      continue;
    }
    const start = i;
    while (ops[i]?.kind === " ") i++;
    if (start === 0 && i === ops.length) break;
    const before = start === 0 ? 0 : foldContext;
    const after = i === ops.length ? 0 : foldContext;
    const hidden = i - start - before - after;
    if (hidden >= (before && after ? middleMinimum : edgeMinimum)) {
      const span = (at) => ({ from: at + before, to: at + before + hidden });
      const key = !before ? "start" : !after ? "end" : `gap-${o + before}`;
      runs.push({ key, hidden, ops: span(start), old: span(o), new: span(n) });
    }
    o += i - start;
    n += i - start;
  }
  return runs;
}

// foldRow returns the full-width row with the one button of a run. Its class keeps it out of every line lookup. The
// fold remembers the button and the row, so focus and position can return to them after a rebuild.
function foldRow(doc, fold, run) {
  const open = fold.expanded.has(run.key);
  const button = build(doc, "button", { type: "button", class: "gr-fold-button", "aria-expanded": String(open), "data-fold": run.key }, [
    `${open ? "Hide" : "Show"} ${run.hidden} unchanged lines`,
  ]);
  button.addEventListener("click", () => fold.toggle(run.key));
  const row = build(doc, "div", { class: `gr-fold gr-fold-${run.key}` }, [button]);
  fold.buttons.set(run.key, button);
  fold.rows.set(run.key, row);
  return row;
}

// preparedUnified returns the Unified view of prepared edits: { element, blocks, oldRows, newRows, changed }. Every line
// shown on either side has a row. A fold replaces the lines it hides with one row of its own, and keeps their numbers. A kept row has both numbers, a removed row the old one and an added row the new one, drawn
// from data attributes so a copy of the source leaves them out. data-old and data-new hold the numbers, which make each
// row addressable. oldRows and newRows map the actual numbers to rows and dense indices in the visible text.
function preparedUnified(doc, model, syntax, fold, format, item, names) {
  const { ops, blocks, oldLines, newLines } = model;
  const oldRuns = new Map();
  const newRuns = new Map();
  const blockOf = new Map();
  blocks.forEach((block, index) => {
    for (let i = block.old.from; i < block.old.to; i++) blockOf.set(`-${i}`, index);
    for (let i = block.new.from; i < block.new.to; i++) blockOf.set(`+${i}`, index);
    for (const pair of block.pairs) {
      oldRuns.set(pair.old, pair.oldRuns);
      newRuns.set(pair.new, pair.newRuns);
    }
  });
  const oldRows = new Map();
  const newRows = new Map();
  const changed = blocks.map(() => []);
  let o = 0;
  let n = 0;
  let oldNumber = 1;
  let newNumber = 1;
  function gutter(number) {
    const cell = build(doc, "span", { class: "gr-num", "data-n": number || "", "aria-hidden": "true" });
    if (model.digits > 5) cell.style.width = `${model.digits}ch`;
    return cell;
  }
  const rows = [];
  let nextRun = 0;
  for (let at = 0; at < ops.length; at++) {
    const run = fold?.runs[nextRun];
    if (run?.ops.from === at) {
      rows.push(foldRow(doc, fold, run));
      nextRun++;
      if (!fold.expanded.has(run.key)) {
        oldNumber += run.hidden;
        newNumber += run.hidden;
        o += run.hidden;
        n += run.hidden;
        at += run.hidden - 1;
        continue;
      }
    }
    const op = ops[at];
    if (op.kind === "gap") {
      const label = omittedLines(oldNumber, newNumber, op.oldStart, op.newStart);
      oldNumber = op.oldStart;
      newNumber = op.newStart;
      rows.push(build(doc, "div", { class: "gr-omitted" }, [label]));
      continue;
    }
    const kind = kinds[op.kind];
    const attrs = { class: `gr-urow gr-${kind}` };
    const line = op.kind === "+" ? newLines[n] : oldLines[o];
    const runs = op.kind === "-" ? oldRuns.get(o) : op.kind === "+" ? newRuns.get(n) : null;
    const colors = op.kind === "-" ? syntax?.old?.[o] : syntax?.new?.[n];
    const formatted = op.kind === "-" ? format?.old[o] : format?.new[n];
    if (op.kind !== "+") attrs["data-old"] = String(oldNumber);
    if (op.kind !== "-") attrs["data-new"] = String(newNumber);
    const kids = [
      gutter(attrs["data-old"]),
      gutter(attrs["data-new"]),
      op.kind === " "
        ? build(doc, "span", { class: "gr-sign", "data-sign": " ", "aria-hidden": "true" })
        : build(doc, "span", { class: "gr-sign", "data-sign": op.kind, role: "img", "aria-label": op.kind === "-" ? "Removed line" : "Added line" }),
      lineText(doc, line, runs, op.kind === "-" ? "del" : "add", colors, formatted, op.kind !== " "),
    ];
    if (!line.endsWith("\n")) kids.push(build(doc, "span", { class: "gr-eof" }, ["No newline at end of " + item]));
    const row = build(doc, "div", attrs, kids);
    const block = blockOf.get(`${op.kind}${op.kind === "+" ? n : o}`);
    if (block !== undefined) {
      row.setAttribute("data-block", String(block));
      row.classList.add(`gr-block-${blocks[block].kind}`);
      changed[block].push(row);
    }
    if (op.kind !== "+") {
      oldRows.set(oldNumber, { row, index: o });
      oldNumber++;
      o++;
    }
    if (op.kind !== "-") {
      newRows.set(newNumber, { row, index: n });
      newNumber++;
      n++;
    }
    rows.push(row);
  }
  for (const group of changed) {
    group[0].classList.add("gr-first");
    group.at(-1).classList.add("gr-last");
  }
  if (model.reason) rows.unshift(build(doc, "div", { class: "gr-reduced" }, ["Reduced context · ", model.reason]));
  const element = build(doc, "div", { class: "gr-unified" }, names ? [comparisonNames(doc, names), ...rows] : rows);
  return { element, blocks, oldRows, newRows, changed, rows };
}

// edge returns the measure at index i of a side, or null when it is missing or not finite. A side is an array or a
// function of the index; the index after the last line names the end marker.
function edge(measures, i) {
  let m;
  if (Array.isArray(measures)) m = measures[i];
  else if (typeof measures === "function") m = measures(i);
  return m && Number.isFinite(m.top) && Number.isFinite(m.bottom) ? m : null;
}

// rangeOf returns { top, bottom } of the half-open interval of lines, or null. An empty interval is the top of its index.
function rangeOf(measures, { from, to }) {
  const first = edge(measures, from);
  if (!first) return null;
  if (from === to) return { top: first.top, bottom: first.top };
  const last = from === to - 1 ? first : edge(measures, to - 1);
  return last && { top: first.top, bottom: last.bottom };
}

// bandPath returns SVG path data in gap coordinates after applying each column's vertical shift.
export function bandPath({ old, new: newer }, width, [oldShift, newShift] = [0, 0]) {
  const a = old.top + oldShift;
  const b = old.bottom + oldShift;
  const c = newer.top + newShift;
  const d = newer.bottom + newShift;
  const mid = width / 2;
  return `M0 ${a}C${mid} ${a} ${mid} ${c} ${width} ${c}L${width} ${d}C${mid} ${d} ${mid} ${b} 0 ${b}Z`;
}

// splitGeometry works in body coordinates. The panes span [0, gapLeft]
// and [gapRight, width]. Only the exterior path and marker take a stroke.
// The marker uses a flat cap, so its endpoint stays on the pane boundary.
export function splitGeometry(block, { width, height, gapLeft, gapRight }, shifts = [0, 0], stroke = 1) {
  const { kind, paired, extra } = block;
  const [dyOld, dyNew] = shifts;
  const oldTop = block.old.top + dyOld;
  const oldBottom = block.old.bottom + dyOld;
  const newTop = block.new.top + dyNew;
  const newBottom = block.new.bottom + dyNew;
  const mid = (gapLeft + gapRight) / 2;
  const curve = (from, x, to) => `C${mid} ${from} ${mid} ${to} ${x} ${to}`;

  // Extend the ends over the adjacent row backgrounds to seal fractional
  // joins. Leave each taper at the exact gap edge. A tail uses the same
  // lower curve as the full fill underneath it.
  function fill(color, a, b) {
    const right = b === newBottom ? "" : `H${gapRight + 0.5}V${newBottom}H${gapRight}`;
    const left = a === oldBottom ? "" : `H${gapLeft - 0.5}V${a}`;
    const d = `M${gapLeft} ${a}` + curve(a, gapRight, b) + right + curve(newBottom, gapLeft, oldBottom) + left + "Z";
    return { kind: color, d };
  }

  const fills = [fill(kind, oldTop, newTop)];
  if (kind === "change" && extra) fills.push(fill(extra, paired[0] + dyOld, paired[1] + dyNew));

  let marker = null;
  let reserve = 0;
  if (extra) {
    const left = extra === "add";
    const anchor = left ? paired[0] + dyOld : paired[1] + dyNew;
    const y = Math.max(0.5, Math.min(height - 0.5, anchor + 0.5));
    marker = { kind: extra, d: left ? `M0 ${y}H${gapLeft}` : `M${width} ${y}H${gapRight}` };
    // Move the outline up only as far as the marker moved into the pane.
    reserve = clamp(anchor + 0.5 - y, 1);
  }

  const inset = stroke / 2;
  const tip = (y) => Math.max(inset, Math.min(height - inset - reserve, y));
  const add = kind === "add";
  const del = kind === "del";
  const xOld = add ? gapLeft + inset : gapLeft;
  const xNew = del ? gapRight - inset : gapRight;
  const a = add ? tip(oldTop) : oldTop + inset;
  const b = del ? tip(newTop) : newTop + inset;
  const c = del ? b : newBottom - inset - (extra === "del" ? reserve : 0);
  const d = add ? a : oldBottom - inset - (extra === "add" ? reserve : 0);
  const right = del ? "" : `H${width - inset}V${c}H${gapRight}`;
  const left = add ? "" : `H${inset}V${a}`;
  const outline = `M${xOld} ${a}` + curve(a, xNew, b) + right + curve(c, xOld, d) + left + "Z";
  return { fills, outline, marker };
}

// splitLayout assigns a shared distance to each unchanged run, pair, and unpaired tail. Only change blocks need line
// measurements. The browser supplies the height of each column separately.
export function splitLayout(blocks, [oldMeasures, newMeasures], heights) {
  const spans = [];
  const bounds = [];
  let height = 0;
  let from = [0, 0];
  function advance(to) {
    const length = Math.max(0, to[0] - from[0], to[1] - from[1]);
    if (length > 0) spans.push({ start: height, end: height + length, from, to });
    height += length;
    from = to;
  }
  blocks.forEach((block, index) => {
    const old = rangeOf(oldMeasures, block.old);
    const newer = rangeOf(newMeasures, block.new);
    if (!old || !newer) return;
    advance([old.top, newer.top]);
    const start = height;
    for (const pair of block.pairs) {
      const a = edge(oldMeasures, pair.old);
      const b = edge(newMeasures, pair.new);
      if (a && b) advance([a.bottom, b.bottom]);
    }
    // Before the unpaired tail, from holds the last pair's lower edges,
    // or the two anchors when the block has no pairs.
    const paired = from;
    const delta = (block.new.to - block.new.from) - (block.old.to - block.old.from);
    const extra = delta > 0 ? "add" : delta < 0 ? "del" : null;
    advance([old.bottom, newer.bottom]);
    bounds[index] = { kind: block.kind, old, new: newer, paired, extra, start, end: height };
  });
  advance(heights);
  return { spans, blocks: bounds, height, heights };
}

// splitPositions maps the shared distance back to the same point in both columns.
export function splitPositions({ spans, height, heights }, distance) {
  if (distance <= 0) return [0, 0];
  if (distance >= height) return heights;
  let lo = 0;
  let hi = spans.length - 1;
  while (lo < hi) {
    const middle = Math.floor((lo + hi) / 2);
    if (spans[middle].end < distance) lo = middle + 1;
    else hi = middle;
  }
  const { start, end, from, to } = spans[lo];
  const fraction = (distance - start) / (end - start);
  return from.map((point, side) => point + (to[side] - point) * fraction);
}

const clamp = (value, limit) => Math.min(Math.max(0, limit), Math.max(0, value));

// splitOffsets gives the column translations for the visible interval in shared coordinates.
// Between folds, center the shared reading point even if a whole column fits on screen.
export function splitOffsets(layout, start, end, center) {
  const visible = end - start;
  const last = layout.spans.at(-1);
  return splitPositions(layout, center ?? start + visible / 2).map((position, side) => {
    const height = layout.heights[side];
    if (last?.from[side] === height && last.start < end) {
      // Follow the start of the final unpaired lines until the end marker reaches the top.
      const bottom = Math.max(start, last.start);
      return Math.min(start, bottom - height);
    }
    if (center !== undefined) return center - position;
    return start - clamp(position - visible / 2, height - visible);
  });
}

// splitDestination returns the shared viewport top that centers a block where possible, or null if absent.
export function splitDestination(layout, block, visible) {
  const range = layout.blocks[block];
  return range ? clamp((range.start + range.end - visible) / 2, layout.height - visible) : null;
}

// splitSelection finds the shared scroll position that shows a point in one column.
export function splitSelection(layout, side, position, visible) {
  const point = clamp(position, layout.heights[side]);
  const span = layout.spans.find(({ to }) => point <= to[side]);
  if (!span) return null;
  const length = span.to[side] - span.from[side];
  const fraction = length ? (point - span.from[side]) / length : 0;
  const center = span.start + (span.end - span.start) * fraction;
  return clamp(center - visible / 2, layout.height - visible);
}

const hasModifiers = (e) => e.ctrlKey || e.metaKey || e.altKey || e.shiftKey;
const hasSelection = (selection) => selection && !selection.isCollapsed;

// keyStep reads a plain Up or Down on the focus target: -1, 1, or 0 for any other key, a modifier, composition, a
// handled event, another target or a selection.
export function keyStep(e, selection) {
  if (e.target !== e.currentTarget || e.defaultPrevented || e.isComposing || hasModifiers(e) || hasSelection(selection)) return 0;
  if (e.key === "ArrowDown") return 1;
  if (e.key === "ArrowUp") return -1;
  return 0;
}

// nextBlock steps from the current change, or -1 for none, and stops at the ends.
export function nextBlock(count, current, step) {
  if (!count) return -1;
  if (current === -1) return step > 0 ? 0 : count - 1;
  return Math.max(0, Math.min(count - 1, current + step));
}

// shouldFocus is true for a plain click that is not on a control and leaves no selection to lose.
export function shouldFocus(e, selection) {
  if (e.button !== 0 || e.defaultPrevented || hasModifiers(e) || hasSelection(selection)) return false;
  return !(e.target.closest && e.target.closest("a, button, input, select, textarea, [contenteditable], [tabindex]:not(.gr-focus)"));
}

// Measure each requested row once, relative to its column. At fractional zoom,
// subtracting two screen coordinates can round differently from the column height.
// Use that height for both the last line's bottom and the end marker.
function measureAt(rows, { top: offset, height }) {
  const end = rows.length - 1;
  const measured = new Map([[end, { top: height, bottom: height }]]);
  return (index) => {
    const row = rows[index];
    if (!row) return null;
    if (!measured.has(index)) {
      const { top, bottom } = row.getBoundingClientRect();
      measured.set(index, { top: top - offset, bottom: index === end - 1 ? height : bottom - offset });
    }
    return measured.get(index);
  };
}

// Each interval is a visible change or a row. A binary search avoids walking
// the whole file to find the interval nearest the center of the viewport.
function nearestInterval(count, interval, center) {
  if (!count) return -1;
  let lo = 0;
  let hi = count - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (interval(mid).end < center) lo = mid + 1;
    else hi = mid;
  }
  if (lo && center - interval(lo - 1).end < interval(lo).start - center) return lo - 1;
  return lo;
}

function visibleBounds(win, scroller, inset) {
  const first = Math.max(0, inset());
  if (!scroller) return [first, win.innerHeight];
  const top = scroller.getBoundingClientRect().top + scroller.clientTop;
  return [Math.max(first, top), Math.min(win.innerHeight, top + scroller.clientHeight)];
}

// mountSplit draws the bands of a split view and keeps both columns linked while the host scrolls. ctx has the window
// (win), the scroller (an element, or null for the page), inset() (the viewport distance that a sticky host header
// covers), keys (whether the viewer owns focus and Up/Down), active (the active change on entry) and changed(index),
// which reports each new active change. It reads rows only at the changes, and never on a scroll. It returns
// { goTo, dispose }.
function mountSplit(doc, { element, blocks, groups, sides, gap, body, svg, tail }, ctx) {
  const { win, scroller, keys } = ctx;
  const changedRows = blocks.map((block) => [...sides[0].slice(block.old.from, block.old.to), ...sides[1].slice(block.new.from, block.new.to)]);
  if (keys) {
    element.classList.add("gr-focus");
    element.setAttribute("tabindex", "0");
    element.setAttribute("role", "group");
    element.setAttribute("aria-label", "Side-by-side comparison");
  }

  const paths = [];
  let layout;
  let bounds;
  let aligned = false;
  let active = ctx.active;
  let disposed = false;
  let dirty = false;
  let frame;
  let pointer = null;
  let pointerRange;
  let drag;
  let selection;

  const viewport = () => visibleBounds(win, scroller, ctx.inset);

  function measure(visible) {
    const box = svg.getBoundingClientRect();
    const middle = gap.getBoundingClientRect();
    if (!(box.width > 0) || !(box.height > 0) || !(middle.width > 0)) {
      layout = undefined;
      aligned = false;
      paths.length = 0;
      svg.removeAttribute("viewBox");
      svg.replaceChildren();
      return;
    }
    // Measure each pair relative to its own columns, then place all changes in one
    // scroll range. A full-width button takes its own space between pairs.
    let natural = 0;
    for (const group of groups) {
      const rects = group.columns.map((col) => col.getBoundingClientRect());
      const heights = rects.map((rect) => rect.height);
      group.layout = splitLayout(group.blocks, sides.map((rows, side) => measureAt(rows, rects[side])), heights);
      group.buttonHeight = group.row?.getBoundingClientRect().height ?? 0;
      natural += Math.max(...heights) + group.buttonHeight;
    }
    aligned = visible > 0 && natural > visible;
    layout = { blocks: [], height: 0 };
    for (const group of groups) {
      group.start = layout.height;
      for (const block of group.layout.blocks) {
        layout.blocks.push({ ...block, group, start: group.start + block.start, end: group.start + block.end });
      }
      layout.height += (aligned ? group.layout.height : Math.max(...group.layout.heights)) + group.buttonHeight;
    }
    if (groups.length > 1) {
      body.style.gridTemplateRows = aligned ? groups.map((group) => `${group.layout.height}px`).join(" auto ") : "";
    }
    const height = aligned || body.style.height ? layout.height : box.height;
    bounds = { width: box.width, height, gapLeft: middle.left - box.left, gapRight: middle.right - box.left };
    body.style.height = aligned ? `${height}px` : "";
    svg.setAttribute("viewBox", `0 0 ${box.width} ${height}`);
  }

  // The number and order of paths depend only on the edits. Reuse them
  // when wrapping, font changes or linked scrolling move the endpoints.
  function createPaths(index, shape) {
    function path(name, kind) {
      const node = doc.createElementNS(SVG_NS, "path");
      node.setAttribute("class", `${name} ${name}-${kind}`);
      node.setAttribute("data-block", String(index));
      return node;
    }
    const fills = shape.fills.map(({ kind }) => path("gr-fill", kind));
    const outline = path("gr-band", blocks[index].kind);
    outline.classList.toggle("gr-active", index === active);
    const marker = shape.marker && path("gr-anchor", shape.marker.kind);
    svg.append(...fills, outline);
    if (marker) svg.append(marker);
    return { fills, outline, marker };
  }

  function drawBlock(block, index) {
    const shape = splitGeometry(block, bounds, block.group.shifts, index === active ? 2 : 1);
    paths[index] ??= createPaths(index, shape);
    const nodes = paths[index];
    shape.fills.forEach(({ d }, i) => nodes.fills[i].setAttribute("d", d));
    nodes.outline.setAttribute("d", shape.outline);
    if (shape.marker) nodes.marker.setAttribute("d", shape.marker.d);
  }

  function groupOffsets(group, start, end) {
    const local = (position) => clamp(position - group.start, group.layout.height);
    // Clamp the viewport center to the grid row, so neither side covers a fold.
    const center = groups.length > 1 ? local((start + end) / 2) : undefined;
    return splitOffsets(group.layout, local(start), local(end), center);
  }

  function paint() {
    frame = undefined;
    if (disposed) return;
    const [first, last] = viewport();
    const changed = dirty;
    dirty = false;
    if (changed) measure(last - first);
    if (!layout) return;
    let top;
    let next = active;
    if (aligned) {
      top = body.getBoundingClientRect().top;
      const found = selection;
      selection = undefined;
      if (found) top = revealSelection(found, top, first, last);
      const start = Math.min(layout.height, Math.max(0, first - top));
      const end = Math.max(start, Math.min(layout.height, last - top));
      if (!changed && start === end) return;
      if (ctx.scrolled && ctx.scrolled() && start < end && blocks.length) {
        const center = start === 0 ? 0 : end === layout.height ? end : (start + end) / 2;
        next = nearestInterval(blocks.length, (i) => layout.blocks[i], center);
      }
    }
    let redraw = changed;
    for (const group of groups) {
      const offsets = aligned ? groupOffsets(group, first - top, last - top) : [0, 0];
      if (!changed && offsets.every((offset, side) => group.start + offset === group.shifts[side])) continue;
      redraw = true;
      group.shifts = offsets.map((offset) => group.start + offset);
      for (const [side, column] of group.columns.entries()) {
        column.style.transform = offsets[side] ? `translateY(${offsets[side]}px)` : "";
      }
    }
    if (next !== active) {
      markActive(next, !redraw);
      ctx.changed(next);
    }
    if (redraw) layout.blocks.forEach(drawBlock);
  }

  function schedule() {
    if (!disposed && frame === undefined) frame = win.requestAnimationFrame(paint);
  }

  function cancel() {
    if (frame !== undefined) win.cancelAnimationFrame(frame);
    frame = undefined;
  }

  function remeasure() {
    dirty = true;
    schedule();
  }

  function scroll() {
    if (aligned) schedule();
  }

  function selectedRange() {
    const current = doc.getSelection();
    return current && current.rangeCount && !current.isCollapsed ? current.getRangeAt(0) : null;
  }

  // Expanded end lines follow both linked panes in document order. For
  // a range crossing that fold, exclude the intervening opposite pane
  // from native selection and copy until the user starts a new selection.
  function tailSelection(range) {
    if (!tail) return;
    const crosses = range && tail.contains(range.startContainer) !== tail.contains(range.endContainer);
    if (!crosses || drag) {
      element.classList.toggle("gr-select-old", !!crosses && drag.side === "gr-old");
      element.classList.toggle("gr-select-new", !!crosses && drag.side === "gr-new");
    }
  }

  function selectionChanged() {
    if (drag) constrainSelection();
    const range = selectedRange();
    tailSelection(range);
    selection = undefined;
    if (!aligned || !range || pointer !== null || range === pointerRange) return;
    const parent = range.startContainer.parentElement;
    const column = parent && parent.closest(".gr-side");
    const group = groups.find((g) => g.columns.includes(column));
    if (!group || !column.contains(range.endContainer)) return;
    selection = { range, group, side: group.columns.indexOf(column) };
    schedule();
  }

  // The browser can find text at its current position before the columns catch up to the native scroll. Reveal that
  // match once in shared coordinates, then leave subsequent scrolling alone.
  function revealSelection({ range, group, side }, top, first, last) {
    if (range !== selectedRange() || last <= first) return top;
    const { top: from, bottom: to } = range.getBoundingClientRect();
    const center = (from + to) / 2 - group.shifts[side];
    const shifted = center + group.start + groupOffsets(group, first - top, last - top)[side];
    if (shifted >= first && shifted < last) return top;
    const point = splitSelection(group.layout, side, center - top, 0);
    if (point === null) return top;
    const destination = clamp(group.start + point - (last - first) / 2, layout.height - (last - first));
    (scroller || win).scrollBy(0, top + destination - first);
    return body.getBoundingClientRect().top;
  }

  // Leave native selection alone inside a pane. Across the divider the
  // next node in document order can be hundreds of lines away. Extend the
  // original selection to the text edge at the pointer's actual height.
  function constrainSelection() {
    const current = doc.getSelection();
    if (!current?.extend || !drag.text.contains(current.anchorNode) || !Number.isFinite(drag.x)) return;
    function inPane(node) {
      const target = node?.nodeType === 3 ? node.parentElement : node;
      const row = target?.closest?.(".gr-line");
      return row && element.contains(row) && row.classList.contains(drag.side) && target.closest(".gr-text");
    }
    const rect = drag.text.getBoundingClientRect();
    // A vertical drag can reach another file without crossing the divider.
    if (drag.x >= rect.left && drag.x < rect.right && inPane(current.focusNode)) return;
    const x = Math.max(rect.left + 1, Math.min(drag.x, rect.right - 1));
    const caret = doc.caretPositionFromPoint?.(x, drag.y);
    const range = !caret && doc.caretRangeFromPoint?.(x, drag.y);
    let node = caret?.offsetNode ?? range?.startContainer;
    let offset = caret?.offset ?? range?.startOffset;
    if (!inPane(node)) {
      // A fold, gutter or the space past a short side has no text caret.
      drag.rows ??= sides[drag.side === "gr-old" ? 0 : 1].slice(0, -1).filter(Boolean);
      const index = nearestInterval(drag.rows.length, (i) => {
        const { top, bottom } = drag.rows[i].getBoundingClientRect();
        return { start: top, end: bottom };
      }, drag.y);
      node = drag.rows[index].children[2];
      const { top, bottom } = drag.rows[index].getBoundingClientRect();
      const before = drag.y < top || (drag.y < bottom && drag.x < rect.left);
      offset = before ? 0 : node.childNodes.length;
    }
    if (node !== current.focusNode || offset !== current.focusOffset) current.extend(node, offset);
  }

  function pointerMove(e) {
    if (!drag || pointer !== e.pointerId) return;
    drag.x = e.clientX;
    drag.y = e.clientY;
    constrainSelection();
  }

  function pointerDown(e) {
    if (!e.isPrimary || e.button !== 0) return;
    pointer = e.pointerId;
    const text = e.target.closest(".gr-text");
    if (text && !e.target.closest(".gr-markup")) {
      tailSelection(null);
      drag = { text, side: text.closest(".gr-old") ? "gr-old" : "gr-new" };
      win.addEventListener("pointermove", pointerMove);
    }
  }

  function pointerEnd(e) {
    if (pointer !== e.pointerId) return;
    if (e.type === "pointerup" && drag?.x !== undefined) pointerMove(e);
    win.removeEventListener("pointermove", pointerMove);
    pointerRange = selectedRange();
    tailSelection(pointerRange);
    drag = null;
    pointer = null;
  }

  function markBlock(block, selected, updateOutline) {
    for (const row of changedRows[block] || []) row.classList.toggle("gr-active", selected);
    const path = paths[block]?.outline;
    if (!path) return;
    path.classList.toggle("gr-active", selected);
    // When the columns stay put, only the old and new insets change.
    const range = layout.blocks[block];
    if (updateOutline) path.setAttribute("d", splitGeometry(range, bounds, range.group.shifts, selected ? 2 : 1).outline);
  }

  function markActive(next, updateOutline = true) {
    markBlock(active, false, updateOutline);
    active = next;
    markBlock(active, true, updateOutline);
  }

  function measureNow() {
    if (frame !== undefined && dirty) {
      cancel();
      paint();
    }
  }

  // Explicit jumps own the active change even when the scroll is clamped.
  function activate(next) {
    ctx.remember();
    measureNow();
    markActive(next);
    const [first, last] = viewport();
    const destination = aligned && layout ? splitDestination(layout, active, last - first) : null;
    if (destination !== null) {
      (scroller || win).scrollBy(0, body.getBoundingClientRect().top + destination - first);
    } else {
      const row = changedRows[active][0];
      if (!scroller) row.scrollIntoView({ block: "nearest", inline: "nearest" });
      else {
        const rect = row.getBoundingClientRect();
        if (rect.height > 0 && last > first) {
          if (rect.top < first) scroller.scrollBy(0, rect.top - first);
          else if (rect.bottom > last) scroller.scrollBy(0, rect.bottom - last);
        }
      }
    }
    ctx.remember();
    ctx.changed(active);
  }

  function keydown(e) {
    const step = keyStep(e, doc.getSelection());
    if (!step || !blocks.length) return;
    e.preventDefault();
    activate(nextBlock(blocks.length, active, step));
  }

  function click(e) {
    if (shouldFocus(e, doc.getSelection())) element.focus({ preventScroll: true });
  }

  const geometry = typeof ResizeObserver === "function" ? new ResizeObserver(remeasure) : null;
  if (geometry) {
    for (const group of groups) {
      for (const column of group.columns) geometry.observe(column);
      if (group.row) geometry.observe(group.row);
    }
    geometry.observe(gap);
  }
  const fonts = doc.fonts;
  if (fonts) fonts.addEventListener("loadingdone", remeasure);
  if (scroller) scroller.addEventListener("scroll", scroll, { passive: true });
  win.addEventListener("scroll", scroll, { passive: true });
  win.addEventListener("resize", remeasure);
  win.addEventListener("pointerup", pointerEnd);
  win.addEventListener("pointercancel", pointerEnd);
  doc.addEventListener("selectionchange", selectionChanged);
  element.addEventListener("pointerdown", pointerDown);
  if (keys) {
    element.addEventListener("keydown", keydown);
    element.addEventListener("click", click);
  }
  markBlock(active, true);
  remeasure();

  return {
    measureNow, markActive,
    goTo(index) {
      if (disposed || !Number.isInteger(index) || index < 0 || index >= blocks.length) return false;
      activate(index);
      return true;
    },
    restore({ side, line, offset }) {
      measureNow();
      const row = sides[side][line - 1];
      if (!row) return false;
      const rect = row.getBoundingClientRect();
      const [first, last] = viewport();
      let delta;
      const column = row.closest(".gr-side");
      const group = groups.find((g) => g.columns[side] === column);
      if (layout && aligned && group) {
        // Take the shared position of the row with no clamp to the section, then let the scroller clamp the result.
        const position = (rect.top + rect.bottom) / 2 - column.getBoundingClientRect().top;
        const shared = splitSelection(group.layout, side, position, 0);
        if (shared === null) return false;
        delta = body.getBoundingClientRect().top + group.start + shared - (first + last) / 2 - offset;
      } else {
        // Short columns and the expanded tail stay in document coordinates.
        if (!(rect.height > 0)) return false;
        delta = (rect.top + rect.bottom) / 2 - (first + last) / 2 - offset;
      }
      (scroller || win).scrollBy(0, delta);
      return true;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cancel();
      if (geometry) geometry.disconnect();
      if (fonts) fonts.removeEventListener("loadingdone", remeasure);
      if (scroller) scroller.removeEventListener("scroll", scroll);
      win.removeEventListener("scroll", scroll);
      win.removeEventListener("resize", remeasure);
      win.removeEventListener("pointermove", pointerMove);
      win.removeEventListener("pointerup", pointerEnd);
      win.removeEventListener("pointercancel", pointerEnd);
      doc.removeEventListener("selectionchange", selectionChanged);
      element.removeEventListener("pointerdown", pointerDown);
      element.removeEventListener("keydown", keydown);
      element.removeEventListener("click", click);
    },
  };
}

// contentWidth returns the width of the content box of el, as a ResizeObserver reports it: clientWidth includes the
// padding, so the computed left and right padding are taken off. Without getComputedStyle, or with a padding that is
// not a number, that padding counts as 0.
function contentWidth(el) {
  const width = el.clientWidth || 0;
  const view = el.ownerDocument.defaultView || globalThis;
  if (typeof view.getComputedStyle !== "function") return width;
  const style = view.getComputedStyle(el);
  const px = (v) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : 0);
  return Math.max(0, width - px(style && style.paddingLeft) - px(style && style.paddingRight));
}

// Each visible pane has one native button. Moving it within the gutter keeps
// long files out of the tab order. Source order always follows the prepared ops,
// including when the two sides scroll at different speeds in a split layout.
function lineActions(root, handle, model, options, viewport) {
  const doc = root.ownerDocument;
  const rows = new Map();
  const panes = new Map();
  const unified = handle.view === "unified";
  function address(side, line, order) {
    const row = handle.lineAt(side, line);
    if (!row) return;
    const name = unified ? "both" : side;
    if (!panes.has(name)) panes.set(name, { lines: [] });
    const pane = panes.get(name);
    if (!rows.has(row)) {
      rows.set(row, { pane, row, order, index: pane.lines.length });
      pane.lines.push(rows.get(row));
    }
    rows.get(row)[side] = line;
  }
  let old = 1;
  let next = 1;
  model.ops.forEach((op, order) => {
    if (op.kind === "gap") {
      old = op.oldStart;
      next = op.newStart;
      return;
    }
    if (op.kind !== "+") address("old", old++, order);
    if (op.kind !== "-") address("new", next++, order);
  });

  function at(node) {
    const point = handle.locate(node);
    return point && rows.get(handle.lineAt(point.side, point.line));
  }

  // A DOM range can end just before the first character on the next line.
  // Offset zero inside a later word highlight still belongs to that line.
  function startsLine(node) {
    while (node && !node.classList?.contains("gr-text")) {
      if (node.previousSibling) return false;
      node = node.parentElement;
    }
    return !!node;
  }

  function ranges(current) {
    let a = current;
    let b = current;
    const selection = doc.getSelection();
    if (hasSelection(selection) && selection.rangeCount) {
      const range = selection.getRangeAt(0);
      const start = at(range.startContainer);
      const end = at(range.endContainer);
      if (start || end) {
        if (!start || !end || start.pane !== end.pane) return [];
        if (start.pane === current.pane && start.index <= current.index && current.index <= end.index) {
          // Unified counts operations, including gaps. Split counts source lines on the selected side.
          const distance = unified ? end.order - start.order : (end.old ?? end.new) - (start.old ?? start.new);
          if (distance !== end.index - start.index) return [];
          a = start;
          b = start !== end && range.endOffset === 0 && startsLine(range.endContainer)
            ? end.pane.lines[end.index - 1] : end;
        }
      }
    }
    const choices = [];
    for (const side of ["new", "old"]) {
      // A Unified selection must not silently skip omitted or opposite-side rows.
      if (a[side] && b[side] && (!unified || b[side] - a[side] === b.order - a.order)) {
        choices.push({ side, first: a[side], last: b[side], order: a.order });
      }
    }
    return choices;
  }

  function place(point) {
    const { pane, row } = point;
    if (point === pane.current) return;
    pane.current = point;
    const location = point.new ? "new line " + point.new : "old line " + point.old;
    const label = (options.lineActionLabel || "Line action") + " on " + location;
    pane.button.setAttribute("aria-label", label);
    pane.button.setAttribute("title", label + " · ↑ ↓ to move");
    pane.button.remove();
    row.append(pane.button);
  }

  function hover(event) {
    if (event.buttons) return;
    const point = at(event.target);
    if (!point) return;
    // Scrolling can send pointerover without a pointer move. Reparenting
    // the focused button then would lose the keyboard position.
    if (event.type === "pointerover" && doc.activeElement === point.pane.button) return;
    place(point);
  }

  function move(event) {
    const step = keyStep(event, doc.getSelection());
    if (!step) return;
    event.preventDefault();
    const { pane, index } = at(event.target);
    const point = pane.lines[index + step];
    if (!point) return;
    place(point);
    pane.button.focus({ preventScroll: true });
  }

  function reveal({ currentTarget }) {
    const [top, bottom] = viewport();
    const rect = currentTarget.getBoundingClientRect();
    if (rect.top < top || rect.bottom > bottom) currentTarget.scrollIntoView({ block: "center" });
  }

  const preserve = (event) => event.preventDefault();
  const open = (event) => options.onLineAction(ranges(at(event.currentTarget)));
  for (const pane of panes.values()) {
    pane.button = build(doc, "button", { class: "gr-action", type: "button", "aria-keyshortcuts": "ArrowUp ArrowDown" });
    if (model.digits > 5) pane.button.style.insetInlineStart = `calc(${2 * model.digits}ch + 14px)`;
    pane.button.addEventListener("focus", reveal);
    pane.button.addEventListener("mousedown", preserve);
    pane.button.addEventListener("click", open);
    pane.button.addEventListener("keydown", move);
    place(pane.lines[0]);
  }
  const events = ["pointerover", "pointermove", "pointerup"];
  for (const event of events) root.addEventListener(event, hover);

  return {
    focus(row) {
      const point = rows.get(row);
      if (!point) return false;
      place(point);
      point.pane.button.focus({ preventScroll: true });
      return true;
    },
    dispose() {
      for (const event of events) root.removeEventListener(event, hover);
      for (const { button } of panes.values()) {
        button.removeEventListener("focus", reveal);
        button.removeEventListener("mousedown", preserve);
        button.removeEventListener("click", open);
        button.removeEventListener("keydown", move);
        button.remove();
      }
    },
  };
}

// mount shows a comparison in container. It compares two raw texts { oldName, newName, oldText, newText } itself.
// Prepared edits { oldName, newName, original, edits } and numbered excerpts (see doc.go) keep the supplied changes.
// The options:
// view ("split" or "unified", the reader's first choice), controls (false lets the host own the view buttons),
// paneHeaders (false omits the names above Split), keys
// (false lets the host own focus and Up/Down; the default viewer handles them in the split view only, and a report that
// wants them in both views owns them), scroller (the element that scrolls the comparison, or none for the
// page), stickyInset (the pixels of the viewport top that a sticky host header covers, as a number or a function) and
// onActiveChange(index, count), called for goTo, a key or a change by activate. For prepared input, trackScroll also follows the change
// nearest the visible center and keeps the current line across view switches. onViewChange(view, canSplit) reports
// the effective view and whether the host can offer split. A host may pass prism with languages and
// tokenize(text, grammar) for syntax colors in Split and numbered Unified.
// For full prepared input, formatter(lines) and rendered enable formatted rows (see doc.go).
// setRendered toggles this mode. rendered gives the effective mode and renderError explains a fallback.
// It returns { view, setView, goTo, activate, changes, active, lineAt, locate, rangeText, dispose }. view is the view on show. Texts over a
// limit give Unified alone, with no observer. For raw texts goTo, lineAt and locate work in the split view only. For
// prepared edits they work in both views: goTo(index) makes a change active and centers it, lineAt(side, line) returns
// the row of a one-based line of "old" or "new", and locate(node) returns { side, line } for a node inside a row.
// activate(index) marks a change without scrolling. Even for the current change it records the actual scroll
// position, so a delayed scroll event from a host adjustment leaves the chosen change active. In
// Unified a kept row is on both sides: lineAt gives it for either, and locate names the new line and adds oldLine. They
// return false or null elsewhere. changes counts the blocks on show. Excerpts always use Unified. For prepared edits
// and excerpts, rangeText(side, first, last) gives the exact lines in an inclusive range, or null across a gap.
// With prepared input, onLineAction(ranges) adds a gutter button with lineActionLabel. Each choice is
// { side, first, last, order }. Unified context can offer both sides. A mixed or broken range gives no choices.
// focusLine(side, line) returns focus to the button. setMarkers([{ side, line, element }]) replaces host markers.
// For full prepared input, fold (true or { expanded: Set }) leaves three unchanged lines beside each change.
// Each fold hides at least three lines at either end of the file or at least 20 between changes.
// folds lists { key, lines, expanded }. Reuse the set of open keys across mounts of the same comparison.
// Hidden lines keep their numbers and text. lineAt returns null for them. Selections across them give no choices.
// reveal(side, first, last = first) opens all folds in the inclusive range in one redraw. It returns false for
// an invalid range or missing lines. Look up rows again after expansion.
// anchor() captures the reading position { side, line, offset }. restore(anchor) reveals the line and returns
// whether it could restore the position. When ownsScroll() returns false, width changes skip this restoration.
export function mount(container, comparison, options = {}) {
  const c = comparison;
  const item = options.item ?? "file";
  const prepared = c.original !== undefined || c.edits !== undefined;
  const reduced = c.excerpts !== undefined;
  const raw = c.oldText !== undefined || c.newText !== undefined;
  if ((prepared && reduced) || (raw && (prepared || reduced))) throw new TypeError("comparison inputs cannot be mixed");
  for (const key of ["oldName", "newName"]) {
    if (typeof c[key] !== "string") throw new TypeError(`${key} must be a string`);
  }
  let model = null;
  let oldText = c.oldText;
  let newText = c.newText;
  if (reduced) {
    model = excerptLines(c);
  } else if (prepared) {
    model = preparedLines(c);
    oldText = c.original;
    newText = model.newLines.join("");
  } else {
    for (const key of ["oldText", "newText"]) if (typeof c[key] !== "string") throw new TypeError(`${key} must be a string`);
  }
  const doc = container.ownerDocument;
  const bytes = reduced ? Infinity : displayBytes(maxBytes, oldText, newText);
  const canSplit = bytes <= maxBytes;
  const state = { fits: canSplit, width: contentWidth(container), choice: options.view === "unified" ? "unified" : "split" };
  let view = "";
  let disposed = false;
  let observer = null;
  let resizeFrame;
  let split = null;
  let uni = null;
  let syntax = null;
  let formatted = null;
  let rendered = false;
  let renderError = "";
  let active = -1;
  const foldable = options.fold && model && !reduced ? foldRuns(model) : [];
  const fold = foldable.length
    ? { runs: foldable, expanded: options.fold.expanded instanceof Set ? options.fold.expanded : new Set(), buttons: new Map(), rows: new Map(), toggle: toggleFold }
    : null;
  const root = build(doc, "div", { class: "gr-viewer" });
  // Position action gutters before the first measurement to avoid laying out every row twice.
  if (model && options.onLineAction) root.classList.add("gr-annotated");

  const win = doc.defaultView || globalThis;
  const scroller = options.scroller || null;
  const inset = () => typeof options.stickyInset === "function" ? options.stickyInset() : Number(options.stickyInset) || 0;
  const track = model && options.trackScroll;
  let scrollFrame;
  let lastY;
  let lastTop;

  // Native scroll events can arrive after a jump. Record the actual position,
  // including any clamping at the start or end, to ignore those events.
  function remember() {
    if (!track) return;
    lastY = win.scrollY;
    lastTop = scroller?.scrollTop;
  }

  function scrolled() {
    // Fractional row heights can produce a delayed one-pixel correction.
    // Keep the last position so consecutive small scrolls still add up.
    if (formatted && Math.abs(lastY - win.scrollY) <= 1 && (!scroller || Math.abs(lastTop - scroller.scrollTop) <= 1)) return false;
    const moved = lastY !== win.scrollY || lastTop !== scroller?.scrollTop;
    remember();
    return moved;
  }

  // announce records a new active change and tells the host, whichever view moved it.
  function announce(index, count) {
    active = index;
    if (typeof options.onActiveChange === "function") options.onActiveChange(index, count);
  }

  function markUnified(index) {
    for (const row of uni.changed[active] || []) row.classList.remove("gr-active");
    for (const row of uni.changed[index]) row.classList.add("gr-active");
    announce(index, uni.changed.length);
  }

  function goToUnified(index) {
    if (!Number.isInteger(index) || index < 0 || index >= uni.changed.length) return false;
    const row = uni.changed[index][0];
    if (!scroller) row.scrollIntoView({ block: "center", inline: "nearest" });
    // Center in the visible pane below the sticky header. A bounded jump must
    // leave all ancestor scroll positions alone.
    if (scroller || options.stickyInset) {
      const [first, last] = visibleBounds(win, scroller, inset);
      const rect = row.getBoundingClientRect();
      if (rect.height > 0 && last > first) (scroller || win).scrollBy(0, (rect.top + rect.bottom - first - last) / 2);
    }
    remember();
    markUnified(index);
    return true;
  }

  function unifiedScroll() {
    if (!uni || scrollFrame !== undefined) return;
    scrollFrame = win.requestAnimationFrame(() => {
      scrollFrame = undefined;
      if (!uni || !uni.changed.length || !scrolled()) return;
      const [first, last] = visibleBounds(win, scroller, inset);
      const box = uni.element.getBoundingClientRect();
      if (box.bottom <= first || box.top >= last) return;
      const center = box.top >= first ? box.top : box.bottom <= last ? box.bottom : (first + last) / 2;
      const index = nearestInterval(uni.changed.length, (i) => {
        const rows = uni.changed[i];
        return { start: rows[0].getBoundingClientRect().top, end: rows.at(-1).getBoundingClientRect().bottom };
      }, center);
      if (index !== active) markUnified(index);
    });
  }

  // Capture the source line at the visible center before replacing a layout.
  // Choose the longer side so the middle of a long insertion or removal survives.
  // The anchor is { side, line, offset }, with side 0 for old and 1 for new. A host that asks for it with force gets it
  // without trackScroll.
  function readingPosition(force = false) {
    if (!(force || track) || !model || (!split && !uni)) return null;
    const block = model.blocks[active];
    let side = block && block.old.to - block.old.from > block.new.to - block.new.from ? 0 : 1;
    const candidates = [];
    if (uni) {
      for (const row of uni.rows) {
        if (row.getAttribute("data-old") === null && row.getAttribute("data-new") === null) continue;
        const s = row.getAttribute("data-new") === null ? 0 : 1;
        const line = Number(row.getAttribute(s ? "data-new" : "data-old"));
        candidates.push({ row, side: s, line });
      }
    } else {
      // A file that one side lacks shows rows on the other side only.
      for (const choice of [side, 1 - side]) {
        const rows = split.built.sides[choice];
        for (let i = 0; i < rows.length - 1; i++) if (rows[i]) candidates.push({ row: rows[i], side: choice, line: i + 1 });
        if (candidates.length) break;
      }
    }
    if (!candidates.length) return null;
    const [first, last] = visibleBounds(win, scroller, inset);
    const center = (first + last) / 2;
    const index = nearestInterval(candidates.length, (i) => {
      const row = candidates[i].row.getBoundingClientRect();
      return { start: row.top, end: row.bottom };
    }, center);
    const found = candidates[index];
    const rect = found.row.getBoundingClientRect();
    if (rect.height <= 0 || rect.top >= last || rect.bottom <= first) return null;
    return { side: found.side, line: found.line, offset: (rect.top + rect.bottom) / 2 - center };
  }
  const content = build(doc, "div", { class: "gr-content" });
  let splitButton = null;
  let unifiedButton = null;

  let actions;
  let markers = [];
  let holders = [];

  function drawMarkers() {
    root.classList.toggle("gr-annotated", !!actions || markers.length > 0);
    for (const holder of holders) holder.remove();
    holders = [];
    for (const { side, line, element } of markers) {
      const row = handle.lineAt(side, line);
      if (!row) continue;
      const holder = build(doc, "span", { class: "gr-marker gr-marker-" + side }, [element]);
      if (model.digits > 5 && side === "new") holder.style.insetInlineStart = `calc(${model.digits}ch + 12px)`;
      row.append(holder);
      holders.push(holder);
    }
  }

  function viewMarkup(index) {
    if (disposed || !rendered) return;
    if (options.onViewMarkup) options.onViewMarkup(index);
    else {
      handle.setRendered(false);
      handle.goTo(index);
    }
  }

  function enableRendering(value) {
    if (value && prepared && canSplit && options.formatter && !formatted && !renderError) {
      try {
        formatted = formatComparison(model, options.formatter, viewMarkup);
      } catch {
        // A broken formatter leaves both sides in source view.
      }
      if (!formatted) renderError = "Formatting unavailable. Showing source.";
    }
    rendered = !!(value && formatted);
  }

  function update() {
    const next = viewFor(state);
    if (splitButton) {
      if (state.fits && state.width >= splitMinWidth) splitButton.removeAttribute("disabled");
      else splitButton.setAttribute("disabled", "");
    }
    const available = state.fits && state.width >= splitMinWidth;
    if (next !== view || state.available !== available) options.onViewChange?.(next, available);
    state.available = available;
    if (next === view) return;
    // A host that scrolls by itself can refuse the restore, which also skips the capture.
    const anchor = track && options.ownsScroll?.() === false ? null : readingPosition();
    view = next;
    if (splitButton) {
      splitButton.setAttribute("aria-pressed", String(view === "split"));
      unifiedButton.setAttribute("aria-pressed", String(view === "unified"));
    }
    redraw(anchor);
  }

  // redraw replaces the layout of the view on show, and restores the anchor when there is one.
  function redraw(anchor) {
    actions?.dispose();
    if (split) split.ctrl.dispose();
    split = null;
    uni = null;
    render(anchor);
    if (model && options.onLineAction) actions = lineActions(root, handle, model, options, () => visibleBounds(win, scroller, inset));
    drawMarkers();
  }

  const sideName = (side) => (side ? "new" : "old");

  // A click keeps the button under the pointer. Programmatic reveals use
  // the source line instead, as do changes of view and width.
  function toggleFold(key) {
    if (disposed) return;
    const before = fold.rows.get(key).getBoundingClientRect().top;
    if (fold.expanded.has(key)) fold.expanded.delete(key);
    else fold.expanded.add(key);
    redraw(null);
    split?.ctrl.measureNow();
    const moved = fold.rows.get(key).getBoundingClientRect().top - before;
    if (moved) (scroller || win).scrollBy(0, moved);
    remember();
    fold.buttons.get(key).focus({ preventScroll: true });
  }

  // placeAnchor scrolls the view on show to put the anchor line where it was.
  function placeAnchor(anchor) {
    if (uni) {
      const row = (anchor.side ? uni.newRows : uni.oldRows).get(anchor.line)?.row;
      if (!row) return false;
      const rect = row.getBoundingClientRect();
      const [first, last] = visibleBounds(win, scroller, inset);
      (scroller || win).scrollBy(0, (rect.top + rect.bottom - first - last) / 2 - anchor.offset);
    } else if (!split || !split.ctrl.restore(anchor)) {
      return false;
    }
    remember();
    return true;
  }

  function render(anchor) {
    fold?.buttons.clear();
    fold?.rows.clear();
    if (view === "unified" && !model) {
      content.replaceChildren(unifiedView(doc, { oldName: c.oldName, newName: c.newName, oldText, newText }));
      return;
    }
    // Raw Unified can stay a plain patch for the entire mount. Prepare
    // both sides on first use and cache even failed tokenizations.
    const format = rendered ? formatted : null;
    if (!format && !syntax && bytes <= maxSyntaxBytes && options.prism) {
      syntax = {
        old: tokenize(options.syntaxPaths?.old ?? c.oldName, oldText, options.prism),
        new: tokenize(options.syntaxPaths?.new ?? c.newName, newText, options.prism),
      };
    }
    if (view === "unified") {
      const built = preparedUnified(doc, model, syntax, fold, format, item, options.comparisonLabels ? c : null);
      content.replaceChildren(built.element);
      uni = built;
      for (const row of built.changed[active] || []) row.classList.add("gr-active");
      if (anchor) placeAnchor(anchor);
      remember();
      return;
    }
    const lines = model ? { a: model.oldLines, b: model.newLines, blocks: model.blocks } : rawLines(oldText, newText);
    const built = splitView(doc, c, lines, syntax, fold, options.comparisonLabels || options.paneHeaders !== false, format, item);
    content.replaceChildren(built.element);
    const ctx = {
      // Restoring a formatted line measures Split synchronously. A
      // shorter document can clamp the scroll during that measurement.
      win, scroller, inset, remember, scrolled: track && !formatted ? scrolled : null,
      keys: options.keys !== false,
      active,
      changed: (index) => announce(index, built.blocks.length),
    };
    split = { built, ctrl: mountSplit(doc, built, ctx) };
    remember();
    if (anchor) placeAnchor(anchor);
    if (track) ctx.scrolled = scrolled;
  }

  function choose(choice) {
    return () => {
      state.choice = choice;
      update();
    };
  }

  const chooseSplit = choose("split");
  const chooseUnified = choose("unified");
  if (options.controls !== false) {
    splitButton = build(doc, "button", { type: "button", class: "gr-button", "aria-pressed": "false" }, ["Side by side"]);
    unifiedButton = build(doc, "button", { type: "button", class: "gr-button", "aria-pressed": "false" }, ["Unified"]);
    splitButton.addEventListener("click", chooseSplit);
    unifiedButton.addEventListener("click", chooseUnified);
    root.append(build(doc, "div", { class: "gr-controls" }, [splitButton, unifiedButton]));
  }
  root.append(content);
  container.append(root);

  if (track) {
    win.addEventListener("scroll", unifiedScroll, { passive: true });
    scroller?.addEventListener("scroll", unifiedScroll, { passive: true });
  }
  if (state.fits && typeof ResizeObserver === "function") {
    observer = new ResizeObserver((entries) => {
      if (disposed || !entries.length) return;
      state.width = entries[entries.length - 1].contentRect.width;
      if (resizeFrame !== undefined) return;
      // Changing layouts can resize this same container. When the host
      // restores the formatted line, redraw outside the observer callback.
      if (formatted && viewFor(state) !== view && options.ownsScroll?.() === false) {
        resizeFrame = win.requestAnimationFrame(() => {
          resizeFrame = undefined;
          if (!disposed) update();
        });
      } else update();
    });
    observer.observe(container);
  }

  const handle = {
    focusLine(side, line) {
      return actions?.focus(handle.lineAt(side, line)) ?? false;
    },
    setMarkers(entries) {
      if (!model || disposed) return;
      markers = entries;
      drawMarkers();
    },
    get rendered() {
      return rendered;
    },
    get renderError() {
      return renderError;
    },
    setRendered(value) {
      if (disposed) return false;
      const before = rendered;
      enableRendering(value);
      if (rendered !== before) {
        const atStart = (scroller?.scrollTop ?? win.scrollY) <= 0;
        redraw(atStart || options.ownsScroll?.() === false ? null : readingPosition(true));
      }
      return rendered;
    },
    get view() {
      return view;
    },
    get lineCounts() {
      if (!prepared) return;
      let additions = 0;
      let removals = 0;
      for (const block of model.blocks) {
        additions += block.new.to - block.new.from;
        removals += block.old.to - block.old.from;
      }
      return { additions, removals };
    },
    get changes() {
      return split ? split.built.blocks.length : uni ? uni.changed.length : 0;
    },
    get active() {
      return active;
    },
    activate(index) {
      if (!Number.isInteger(index) || index < 0 || index >= handle.changes) return false;
      remember();
      if (index !== active) {
        if (split) {
          split.ctrl.markActive(index);
          announce(index, handle.changes);
        } else markUnified(index);
      }
      return true;
    },
    goTo(index) {
      return split ? split.ctrl.goTo(index) : uni ? goToUnified(index) : false;
    },
    lineAt(side, line) {
      if (side !== "old" && side !== "new") return null;
      if (uni) return (side === "old" ? uni.oldRows : uni.newRows).get(line)?.row || null;
      const rows = split && split.built.sides[side === "old" ? 0 : 1];
      return rows && Number.isInteger(line) && line >= 1 && line < rows.length ? rows[line - 1] || null : null;
    },
    get folds() {
      return fold ? fold.runs.map((run) => ({ key: run.key, lines: run.hidden, expanded: fold.expanded.has(run.key) })) : [];
    },
    reveal(side, first, last = first) {
      if (!model || disposed || (side !== "old" && side !== "new")) return false;
      if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first) return false;
      if (reduced) return handle.rangeText(side, first, last) !== null;
      if (last > (side === "old" ? model.oldLines : model.newLines).length) return false;
      let changed = false;
      for (const run of fold?.runs || []) {
        if (run[side].from >= last) break;
        if (run[side].to < first || fold.expanded.has(run.key)) continue;
        fold.expanded.add(run.key);
        changed = true;
      }
      if (changed) redraw(readingPosition(true));
      return true;
    },
    anchor() {
      const found = disposed ? null : readingPosition(true);
      return found && { side: sideName(found.side), line: found.line, offset: found.offset };
    },
    restore(anchor) {
      if (!model || disposed || !anchor || (anchor.side !== "old" && anchor.side !== "new")) return false;
      if (!Number.isSafeInteger(anchor.line) || !Number.isFinite(anchor.offset) || !handle.reveal(anchor.side, anchor.line)) return false;
      return placeAnchor({ side: anchor.side === "new" ? 1 : 0, line: anchor.line, offset: anchor.offset });
    },
    rangeText(side, first, last) {
      if (!model || disposed || (side !== "old" && side !== "new")) return null;
      if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first) return null;
      const lines = side === "old" ? model.oldLines : model.newLines;
      // Without gaps, a line number is its index, whether or not a fold hides its row.
      if (!uni || !reduced) return last <= lines.length ? lines.slice(first - 1, last).join("") : null;
      const rows = side === "old" ? uni.oldRows : uni.newRows;
      const start = rows.get(first);
      const end = rows.get(last);
      // A gap consumes file numbers without consuming visible indices.
      if (!start || !end || end.index - start.index !== last - first) return null;
      return lines.slice(start.index, end.index + 1).join("");
    },
    locate(node) {
      // A Text node, as a selection gives, has no closest, so it starts from its parent element.
      const from = node && !node.closest && node.parentElement ? node.parentElement : node;
      if (!from || !from.closest) return null;
      if (uni) {
        const row = from.closest(".gr-urow");
        if (!row || !uni.element.contains(row)) return null;
        const old = row.getAttribute("data-old");
        const now = row.getAttribute("data-new");
        if (now === null) return { side: "old", line: Number(old) };
        return old === null ? { side: "new", line: Number(now) } : { side: "new", line: Number(now), oldLine: Number(old) };
      }
      const row = split ? from.closest(".gr-line") : null;
      if (!row || !split.built.element.contains(row)) return null;
      return { side: row.classList.contains("gr-old") ? "old" : "new", line: Number(row.getAttribute("data-index")) + 1 };
    },
    setView(choice) {
      if (choice !== "split" && choice !== "unified") throw new RangeError(`unknown view ${choice}`);
      if (!disposed) {
        state.choice = choice;
        update();
      }
      return view;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (observer) observer.disconnect();
      if (resizeFrame !== undefined) win.cancelAnimationFrame(resizeFrame);
      actions?.dispose();
      actions = null;
      markers = [];
      drawMarkers();
      if (track) {
        win.removeEventListener("scroll", unifiedScroll);
        scroller?.removeEventListener("scroll", unifiedScroll);
        if (scrollFrame !== undefined) win.cancelAnimationFrame(scrollFrame);
      }
      if (split) split.ctrl.dispose();
      split = null;
      uni = null;
      syntax = null;
      formatted = null;
      rendered = false;
      if (splitButton) {
        splitButton.removeEventListener("click", chooseSplit);
        unifiedButton.removeEventListener("click", chooseUnified);
      }
      root.remove();
    },
  };
  enableRendering(options.rendered);
  update();
  return handle;
}
