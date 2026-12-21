import { mount, prepareTextComparison } from "./viewer.js";
import { comparisonIndex, mountFiles, restoreComparisonPosition } from "./ribbon-reader.js";
import { reportMarkdown } from "./ribbon-markdown.js";

// Mount an immutable read-only comparison. The source resolves each body by ID.
export function mountComparison(container, source, options = {}) {
  const { files, counts, notice, aggregate } = comparisonIndex(source);
  const doc = container.ownerDocument;
  const win = doc.defaultView || globalThis;
  const element = (tag, className) => {
    const node = doc.createElement(tag);
    node.setAttribute("class", className);
    return node;
  };
  const root = element("div", "gr-theme ribbon-comparison-mount");
  const item = options.terms?.item ?? "file";
  const itemTitle = item.charAt(0).toUpperCase() + item.slice(1);
  const summary = element("div", "ribbon-comparison-summary");
  summary.hidden = !notice && !counts;
  if (notice) {
    const note = element("div", "gr-notice");
    note.setAttribute("role", "status");
    note.append(notice);
    summary.append(note);
  }
  function showCounts(counts) {
    summary.hidden = false;
    const totals = element("div", "ribbon-comparison-totals");
    totals.setAttribute("aria-label", `${counts.additions} additions, ${counts.removals} removals`);
    for (const [part, text] of [["added", "+" + counts.additions], ["removed", "−" + counts.removals]]) {
      const count = element("span", "ribbon-comparison-" + part);
      count.append(text);
      totals.append(count);
    }
    summary.append(totals);
  }
  if (counts) showCounts(counts);
  const scroller = element("div", "ribbon-comparison-scroll");
  scroller.setAttribute("tabindex", "0");
  scroller.setAttribute("role", "region");
  scroller.setAttribute("aria-label", `${itemTitle} comparison`);
  const body = element("div", "ribbon-comparison-body");
  scroller.append(body);
  root.append(summary, scroller);
  container.replaceChildren(root);

  let active;
  let disposed = false;
  function showItem(id) {
    if (active === id) return;
    active = id;
    options.onItem?.(id);
  }

  let reader;
  const empty = Promise.resolve();
  if (files.length === 0) {
    const message = element("p", "gr-notice");
    message.setAttribute("role", "status");
    message.append("No changes in this comparison.");
    body.append(message);
    showItem(null);
  } else {
    const availableWidth = root.clientWidth || container.clientWidth;
    const desktop = availableWidth > 0 ? availableWidth > 700 : !win.matchMedia?.("(max-width: 700px)").matches;
    reader = mountFiles(body, {
      files, scroller, aggregate, onCounts: showCounts, filesOpen: options.filesOpen ?? desktop, terms: options.terms,
      initialPosition: restoreComparisonPosition(options.initialPosition, files),
      readText: (id, signal) => source.read(id, signal), prepareText: prepareTextComparison,
      mount: (node, record, settings) => mount(node, record, { ...settings, prism: options.prism, formatter: reportMarkdown }),
      onFileChange(info, phase) {
        if (phase === "ready") showItem(info.id);
        else if (phase === "error" || active !== undefined && active !== info.id) showItem(null);
      },
    });
  }

  const settled = (promise) => promise?.then(() => undefined) ?? empty;
  return {
    get ready() { return settled(reader?.ready); },
    select(id) { return settled(reader?.select(id)); },
    position() { return reader?.position() ?? null; },
    retry() { return settled(reader?.retry()); },
    dispose() {
      if (disposed) return;
      disposed = true;
      reader?.dispose();
      reader = undefined;
      root.remove();
      showItem(null);
    },
  };
}
