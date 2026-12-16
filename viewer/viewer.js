// The raw text comparison of the Git Ribbon viewer. The line, word and Unified algorithms are copied from memcore
// (internal/wiki/static/diff.js at revision 2de07e8, see doc.go). This file touches no DOM and imports nothing, so
// node --test loads it as an ES module. A combined inline module can drop the "export " prefixes and keep the rest.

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
  const ops = diffOps(a, b);
  const blocks = [];
  let o = 0;
  let n = 0;
  let left = budget;
  let spent = false;
  for (let i = 0; i < ops.length; ) {
    if (ops[i].kind === " ") {
      o++;
      n++;
      i++;
      continue;
    }
    const old = { from: o, to: o };
    const now = { from: n, to: n };
    for (; i < ops.length && ops[i].kind !== " "; i++) {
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

// The limits of a full comparison, copied from memcore (internal/wiki/static/tokens.js at 2de07e8). A text counts one
// line, plus one for each line feed.
export const maxBytes = 262144;
export const maxLines = 10000;

// splitMinWidth is the least width in pixels that shows both sides.
export const splitMinWidth = 720;

// fits measures text against the limits: { lines, linesFit, bytesFit }. It counts the line feeds in one scan, with no
// array. It encodes the text only when its length could fit, since each UTF-16 unit takes one byte or more.
export function fits(text) {
  let lines = 1;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) lines++;
  const bytesFit = text.length <= maxBytes && new TextEncoder().encode(text).byteLength <= maxBytes;
  return { lines, linesFit: lines <= maxLines, bytesFit };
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

// textRuns returns the children of the text of a line: the line without its newline, with a span for each changed run.
// The kind is del or add. The runs are null for a line with no word marks.
function textRuns(doc, line, runs, kind) {
  const body = line.endsWith("\n") ? line.slice(0, -1) : line;
  if (!runs) return [body];
  const out = [];
  let left = body.length;
  for (const run of runs) {
    const text = run.text.slice(0, left);
    left -= text.length;
    if (text === "") continue;
    out.push(run.changed ? build(doc, "span", { class: `gr-word gr-word-${kind}` }, [text]) : text);
  }
  return out;
}

// splitSide returns the column of one side: a row for each line. info has the kind and the runs of the lines that a
// block changes. The number and the sign are empty elements that the style draws from data attributes, so a copy of
// the source leaves them out.
function splitSide(doc, side, lines, info) {
  const sign = side === "old" ? "-" : "+";
  const word = side === "old" ? "del" : "add";
  const rows = lines.map((line, i) => {
    const at = info.get(i);
    const kind = at ? at.kind : "same";
    const label = kind === "chg" ? (side === "old" ? "Changed, old line" : "Changed, new line") : side === "old" ? "Removed line" : "Added line";
    const num = build(doc, "span", { class: "gr-num", "data-n": String(i + 1), "aria-hidden": "true" });
    const mark = kind === "same"
      ? build(doc, "span", { class: "gr-sign", "data-sign": " ", "aria-hidden": "true" })
      : build(doc, "span", { class: "gr-sign", "data-sign": sign, role: "img", "aria-label": label });
    const kids = [num, mark, build(doc, "span", { class: "gr-text" }, textRuns(doc, line, at ? at.runs : null, word))];
    if (!line.endsWith("\n")) kids.push(build(doc, "span", { class: "gr-eof" }, ["No newline at end of file"]));
    const attrs = { class: `gr-line gr-${side} gr-${kind}`, "data-index": String(i) };
    if (at) attrs["data-block"] = String(at.block);
    return build(doc, "div", attrs, kids);
  });
  return build(doc, "div", { class: `gr-side gr-${side}-side` }, rows);
}

// splitView returns the element of the two columns of the raw texts.
function splitView(doc, c) {
  const a = splitLines(c.oldText);
  const b = splitLines(c.newText);
  const oldInfo = new Map();
  const newInfo = new Map();
  changeBlocks(a, b).forEach((block, index) => {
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
  return build(doc, "div", { class: "gr-split" }, [
    build(doc, "div", { class: "gr-head" }, [build(doc, "span", { class: "gr-name" }, [c.oldName]), build(doc, "span", { class: "gr-name" }, [c.newName])]),
    build(doc, "div", { class: "gr-body" }, [
      splitSide(doc, "old", a, oldInfo),
      build(doc, "div", { class: "gr-gap", "aria-hidden": "true" }),
      splitSide(doc, "new", b, newInfo),
    ]),
  ]);
}

// unifiedView returns the raw Unified patch, one row for each line, with three lines of context.
function unifiedView(doc, c) {
  const rows = diffRows(c.oldName, c.newName, c.oldText, c.newText);
  const pre = build(doc, "pre", { class: "gr-diff" }, rows.map((row) => build(doc, "span", { class: `gr-row gr-${row.kind}` }, [row.text + "\n"])));
  return rows.length ? pre : build(doc, "div", { class: "gr-plain" }, [pre, build(doc, "p", { class: "gr-empty" }, ["No differences."])]);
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

// mount shows the comparison of two raw texts { oldName, newName, oldText, newText } in container. The options:
// view ("split" or "unified", the reader's first choice), and controls (false lets the host own the view buttons).
// It returns { view, setView, dispose }. view is the view on show. Texts over a limit give Unified alone, with no
// observer.
export function mount(container, comparison, options = {}) {
  const c = comparison;
  for (const key of ["oldName", "newName", "oldText", "newText"]) {
    if (typeof c[key] !== "string") throw new TypeError(`${key} must be a string`);
  }
  const doc = container.ownerDocument;
  const a = fits(c.oldText);
  const b = fits(c.newText);
  const state = { fits: a.linesFit && a.bytesFit && b.linesFit && b.bytesFit, width: contentWidth(container), choice: options.view === "unified" ? "unified" : "split" };
  let view = "";
  let disposed = false;
  let observer = null;
  const root = build(doc, "div", { class: "gr-viewer" });
  const content = build(doc, "div", { class: "gr-content" });
  let splitButton = null;
  let unifiedButton = null;

  function update() {
    const next = viewFor(state);
    if (splitButton) {
      if (state.fits && state.width >= splitMinWidth) splitButton.removeAttribute("disabled");
      else splitButton.setAttribute("disabled", "");
    }
    if (next === view) return;
    view = next;
    if (splitButton) {
      splitButton.setAttribute("aria-pressed", String(view === "split"));
      unifiedButton.setAttribute("aria-pressed", String(view === "unified"));
    }
    content.replaceChildren(view === "split" ? splitView(doc, c) : unifiedView(doc, c));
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
  update();
  container.append(root);

  if (state.fits && typeof ResizeObserver === "function") {
    observer = new ResizeObserver((entries) => {
      if (disposed || !entries.length) return;
      state.width = entries[entries.length - 1].contentRect.width;
      update();
    });
    observer.observe(container);
  }

  return {
    get view() {
      return view;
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
      if (splitButton) {
        splitButton.removeEventListener("click", chooseSplit);
        unifiedButton.removeEventListener("click", chooseUnified);
      }
      root.remove();
    },
  };
}
