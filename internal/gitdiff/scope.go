package gitdiff

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"slices"
	"strings"
	"unicode"
)

// Form identifies how the comparison sides were chosen.
type Form int

const (
	// Working compares HEAD with the tracked files in the working tree.
	Working Form = iota
	// Staged compares HEAD with the index.
	Staged
	// Commit compares a commit with its first parent.
	Commit
	// Range compares the merge base of two tips with the right tip.
	Range
	// HistoryRange compares the first parent of the first commit with the last commit.
	HistoryRange
	// Direct compares two revisions in the given order.
	Direct
)

// Scope is a resolved request. Every ID is a full object ID.
type Scope struct {
	Form Form
	// Root is the absolute top of the working tree. Runner runs from there.
	Root   string
	Runner Runner
	// TempDir holds the private index copy. An empty value uses os.TempDir.
	TempDir string
	// Left is a commit ID, or the empty tree when LeftEmpty is set.
	Left      string
	LeftEmpty bool
	// Right is a commit ID. It is empty for Working and Staged, which compare
	// with the working tree and the index.
	Right string
	// Cached asks Git to compare with the index.
	Cached bool
	// Unborn is set when HEAD names a branch with no commits.
	Unborn bool
	// Title describes the scope. Subject is the first line of a commit message
	// and is set for the Commit form.
	Title   string
	Subject string
	// Warning is a diagnostic to print even if the comparison has no files.
	Warning string
}

// DiffArgs returns the sides to append to a `git diff` call, before `--`.
func (s Scope) DiffArgs() []string {
	switch s.Form {
	case Working:
		return []string{s.Left}
	case Staged:
		return []string{"--cached", s.Left}
	}
	return []string{s.Left, s.Right}
}

// Resolve turns the arguments after `git ribbon` into fixed object IDs. The
// forms are none, --staged, one revision and two revisions with optional dots.
// r.Dir may be anywhere inside the working tree.
func Resolve(ctx context.Context, r Runner, args []string) (Scope, error) {
	form, left, right, err := parseArgs(args)
	if err != nil {
		return Scope{}, err
	}
	s, err := openRepository(ctx, r)
	if err != nil {
		return Scope{}, err
	}
	s.Form = form

	switch form {
	case Working, Staged:
		s.Cached = form == Staged
		s.Title = "HEAD to working tree"
		if s.Cached {
			s.Title = "HEAD to index"
		}
		head, unborn, err := s.head(ctx)
		if err != nil {
			return Scope{}, err
		}
		if unborn {
			s.Unborn = true
			if err := s.setEmptyLeft(ctx); err != nil {
				return Scope{}, err
			}
			return s, nil
		}
		s.Left = head
	case Commit:
		id, err := s.commitID(ctx, left)
		if err != nil {
			// Revision expressions such as HEAD^{/fix...bug} can contain dots.
			// Only split the argument after failing to resolve it as a commit.
			if errors.Is(err, ErrRevision) && strings.Contains(left, "..") {
				return s.resolveRange(ctx, left)
			}
			return Scope{}, err
		}
		s.Right = id
		s.Title = "Commit " + id[:7]
		if err := s.readCommit(ctx); err != nil {
			return Scope{}, err
		}
	case Direct:
		return s.compareTips(ctx, left, right, left+".."+right)
	}
	return s, nil
}

func openRepository(ctx context.Context, r Runner) (Scope, error) {
	if err := r.Check(ctx); err != nil {
		return Scope{}, err
	}
	out, err := r.Output(ctx, nil, "rev-parse", "--show-toplevel")
	if err != nil {
		var ge *GitError
		if errors.As(err, &ge) {
			return Scope{}, fmt.Errorf("%w: %w", ErrRepository, err)
		}
		return Scope{}, err
	}
	root := strings.TrimSuffix(string(out), "\n")
	return Scope{Root: root, Runner: Runner{Git: r.Git, Dir: root}}, nil
}

// parseArgs checks argument boundaries before attempting to resolve revisions.
func parseArgs(args []string) (form Form, left, right string, err error) {
	switch len(args) {
	case 0:
		return Working, "", "", nil
	case 1:
		if args[0] == "--staged" {
			return Staged, "", "", nil
		}
	case 2:
	default:
		return 0, "", "", fmt.Errorf("%w: expected at most two arguments, got %d", ErrUsage, len(args))
	}
	for _, a := range args {
		if err := checkRevisionArg(a); err != nil {
			return 0, "", "", err
		}
	}
	if len(args) == 2 {
		return Direct, args[0], args[1], nil
	}
	return Commit, args[0], "", nil
}

