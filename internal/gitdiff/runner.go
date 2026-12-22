// Package gitdiff reads a local Git comparison without changing the
// repository. Every Git call goes through Runner.
package gitdiff

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
)

// Errors that callers can test with errors.Is.
var (
	// ErrUsage marks an unsupported request.
	ErrUsage = errors.New("unsupported request")
	// ErrRevision marks a revision that does not name the required object.
	ErrRevision = errors.New("invalid revision")
	// ErrMergeBase marks a request whose merge base cannot be resolved.
	ErrMergeBase = errors.New("no single merge base")
	// ErrRepository marks a directory without a usable working tree.
	ErrRepository = errors.New("not a Git working tree")
	// ErrUnsupportedGit marks a Git older than 2.45 or without --no-lazy-fetch.
	ErrUnsupportedGit = errors.New("Git 2.45 or newer is required")
)

// maxStderr bounds the error text kept from a failed call.
const maxStderr = 4096

// GitError is a Git call that ran and exited unsuccessfully.
type GitError struct {
	Args     []string
	ExitCode int
	Stderr   string
}

func (e *GitError) Error() string {
	msg := fmt.Sprintf("git %s: exit status %d", strings.Join(e.Args, " "), e.ExitCode)
	if e.Stderr != "" {
		msg += ": " + e.Stderr
	}
	return msg
}

// Runner starts Git with a fixed environment. The zero Git means "git" on the
// path. Dir is the working directory of every call.
type Runner struct {
	Git string
	Dir string
	// Env holds extra KEY=value settings for each call, after the fixed ones.
	Env []string
}

// Command builds a Git call with an argument list. The caller owns starting it
// and reading its pipes, so large output can be streamed.
func (r Runner) Command(ctx context.Context, args ...string) *exec.Cmd {
	bin := r.Git
	if bin == "" {
		bin = "git"
	}
	cmd := exec.CommandContext(ctx, bin, append([]string{"--no-lazy-fetch"}, args...)...)
	cmd.Dir = r.Dir
	cmd.Env = append(sanitizedEnv(os.Environ()), r.Env...)
	return cmd
}

// Output runs a short Git call and returns its standard output. A nonzero exit
// is a *GitError. Use Command for output that can be large.
func (r Runner) Output(ctx context.Context, stdin io.Reader, args ...string) ([]byte, error) {
	out, _, err := r.output(ctx, stdin, args...)
	return out, err
}

// output also returns bounded diagnostics from successful Git calls.
func (r Runner) output(ctx context.Context, stdin io.Reader, args ...string) ([]byte, string, error) {
	var out bytes.Buffer
	diagnostics, err := r.run(ctx, stdin, &out, args...)
	if err != nil {
		var exit *GitError
		if !errors.As(err, &exit) {
			return nil, diagnostics, err
		}
	}
	return out.Bytes(), diagnostics, err
}

// run collects bounded diagnostics. A nil stdout discards the command output.
func (r Runner) run(ctx context.Context, stdin io.Reader, stdout io.Writer, args ...string) (string, error) {
	cmd := r.Command(ctx, args...)
	cmd.Stdin = stdin
	stderr := &limitedBuffer{max: maxStderr}
	cmd.Stdout, cmd.Stderr = stdout, stderr
	err := cmd.Run()
	diagnostics := strings.TrimSpace(stderr.String())
	if err != nil {
		if ctx.Err() != nil {
			return diagnostics, ctx.Err()
		}
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return diagnostics, &GitError{Args: args, ExitCode: exit.ExitCode(), Stderr: diagnostics}
		}
	}
	return diagnostics, err
}

// Check requires Git 2.45 or newer with the --no-lazy-fetch option.
func (r Runner) Check(ctx context.Context) error {
	out, err := r.Output(ctx, nil, "version")
	if err != nil {
		var ge *GitError
		if errors.As(err, &ge) {
			return fmt.Errorf("%w: %v", ErrUnsupportedGit, err)
		}
		return err
	}
	ok, err := versionSupported(string(out))
	if err != nil {
		return fmt.Errorf("%w: %v", ErrUnsupportedGit, err)
	}
	if !ok {
		return fmt.Errorf("%w: found %q", ErrUnsupportedGit, strings.TrimSpace(string(out)))
	}
	return nil
}

// versionSupported reads the output of `git version`.
func versionSupported(out string) (bool, error) {
	rest, ok := strings.CutPrefix(strings.TrimSpace(out), "git version ")
	if !ok {
		return false, fmt.Errorf("unrecognized version output %q", strings.TrimSpace(out))
	}
	words := strings.Fields(rest)
	if len(words) == 0 {
		return false, fmt.Errorf("missing version number")
	}
	fields := strings.Split(words[0], ".")
	if len(fields) < 2 {
		return false, fmt.Errorf("unrecognized version %q", rest)
	}
	major, err1 := strconv.Atoi(fields[0])
	minor, err2 := strconv.Atoi(fields[1])
	if err1 != nil || err2 != nil {
		return false, fmt.Errorf("unrecognized version %q", rest)
	}
	return major > 2 || (major == 2 && minor >= 45), nil
}

// ownedEnv lists variables that the runner sets itself or that would point Git
// at a different repository than the working directory.
var ownedEnv = []string{
	"GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_PREFIX",
	"GIT_NAMESPACE", "GIT_OPTIONAL_LOCKS", "GIT_NO_LAZY_FETCH", "LC_ALL",
	"GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS", "GIT_NO_REPLACE_OBJECTS",
}

// sanitizedEnv returns env without variables that redirect Git, plus the
// settings every call needs.
func sanitizedEnv(env []string) []string {
	out := make([]string, 0, len(env)+3)
	for _, kv := range env {
		name, _, _ := strings.Cut(kv, "=")
		skip := false
		for _, o := range ownedEnv {
			if name == o {
				skip = true
				break
			}
		}
		if strings.HasPrefix(name, "GIT_CONFIG_KEY_") || strings.HasPrefix(name, "GIT_CONFIG_VALUE_") {
			skip = true
		}
		if !skip {
			out = append(out, kv)
		}
	}
	return append(out, "GIT_OPTIONAL_LOCKS=0", "GIT_NO_LAZY_FETCH=1", "GIT_NO_REPLACE_OBJECTS=1", "LC_ALL=C")
}

// limitedBuffer keeps the first max bytes written and drops the rest.
type limitedBuffer struct {
	buf bytes.Buffer
	max int
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if room := b.max - b.buf.Len(); room > 0 {
		b.buf.Write(p[:min(room, len(p))])
	}
	return len(p), nil
}

func (b *limitedBuffer) String() string { return b.buf.String() }
