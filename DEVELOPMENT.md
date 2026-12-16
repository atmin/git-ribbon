# Developing Git Ribbon

Read [README.md](README.md) first, including the [policy on external contributions](README.md#license-and-development).
Keep the README accurate as the behavior changes.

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

The [recorder](scripts/record-demos.cjs) runs `git ribbon HEAD` in a temporary repository with [two fixed commits](scripts/demos/fixture.cjs).
It opens the report in headless Chromium and keeps the copied Markdown in memory.
The [recording page](scripts/demos/stage.html) supplies the terminal, pointer, keycaps and editor.

Check the executable path that the recorder prints. It writes both GIFs to the checkout that holds the script.
The original recordings use macOS on Apple silicon. System fonts can change the pixels and line breaks on other machines.

Check `docs/review.gif` and `docs/comments.gif` in the README after each run.
The left pane should pause during the insertion. The Markdown should include the selected lines and comment.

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
