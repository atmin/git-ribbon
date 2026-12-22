// Each report owns its saved comments and one open draft. IDs also give the
// creation order for comments on the same row. All stored fields are primitives.
export function createReview() {
  const saved = new Map();
  let nextID = 1;
  let draft = null;
  let pending = null;
  let unexported = false;

  function list() {
    return [...saved.values()].sort(commentOrder);
  }

  function begin(from, to, rangeText) {
    return !draft && setRange(from, to, rangeText, "");
  }

  // A file comment has no range, side, row or excerpt, so a binary file can
  // carry one. Any number can share a file.
  function beginFile(ordinal) {
    if (draft || !Number.isSafeInteger(ordinal) || ordinal < 0) return false;
    draft = Object.freeze({ id: null, ordinal, file: true, text: "" });
    return true;
  }

  // A context row may have two addresses. Keep the current draft until
  // the other side has supplied its excerpt.
  function switchSide(from, to, rangeText) {
    if (draft?.id !== null || draft.file || draft.ordinal !== from?.ordinal || draft.order !== from.order) return false;
    return setRange(from, to, rangeText, draft.text);
  }

  // The host supplies the first row's order in the comparison. The viewer
  // checks that every line on this side is present, even in numbered excerpts.
  function setRange(from, to, rangeText, text) {
    if (!from || !to) return false;
    const { ordinal, side, line: first, order } = from;
    const last = to.line;
    if (ordinal !== to.ordinal || side !== to.side || (side !== "old" && side !== "new") ||
        ![ordinal, first, last, order].every(Number.isSafeInteger) ||
        ordinal < 0 || first < 1 || last < first || order < 0) return false;
    const excerpt = rangeText(side, first, last);
    if (typeof excerpt !== "string" || !excerpt) return false;
    // A selected string can be a slice backed by the whole source file.
    draft = Object.freeze({ id: null, ordinal, side, first, last, order, excerpt: structuredClone(excerpt), text });
    return true;
  }

  function edit(id) {
    if (draft || !saved.has(id)) return false;
    draft = saved.get(id);
    return true;
  }

  function write(text) {
    if (draft && typeof text === "string") draft = Object.freeze({ ...draft, text });
  }

  function cancel() {
    draft = null;
  }

  function changed() {
    pending = null;
    unexported = saved.size > 0;
  }

  function save() {
    if (!draft || !draft.text.trim()) return null;
    const comment = Object.freeze({ ...draft, id: draft.id ?? nextID++ });
    if (comment.text !== saved.get(comment.id)?.text) {
      saved.set(comment.id, comment);
      changed();
    }
    cancel();
    return comment;
  }

  function remove(id) {
    if (draft || !saved.delete(id)) return false;
    changed();
    return true;
  }

  // A clipboard write or manual confirmation can finish during a later edit.
  // Immutable snapshots identify the saved revision independently of the draft.
  function snapshot() {
    if (!saved.size || draft) return null;
    pending ??= Object.freeze({ comments: Object.freeze(list()) });
    return pending;
  }

  function acknowledge(copy) {
    if (!pending || copy !== pending) return false;
    unexported = false;
    return true;
  }

  return {
    begin, beginFile, switchSide, edit, write, save, cancel, remove, list, snapshot, acknowledge,
    get draft() { return draft; },
    get count() { return saved.size; },
    get canCopy() { return saved.size > 0 && !draft; },
    get dirty() {
      return unexported || (draft !== null && draft.text !== (saved.get(draft.id)?.text ?? ""));
    },
  };
}

// File comments come first in creation order, then the line comments.
function commentOrder(a, b) {
  return a.ordinal - b.ordinal || !a.file - !b.file ||
    (a.file ? a.id - b.id : a.order - b.order || (a.side === b.side ? a.id - b.id : a.side === "old" ? -1 : 1));
}

function backticks(text, minimum) {
  let size = minimum;
  for (const run of text.matchAll(/`+/g)) size = Math.max(size, run[0].length + 1);
  return "`".repeat(size);
}

// JSON quoting distinguishes literal backslashes, tabs, line breaks and edge
// spaces. Escape invisible direction controls, too. The span can contain ticks.
function reviewName(text) {
  if (!/^[\p{L}\p{M}\p{N}._/-]+$/u.test(text)) {
    text = JSON.stringify(text).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) =>
      char.split("").map((unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""));
  }
  const ticks = backticks(text, 1);
  return ticks + text + ticks;
}

// Only the index and retained excerpts are needed. Never reopen a file to copy.
export function formatReview({ scope, files }, comments) {
  const { kind, title, left, right, leftEmpty, leftTree, rightTree, leftMergeBase, unborn } = scope;
  const commit = !kind && right && title === "Commit " + right.slice(0, 7);
  const local = kind === "working" || kind === "staged";
  const named = local && left && !leftEmpty;
  const name = commit ? right.slice(0, 7) : right || named ? reviewName(title) : title;
  const sections = ["# Review of " + name];
  let leftLabel = "";
  if (leftEmpty) leftLabel = "empty tree ";
  else if (kind === "merge-base" || leftMergeBase) leftLabel = "merge base ";
  else if (leftTree) leftLabel = "tree ";
  if (local) {
    const from = !left ? "the index" : leftLabel + reviewName(left);
    const to = kind === "staged" ? "the index" : "the working tree";
    sections.push("From " + from + " to " + to + ".");
  } else if (right) {
    const rightLabel = rightTree ? "tree " : "";
    sections.push("From " + leftLabel + reviewName(left) + " to " + rightLabel + reviewName(right) + ".");
  } else {
    sections.push(unborn ? "Empty tree " + reviewName(left) + " (unborn HEAD)." : "HEAD " + reviewName(left) + ".");
  }
  let ordinal;
  for (const comment of [...comments].sort(commentOrder)) {
    if (ordinal !== comment.ordinal) {
      ordinal = comment.ordinal;
      const { oldName, newName } = files[ordinal];
      sections.push("## " + (oldName === newName ? reviewName(newName) : reviewName(oldName) + " → " + reviewName(newName)));
    }
    if (comment.file) {
      sections.push("### File comment", comment.text);
      continue;
    }
    const { side, first, last, excerpt, text } = comment;
    const label = side === "old" ? "Old" : "New";
    sections.push("### " + label + (first === last ? " line " + first : " lines " + first + "–" + last));
    const fence = backticks(excerpt, 3);
    const newline = excerpt.endsWith("\n");
    sections.push(fence + "\n" + excerpt + (newline ? "" : "\n") + fence);
    if (!newline) sections.push("*No newline at end of file.*");
    sections.push(text);
  }
  return sections.join("\n\n") + "\n";
}
