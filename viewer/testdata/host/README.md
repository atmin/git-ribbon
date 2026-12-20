# Host Git Ribbon components in another Go module

The example serves the embedded assets at `/-/static/` under a same-origin Content Security Policy.
Both pages use in-memory fixtures. They run locally without Git.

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

1. At a window size of 1280 by 640 pixels, Review and History should both show Side by side. Click a line in Review and press Down twice. Only the page should scroll.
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
