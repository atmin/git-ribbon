const versions = [
  { id: "doc:draft", day: "2025-03-03", label: "Draft", subject: "Start the guide", parent: null },
  { id: "doc:approved", day: "2025-03-04", label: "Approved", subject: "Approve the draft", parent: "doc:draft", committer: "Guide editors" },
  { id: "doc:retained", day: "2025-03-04", label: "Retained", subject: "Retain a separate draft", parent: "doc:draft" },
  { id: "doc:imported", day: "2025-03-05", label: "Imported", subject: "Import from another library", parent: "archive:original" },
  { id: "doc:published", day: "2025-03-06", label: "Published", subject: "Publish the retained draft", parent: "doc:retained" },
];
const initialRange = { first: "doc:approved", last: "doc:published" };
const clauses = Array.from({ length: 28 }, (_, i) => "Clause " + (i + 1) + "\n").join("");
const files = new Map(versions.map(({ id }) => {
  const name = id.slice("doc:".length);
  const rulesVersion = name === "retained" ? "draft" : name;
  return [id, {
    "guide.txt": "Field guide\nStatus: " + name + "\nPurpose: record the decision.\n",
    "rules.txt": "Target: " + rulesVersion + "\n" + clauses + "Service: " + rulesVersion + "\n",
  }];
}));
const entries = versions.map(({ id, day, label, subject, committer }) => ({ id, day, label, subject, committer }));
const byID = new Map(versions.map((version) => [version.id, version]));

export function mountExample(ui, { mount, mountTimeline, mountCommitList }) {
  let model = { entries, range: initialRange, focus: null };
  let comparison;
  let current;
  let selected;
  let fileButtons = [];
  let disposed = false;
  let baseline = null;
  let marksEnabled = true;
  const readingPositions = new Map();
  const timeline = ui.timeline && mountTimeline(ui.timeline, model, { onSelect(range) {
    show({ ...model, range, focus: null });
  } });
  const list = ui.commits && mountCommitList(ui.commits, model, { onInspect(focus) {
    show({ ...model, focus });
  } });
  const marks = timeline && ui.marks;

  function updateTimeline() {
    if (!timeline) return;
    const ids = marksEnabled && selected ? versions.filter(({ id, parent }) => {
      const before = parent === null ? {} : files.get(parent);
      return before && before[selected] !== files.get(id)[selected];
    }).map(({ id }) => id) : undefined;
    timeline.update({ ...model, highlights: ids && { ids, label: selected } });
  }

  function toggleMarks() {
    marksEnabled = !marksEnabled;
    marks.setAttribute("aria-pressed", marksEnabled);
    updateTimeline();
  }

  function showFile(name) {
    comparison?.dispose();
    comparison = undefined;
    ui.diff?.replaceChildren();
    selected = name;
    updateTimeline();
    for (const { path, node } of fileButtons) {
      if (path === name) node.setAttribute("aria-current", "true");
      else node.removeAttribute("aria-current");
    }
    const { before, after } = current;
    if (ui.diff && name) {
      comparison = mount(ui.diff, {
        oldName: name, newName: name, oldText: before[name] ?? "", newText: after[name] ?? "",
      }, { scroller: ui.panel ?? undefined });
    }
  }

  function clearFiles() {
    for (const { node, choose } of fileButtons) node.removeEventListener("click", choose);
    fileButtons = [];
    ui.files?.replaceChildren();
  }

  function show(next) {
    if (disposed) return;
    if (current && selected) {
      readingPositions.set(current.key, { name: selected, top: ui.panel?.scrollTop ?? 0, view: comparison?.view });
    }
    model = next;
    list?.update(model);
    const { first, last } = model.range;
    const count = entries.findIndex(({ id }) => id === last) - entries.findIndex(({ id }) => id === first) + 1;
    const key = model.focus ?? JSON.stringify([first, last, baseline]);
    const start = byID.get(model.focus ?? first);
    const previous = model.focus ? start.parent : baseline ?? start.parent;
    const before = previous === null ? {} : files.get(previous);
    const after = files.get(model.focus ?? last);
    const paths = before && Object.keys({ ...before, ...after }).filter((name) => before[name] !== after[name]);
    const saved = readingPositions.get(key);
    current = { key, before, after };
    if (ui.all) {
      ui.all.hidden = model.focus === null;
      ui.all.replaceChildren("All " + count + " versions");
    }
    if (ui.pin) {
      ui.pin.disabled = model.focus !== null;
      ui.pin.setAttribute("aria-pressed", baseline !== null);
    }
    const label = byID.get(first).label + " through " + byID.get(last).label;
    ui.rangeLabel?.replaceChildren(model.focus
      ? "Inspecting " + byID.get(model.focus).label
      : label + (baseline ? " against " + byID.get(baseline).label : ""));

    clearFiles();
    for (const path of paths ?? []) {
      if (!ui.files) break;
      const node = ui.files.ownerDocument.createElement("button");
      node.setAttribute("type", "button");
      node.append(path);
      const choose = () => {
        showFile(path);
        if (ui.panel) ui.panel.scrollTop = 0;
      };
      node.addEventListener("click", choose);
      ui.files.append(node);
      fileButtons.push({ path, node, choose });
    }
    showFile(paths?.includes(saved?.name) ? saved.name : paths?.[0]);
    if (!selected) ui.diff?.replaceChildren(before ? "No changes in this comparison." : "The previous version is unavailable.");
    if (saved?.view) comparison?.setView(saved.view);
    if (ui.panel) ui.panel.scrollTop = saved?.top ?? 0;
  }

  const showAll = () => show({ ...model, focus: null });
  function togglePin() {
    baseline = baseline ? null : "doc:draft";
    showAll();
  }

  ui.all?.addEventListener("click", showAll);
  ui.pin?.addEventListener("click", togglePin);
  marks?.addEventListener("click", toggleMarks);
  show(model);

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      ui.all?.removeEventListener("click", showAll);
      ui.pin?.removeEventListener("click", togglePin);
      marks?.removeEventListener("click", toggleMarks);
      clearFiles();
      comparison?.dispose();
      timeline?.dispose();
      list?.dispose();
      ui.diff?.replaceChildren();
    },
  };
}
