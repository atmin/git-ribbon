# Git Ribbon

Review local Git changes in your browser. Scroll from the code to its tests, then copy your comments as Markdown.

![The old pane pauses beside a new function. As the tests scroll into view, the tree highlights test/client.js.](docs/review.gif)

**[Try the live demo](https://atmin.github.io/git-ribbon/)**

Ribbons connect edits across the two panes. The file tree follows you as you scroll.
Close **Files** to focus on one file.

[Walk through a sample review](docs/example.md) · [Review your own changes](docs/guide.md)

## Install and run

Git Ribbon supports macOS and Linux on arm64 and amd64. You need Git 2.45 or newer.

```sh
curl -fsSL https://github.com/atmin/git-ribbon/releases/latest/download/install.sh | sh
```

The installer puts `git-ribbon` in `~/.local/bin`.
See the [user guide](docs/guide.md) to inspect the installer or set your `PATH`.

In a trusted repository, run `git ribbon` to review unstaged changes. Git Ribbon skips untracked files.

<details>
<summary>Choose what to compare</summary>

| Command | What you see |
| --- | --- |
| `git ribbon` | The index to the working tree |
| `git ribbon --staged` | `HEAD` to the index |
| `git ribbon HEAD` | `HEAD` to the working tree, with net staged and unstaged changes |
| `git ribbon HEAD^ HEAD` | The first parent of `HEAD` to `HEAD` |
| `git ribbon main..HEAD` | `main` to `HEAD` |
| `git ribbon main...HEAD` | The merge base of `main` and `HEAD` to `HEAD` |

</details>

## Browse commit history

Run `git ribbon --history` for a read-only view of first-parent history. Scroll left for earlier commits and zoom between **Commits**, **Days** and **Months**.
Select a range to see its combined diff. Use **Previous** and **Next** to read each commit, even with the timeline folded.
Open **Commits** for messages and details. Timeline marks show which selected commits changed the current file. [Browse Git history](docs/history.md).

## Compare images

View both versions side by side. Choose **Divider** and drag the line to compare details, or choose **Difference** to highlight changed pixels.

![The old chart shows a fixed delay. The new one shows the delay doubling after each retry.](docs/compare.png)

## Copy a Markdown review

Select lines and click **+** to leave a comment.
**Copy review** groups comments by file and includes the lines you selected.

![A reviewer comments on two lines of the retry function and pastes the Markdown into an editor.](docs/comments.gif)

**Copy your comments before closing or reloading the tab.** They live only in that tab.

## Share with care

Git Ribbon leaves your repository untouched. The HTML report works offline and can contain complete source files and original images, including metadata.
Check the report and Markdown excerpts for secrets before sharing.

Keep the history URL private. It can appear in process arguments, browser history and terminal output.

## License and development

Git Ribbon is open source under the [Apache License 2.0](LICENSE).
Each HTML report includes the Prism 1.30.0 tokenizer and its [MIT license notice](internal/report/prism.js#L2-L24).

The project does not accept external contributions. Please don’t send patches or pull requests.

The [development guide](DEVELOPMENT.md) explains how to test and review changes.
For a browser theme, comparison or history inspector, see the [viewer package](viewer/doc.go) and [standalone example](viewer/testdata/host/README.md).
For line counts and unified patches in Go, use [textdiff](textdiff/diff.go).
