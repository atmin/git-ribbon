# Host the viewer in another Go module

The example serves the embedded viewer unchanged at `/-/static/`. It uses the wiki's Content Security Policy and two comparison fixtures from memcore at `2de07e8`.
It runs locally without a checkout of memcore or a Git command.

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

1. At a window size of 1280 by 640 pixels, Review and History should both show Side by side. Click a line in Review and press Down twice. Only the page should scroll.
2. Scroll down to History. Click a line there and press Down and Up. Only the History panel should scroll. A text selection should keep the arrow keys.
3. Switch Review to Unified. Compare the patch with the “two hunks” case in [the shared fixtures](../../test/diff-cases.json). History should keep its own view.
4. Choose **Close comparison**. The History viewer should disappear. Choose **Show comparison** and check for one fresh comparison. Review should keep its place.
5. Check both system color schemes and a narrow window. Below 720 pixels of available comparison width, each viewer uses Unified. Check the browser console for policy errors and the network panel for requests outside the loopback origin.

For inspection, the comparison containers are `#review` and `#history`. The latter scrolls inside `#panel`. The sticky bar is `#bar`, and `#toggle` closes and reopens the panel.