func checkRevisionArg(a string) error {
	if strings.IndexFunc(a, unicode.IsControl) >= 0 {
		return fmt.Errorf("%w: control characters in %q", ErrUsage, a)
	}
	if a == "" || a == ".." || strings.HasPrefix(a, "-") {
		return fmt.Errorf("%w: %q", ErrUsage, a)
	}
	return nil
}

// resolveRange uses the first dot separator, as Git does. The right endpoint
// can itself contain a revision expression with dots.
func (s Scope) resolveRange(ctx context.Context, arg string) (Scope, error) {
	left, right, _ := strings.Cut(arg, "..")
	separator := ".."
	s.Form = Direct
	if strings.HasPrefix(right, ".") {
		s.Form = Range
		separator = "..."
		right = right[1:]
	}
	if left == "" {
		left = "HEAD"
	}
	if right == "" {
		right = "HEAD"
	}
	if err := checkRevisionArg(left); err != nil {
		return Scope{}, err
	}
	if err := checkRevisionArg(right); err != nil {
		return Scope{}, err
	}
	return s.compareTips(ctx, left, right, left+separator+right)
}

func (s Scope) compareTips(ctx context.Context, left, right, title string) (Scope, error) {
	var err error
	if s.Left, err = s.commitID(ctx, left); err != nil {
		return Scope{}, err
	}
	if s.Right, err = s.commitID(ctx, right); err != nil {
		return Scope{}, err
	}
	s.Title = title
	if s.Form == Range {
		if s.Left, s.Warning, err = s.mergeBase(ctx, s.Left, s.Right, s.Title); err != nil {
			return Scope{}, err
		}
	}
	return s, nil
}

// commitID resolves one revision to a full commit ID.
func (s *Scope) commitID(ctx context.Context, rev string) (string, error) {
	expr := rev
	if strings.HasPrefix(rev, ":/") {
		// Everything after :/ belongs to the message search expression.
		id, err := s.revisionID(ctx, rev, rev)
		if err != nil {
			return "", err
		}
		expr = id
	}
	return s.revisionID(ctx, rev, expr+"^{commit}")
}

func (s *Scope) revisionID(ctx context.Context, rev, expr string) (string, error) {
	out, err := s.Runner.Output(ctx, nil, "rev-parse", "--verify", "--end-of-options", expr)
	if err != nil {
		var ge *GitError
		if errors.As(err, &ge) {
			return "", fmt.Errorf("%w %q: %w", ErrRevision, rev, err)
		}
		return "", err
	}
	id := strings.TrimSpace(string(out))
	if !validID(id) {
		return "", fmt.Errorf("%w %q: expected one commit ID", ErrRevision, rev)
	}
	return id, nil
}

// head resolves HEAD. A branch with no commits is reported as unborn only when
// HEAD is symbolic and its branch ref does not exist; anything else is a Git
// failure.
func (s *Scope) head(ctx context.Context) (id string, unborn bool, err error) {
	out, err := s.Runner.Output(ctx, nil, "rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD^{commit}")
	if err == nil {
		return strings.TrimSpace(string(out)), false, nil
	}
	var ge *GitError
	if !errors.As(err, &ge) || ge.ExitCode != 1 {
		return "", false, err
	}
	ref, serr := s.Runner.Output(ctx, nil, "symbolic-ref", "--quiet", "HEAD")
	if serr != nil {
		return "", false, err
	}
	_, verr := s.Runner.Output(ctx, nil, "show-ref", "--verify", "--quiet", strings.TrimSpace(string(ref)))
	var ve *GitError
	if errors.As(verr, &ve) && ve.ExitCode == 1 {
		return "", true, nil
	}
	return "", false, err
}

// setEmptyLeft uses the empty tree as the left side. Hashing it with no input
// does not write an object.
func (s *Scope) setEmptyLeft(ctx context.Context) error {
	out, err := s.Runner.Output(ctx, bytes.NewReader(nil), "hash-object", "-t", "tree", "--stdin")
	if err != nil {
		return err
	}
	s.Left, s.LeftEmpty = strings.TrimSpace(string(out)), true
	return nil
}

// maxHeaderLine bounds how much of one commit header line, or of the subject,
// is kept. The rest of the line is read and dropped.
const maxHeaderLine = 4096

// readCommit streams the raw commit and uses the first parent and the
// first line of the message. The first parent must exist in this repository,
// so a shallow boundary is an error and not a root. A commit with no parent
// line compares with the empty tree.
func (s *Scope) readCommit(ctx context.Context) error {
	commit, err := readCommitObject(ctx, s.Runner, s.Right)
	if err != nil {
		return err
	}
	s.Subject = strings.ToValidUTF8(commit.subject, "�")
	if len(commit.parents) == 0 {
		return s.setEmptyLeft(ctx)
	}
	id, err := s.commitID(ctx, commit.parents[0])
	if err != nil {
		return fmt.Errorf("parent of %s is unavailable (shallow history?): %w", s.Right[:7], err)
	}
	s.Left = id
	return nil
}

