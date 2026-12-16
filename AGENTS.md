# Git Ribbon conventions

Read [README.md](README.md) first. Keep it accurate as the behavior changes.

## Work

These rules apply from the first feature. Plan each feature before building it. Build an approved plan in a linked worktree on a branch.
Keep each step small enough to test, build and review on its own.
Start with a failing test or record the manual check before changing the code.

Run the step checks before committing. Write one commit per step with one subject line in the form `type: imperative subject`.
After each step commit, start the full checks and a fresh, read-only Claude review of that commit in parallel.
Answer every finding. Run the step checks again for each correction and commit it as a fixup to the step.
The next full run covers those fixups. Finish the review and the checks before starting the next step.
Fold, merge or push only on request.

## Boundaries

Keep the reusable viewer independent of Git, the command and the host page.
Use the Go standard library and browser APIs first. Discuss a new dependency in the plan.
The command must leave the reviewed repository unchanged. Keep all source text and review comments local.
Run Git tests in disposable repositories. Tests must never open the real browser or call an agent.

## Checks

Run checks from the root of the worktree. Once the Go module exists, the full checks are

```sh
gofmt -l .
go vet ./...
go test ./...
CGO_ENABLED=0 go build ./...
```

Formatting must print nothing. Once the first JavaScript tests exist, also run the following command with Node 24.

```sh
node --test 'viewer/test/*.test.js'
```

Before a code commit, run formatting, vet and the build above. Run the focused tests that the plan names.
Changes to a shared test helper require the full checks before the commit.
For documentation alone, check links and read the changed text against the current behavior.
Always run `git diff --cached --check` and inspect the staged changes before committing.
Run the full checks again on the final commit, including any fixups. Report any check that could not run.
