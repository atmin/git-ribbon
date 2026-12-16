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

Run the full checks from the worktree root with Go 1.24 or newer and Node 24.

```sh
gofmt -l .
go vet ./...
go test ./...
node --test 'viewer/test/*.test.js'
CGO_ENABLED=0 go build ./...
```

Formatting must print nothing.
Before a code commit, run formatting, vet and the build above. Run the focused tests that the plan names.
Changes to a shared test helper require the full checks before the commit.
For documentation alone, check links and read the changed text against the current behavior.
Always run `git diff --cached --check` and inspect the staged changes before committing.
Run the full checks again on the final commit, including any fixups. Report any check that could not run.
