# Git Ribbon

Run `git ribbon` to review local Git changes in your browser. Read one file at a time or scroll through all changed files.
Comment on lines and files, then copy one Markdown review.
In Split view, curved ribbons connect changes across the two sides. Linked scrolling keeps related lines aligned near the center of the screen.
During a long insertion, the old side can pause while you read the new lines.
At the end of a file, the opposite pane leaves up to one viewport of blank space beside added or removed lines.

Git Ribbon leaves the working tree, index and refs unchanged.

![Running git ribbon HEAD, scrolling through a long insertion and using the arrow keys to visit changes and files.](docs/review.gif)

## Install

Git Ribbon runs on macOS and Linux, on arm64 and amd64. You need Git 2.45 or newer.
The installer uses `curl` and either `sha256sum` or `shasum`. You can run it without Go or `sudo`.

Run this command to install or update Git Ribbon.

```sh
curl -fsSL https://github.com/atmin/git-ribbon/releases/latest/download/install.sh | sh
```

The script downloads the executable for your machine from the same release and checks its SHA-256 digest
before replacing `~/.local/bin/git-ribbon`. It leaves your shell profile alone.
If the installer says the directory is missing from `PATH`, run this command and add it to your shell profile.

```sh
export PATH="$HOME/.local/bin:$PATH"
```

Check the installation with `git ribbon -h` or `git-ribbon --help`.

### Inspect the installer or download by hand

The command above runs a shell script from GitHub. To read it first, download and inspect the same file you will run.

```sh
curl -fsSL https://github.com/atmin/git-ribbon/releases/latest/download/install.sh -o install.sh
less install.sh
sh install.sh
```

