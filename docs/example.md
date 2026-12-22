# Git Ribbon by example

An HTTP client now doubles the delay between retries. Its new chart shows a two-second wait.
**Does the client ever reach it?**

In this worked example, you’ll check a retry policy against its tests and chart. You’ll leave two comments and copy a Markdown review.

Open the [live sample review](https://atmin.github.io/git-ribbon/) in another tab. You can try it without installing Git Ribbon.

The sample compares the retry policy commit with its first parent. For offline use, open [index.html](index.html) on GitHub and choose **Download raw file**.
Open the saved file in your browser.

## 1. Find the retry limit

The **Files** tree lists two files named `client.js`. Start with the one under `src`.

Find `MAX_TRIES` and `MAX_MS` in the new code. The client allows **four attempts** and caps each delay at **2,000 ms**.

Scroll down to `backoff`. The first delay is 250 ms. Count how many times the client would need to wait to reach the cap.

## 2. Follow the change into the tests

Keep scrolling. At the end of `src/client.js`, Git Ribbon folds 12 unchanged lines. Choose **Show** to inspect them, then **Hide** to fold them again.

![The header for test/client.js appears below the last change in src/client.js and its folded lines.](from-code-to-tests.png)

When `test/client.js` reaches the top, the tree highlights it. Find the test named `retries twice`.

The third request succeeds. The test expects three requests but only two waits, **250 ms and 500 ms**.
What happens if every request fails?

## 3. Leave a question on the code

Choose `src/client.js` in the tree. Close **Files** to read the whole file at full width.

Find the loop that starts at `i = 1`. On the fourth failure, `canRetry` returns `false`. The client throws an error before it reaches `sleep`.

1. Select new lines **19–20**, starting at `function canRetry`.
2. Click **+** beside either selected line. Check that the editor says **New lines 19–20**.
3. Enter the question below and choose **Save**.

> Can we test that the client stops after the fourth failure without waiting again?

![The comment editor shows the selected range beside the new canRetry function.](line-comment.png)

**Save** keeps the comment in this tab. Leave it open until you copy the review.

## 4. Check the chart

Open **Files** and choose `test/snapshots/retries.png`. Compare the two charts, then choose **Difference**.
The amber stripes show which pixels changed. The second bar stays at 500 ms in both versions.

![The first, third and fourth bars changed. The fourth bar now reads 2000 ms.](changed-pixels.png)

Four attempts leave room for **three waits**. They last 250, 500 and 1,000 ms. The two-second delay would come before a fifth attempt.
The old chart also showed too many waits. The old client allowed just two attempts, with one wait between them.

Choose **File comment** in the image header. Enter this comment and choose **Save**.

> Four attempts allow only three waits. Can we remove the 2,000 ms bar?

## 5. Copy the review

Open **Comments** and choose your first comment to revisit the two lines you selected.

Choose **Copy review** and paste into an editor. [Compare your result with the sample Markdown](example-review.md).

Look for the two lines of code under `src/client.js`. The chart comment includes the path and your words. The image stays out of the Markdown.

**Copy again after editing.** Closing or reloading the tab loses your comments. The HTML report contains only the comparison.

---

Ready to try this in your repository? [Review your own changes with Git Ribbon](guide.md).

Run `git ribbon --history` to browse past commits in a read-only session. Select a range and use **Previous** and **Next** to read each commit. [Browse Git history](history.md).
