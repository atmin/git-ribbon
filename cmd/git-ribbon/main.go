// Command git-ribbon reviews local changes and browses a fixed Git history.
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"syscall"

	"github.com/atmin/git-ribbon/internal/gitdiff"
	"github.com/atmin/git-ribbon/internal/report"
)

const usage = `usage: git ribbon [<revision> | <left> <right> | [<left>]..[<right>] | [<left>]...[<right>]] [--] [<path>...]
       git ribbon --cached [<revision>]
       git ribbon [--cached] --merge-base <revision>
       git ribbon --cached --merge-base
       git ribbon --merge-base <left> <right>
       git ribbon --history [<tip>]

  git ribbon                   Compare the index with tracked working files.
  git ribbon <revision>        Compare a revision with tracked working files.
  git ribbon --cached [<rev>]   Compare a revision or HEAD with the index.
  git ribbon --staged [<rev>]   Use the same comparison as --cached.
  git ribbon HEAD^ HEAD        Compare HEAD with its first parent.
  git ribbon <commit>^!        Review a single-parent commit.
  git ribbon <left> <right>    Compare two revisions directly.
  git ribbon <left>..<right>   Compare two revisions directly.
  git ribbon <left>...<right>  Compare the merge base with the right tip.

  --merge-base with one commit compares its merge base with HEAD against the
  working tree or, with --cached, the index. With two commits it compares
  their merge base against the second commit. With --cached and no commit
  it compares HEAD against the index.

  git ribbon --history [<tip>] Browse first-parent history from a fixed tip.

An omitted tip in a dotted comparison defaults to HEAD. Bare .. is a path.
Direct, working tree and index comparisons also accept tree objects.
Paths are relative to the caller's directory. Use -- to separate revisions
from paths and to select filenames beginning with a dash.

Filter changes with --diff-filter, -S or -G, --pickaxe-all and --pickaxe-regex.
Control rename detection with -M, --find-renames and --no-renames.
Show changed lines with -w, -b, --ignore-all-space, --ignore-space-change,
--ignore-space-at-eol or --ignore-cr-at-eol.

The private HTML file can include secrets from unchanged lines.
`

const warnAbove = 32 << 20

type command struct {
	stdout, stderr io.Writer
	write          func(io.Writer, gitdiff.Scope, report.Files) (int64, error)
	open           func(context.Context, string) error
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	status := run(ctx, os.Args[1:], command{stdout: os.Stdout, stderr: os.Stderr, write: report.Write, open: openFile})
	stop()
	os.Exit(status)
}

func run(ctx context.Context, args []string, cmd command) int {
	if len(args) == 1 && (args[0] == "-h" || args[0] == "--help") {
		fmt.Fprint(cmd.stdout, usage)
		return 0
	}
	var err error
	if len(args) > 0 && args[0] == "--history" {
		err = runHistory(ctx, args[1:], cmd)
	} else {
		err = review(ctx, args, cmd)
	}
	if err != nil {
		fmt.Fprintln(cmd.stderr, "git ribbon:", err)
		if errors.Is(err, gitdiff.ErrUsage) {
			fmt.Fprint(cmd.stderr, usage)
			return 2
		}
		return 1
	}
	return 0
}

func review(ctx context.Context, args []string, cmd command) error {
	scope, err := gitdiff.Resolve(ctx, gitdiff.Runner{}, args)
	if err != nil {
		return err
	}
	if scope.Warning != "" {
		fmt.Fprintln(cmd.stderr, "git ribbon:", scope.Warning)
	}
	scope.TempDir, err = temporaryDir(scope.Root)
	if err != nil {
		return err
	}
	scope.Runner.Env = append(scope.Runner.Env, "TMPDIR="+scope.TempDir)
	embeds := false
	files := func(visit func(gitdiff.Prepared) error) error {
		return gitdiff.Read(ctx, scope, func(f *gitdiff.File) error {
			prepared, err := gitdiff.Prepare(ctx, scope, f)
			if err != nil {
				return fmt.Errorf("prepare %s: %w", gitdiff.DisplayPath(f.NewPath), err)
			}
			embeds = embeds || prepared.Image != nil
			return visit(prepared)
		})
	}
	dst := &reviewFile{dir: scope.TempDir}
	size, err := cmd.write(dst, scope, files)
	if dst.file == nil {
		if err != nil {
			return err
		}
		_, err = fmt.Fprintln(cmd.stdout, "No changes.")
		return err
	}
	path := dst.file.Name()
	if closeErr := dst.file.Close(); closeErr != nil {
		err = errors.Join(err, closeErr)
	}
	if err != nil {
		return errors.Join(err, os.Remove(path))
	}

	if size > warnAbove {
		fmt.Fprintf(cmd.stderr, "git ribbon: warning: the complete review exceeds 32 MiB (%d bytes).\n", size)
	}
	if embeds {
		fmt.Fprintln(cmd.stderr, "git ribbon: warning: the review embeds the original image files. They can carry private metadata such as locations.")
	}
	if _, err := fmt.Fprintln(cmd.stdout, path); err != nil {
		return fmt.Errorf("print review path %s: %w", path, err)
	}
	if err := cmd.open(ctx, path); err != nil {
		return fmt.Errorf("cannot open the review automatically: %w. Open %s in your browser", err, path)
	}
	return nil
}

// Create the file on the first write. An empty comparison creates no report.
type reviewFile struct {
	dir  string
	file *os.File
}

func (dst *reviewFile) Write(data []byte) (int, error) {
	if dst.file == nil {
		f, err := os.CreateTemp(dst.dir, "git-ribbon-*.html")
		if err != nil {
			return 0, fmt.Errorf("create temporary review: %w", err)
		}
		dst.file = f
		if err := f.Chmod(0o600); err != nil {
			return 0, fmt.Errorf("set review permissions: %w", err)
		}
	}
	return dst.file.Write(data)
}

// Check the physical ancestors, including on case-insensitive file systems.
// A TMPDIR inside the checkout must not receive the report or the private index.
func temporaryDir(root string) (string, error) {
	checkout, err := os.Stat(root)
	if err != nil {
		return "", fmt.Errorf("inspect working tree: %w", err)
	}
	for _, candidate := range []string{os.TempDir(), "/tmp", "/var/tmp"} {
		dir, err := filepath.Abs(candidate)
		if err != nil {
			continue
		}
		dir, err = filepath.EvalSymlinks(dir)
		if err != nil {
			continue
		}
		for p := dir; ; p = filepath.Dir(p) {
			info, err := os.Stat(p)
			if err != nil || !info.IsDir() || os.SameFile(info, checkout) {
				break
			}
			if filepath.Dir(p) == p {
				return dir, nil
			}
		}
	}
	return "", errors.New("no safe temporary directory found. Set TMPDIR to a writable directory outside the working tree")
}

func openFile(ctx context.Context, path string) error {
	cmd, err := openCommand(ctx, runtime.GOOS, path)
	if err != nil {
		return err
	}
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%s: %w", cmd.Args[0], err)
	}
	return nil
}

func openCommand(ctx context.Context, platform, path string) (*exec.Cmd, error) {
	switch platform {
	case "darwin":
		return exec.CommandContext(ctx, "open", path), nil
	case "linux":
		return exec.CommandContext(ctx, "xdg-open", path), nil
	default:
		return nil, fmt.Errorf("no browser opener for %s", platform)
	}
}
