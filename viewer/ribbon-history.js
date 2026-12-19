function element(doc, tag, className, text) {
  const node = doc.createElement(tag);
  node.setAttribute("class", className);
  if (text !== undefined) node.append(text);
  return node;
}

function button(doc, className, text) {
  const node = element(doc, "button", className, text);
  node.setAttribute("type", "button");
  return node;
}

// The host supplies ordered entries and owns the selection.
export function mountTimeline(container, initial, { onSelect } = {}) {
  const doc = container.ownerDocument;
  const root = element(doc, "div", "gr-timeline");
  const viewport = element(doc, "div", "gr-timeline-scroll");
  const track = element(doc, "div", "gr-timeline-track");
  viewport.append(track);
  root.append(viewport);
  container.replaceChildren(root);

  let marks = [];
  let days = [];
  let disposed = false;

  function clearMarks() {
    for (const { node, choose } of marks) node.removeEventListener("click", choose);
    for (const { node, choose } of days) node.removeEventListener("click", choose);
    marks = [];
    days = [];
    track.replaceChildren();
  }

  function update({ entries, range, focus }) {
    if (disposed) return;
    const active = marks.find(({ node }) => node === doc.activeElement)?.id;
    const offset = viewport.scrollLeft;
    clearMarks();
    const first = entries.findIndex(({ id }) => id === range?.first);
    const last = entries.findIndex(({ id }) => id === range?.last);
    let day;
    let group;
    entries.forEach((entry, index) => {
      if (group === undefined || day !== entry.day) {
        day = entry.day;
        group = element(doc, "div", "gr-timeline-group");
        const node = button(doc, "gr-timeline-day", day);
        const run = { node, first: entry.id, last: entry.id };
        run.choose = () => onSelect?.({ first: run.first, last: run.last });
        node.addEventListener("click", run.choose);
        days.push(run);
        group.append(node);
        track.append(group);
      }
      days.at(-1).last = entry.id;
      const node = button(doc, "gr-timeline-mark", entry.label);
      node.setAttribute("title", entry.subject);
      node.setAttribute("aria-label", [entry.label, entry.day, entry.subject].join(", "));
      node.setAttribute("aria-pressed", first >= 0 && index >= first && index <= last);
      if (entry.id === focus) node.setAttribute("aria-current", "true");
      const choose = () => onSelect?.({ first: entry.id, last: entry.id });
      node.addEventListener("click", choose);
      marks.push({ node, choose, id: entry.id });
      group.append(node);
    });
    viewport.scrollLeft = offset;
    marks.find(({ id }) => id === active)?.node.focus({ preventScroll: true });
  }

  update(initial);
  return {
    update,
    dispose() {
      if (disposed) return;
      disposed = true;
      clearMarks();
      root.remove();
    },
  };
}
