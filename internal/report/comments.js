// Each report owns its saved comments and one open draft. IDs also give the
// creation order for comments on the same row. All stored fields are primitives.
export function createReview() {
  const saved = new Map();
  let nextID = 1;
  let draft = null;
  let pending = null;
  let unexported = false;

  function list() {
    return [...saved.values()].sort((a, b) =>
      a.ordinal - b.ordinal || a.order - b.order ||
      (a.side === b.side ? a.id - b.id : a.side === "old" ? -1 : 1));
  }

  function begin(from, to, rangeText) {
    return !draft && setRange(from, to, rangeText, "");
  }

  // A context row may have two addresses. Keep the current draft until
  // the other side has supplied its excerpt.
  function switchSide(from, to, rangeText) {
    if (draft?.id !== null || draft.ordinal !== from?.ordinal || draft.order !== from.order) return false;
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
    begin, switchSide, edit, write, save, cancel, remove, list, snapshot, acknowledge,
    get draft() { return draft; },
    get count() { return saved.size; },
    get canCopy() { return saved.size > 0 && !draft; },
    get dirty() {
      return unexported || (draft !== null && draft.text !== (saved.get(draft.id)?.text ?? ""));
    },
  };
}
