const terms = { entry: "version", entries: "versions", item: "document", items: "documents" };
const guideID = "doc:guide,1";
const catalogID = "doc:catalog";
const versions = [
  { id: "draft,A", day: "2026-03-01", label: "A", subject: "<Draft> field guide", committer: "Lake team" },
  { id: "retained:B", day: "2026-03-02", label: "B", subject: "Retained on the survey branch", committer: "Survey team" },
  { id: "publish/C", day: "2026-03-02", label: "C", subject: "Published and moved the guide", committer: "Lake team",
    message: "Move the guide into the manual so survey teams can find it." },
  { id: "import,D", day: "2026-03-03", label: "D", subject: "Imported with a purged parent", committer: "Archive team" },
  { id: "verified", day: "2026-03-04", label: "E", subject: "Verified without a text change", committer: "Lake team" },
];

export function libraryModel(key = "draft") {
  return { key, entries: versions, range: { first: versions[0].id, last: versions[2].id }, focus: null };
}

const logLines = Array.from({ length: 38 }, (_, index) => "Site " + (index + 1) + " keeps its observation date.\n").join("");
function guide(stage, end) {
  return "# Field guide\n\nState: **" + stage + "**.\n\n" + logLines + "\nNext check: " + end + ".\n";
}

const draftPath = "draft/guide.md";
const livePath = "manual/guide.md";
const beforeA = { name: "Before A", path: draftPath, text: guide("Unfiled", "Sunday") };
const draftA = { name: "Version A", path: draftPath, text: guide("Draft", "Monday") };
const retainedB = { name: "Baseline B", path: "survey/guide.md", text: guide("Retained", "Tuesday") };
const publishedC = { name: "Version C", path: livePath, text: guide("Published", "Thursday") };
const changesByVersion = new Map([
  ["draft,A", [{ id: guideID, before: beforeA, after: draftA }]],
  ["retained:B", [{ id: catalogID, note: "Held for review",
    before: { name: "Catalog before", path: draftPath, text: "" },
    after: { name: "Version B", path: draftPath, text: "# Catalog entry\n\nRecord site ridge-01.\n" },
  }]],
  ["publish/C", [{ id: guideID, before: draftA, after: publishedC }]],
  ["import,D", [{ id: guideID, reason: "The parent version has been purged.",
    after: { ...publishedC, name: "Version D" },
  }]],
  ["verified", []],
]);

function selectedVersions(range) {
  const first = versions.findIndex(version => version.id === range.first);
  const last = versions.findIndex(version => version.id === range.last);
  return versions.slice(first, last + 1);
}

export function libraryComparison({ key, range, focus }, signal) {
  signal?.throwIfAborted();
  const ids = focus ? [focus] : selectedVersions(range).map(version => version.id);
  const documents = new Map();
  for (const id of ids) {
    for (const change of changesByVersion.get(id)) {
      const earlier = documents.get(change.id);
      documents.set(change.id, earlier ? { ...change, before: earlier.before, reason: earlier.reason } : change);
    }
  }

  const items = [];
  const records = new Map();
  for (const { id, before, after, reason, note } of documents.values()) {
    const baseline = key === "retained" && after === publishedC ? retainedB : before;
    const moved = baseline && baseline.path !== after.path;
    items.push({ id, path: after.path, previousPath: moved ? baseline.path : undefined,
      status: moved ? "Moved" : baseline?.text === "" ? "Added" : "Revised", note, reason });
    if (baseline) records.set(id, { oldName: baseline.name, newName: after.name, oldText: baseline.text, newText: after.text });
  }
  return {
    items,
    notice: items.length ? undefined : "No document changes in Verified.",
    read(id, bodySignal) {
      bodySignal?.throwIfAborted();
      return records.get(id) ?? { reason: "The document is unavailable." };
    },
  };
}

export function mountLibrary(ui, { mountInspector, mountComparison, compare = libraryComparison }) {
  const changes = [];
  function listen(node, event, callback) {
    node.addEventListener(event, callback);
    changes.push(() => node.removeEventListener(event, callback));
  }
  function showDocument(id) {
    if (!ui.documentLink) return;
    if (id === guideID) ui.documentLink.setAttribute("href", "/library/document");
    else ui.documentLink.removeAttribute("href");
    ui.documentLink.hidden = id !== guideID;
  }
  showDocument(null);
  let reader;
  if (ui.view === "versions") {
    const initial = libraryModel();
    reader = mountInspector(ui.reader, initial, {
      terms, compare, actions: ui.actions, onItem: showDocument,
      highlights(query, id, signal) {
        signal.throwIfAborted();
        return selectedVersions(query.range)
          .filter(version => changesByVersion.get(version.id).some(change => change.id === id))
          .map(version => version.id);
      },
      details(query, signal) {
        signal.throwIfAborted();
        return "Baseline " + (query.key === "retained" ? "B" : "A") +
          "\n" + (query.focus ? "Inspect " + query.focus : "Read the combined range");
      },
    });
    listen(ui.baseline, "change", () => {
      const current = reader.position();
      void reader.update({ ...libraryModel(ui.baseline.value), range: current.range, focus: current.focus });
    });
    listen(ui.clear, "click", () => {
      void reader.update({ ...libraryModel(reader.position().key), range: null, focus: null });
    });
  } else {
    const query = libraryModel();
    const source = libraryComparison({ ...query, focus: "retained:B" });
    reader = mountComparison(ui.reader, source, { terms });
  }
  return {
    reader,
    dispose() {
      for (const remove of changes.splice(0)) remove();
      reader.dispose();
    },
  };
}

export function mountSearch(input, rows) {
  function filter() {
    const query = input.value.trim().toLowerCase();
    for (const row of rows) row.hidden = !row.textContent.toLowerCase().includes(query);
  }
  input.addEventListener("input", filter);
  return () => input.removeEventListener("input", filter);
}
