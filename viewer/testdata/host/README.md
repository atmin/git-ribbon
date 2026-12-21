# Host Git Ribbon components in another Go module

The example serves the embedded assets at `/-/static/` under a same-origin Content Security Policy.
The pages use in-memory fixtures and run locally without Git.

From the Git Ribbon root, copy this directory to a temporary module and run the example.

```sh
root=$PWD
host=$(mktemp -d)
cp -R viewer/testdata/host/. "$host"
(
  cd "$host" || exit 1
  export GOWORK=off GOPROXY=off GOSUMDB=off CGO_ENABLED=0
  go mod init example.org/host
  go mod edit -require=github.com/atmin/git-ribbon@v0.0.0 -replace=github.com/atmin/git-ribbon="$root"
  go test .
  go run .
)
```

Open the loopback URL printed by the server. Stop it with Ctrl+C.

## Two viewers

Open `/` to try the two viewers with independent scrolling.

1. At a window size of 1280 by 640 pixels, Review and History should both show Side by side. Click a line in Review and press Down twice. The page scrolls only as needed. History should stay in place.
2. Scroll down to History. Click a line there and press Down and Up. Only the History panel should scroll. A text selection should keep the arrow keys.
3. Switch Review to Unified. Compare the patch with the “two hunks” case in [the shared fixtures](../../test/diff-cases.json). History should keep its own view.
4. Choose **Close comparison**. The History viewer should disappear. Choose **Show comparison** and check for one fresh comparison. Review should keep its place.
5. Check both system color schemes and a narrow window. Below 720 pixels of available comparison width, each viewer uses Unified. Check the browser console for policy errors and the network panel for requests outside the loopback origin.

For inspection, the comparison containers are `#review` and `#history`. The latter scrolls inside `#panel`. The sticky bar is `#bar`, and `#toggle` closes and reopens the panel.

## Version history

Open `/history` on the same origin. Select a range, then choose a row to compare it with its stored parent.
Blue marks and rings show the selection. A separate marker shows which version you are inspecting.
Switch to **Days** or **Months** to see loaded totals and blue selection arcs.
Choose a file to see matching versions. Toggle **Highlight file changes** to clear or restore the bars.
Choose **Use Draft as baseline** while viewing the combined comparison.
From an inspection, choose **All N versions** to return to the combined file and scroll offset.
The Imported row demonstrates a version with an unavailable parent.

## Field Library

Open `/library` to search the library and `/library/document` to read the guide.
The document loads CSS alone. It uses the same theme as the navigation and search.
Open `/library/versions` for the inspector. Use **Baseline** to compare C against the retained version.
Open **Versions** and inspect C to read its message and details. Inspect B, then choose **All 3 versions** to restore the combined comparison.
The guide and catalog keep distinct IDs when one reuses the other's path.
Use **Clear selection** to clear the comparison and its document link.
Open `/library/review` for a single comparison with a review note.
See the [library fixture](library.js) and [launcher](library-start.js) for the routes' browser code.

## Embed the theme and readers

Register the [asset file system](../../assets.go) under a same-origin static prefix.

```go
mux.Handle("GET /-/static/", http.StripPrefix("/-/static/", http.FileServerFS(viewer.Assets)))
```

Serve your own JavaScript files under the same prefix so their imports resolve.
Keep each reader in its own element. Give it bounded height and allow it to shrink with its column.
For example, set `height: 32rem; min-width: 0; min-height: 0` on `#reader` in your own stylesheet.

### Theme alone

Save the following as a page. A reading page can use it without a module script.

```html
<!doctype html>
<html lang="en" class="gr-theme">
<meta charset="utf-8">
<title>Field Library</title>
<link rel="stylesheet" href="/-/static/ribbon-theme.css">
<nav class="gr-nav"><a class="gr-link" href="/library">Library</a></nav>
<main class="gr-prose">
  <h1>Field guide</h1>
  <p>Record the site identifier with every observation.</p>
  <pre class="gr-code" tabindex="0"><code>site: ridge-01</code></pre>
</main>
</html>
```

The [viewer package](../../doc.go) lists the classes and custom properties.
Apply `gr-theme` to a section to limit its scope to that section.

### Single comparison

Use this page and save its module as `/-/static/guide-comparison.js`.
Serve the stylesheet for the reader height from `/-/static/host-layout.css`.

```html
<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Guide comparison</title>
<link rel="stylesheet" href="/-/static/ribbon-theme.css">
<link rel="stylesheet" href="/-/static/viewer.css">
<link rel="stylesheet" href="/-/static/ribbon-reader.css">
<link rel="stylesheet" href="/-/static/host-layout.css">
<main id="reader"></main>
<script type="module" src="/-/static/guide-comparison.js"></script>
</html>
```

