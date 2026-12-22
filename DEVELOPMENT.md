# Developing Git Ribbon

Read [README.md](README.md) first, including the [policy on external contributions](README.md#license-and-development).
Keep the README, [user guide](docs/guide.md) and [worked example](docs/example.md) accurate as the behavior changes.

## Work

Plan each feature before building it. Build an approved plan on a branch in a linked worktree.
Keep each step small enough to test, build and review on its own.
Start with a failing test or record the manual check before changing the code.

Run the step checks before committing. Write one commit per step with one subject line in the form `type: imperative subject`.

## Review

After each step commit, run the full checks and a fresh, independent, read-only review of that commit in parallel.
If an agent implemented the step, prefer a reviewer from a different provider.
For example, use Codex to review Claude’s work and Claude to review Codex’s work.
If only one provider is available, start a fresh review session with no implementation context.
Give the reviewer the commit, the plan and this guide.

Answer every finding. Run the step checks again for each correction and commit it as a fixup to the step.
The next full run covers those fixups. Finish the review and the checks before starting the next step.
Fold, merge or push only on request.

## Boundaries

Keep the reusable viewer independent of Git, the command and the host page.
Use the Go standard library and browser APIs first. Discuss a new dependency in the plan.
The command must leave the reviewed repository unchanged. Keep all source text and review comments local.
Run Git tests in disposable repositories. Tests must never open the real browser or call an agent.

## Checks

Run the full checks from the worktree root with Go 1.24 or newer, Node 24 and a POSIX shell.

```sh
gofmt -l .
go vet ./...
go test ./...
node --test 'viewer/test/*.test.js'
CGO_ENABLED=0 go build ./...
for f in scripts/*.sh; do sh -n "$f"; done
sh scripts/test-install.sh
```

Formatting must print nothing.
If ShellCheck is installed, also run `shellcheck scripts/*.sh`.
Before a code commit, run formatting, vet and the build above. Run the focused tests that the plan names.
Changes to `scripts/` also need the two shell commands above.
Changes to a shared test helper require the full checks before the commit.
For documentation alone, check links and read the changed text against the current behavior.
Always run `git diff --cached --check` and inspect the staged changes before committing.
Run the full checks again on the final commit, including any fixups. Report any check that could not run.

### Check the shared theme and inspector by hand

Use the [standalone example](viewer/testdata/host/README.md) and a disposable Git repository.
Try Safari and Chromium with light and dark themes. Record the browser version, viewport, result and any check you could not run.
For the probes below, add a temporary page and module to a disposable copy of the example.
Serve both under the same policy as the example.

1. Open `/`, `/history` and `/library`. Try the search, reading page, keyboard focus, contrast and controls.
   In the probe, place `gr-theme` on one section. Compare controls with the same class inside and beside that section.
2. At 1280 and 390 CSS pixels, test both sidebar tabs, resizing, folding and keyboard change navigation.
   Put the reader in a narrow panel on a wide page and check the sticky toolbar, clipping and page overflow.
   In the probe, put a 450-pixel reader in a 700-pixel panel with overflow scrolling.
   Add space above and below the reader and panel so both the panel and page can scroll.
   Set nonzero page and panel offsets before mounting. Check both offsets after initial display, a Unified jump and a Split jump.
   Repeat with the library fixture. Check that the target stays below the sticky toolbar in both Split panes.
3. Select A through C and inspect C against A, then inspect B.
   Return to the combined comparison and check the original document and reading line.
   Check the highlights across a move, baseline B, the unavailable parent and the literal `<Draft>` name.
   In **Versions**, check C’s message and the baseline controls in the header. Expect +2 and −2 for C against A.
   Select C alone. The extra file marks should disappear.
4. In the probe, make a source with at least 100 items. Log the IDs passed to read and delay the first body with a promise.
   Switch views during the delay. Check that distant bodies stay unloaded.
   Dispose the reader before resolving the promise. Remount in the same container and check that each key triggers one action.
   Check the console for policy errors and the network panel for requests outside the host.
5. Run `git ribbon --history`. Check earlier paging, file marks and the return to a combined comparison.
   In **Commits**, step through the rows. Check the message, parent IDs and both copy buttons, including with the timeline folded.
   Open an offline report with networking disabled. Check rendered Markdown, an image and a binary summary. Add and copy a comment.
   Follow [Check continuous scrolling](#check-continuous-scrolling) and [Check rendered Markdown](#check-rendered-markdown).

## Reproduce the Prism tokenizer

[The report tokenizer](internal/report/prism.js) comes from Prism 1.30.0 under the MIT license.
Only this maintenance step downloads the archive. Builds, tests and reports use the checked-in file.
From the checkout root, verify the archive before extraction, then compare the generated bytes.

```sh
(
  set -eu
  tmp=$(mktemp -d)
  curl -fsSL https://registry.npmjs.org/prismjs/-/prismjs-1.30.0.tgz -o "$tmp/prismjs.tgz"
  digest=$(openssl dgst -sha512 -binary "$tmp/prismjs.tgz" | openssl base64 -A)
  test "sha512-$digest" = 'sha512-DEvV2ZF2r2/63V+tK8hQvrR2ZGn10srHbXviTlcv7Kpzw8jWiNTqbVgjO3IY8RxrrOUF8VPMQQFysYYYv0YZxw=='
  tar -xzf "$tmp/prismjs.tgz" -C "$tmp"
  node scripts/prepare-prism.cjs "$tmp/package" >"$tmp/prism.js"
  openssl dgst -sha256 "$tmp/prism.js"
  cmp "$tmp/prism.js" internal/report/prism.js
  node --test viewer/test/syntax.test.js
)
```

[The preparation script](scripts/prepare-prism.cjs) reads `components/prism-<name>.min.js` in this order and adds one LF after each file.

```text
core markup clike javascript bash shell-session go python json yaml markdown css diff sql toml typescript jsx tsx rust
```

| File | SHA-256 |
| --- | --- |
| Joined input (45,854 bytes) | `e00f203101b6aa2c7d35af81f53f0f0ee545466a4b207e69904cf5ed4ee62556` |
| Package `LICENSE` | `2b947f0901a7ffcf08a89957da9783c0e9c6e72cb6ce8e959f501ab5409e4d2b` |
| Generated `prism.js` (41,145 bytes) | `bac9ff47267f687b8f78c28d62cbfba4d9628ca65d169c9b38223843bd420f46` |

The script verifies the input and license, keeps the tokenizer and grammars, and includes the full license.
It removes browser startup, global assignments, worker code, HTML rendering and hook registration.
The exported tokenizer runs Prism's JSX text classifier for JSX and TSX.
It returns plain strings for child text and leaves adjacent text runs for the viewer to join.
In three Markup patterns it writes `\x3c` for the opening angle bracket of an HTML comment so the inline script parses safely.
When updating Prism, review the extraction boundaries and compare tokens with the upstream release.
For JSX and TSX, run the upstream `after-tokenize` hook before comparing.
Treat its plain-text tokens and adjacent strings as one text run.
Update the hashes here, in the script and in the [viewer tests](viewer/test/syntax.test.js) and [report tests](internal/report/html_test.go).

## Record the README demos

From the checkout root, build the version you want to show. The recorder needs Playwright and FFmpeg only for this step.
Install them in a temporary directory to keep the checkout clean.

```sh
tools=$(mktemp -d)
npm install --prefix "$tools" --no-save --ignore-scripts --no-audit --no-fund playwright@1.58.2 @ffmpeg-installer/ffmpeg@1.1.0
"$tools/node_modules/.bin/playwright" install chromium
CGO_ENABLED=0 go build -trimpath -o "$tools/git-ribbon" ./cmd/git-ribbon
NODE_PATH="$tools/node_modules" PATH="$tools:$PATH" node scripts/record-demos.cjs
```

The [recorder](scripts/record-demos.cjs) runs `git ribbon 'HEAD^!'` in a temporary repository with [two fixed commits](scripts/demos/fixture.cjs).
The command compares the later commit with its only parent.
The recorder uses [before.png](scripts/demos/before.png) and [after.png](scripts/demos/after.png) for the retry charts.
The warning about original images is expected. Check the executable path that the recorder prints.

The recorder opens the report in headless Chromium and writes the following files in `docs/`.
It captures the Markdown without using the system clipboard. System fonts can change line breaks and pixels.
The checked-in recordings use macOS on Apple silicon.

- `review.gif` keeps **Files** open. Check that the old pane pauses during the insertion and the tree follows the scroll into the tests.
- `comments.gif` closes **Files**. The [recording page](scripts/demos/stage.html) supplies the pointer and editor.
  Check that the Markdown shows new lines 26–27 and the comment about jitter.
- `compare.png` shows both charts. The [worked example](docs/example.md) uses `from-code-to-tests.png`, `line-comment.png` and `changed-pixels.png`.
- GitHub Pages serves `docs/index.html` as the [live demo](https://atmin.github.io/git-ribbon/) from `/docs` on `main`.
  Keep `docs/.nojekyll` empty so Pages serves the generated report unchanged. You can also open the file offline.
- The recorder saves the two sample comments and their context in `example-review.md`.
  Follow the worked example in a fresh tab and compare your copied review with that file.

Check both recordings at README width. If the fixture changes, check the paths, line numbers, fold count and commit IDs in the example.
If the recordings change length, update the playback checks below.

## Check binary previews by hand

Automated tests use doubles for the browser decoder, so decoding and playback need a real browser.
Build the command into a temporary directory and create a repository with two commits.
The first commit holds `docs/review.gif` and the second holds `docs/comments.gif`, both as `anim.gif`. The two recordings differ in size, length and timing.
The other files are PNGs that only declare a size, a changed binary file, a pure rename and a mode change.

```sh
(
  set -eu
  root=$PWD
  bin=$(mktemp -d)
  CGO_ENABLED=0 go build -o "$bin/git-ribbon" ./cmd/git-ribbon
  repo=$(mktemp -d)
  echo "bin=$bin repo=$repo" >&2
  cd "$repo"
  git init --quiet
  git config user.name Reviewer
  git config user.email reviewer@example.invalid
  # A valid signature and header with no pixel data. The browser cannot decode it.
  png() {
    node -e 'const z = require("node:zlib"), n = +process.argv[1], h = Buffer.alloc(17)
h.write("IHDR"); h.writeUInt32BE(n, 4); h.writeUInt32BE(n, 8); h.set([8, 2], 12)
const c = Buffer.alloc(4); c.writeUInt32BE(z.crc32(h))
process.stdout.write(Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d", "hex"), h, c]))' "$1"
  }
  cp "$root/docs/review.gif" anim.gif
  png 4 >broken.png
  png 6 >moved.png
  printf 'a\0one' >data.bin
  printf 'a\0tool' >tool.bin
  git add .
  git commit --quiet -m before
  cp "$root/docs/comments.gif" anim.gif
  png 5 >broken.png
  printf 'a\0two' >data.bin
  git mv moved.png renamed.png
  chmod +x tool.bin
  git add .
  git commit --quiet -m after
  wc -c "$root/docs/review.gif" "$root/docs/comments.gif"
  PATH="$bin:$PATH" git ribbon HEAD^ HEAD
)
```

Open the printed file offline in Chromium, Firefox and WebKit. Record the browser versions and any checks you could not run.
Keep any extra Playwright browsers, probes and screenshots in a temporary directory. Expect no network requests or policy violations.
The command warns once on stderr about embedded originals. Delete the temporary files and directories after the checks.

Close **Files** for the single-file checks below. Repeat this step each time you open or reload a report.
Check the native decode errors and the summary-only changes.

- `broken.png` shows an alert that its preview is missing or damaged, with the formats and sizes of both sides. The header keeps File comment and the file buttons. The other files still open.
- `data.bin` shows the reason `binary content` and separate Old and New lines with their sizes.
- `renamed.png` shows `the file was renamed without text changes` and `tool.bin` shows `only the file mode changed`. Neither shows File comment, file buttons or sizes.
- Left, Right and the picker reach all five files in order. Up and Down skip the summaries and stop at `anim.gif` and `broken.png`.

Check the grouped byte delta and the shared timeline in `anim.gif`.

- The header reads `GIF · OLD → NEW bytes · DELTA bytes (PERCENT%)`. The `wc -c` lines printed by the script give the old size for `review.gif` and the new size for `comments.gif`.
  The delta is NEW − OLD with a true minus sign and the percentage is the delta over OLD rounded to tenths. For example 2,000 → 1,500 gives `−500 bytes (−25%)`. Thousands carry commas.
- Both recordings start paused at zero. Press Play and switch through Old, New, Divider and Both. The clock keeps running for both sides.
  With the checked-in recordings, Old holds frame 160 after 8.000 seconds. New finishes on frame 203 at 10.150 seconds. Check Replay, Pause and Stop.
- Press Stop, then Next twice and Previous once. Both sides return to frame 2 at 0.050 seconds. Compare the visible pixels with the first step.
  Play and hide the tab. Expect paused playback when you return.
- Enter Difference during playback. Expect a pause and counts for the displayed pair. Seek and step there.
  Previous counts disappear while a new pair loads. Only the final pair gets a map. Cancel a slow seek and check that the displayed pair stays put.
- Save a file comment in each view. Revisit the comments and copy the review. Expect `### File comment` and your text under `anim.gif`.
  The views share one change and add no image data, counts, times or frame numbers to Markdown.

To compare both README demos before and after syntax highlighting, use the same executable in a checkout with that history.
Run `git ribbon 86f6d50^ 86f6d50`.
Check the same instant in Divider and Difference for each recording. Record byte sizes, dimensions and frame counts for any new recordings.
If a recording exceeds a timeline limit, check native playback instead.

### Additional checks

For cases that need more files, add them inside the script after the second commit and before the closing parenthesis.
Use real images for the PNG, JPEG and WebP samples. Make one commit per comparison and run `PATH="$bin:$PATH" git ribbon HEAD^ HEAD` for each.

- **Divider.** Compare two one-pixel grids at comparison widths of 320, 719 and 720 pixels and device scale factors 1 and 2.
  In Both, expect one column at the first two widths and two at 720. Drag the divider to each end and the middle.
  Check Home for New, End for Old and one percent per arrow press.
  Check grid alignment and the divider position after resizing. Repeat in light and dark themes and forced colors.
- **Difference.** Compare identical pixels in different encodings, a single opaque pixel edit, low opacity, 16-bit PNGs and a JPEG rotated by orientation metadata.
  Check the legend and counts against the rendered pixels in each theme and forced colors. Two solid images of the same color at 2 × 3 and 3 × 2 pixels
  give 4 unchanged, 2 added and 2 removed. The empty corner stays blank. Try 5,000 × 1 and 1 × 5,000 pixels to disable Divider and Difference.
- **Fallback.** In developer tools, pause before `gif.validate` and set `record[name].frames[0][0]` to zero. Resume and check Native playback.
  Play runs visible GIFs independently. Choosing Old stops playback. Divider and Difference show the first frames.
  Reload, then make the next canvas allocation fail by returning `null` from `getContext` after the posters load.
  Try Next and Difference on separate loads. Expect native controls for the failed seek and Both with an explanation for the failed map.
- **Single sides.** Add a transparent PNG as `logo.png` in one commit and delete it in the next. Each commit shows one image with no Both, Old or New choice. In the light and dark themes a checkerboard shows through the transparent areas.
- **Formats.** Change a PNG, a JPEG, a WebP and an animated WebP. Expect the right format in each header and a still first frame for the animated WebP. An animated PNG stays still too.
- **Unsupported and limits.** `data.bin` keeps the plain summary. Run `png 5000 >big.png` for a declared 25 million pixels and `{ png 4; head -c 5300000 /dev/zero; } >large.png` for a file over 5 MiB. Each gets a summary with the side and reason.
- **Mixed comments.** In one comparison, change a JS file, `anim.gif` and `data.bin`. Add two line comments in reverse order to the JS file. Add a file comment to `anim.gif`. The JS file has no File comment button. Check the selected excerpts in source order under the JS path and `### File comment` under the image.
- **Rapid switches.** Seek repeatedly, switch views and change files during playback and pixel comparison. Check file and change totals.
  Expect no stale image or counts, no console error and a paused GIF at zero on return.
  Record frame times, animation callback counts and peak live surfaces in developer tools. Expect at most one pending playback callback and none after leaving the file.
  Each animated side uses at most five canvases and one decoded bitmap regardless of frame count. Difference adds one canvas.
- **Comments.** Save a file comment and a line comment. Revisit and edit each from the Comments list. Copy the review with the clipboard working. Then stub `navigator.clipboard.writeText` in the console to reject and copy again. Expect the selected Markdown and the **I copied it** button. Copy the report to a folder outside the checkout and open it with the network off. Expect no comments after the reopen.
- **Many pairs.** Commit 12 PNGs of exactly 2,097,152 bytes as the baseline. In a second commit, change all 12 and nothing else. Put incompressible data in a valid private ancillary chunk before `IEND`, with the correct length and CRC. The complete report is over 32 MiB, opens and prints both the image warning and the 32 MiB warning.
- **Resources.** Close **Files**, wait for the selected preview to load, then clear the log to exclude startup reads.
  Use the picker to visit all 12 files twice. Collect garbage after each pass. Expect no reads for unselected files and at most two live posters. Expect no stale blob URLs and no growth in retained image handles on the second pass.
  Measure reads with a DevTools logpoint on the `page.js` callback that calls `getElementById` with `ribbon-file-` plus the ordinal. Expect one hit per selected file with a record. Summaries have no record.
  Before and after each pass, collect garbage and take a heap snapshot. Filter it by `HTMLCanvasElement` and `ImageBitmap` and compare the counts.
  Count outstanding blob URLs with logpoints on create and revoke. The difference returns to its starting value.
- **Warnings.** The image warning prints once on stderr before the report opens. A report over 32 MiB prints the separate size warning and still opens complete.

### Check continuous scrolling

Start with a report of one text change. Check that **Files** opens and the report reads the file record once.
Then prepare a comparison with nested paths, many short files and a final summary.
Include a rename, similarly named tests, JSON, Markdown and two adjacent images, starting with an animated GIF.
In a long file with wrapped lines, leave at least six unchanged lines at both ends.
Separate edits with 25, 26 and 30 unchanged lines. Include a long insertion and a long deletion.
Open the report offline. Check that the tree highlights the first file and only nearby comparisons load.

1. Collapse and expand folders. Check the order, statuses and names, including both names of a rename.
   At the default 225 pixels, check the icons and shortened test names in both themes. Hover for full paths.
   Scroll down and back up. As each file header reaches the top, check the tree highlight, change counter and active outline.
   Choose several files quickly, ending with the final summary. Expect its header to stay in place as earlier files load.
2. In Split and Unified, check both ends and the three stretches between edits. Expect 25 lines visible, then folds hiding 20 and 24 lines.
   Check for three context lines beside each change. Click **Show** and expect extra lines below the full-width button.
   Click **Hide**. The button should stay in place through both clicks. Leave one fold open, switch views and revisit the file.
   Check each fold, the ribbons and line numbers. Close **Files** partway through the expanded lines, then reopen it.
3. Scroll the tree away from the selected file. Drag the divider and check that the tree keeps its scroll position.
   Double-click to fit the longest visible name. Collapse a folder and check the fit again. Double-click to restore the previous width.
   Tab to the divider. Test Left and Right with and without Shift, Home, End, Enter and Space.
   Expect widths from 164 pixels to the smaller of 520 pixels and 46% of the workspace. Close and reopen **Files** to check the width.
4. Drag across the 720-pixel comparison width with two files visible. Resize the window to 390 × 430 pixels and back.
   Expect the tree above the comparison at 700 pixels or narrower. Check the selected file and reading line through each resize.
   Return focus to the comparison. Test all four arrow keys. Check that jumps and comment visits leave the target below the headers.
5. Select across a closed fold in a neighboring file and click **+**. Expect “Select consecutive lines on one side.”
   Expand the fold and comment across it.
   With the draft open, check that the current file stays selected and **Files** stays disabled.
   Save, close the fold and revisit the comment. Check the whole range, markers and copied text. Check that Escape closes the comment list before the tree.

Check each image's controls and file comments. Click **Play**, then press Right. Expect playback to pause, or stop for native playback.
Repeat the memory and read checks with **Files** open. Each nearby image pair can have two live posters.
Nearby files can load together and a return visit can read a file again.
Check that distant comparisons release their viewers and images. Close **Files** and expect only the current comparison to remain.

### Check rendered Markdown

In a disposable repository, rename a long `guide.md` to `guide.MARKDOWN`. Keep enough lines unchanged for Git to detect the rename.
Change `[Read](v1.md)` to `[Read](v2.md)` and, several lines later, `**fast**` to `__fast__`.
Include a table, a fenced code block with its opening fence inside a fold, raw HTML and an external image reference.
Change a second Markdown file, a source file and an image in the same commit.

Open the report for `git ribbon HEAD^ HEAD` offline. Check both themes with **Files** open and closed.

1. Expect **Rendered** on for both Markdown files. Check the highlighted destination, literal HTML and image label and path.
   Expect no network requests or policy violations.
2. Use Up and Down to visit every change. Choose **View markup** on the bold word.
   Check the source at the same edit. Visit the code and image, then return to Markdown. Expect the source preference to persist.
3. Switch **Rendered** back on. Check the code inside the fold, table alignment, line numbers and ribbons.
   Resize across 720 pixels and back. Check the reading line and active change in **Split** and **Unified**.
4. In **Split**, drag across paragraphs and over the divider in both directions. Repeat in source.
   Copy each selection and check that only text from the starting pane appears, without numbers or buttons.
5. Comment on a range, leave a draft open while switching views, then save. Visit a distant file and return through **Comments**.
   Check the range and compare **Copy review** with both paths and the exact source lines. Reload and expect **Rendered** on.

## Release

A release comes from a stable tag in the form `vX.Y.Z`. The following files control the release.

- `scripts/install.sh` is the installer template. `scripts/render.sh` fills in the tag and the SHA-256 digests.
- `sh scripts/package.sh TAG OUT_DIR` builds the four executables, `SHA256SUMS` and `install.sh` in a new directory.
- `scripts/test-install.sh` tests the installer offline with a fake `uname` and `curl`.
- `.github/workflows/release.yml` runs on a tag push. It repeats the full checks, packages the files and publishes them.

To try the packaging by hand, run it from the repository root. The output directory must not exist yet.

```sh
dist=$(mktemp -d)/dist
sh scripts/package.sh v0.0.0 "$dist"
ls "$dist"
```

Check for four executables, `SHA256SUMS` and `install.sh`.

After the full checks pass on `main`, the release manager pushes only the approved tag. Replace the example version with the new version.

```sh
git tag -a v0.1.0 -m "Git Ribbon v0.1.0"
git push origin v0.1.0
```

Watch the workflow run until it ends. Then check that the release has all six files and that the install command works in a disposable home directory.

```sh
(
  set -e
  home=$(mktemp -d)
  curl -fsSL https://github.com/atmin/git-ribbon/releases/latest/download/install.sh -o "$home/install.sh"
  HOME="$home" sh "$home/install.sh"
  test -x "$home/.local/bin/git-ribbon"
  HOME="$home" PATH="$home/.local/bin:$PATH" git ribbon -h
)
```

Never move or reuse a published tag. Fix a bad release with a new tag.