You can also download the executable and `SHA256SUMS` from the [latest release](https://github.com/atmin/git-ribbon/releases/latest).
Choose `darwin` for macOS or `linux` for Linux, then `arm64` for Apple silicon or 64-bit ARM, or `amd64` for Intel and AMD x86-64.
Check the file with `shasum -a 256` or `sha256sum` and compare the digest with its entry in `SHA256SUMS`.
If they match, rename the file to `git-ribbon`, run `chmod +x git-ribbon` and move it to a directory on your `PATH`.

### Build from source

Use Go 1.24 or newer. From the root of this checkout, run

```sh
GOBIN="$HOME/.local/bin" go install ./cmd/git-ribbon
export PATH="$HOME/.local/bin:$PATH"
git ribbon -h
```

## Choose a comparison

Run the command from any directory inside a trusted working tree.

| Command | Left side | Right side |
| --- | --- | --- |
| `git ribbon` | `HEAD` | Tracked files with staged and unstaged changes together |
| `git ribbon --staged` | `HEAD` | The index |
| `git ribbon HEAD` | The first parent of the named commit | The named commit |
| `git ribbon main...HEAD` | The merge base of the two tips | The right tip |

The default comparison skips untracked files and shows the net change. If you stage an edit and undo it in the working tree, only the staged review shows that edit.
An empty comparison prints `No changes.` and creates no file.

For a single commit, replace `HEAD` with a revision such as a branch name or commit ID. For three dots, supply both names and use tips with one merge base.
A root commit or a branch without commits uses the empty tree on the left.
Before the first commit, the default review includes only paths already known to the index. Resolve merge conflicts before reviewing.

## Open or share the HTML

The command writes a private temporary HTML file outside the working tree, prints its absolute path and opens it with `open` on macOS or `xdg-open` on Linux.
If opening fails, open the printed path manually. If your browser restricts access to temporary folders, copy the file to a folder it can read.

Use a current browser with JavaScript enabled and gzip support through `DecompressionStream`.
The HTML works offline without a server or checkout. Copy it to keep it through system cleanup. Delete the temporary file when you finish.

**Treat the HTML like source code.** It can contain complete files, including secrets on unchanged lines.
Check the contents before sharing. The HTML contains the comparison alone. Comments stay in the tab where you write them.

**Image previews embed the original image files.** Each file can carry private metadata, such as locations and camera details.
The command warns on stderr before it opens a report with previews. Check the images before you share the HTML.
Sharing the HTML shares those originals. The Markdown from **Copy review** holds your comments, paths, comparison names, Git IDs and text excerpts. It never holds image bytes or embedded image metadata.

## Read the changes

Every report starts with **Files** open. The tree highlights the first file and the page shows its first change or summary.
The **Files** button shows the number of changed files. Scroll through them on one page.

The tree lists each file by path and status. Expand or collapse folders, or choose a file to jump to its first change or summary.
Each file's header keeps its path, status and available counts in view. As the next header takes its place, the tree highlights that file.
The tree scrolls independently. At a window width of 700 pixels or less, it sits above the comparison.

Choose **Files** to close the tree and read the current file at full width.
Use the picker in the header to change files. Choose **Files** again to reopen the tree.
Opening or closing **Files** keeps your place in text comparisons when space permits. Image previews reload at the top.
With no text selected, Escape also closes the tree. Escape closes an open dialog or cancels a draft first.

With the page focused and no text selected, Left and Right move between files, including summaries.
Up and Down move between changes across files and skip summaries.
The counter treats each uninterrupted run of added or removed lines as one change. Each image comparison counts as one change.
At 720 pixels of comparison width or more, choose Split or Unified. Narrower comparisons use Unified.

With **Files** open, the report loads nearby comparisons and releases distant ones as you scroll.
With **Files** closed, it loads only the selected file.
The HTML still contains the entire report.

### Images and binary files

A PNG, JPEG, WebP or GIF that changed shows its old and new versions side by side. Both sides stack below 720 pixels.
An added or deleted image has a single side.
Git Ribbon identifies images by their bytes and ignores file names. A side can hold up to 5 MiB and 16 million pixels.
For a pair, choose Both, Old, New, Divider or Difference in the header.
With **Files** open, each pair has its own controls in its file header.
The page keeps your last Split or Unified choice for text.

**Divider** and **Difference** align the top left corners at the same scale.
If the greater width times the greater height exceeds 16 million pixels, use Both, Old or New.

Choose **Divider** and drag the line or tap the image.
Old appears on the left and New on the right. With the divider focused, use the arrow keys to move it by one percent.
Home shows only New and End shows only Old. The divider starts halfway across each time the preview loads.

Choose **Difference** to compare the pixels your browser renders at native resolution.
Amber diagonal stripes mark a change in opacity or visible color. Green vertical stripes mark pixels present only in New.
Red horizontal stripes mark pixels present only in Old. Gray marks unchanged pixels.
The total counts each position in either image once, including transparent borders. Two fully transparent pixels always match.
Positions outside both images stay blank and add nothing to the total.

Difference compares 8-bit sRGB samples. Color conversion and rounding can make files with different bytes render identical pixels.
The browser can also restrict or alter pixel access. Git Ribbon checks a few known pixels and restores Both if the check fails.
The check cannot detect every alteration.

Animated GIFs start paused. **Play** runs one pass on a shared timeline, even when Old or New hides one side.
Git Ribbon uses each frame's recorded delay. Missing delays and delays below 20 ms count as 100 ms.
The shorter GIF holds its last frame until the longer one finishes. **Replay** starts both again. **Stop** returns to the first frames.

**Pause** holds the displayed frames. Drag the time slider to seek, or use **Previous** and **Next** to step to a frame change on either side.
Seeking, stepping and hiding the tab pause playback. Divider keeps the same time.
Difference pauses playback and compares the current frames. You can still seek or step there.

With **Files** open, moving to another file pauses the timeline. A nearby preview keeps its place while it stays loaded.
Each time a preview loads, its timeline starts at zero. This includes switching files with the picker and opening or closing **Files**.

The timeline supports up to 4 million pixels per side and 4,096 frames per GIF.
The header shows **Native playback** if a preview exceeds either limit, the frame index is unavailable or the browser cannot decode an individual frame.
Play then runs the visible GIFs independently. Changing views or files stops them. Divider and Difference use their first frames.
Animated PNG and WebP images stay still and show their first frame.

With **Files** closed, every binary change adds Previous file and Next file buttons beside the picker.
The file header shows the known formats and sizes.
Sizes use thousands separators. The header also shows the exact change in bytes and a percentage of the old size.
It omits the change when a present side has an unknown size and omits the percentage when the old size is zero or the image is added or deleted.

An image pair that fails a check gets a summary that names the side and the reason. The reasons include an invalid header, too many pixels and a file over the size limit.
A side that is not a supported image keeps the plain binary summary.
If the browser cannot decode an image, the file keeps its place, the page shows the sizes it knows and the other files stay usable.
Git LFS pointer files are small text, so they stay text. Git Ribbon reads a changed binary working file as it is on disk and checks it against the content that Git reports.
A clean filter can turn a working file into a text pointer. If Git reports a binary change and the file bytes fail the check, the file may get a summary.

### Text files and summaries

With **Files** open, full text comparisons fold long stretches of unchanged lines before the first change and after the last.
Each fold leaves three lines of context and hides at least three more. Lines between changes always stay visible.
The button shows the hidden line count. Choose **Show** to reveal those lines below the button and **Hide** to fold them again.
Closing **Files** shows the full text. Numbered excerpts keep their gaps in both modes.

One outline surrounds each change. The active change has a blue outline.
In Split, yellow shading pairs each old line with its replacement. Green marks extra new lines and red marks extra old lines.
A thin line in the same color marks their position in the opposite pane.
Unified shows removed lines in red and added lines in green.
Both views highlight whole changed phrases, including spaces and tabs between changed words.

The report highlights syntax in each loaded file without a network connection.
Git Ribbon checks the final extension on each side, ignoring case.
It recognizes `.sh .bash .zsh`, `.go .py .rs`, `.js .mjs .cjs .ts`, `.json .yaml .yml .toml`,
`.html .xml .svg .css`, `.md`, `.sql` and `.diff .patch`.
If it finds no match, it checks for a shell, Python or Node.js shebang.
Changed phrases keep their red or green background and use the ordinary text color.

Each side of a full comparison can contain up to 262,144 UTF-8 bytes and 10,000 lines. The line limit counts one plus the number of line feeds.
If either side exceeds a limit, Unified shows numbered excerpts with up to three lines of context at each end of a Git hunk. Gaps mark omitted lines.

Excerpts and unknown languages keep their change marks without syntax colors.
In JavaScript, TypeScript and Markdown, a word longer than 4,096 UTF-16 code units disables syntax colors on that side.

If the excerpts also exceed a limit, the report keeps the file and explains why it shows only a summary.
Other binary files, invalid UTF-8, symlinks, submodules, file type changes and changes to a name or mode alone also get summaries.
A summary for a binary file lists the known formats, dimensions and sizes of each side. A pure rename or a mode-only change keeps its plain summary.
Visible text changes and image comparisons count toward the total. Above 32 MiB of HTML, the command warns and still opens the complete report.

## Comment on lines

Hover over a line and click **+**. For a range, select text on one side and click **+** on a selected line.
Selections cannot cross gaps. You can comment on deleted lines and unchanged context. In Unified, choose Old or New for unchanged lines.

![Selecting two lines, saving a comment and pasting the Markdown review into an editor.](docs/comments.gif)

With the keyboard, Tab to **+** in either pane. Move it with Up and Down, then press Enter.
Choose **Save** or press Command+Enter on macOS or Ctrl+Enter on Linux. Escape cancels the draft.
Save or cancel before changing files or toggling **Files**. Both modes share your comments.

Choose **Comments** to revisit, edit or delete a comment. A marker beside a line opens the list at that line.
Revisiting a comment expands any folds that hide its range.

An image or other binary file has no lines to select. Choose **File comment** in its header to comment on the whole file.
The button appears for every binary change, including a preview that failed to load. A pure rename or a mode-only change has no button.
A file can hold several file comments. Comments stay in the tab, and the shared HTML never carries them.
The editor works as it does for lines. The current image's view and playback controls keep working while you edit.
After you save, cancel or revisit a file comment, focus returns to **File comment**.

## Copy the review

Choose **Copy review** after saving at least one comment and closing the editor.
The Markdown identifies the comparison and its resolved Git IDs. It groups comments by file and source order.
Each line comment includes the path, side, line range and selected source. A rename includes both paths.
A file comment appears first under its path with a **File comment** heading and your text.
Git Ribbon never adds image bytes, metadata, pixel counts, playback times or frame numbers to the Markdown.
Check the excerpts for secrets before sharing.

If the browser blocks clipboard access or takes longer than three seconds to confirm, Git Ribbon selects the same Markdown for you.
Copy it with Command+C on macOS or Ctrl+C on Linux, then choose **I copied it**.

**Closing or reloading the tab loses your comments.** The page asks the browser to warn you about unsaved edits and comments you have yet to copy.
The browser can skip this warning. Copy the review again after changing it.

## Embed the viewer

The [Go viewer package](viewer/doc.go) supplies JavaScript and CSS for a read-only comparison.
For syntax colors, pass your own Prism tokenizer to `mount(container, input, { prism })`.
Within the size limits, the viewer colors prepared edits in both views and raw text in Split.
Raw Unified, excerpts and oversized inputs keep their change marks without syntax colors.
The viewer bundles no grammars and reads no global Prism. Without a tokenizer, all comparison features still work.
The [standalone host example](viewer/testdata/host/README.md) shows page and panel scrolling.

## License and development

Git Ribbon is open source under the [Apache License 2.0](LICENSE).
Each HTML report includes the Prism 1.30.0 tokenizer and its [MIT license notice](internal/report/prism.js#L2-L24).

The project does not accept external contributions. Please don’t send patches or pull requests.

The [development guide](DEVELOPMENT.md) explains how to test and review changes.
