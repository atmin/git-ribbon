# Git Ribbon

Run `git ribbon` to review local Git changes in your browser. The command writes a private HTML file and prints its absolute path.
You can read the file offline after the command exits. The page needs no server or checkout.

**Treat the HTML like source code.** It can contain complete files, including secrets on unchanged lines.
Check the contents before sharing a copy.

## Install

Use Git 2.45 or newer on macOS or Linux. To build from source, install Go 1.24 or newer.
From the root of this checkout, run

```sh
go install ./cmd/git-ribbon
```

Put the Go installation directory for executables on your `PATH`. Go uses `GOBIN` when set and otherwise uses the first `GOPATH` directory's `bin` folder.
Run `git ribbon -h` to check the installation.

## Choose a comparison

Run the command from any directory inside a trusted working tree.

| Command | Left side | Right side |
| --- | --- | --- |
| `git ribbon` | `HEAD` | Tracked files with staged and unstaged changes together |
| `git ribbon --staged` | `HEAD` | The index |
| `git ribbon HEAD` | The first parent of the named commit | The named commit |
| `git ribbon main...HEAD` | The merge base of the two tips | The right tip |

Replace `HEAD` with a commit name or ID. For three dots, supply both names and use tips with one merge base.
A root commit or a branch without commits uses the empty tree on the left.
The default comparison shows the net change. It skips untracked files and changes staged and then undone in the working tree.
If nothing changed, the command prints `No changes.` and creates no review.

## Read the review

Use a browser with JavaScript and gzip support through `DecompressionStream`.
Choose a file from the header. Left and Right move between files. Up and Down move between changes across files.
At widths of 720 pixels or more, choose Split or Unified. Narrower views use Unified.
Large files show numbered excerpts in Unified. Files without visible text changes show a summary.

The command uses `open` on macOS and `xdg-open` on Linux.
If opening fails, open the printed path manually. If your browser restricts access to temporary folders, copy the file to a folder it can read.
The command warns above 32 MiB and still opens the complete review.

Temporary files can disappear during system cleanup. Copy the file to keep it. Delete the temporary file when you finish.

## Comment on lines

Hover over a line and click **+**. To comment on several lines, select text on one side and click **+** on a selected line.
Selections must stay on the same side and cannot cross a gap. In Unified, choose Old or New for unchanged lines.

With the keyboard, Tab to the **+** button in either pane. Move it with Up and Down, then press Enter.
Choose Save or press Command+Enter on macOS or Ctrl+Enter on Linux. Escape cancels the draft.
Save or cancel before changing files.

Comments stay in this tab. The HTML file stays unchanged.
Closing or reloading the tab loses your work. The page asks the browser to warn you, but the browser can skip the warning.

The [viewer package](viewer/doc.go) also supplies the JavaScript and CSS for embedding in another page.
Read [the project conventions](AGENTS.md) before contributing.
