# Review your own changes with Git Ribbon

Start in your Git repository. If you prefer to try Git Ribbon without installing it, [walk through a sample review](example.md).

<details>
<summary>Install or update Git Ribbon</summary>

Use macOS or Linux on arm64 or amd64, with Git 2.45 or newer. The installer needs `curl` and either `shasum` or `sha256sum`.

To inspect the installer before running it, download the script and read it first.

```sh
curl -fsSL https://github.com/atmin/git-ribbon/releases/latest/download/install.sh -o install.sh
less install.sh
sh install.sh
```

The installer checks the executable’s SHA-256 digest and installs it in `~/.local/bin`.
If that directory is missing from `PATH`, run the following command and add it to your shell profile.

```sh
export PATH="$HOME/.local/bin:$PATH"
```

Run `git ribbon -h` to check the installation.

For a manual install, download the matching executable and `SHA256SUMS` from the [latest release](https://github.com/atmin/git-ribbon/releases/latest).
Choose `darwin` for macOS or `linux` for Linux. Use `arm64` for Apple silicon or 64-bit ARM, and `amd64` for x86-64.
Use `shasum -a 256` or `sha256sum` to compare the executable’s digest with the entry in `SHA256SUMS`.
If they match, rename the executable to `git-ribbon`, run `chmod +x git-ribbon` and place it on your `PATH`.

To build from source with Go 1.24 or newer, run `GOBIN="$HOME/.local/bin" go install ./cmd/git-ribbon` from the Git Ribbon checkout.

</details>

## 1. Choose what to compare

Run one of these commands from any directory in a trusted working tree.

| To review | Run |
| --- | --- |
| Staged and unstaged changes together | `git ribbon` |
| Only what you staged | `git ribbon --staged` |
| The latest commit | `git ribbon HEAD` |
| Your branch since its merge base with `main` | `git ribbon main...HEAD` |

Git Ribbon prints the path to a temporary HTML file and opens it in your browser. The command leaves the working tree, index and refs unchanged.

<details>
<summary>Browse commit history</summary>

Run `git ribbon --history` from the repository. Add a commit ID, tag or branch name to choose a tip other than `HEAD`.
Git Ribbon resolves the tip once, prints a private loopback URL and opens it in your browser. Press Ctrl+C to stop the session.

The timeline walks the tip’s first parents. A merge occupies one slot and includes its changes against its first parent.
The browser starts with up to 100 commits. Scroll left or use the earlier arrow to load more history.
Loading earlier commits keeps your selection and comparison. If a request fails, choose **Retry earlier commits**.
A range starting at a root commit compares against the empty tree.
A range starting at a commit whose first parent is unavailable cannot be compared. Choose a later first commit.

Drag or Shift-click to select an inclusive range. Use minus, the scale menu and plus to switch among **Months**, **Days** and **Commits**.
Zooming keeps the selected endpoints. In **Commits**, each dot is one commit. Blue connects the selected commits and rings mark the endpoints.
In **Days** and **Months**, each green circle shows the loaded total. A one-third blue arc on **12** means four of twelve commits are selected.
Hover or focus a circle for exact counts. An asterisk marks a group that may be incomplete.
Use the arrows beside the track to move through history. Choose **Show selection** to find the selected range again.

The combined diff compares the first parent of the first selected commit with the last selected commit. The totals describe that net change.
Choose a row in **Commits** to inspect its changes, even when the combined diff is empty. A triangle marks the inspected commit.
From a combined range, **Previous** opens its last commit and **Next** opens its first. Keep stepping to visit each member in order.
For a single selection, **Previous** and **Next** select adjacent commits. **Previous** can load an earlier page at the oldest loaded commit.
**All N commits** restores the combined file and reading position. Fold **Timeline** to keep the title, totals and stepping controls above the diff.

Choose the title to read and copy its details. A commit shows both identities, dates, the full ID and the message up to 64 KiB.
A range shows both endpoints and their dates. The details include the repository and fixed tip.
If copying fails, use the selected text and your browser’s copy command.

**Files** opens on desktop. The sidebar toggle closes the navigator and reopens its last tab.
With either tab open, scroll across changed files. **Files** follows your scroll, and choosing a path jumps to its changes or summary.
Switch tabs to keep the same file and line. Close the sidebar to read one file.
Both dividers support drag and the Left and Right keys. Double-click to fit **Files** or reset **Commits**.
The page remembers each width. On narrow screens the open navigator stacks above the diff.

File marks and their caption appear when a file is active in a multi-commit range.
Small bars mark the selected commits that changed the active file. On a circle, a bar means at least one selected commit in that group changed the file.
The caption gives the number of matches. Choose it to show the full path. Stepping visits every commit in order.
Git Ribbon follows first-parent changes and detected renames. A copy or a new file at a reused path starts a separate history.
A change and its revert can both leave marks. Zero matches is an available result. Missing metadata shows an unavailable message.
If the raw change metadata exceeds 16 MiB or the estimated index exceeds 24 MiB, choose a smaller range. The diff remains available.

The history browser is read-only. To leave comments and copy a Markdown review, open a regular HTML review using one of the commands above.

Keep the private URL to yourself. It can appear in terminal output, browser history and the browser opener’s process arguments.

</details>

<details>
<summary>Why is a change missing?</summary>

The default comparison shows the net change to tracked files since `HEAD`. It skips untracked files.
If you stage a change and undo it in the working tree, use `git ribbon --staged` to see it.
An empty comparison prints `No changes.` and creates no file.

For a specific commit, replace `HEAD` with a commit ID or branch name. Git Ribbon compares that commit with its first parent.
For three dots, name both tips. Git Ribbon compares their single merge base with the right tip.

A root commit or a branch without commits uses the empty tree on the left. Before the first commit, only paths in the index appear.
Resolve merge conflicts before reviewing.

</details>

<details>
<summary>What if my browser cannot open the report?</summary>

Open the printed path manually. If your browser restricts temporary folders, copy the file to a folder it can read.
Use a current browser with JavaScript and gzip support through `DecompressionStream`.

The report works offline without a server or a checkout. Copy the file to keep it through system cleanup.
Delete the temporary copy when you finish.

</details>

## 2. Read the changes

Every HTML review starts with **Files** open. Scroll through the changed files on one page.
The tree highlights the current file. Choose a file to jump to its first change or summary.
Icons distinguish source files, tests, JSON and Markdown. Hover over a shortened filename to see the full path and status.

Drag the divider beside **Files** to give more space to names or code.
Double-click to fit the longest visible name within the available space. Double-click again to restore the previous width.
The report remembers your choice when you reopen **Files**. On narrow screens the tree moves above the comparison.

Choose **Show** to reveal folded lines and **Hide** to fold them again.
Close **Files** to focus on one file at full width. Use the picker to switch files.
Reopen **Files** to continue scrolling across files.

With the page focused and no text selected, use these keys.

| Key | Action |
| --- | --- |
| Left or Right | Visit the previous or next file, including summaries. |
| Up or Down | Visit the previous or next change across files. Skip summaries. |
| Escape | Close a dialog or cancel a draft first. Otherwise, close **Files**. |

Tab to the divider to adjust **Files** with the keyboard.

| Key | Action |
| --- | --- |
| Left or Right | Resize by 8 pixels. Hold Shift to move 32 pixels. |
| Home or End | Set the minimum or maximum width. |
| Enter or Space | Fit visible names or restore the previous width. |

<details>
<summary>How do I read the ribbons, colors and folds?</summary>

In **Split**, ribbons connect related edits. Yellow pairs replacements. Green marks additions and red marks removals.
The blue outline marks the active change. During a long insertion, the old pane can pause while the new pane scrolls.
At the end of either file, up to one screen of blank space shows where the other version continues.

**Unified** puts removed and added lines in one column. Comparisons narrower than 720 pixels use this view automatically.
Both views highlight changed phrases.

With **Files** open, Git Ribbon folds long stretches of unchanged lines and leaves three beside each change.
Each fold hides at least 20 lines between changes or at least three at either end of the file.
Open each fold separately. It stays open when you switch views or return to the file.
Closing **Files** expands the full text. Gaps in numbered excerpts stay in both views.

</details>

<details>
<summary>Why do I see excerpts or a summary?</summary>

Each side can contain up to 1 MiB of UTF-8 text and 10,000 lines. A final newline counts as an extra line.
If either side exceeds a limit, Git Ribbon explains why and shows numbered excerpts.
You get a summary if the excerpts also exceed a limit or a patch line exceeds 256 KiB.

Unsupported binary files, invalid UTF-8, symlinks, submodules, type changes, pure renames and mode-only changes also get summaries.

</details>

<details>
<summary>Why are syntax colors missing?</summary>

Git Ribbon checks the final extension on each side, ignoring case. It recognizes
`.sh .bash .zsh`, `.go .py .rs`, `.js .mjs .cjs .ts`, `.json .yaml .yml .toml`,
`.html .xml .svg .css`, `.md`, `.sql` and `.diff .patch`.
If the extension gives no match, Git Ribbon checks for a shell, Python or Node.js shebang.

If either side exceeds 256 KiB, both sides keep change marks without syntax colors.
Excerpts and unknown languages also skip syntax colors.
In JavaScript, TypeScript and Markdown, a word longer than 4,096 UTF-16 code units disables syntax colors on that side.

</details>

### Review Markdown

**Rendered** starts on for complete `.md` and `.markdown` files in **Split** and **Unified**.
Git Ribbon ignores case. For a rename, both paths must have a Markdown extension.

Turn off **Rendered** to read the source. Your choice applies to all Markdown files in the report until you reload it.
When `**fast**` changes to `__fast__`, both sides show **fast**. Choose **View markup** to see the source at that change.

In **Split**, your selection stays in the pane where you started dragging, even across the divider.
Copying a selection gives you the visible text. **Copy review** includes the original source lines with Markdown punctuation.

<details>
<summary>What does Rendered support?</summary>

Git Ribbon formats Markdown offline. It recognizes headings that start with `#`, simple lists, task lists, quotes, emphasis, inline code and fenced code blocks.
It aligns simple rectangular tables with 2 to 12 columns. Each separator cell needs at least three hyphens.
An escaped pipe ends table formatting.
Links and images show their labels and destinations. You cannot follow the links, and the report never loads those images.
Raw HTML and unsupported syntax stay visible as text.

Each line can contain up to 16,384 UTF-16 code units, including the line ending.
Git Ribbon counts text spans, formatting marks and line endings as tokens.
It allows 512 tokens per line and 32,768 per side.
If formatting fails or exceeds a limit, the report shows a notice and the source for both sides.

</details>

### Compare images and animations

Choose **Both**, **Old** or **New** to inspect the originals. In **Divider**, drag the line to reveal either version.
In **Difference**, amber marks changed pixels and gray marks unchanged pixels.
When the image dimensions differ, green marks pixels only in **New** and red marks pixels only in **Old**.

For animated GIFs, choose **Play** to watch both versions together. The shorter one holds its last frame.
Pause and drag the timeline to inspect a moment.
**Previous** and **Next** step to a frame change on either side. **Difference** pauses playback so you can compare those frames.
Choosing another file pauses the shared timeline. Opening or closing **Files** reloads images and resets playback.

<details>
<summary>Why is an image control unavailable?</summary>

Git Ribbon recognizes PNG, JPEG, WebP and GIF by their contents. Each side can hold up to 5 MiB and 16 million pixels.
Added and deleted images have only one side. A failed preview shows the reason when available.

**Divider** and **Difference** align the top left corners. Their combined canvas allows 16 million pixels.
**Difference** compares the pixels your browser renders. Two different files can look identical. Fully transparent pixels always match.

The shared timeline allows 4 million pixels per side and 4,096 frames per GIF.
If the browser cannot decode individual frames or a GIF exceeds a limit, **Native playback** runs the visible GIFs independently.
In that mode, **Divider** and **Difference** use the first frames. Animated PNG and WebP previews always show their first frame.

</details>

## 3. Leave comments

For one line, hover over it and click **+**. For a range, select text on one side and click **+** beside a selected line.
Expand any folds in the range before selecting it. A selection cannot cross a gap in an excerpt.
You can comment on deleted lines and unchanged context. In **Unified**, choose **Old** or **New** for unchanged lines.

| Task | How to do it |
| --- | --- |
| Start a comment with the keyboard | Tab to **+**, move with Up or Down and press Enter. |
| Save a draft | Command+Enter on macOS or Ctrl+Enter on Linux. |
| Revisit, edit or delete a comment | Open **Comments**. Choosing a comment reveals any folded lines it covers. |
| Comment on a binary file | Choose **File comment**, even if the preview failed. |

Save or cancel a draft before changing files or toggling **Files**. Both views share your comments.

**Save** keeps your comments in the current tab. Copy them before closing or reloading it.

## 4. Copy and share your review

After saving your comments, open **Comments** to check them. Choose **Copy review** and paste the Markdown into an editor.

The Markdown identifies the comparison and its Git IDs. It groups comments by file and includes selected source lines.
File comments include no image data. If you edit a comment, copy the review again.

If the browser blocks clipboard access, Git Ribbon selects the Markdown for you.
Copy it with Command+C or Ctrl+C, then choose **I copied it**.

### Share the comparison

To share the comparison itself, use the HTML file at the path Git Ribbon printed. It works offline and contains no comments.
Git Ribbon warns on standard error when a report embeds original images or exceeds 32 MiB.

**Before sharing**, check the HTML for secrets, even on unchanged lines. It can contain complete source files and original images with private metadata.
Check Markdown excerpts too.