type commitObject struct {
	parents                                   []string
	subject                                   string
	authorNegativeZero, committerNegativeZero bool
}

func readCommitObject(ctx context.Context, runner Runner, id string) (commitObject, error) {
	cmd := runner.Command(ctx, "cat-file", "commit", id)
	stderr := &limitedBuffer{max: maxStderr}
	cmd.Stderr = stderr
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		return commitObject{}, err
	}
	if err := cmd.Start(); err != nil {
		return commitObject{}, err
	}
	object, parseErr := scanCommit(bufio.NewReaderSize(pipe, maxHeaderLine))
	_, _ = io.Copy(io.Discard, pipe)
	if err := cmd.Wait(); err != nil {
		if ctx.Err() != nil {
			return commitObject{}, ctx.Err()
		}
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return commitObject{}, &GitError{Args: cmd.Args[1:], ExitCode: exit.ExitCode(), Stderr: strings.TrimSpace(stderr.String())}
		}
		return commitObject{}, err
	}
	return object, parseErr
}

// scanCommit retains the parents in order, the subject and the sign of any zero offset.
func scanCommit(r *bufio.Reader) (commitObject, error) {
	object := commitObject{parents: []string{}}
	for {
		line, suffix, err := readBounded(r)
		switch {
		case err == io.EOF:
			return object, nil
		case err != nil:
			return commitObject{}, err
		case line == "":
			subject, _, err := readBounded(r)
			object.subject = strings.TrimSuffix(subject, "\r")
			if err == io.EOF {
				err = nil
			}
			return object, err
		case strings.HasPrefix(line, "parent "):
			parent := strings.TrimSpace(line[len("parent "):])
			if !validID(parent) {
				return commitObject{}, fmt.Errorf("%w: invalid parent ID", ErrMismatch)
			}
			object.parents = append(object.parents, parent)
		case strings.HasPrefix(line, "author "):
			object.authorNegativeZero = string(suffix[:]) == " -0000"
		case strings.HasPrefix(line, "committer "):
			object.committerNegativeZero = string(suffix[:]) == " -0000"
		}
	}
}

// readBounded returns the first maxHeaderLine bytes and last six bytes of a line.
func readBounded(r *bufio.Reader) (string, [6]byte, error) {
	var kept []byte
	var suffix [6]byte
	for {
		chunk, isPrefix, err := r.ReadLine()
		if err != nil {
			return "", suffix, err
		}
		if room := maxHeaderLine - len(kept); room > 0 {
			kept = append(kept, chunk[:min(room, len(chunk))]...)
		}
		if len(chunk) >= len(suffix) {
			copy(suffix[:], chunk[len(chunk)-len(suffix):])
		} else {
			copy(suffix[:], suffix[len(chunk):])
			copy(suffix[len(suffix)-len(chunk):], chunk)
		}
		if !isPrefix {
			return string(kept), suffix, nil
		}
	}
}

// mergeBase resolves the left side of a three-dot comparison.
func (s *Scope) mergeBase(ctx context.Context, a, b, title string) (base, warning string, err error) {
	out, err := s.Runner.Output(ctx, nil, "merge-base", "--all", a, b)
	if err != nil {
		var ge *GitError
		if errors.As(err, &ge) && ge.ExitCode == 1 && ge.Stderr == "" {
			return "", "", fmt.Errorf("%w: %s share no history", ErrMergeBase, title)
		}
		return "", "", err
	}
	bases := strings.Fields(string(out))
	switch len(bases) {
	case 1:
		return bases[0], "", nil
	case 0:
		return "", "", fmt.Errorf("%w: %s share no history", ErrMergeBase, title)
	}

	// The order from merge-base --all need not match the choice in git diff.
	// Ask diff for its selected base without requesting a patch.
	arg := a + "..." + b
	_, stderr, err := s.Runner.output(ctx, nil, "diff", "--no-patch", "--no-ext-diff", "--no-textconv", "--no-abbrev", arg, "--")
	if err != nil {
		return "", "", err
	}
	const detail = ": multiple merge bases, using "
	for line := range strings.SplitSeq(stderr, "\n") {
		if chosen, ok := strings.CutPrefix(line, "warning: "+arg+detail); ok && slices.Contains(bases, chosen) {
			return chosen, "warning: " + title + detail + chosen, nil
		}
	}
	return "", "", fmt.Errorf("%w: could not determine the merge base Git chose for %s", ErrMergeBase, title)
}
