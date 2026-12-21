# Browse Git history

Run `git ribbon --history` in a trusted working tree to open a read-only history session. Git Ribbon starts at `HEAD`.

```sh
git ribbon --history main
```

You can give Git Ribbon a branch, tag or commit ID. It resolves that tip once and prints a private loopback URL. Restart Git Ribbon to follow a moving ref. Press Ctrl+C to stop the session.
Each session keeps one active comparison. Opening another comparison in a second tab can expire file requests and highlights in the first.
For independent tabs, start separate sessions.

![A selected range of 25 commits shows marks over seven commits that changed history.txt. The Files sidebar and diff are open below.](history-file-marks.png)

## Choose a comparison

The timeline follows first parents in Git order, oldest on the left. A merge occupies one slot and shows its changes against its first parent.
The browser starts with up to 100 commits and selects the pinned tip. The arrows beside the track scroll the timeline. Scroll left to load an older page.
The selection and diff stay in place when a page arrives. If a request fails, choose **Retry earlier commits**.

Click a dot to select a commit, or click a day or month to select its commits.
Drag from one dot or circle to another, or Shift-click, to select an inclusive range. Drag from an empty part of the track to pan.
With a timeline mark focused, use Left and Right to select adjacent marks. Hold Shift to extend the range.

Use **−**, the scale menu and **+** to switch among **Months**, **Days** and **Commits**.
Zooming keeps the selected endpoints. The blue line and rings at the Commits scale show the range and its ends.
Each circle at the Days or Months scale shows the total loaded commits in that group. Calendar dates follow your browser’s time zone.
A one-third blue arc on a circle labeled **12** means four of twelve loaded commits are selected.
Hover or focus a circle for the exact counts. An asterisk marks a group that may be incomplete.
Choose **Show selection** beside the track to return to the selected range.

![A day with twelve loaded commits shows a count of 12, a blue arc for four selected commits, a bar for file changes, and a separate inspection triangle.](history-day-selection.png)

The combined diff compares the first parent of the first selected commit with the last selected commit. The totals describe that net change.
A range beginning at a root commit compares against the empty tree.
A range beginning at a commit whose first parent is unavailable cannot be compared. Choose a later first commit.

## Step through commits

With a multi-commit range selected, choose a row in **Commits** to inspect its changes. A triangle below the timeline marks the inspected commit.
Open **Commits** to read the message and details below the selected or inspected commit.
The selected range stays intact, even when its combined diff is empty. Choose **All N commits** to restore the combined file and reading position.

| Comparison | Previous | Next |
| --- | --- | --- |
| One selected commit | Select the preceding commit. | Select the following commit. |
| A combined range | Inspect its last commit. | Inspect its first commit. |
| One inspected commit in a range | Inspect the preceding member. | Inspect the following member. |

**Previous** can load an older page when the single selection reaches the oldest loaded commit. The buttons stop at the available ends.
For a comparison you visit for the first time, stepping keeps the current file if its path matches. Revisiting a comparison restores its saved reading position.

Choose **Timeline** to fold the track. The title, totals and stepping buttons stay above the diff.

![With the timeline folded, the title and commit navigation stay visible above the Files sidebar and the diff.](history-folded.png)

In **Commits**, use Up and Down on a row to inspect adjacent commits.
The expanded row shows up to 64 KiB of the message, the full commit ID and each parent ID.
It also shows the author, committer and original time offsets. If the request fails, choose **Retry details**.
For a combined range, scroll past the rows to see its endpoints, dates and comparison scope.
Both views show the repository and pinned tip.
Use **Copy details** for either view. In a commit’s details, use **Copy ID** to copy just its ID.
If clipboard access fails, use your browser’s copy command on the selected text.
If the track is folded, choose **Timeline** first. Then use **Show selection** beside the track to find the range.

## Keep the file in view

**Files** opens on desktop. **Commits** shows the selected range and loads additions and removals as rows come into view.
If those requests fail, choose **Retry commit totals**.
Both tabs keep the continuous diff open. Switch tabs to keep the same file and line.
In **Files**, the highlighted path follows your scroll. Choose a path to jump to its changes or summary.
The sticky file row holds the picker, file details, view and change controls.

Use the sidebar toggle to read just the current file. Reopening restores the last tab.
On narrow screens, the sidebar starts closed. Open it to see it above the diff. On wider screens, drag the divider to resize the active tab.
Use Left and Right on a focused divider for smaller adjustments, or hold Shift for larger ones.
Use Home or End to set the minimum or maximum. Double-click or press Enter to fit **Files** or reset **Commits**.
The page remembers the width of each tab.

## Find the commits that changed a file

With the timeline open and an active file in a multi-commit range, small bars mark the selected commits that changed that file.
A bar above a circle means at least one selected commit in that group changed the file. Hover or focus the circle for the exact number of matches in that group.
The caption shows the number of matches. Choose it to reveal the full path.
When you inspect a commit, its active file is still matched across the selected range.
The marks leave stepping unchanged. **Previous** and **Next** visit every commit in order.

Git Ribbon compares each commit with its first parent and follows Git-detected renames within the range.
A copy or a new file at a reused path starts a separate history. A change and its revert can both leave marks.
Zero matches is an available result. Missing metadata shows an unavailable message.
The lookup is limited to 16 MiB of raw metadata and 24 MiB of estimated index data.
If the lookup exceeds either limit, the caption asks for a smaller range and the diff remains available.

Keep the session URL private. It can appear in terminal output, browser history and the opener’s process arguments.
To leave comments or share a Markdown review, [open a regular HTML review](guide.md#1-choose-what-to-compare).