```js
import { mountComparison } from "./ribbon-comparison.js";

const source = {
  items: [{ id: "doc:guide,1", path: "guide.md", status: "Revised" }],
  read(id, signal) {
    signal.throwIfAborted();
    if (id !== "doc:guide,1") return { reason: "Document unavailable." };
    return {
      oldName: "Draft", newName: "Approved",
      oldText: "Draft guide\n", newText: "Approved guide\n",
    };
  },
};

const reader = mountComparison(document.querySelector("#reader"), source);
await reader.ready;
```

The reader counts the lines from the edits as each full body loads. This change shows +1 and −1.
For several items, the total waits for exact counts on every item. Supply `source.counts` for an immediate total.
If the items represent alternatives, set `source.aggregate = false` to skip the sum.
Call `reader.dispose()` before removing the container or mounting another source.

### History inspector

Use the single comparison page with two more stylesheets after `ribbon-reader.css`.
Link `/-/static/ribbon-history.css` followed by `/-/static/ribbon-inspector.css`.
Use `/-/static/guide-inspector.js` as the page's module and save the following to that path.

```js
import { mountInspector } from "./ribbon-inspector.js";

const versions = [
  { id: "draft,A", day: "2026-03-01", label: "A", subject: "Draft the guide", text: "Draft guide\n" },
  { id: "approved:B", day: "2026-03-02", label: "B", subject: "Approve the guide", text: "Approved guide\n" },
];
const itemID = "doc:guide,1";
const model = {
  key: "library:1", entries: versions,
  range: { first: "draft,A", last: "approved:B" }, focus: null,
};
const reader = mountInspector(document.querySelector("#reader"), model, {
  terms: { entry: "version", entries: "versions", item: "document", items: "documents" },
  compare({ range, focus }, signal) {
    signal.throwIfAborted();
    const first = versions.findIndex(version => version.id === (focus ?? range.first));
    const after = versions.find(version => version.id === (focus ?? range.last));
    const before = versions[first - 1];
    return {
      items: [{ id: itemID, path: "guide.md" }],
      read(id, bodySignal) {
        bodySignal.throwIfAborted();
        if (id !== itemID) return { reason: "Document unavailable." };
        return {
          oldName: before?.label ?? "Before A", newName: after.label,
          oldText: before?.text ?? "", newText: after.text,
        };
      },
    };
  },
});
await reader.ready;
```

Call `reader.update(model)` with a new model when your host changes the selection.
Call `reader.dispose()` before removing the inspector.
The [library fixture](library.js) passes the host’s controls as `options.actions` and supplies C’s reason in `entry.message`.
The inspector keeps the controls in its header across updates and detaches them on disposal.
The [viewer package](../../doc.go) documents optional details, highlights, paging and selection callbacks.

### Go counts and a unified patch

In a module that requires `github.com/atmin/git-ribbon`, save this as `main.go` and run `go run .`.

```go
package main

import (
	"fmt"

	"github.com/atmin/git-ribbon/textdiff"
)

func main() {
	diff := textdiff.Compare("old\n", "new\n")
	added, removed := diff.Counts()
	fmt.Printf("+%d -%d\n", added, removed)
	fmt.Print(diff.Unified("before.txt", "after.txt"))
}
```

```diff
+1 -1
--- before.txt
+++ after.txt
@@ -1 +1 @@
-old
+new
```

## Mount any subset

Serve the files you use from `viewer.Assets`. Use this model for either history component.

```js
const entries = [
  { id: "draft", day: "2025-03-03", label: "Draft", subject: "Start the guide" },
  { id: "ready", day: "2025-03-04", label: "Ready", subject: "Approve the guide", committer: "Guide editors" },
];
const model = { entries, range: { first: "ready", last: "ready" }, focus: null };
```

### Timeline

Link `ribbon-history.css` and give the timeline its own container. The timeline can run by itself.

```js
import { mountTimeline } from "./ribbon-history.js";

const track = mountTimeline(document.querySelector("#timeline"), model, {
  onSelect(range) {
    model.range = range;
    model.focus = null;
    track.update(model);
  },
});

track.update({ ...model, highlights: { ids: ["ready"], label: "guide.txt" } });
track.update(model); // Clear the marks.
```

Pass optional highlights as entry IDs and a plain-text label. Bars mark matching selected entries without changing navigation.
Groups show their exact selected and matching counts in their accessible names and hover details.

### Commit list

Link `ribbon-history.css` and give the commit list container a height. Each entry can include an optional committer name.

```js
import { mountCommitList } from "./ribbon-history.js";

const list = mountCommitList(document.querySelector("#commits"), model, {
  onInspect(id) {
    model.focus = id;
    list.update(model);
  },
});
```

### Diff viewer

Link `viewer.css` and give the comparison its own container.

```js
import { mount } from "./viewer.js";

const diff = mount(document.querySelector("#diff"), {
  oldName: "guide.txt", newName: "guide.txt",
  oldText: "Draft guide\n", newText: "Approved guide\n",
});
```

Call `update(model)` on mounted history components when the model changes. Call `dispose()` on each mount before removing it.
See the [component API](../../doc.go) and [host wiring](example.js).
