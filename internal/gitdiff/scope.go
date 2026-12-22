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
	"strconv"
	"strings"
	"unicode"
)

// Form identifies how the comparison sides were chosen.
type Form int

const (
	// Working compares the index or a revision with tracked working files.
	Working Form = iota
	// Staged compares a revision or the empty tree with the index.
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
	// Left is a commit ID, or the empty tree when LeftEmpty is set. It is
	// empty when comparing the index with the working tree.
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
	// objectIDLength is the storage format width, including on unborn branches.
	objectIDLength int
}

// DiffArgs returns the sides to append to a `git diff` call, before `--`.
func (s Scope) DiffArgs() []string {
	switch s.Form {
	case Working:
		if s.Left == "" {
			return nil
		}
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
	if form == Direct {
		return s.compareTips(ctx, left, right, left+".."+right)
	}
	s.Cached = form == Staged
	return s.resolveLocal(ctx, left)
}

func (s Scope) resolveLocal(ctx context.Context, rev string) (Scope, error) {
	if rev == "" {
		if !s.Cached {
			s.Title = "Index to working tree"
			return s, nil
		}
		head, unborn, err := s.head(ctx)
		if err != nil {
			return Scope{}, err
		}
		if unborn {
			s.Title, s.Unborn = "Empty tree to index", true
			if err := s.setEmptyLeft(ctx); err != nil {
				return Scope{}, err
			}
			return s, nil
		}
		return s.localSides("HEAD", head), nil
	}

	id, err := s.commitID(ctx, rev)
	if err == nil {
		return s.localSides(rev, id), nil
	}
	if !errors.Is(err, ErrRevision) {
		return Scope{}, err
	}

	// Resolve a whole revision before interpreting suffixes or dots. Commit
	// message searches can contain the same characters.
	if base, ok := strings.CutSuffix(rev, "^!"); ok {
		if id, err = s.commitID(ctx, base); err == nil {
			return s.resolveCommitSet(ctx, rev, id)
		}
	}
	if base, n, ok := parentRange(rev); ok {
		if id, err = s.commitID(ctx, base); err == nil {
			if s.Cached {
				return Scope{}, fmt.Errorf("%w: staging accepts only one revision, got %q", ErrUsage, rev)
			}
			if n == 0 {
				return Scope{}, fmt.Errorf("%w %q: a parent number must be positive", ErrRevision, rev)
			}
			parent, err := s.commitID(ctx, id+"^"+strconv.Itoa(n))
			if err != nil {
				return Scope{}, fmt.Errorf("select parent %d of %q: %w", n, base, err)
			}
			s.Form, s.Left, s.Right, s.Title = Direct, parent, id, rev
			return s, nil
		}
	}
	if err != nil && !errors.Is(err, ErrRevision) {
		return Scope{}, err
	}
	if strings.Contains(rev, "..") {
		if s.Cached {
			return Scope{}, fmt.Errorf("%w: staging accepts only one revision, got %q", ErrUsage, rev)
		}
		return s.resolveRange(ctx, rev)
	}
	return Scope{}, revisionSetError(rev, err)
}

func (s Scope) localSides(rev, id string) Scope {
	s.Left = id
	s.Title = rev + " to working tree"
	if s.Cached {
		s.Title = rev + " to index"
	}
	return s
}

func (s Scope) resolveCommitSet(ctx context.Context, rev, id string) (Scope, error) {
	// Git excludes parents beyond a shallow boundary from this revision set.
	out, err := s.Runner.Output(ctx, nil, "rev-parse", "--revs-only", "--no-flags", "--end-of-options", id+"^!")
	if err != nil {
		return Scope{}, err
	}
	revisions := strings.Fields(string(out))
	if len(revisions) == 0 || revisions[0] != id {
		return Scope{}, fmt.Errorf("%w: unexpected revisions for %q", ErrRevision, rev)
	}
	switch len(revisions) {
	case 1:
		return s.localSides(rev, id), nil
	case 2:
		if s.Cached {
			return Scope{}, fmt.Errorf("%w: staging accepts only one revision, got %q", ErrUsage, rev)
		}
		parent, excluded := strings.CutPrefix(revisions[1], "^")
		if !excluded || !validID(parent) || len(parent) != s.objectIDLength {
			return Scope{}, fmt.Errorf("%w: unexpected parent for %q", ErrRevision, rev)
		}
		commit, err := readCommitObject(ctx, s.Runner, id)
		if err != nil {
			return Scope{}, err
		}
		commit.parents = []string{parent}
		s.Form, s.Right, s.Title = Commit, id, "Commit "+id[:7]
		if err := s.setCommitParent(ctx, commit); err != nil {
			return Scope{}, err
		}
		return s, nil
	default:
		return Scope{}, fmt.Errorf("%w: combined merge output for %q", ErrUsage, rev)
	}
}

func parentRange(rev string) (base string, n int, ok bool) {
	i := strings.LastIndex(rev, "^-")
	if i < 0 {
		return "", 0, false
	}
	suffix := rev[i+2:]
	if suffix == "" {
		return rev[:i], 1, true
	}
	// Git uses strtol and accepts leading spaces and an optional plus sign.
	suffix = strings.TrimPrefix(strings.TrimLeft(suffix, " "), "+")
	if strings.Trim(suffix, "0123456789") != "" {
		return "", 0, false
	}
	n, err := strconv.Atoi(suffix)
	return rev[:i], n, err == nil
}

func revisionSetError(rev string, err error) error {
	_, _, parents := parentRange(rev)
	if errors.Is(err, ErrRevision) && (parents || strings.HasSuffix(rev, "^@") || strings.HasSuffix(rev, "^!")) {
		return fmt.Errorf("%w: revision set %q", ErrUsage, rev)
	}
	return err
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
	runner := Runner{Git: r.Git, Dir: root}
	format, err := runner.Output(ctx, nil, "rev-parse", "--show-object-format")
	if err != nil {
		return Scope{}, err
	}
	var width int
	switch strings.TrimSpace(string(format)) {
	case "sha1":
		width = 40
	case "sha256":
		width = 64
	default:
		return Scope{}, fmt.Errorf("%w: unknown Git object format %q", ErrRepository, format)
	}
	return Scope{Root: root, Runner: runner, objectIDLength: width}, nil
}

// parseArgs checks argument boundaries before attempting to resolve revisions.
func parseArgs(args []string) (form Form, left, right string, err error) {
	var revisions []string
	for _, a := range args {
		if a == "--cached" || a == "--staged" {
			form = Staged
			continue
		}
		if err := checkRevisionArg(a); err != nil {
			return 0, "", "", err
		}
		revisions = append(revisions, a)
	}
	switch len(revisions) {
	case 0:
		return form, "", "", nil
	case 1:
		return form, revisions[0], "", nil
	case 2:
		if form != Staged {
			return Direct, revisions[0], revisions[1], nil
		}
	}
	if form == Staged {
		return 0, "", "", fmt.Errorf("%w: staging accepts only one revision", ErrUsage)
	}
	return 0, "", "", fmt.Errorf("%w: expected at most two revisions, got %d", ErrUsage, len(revisions))
}

func checkRevisionArg(a string) error {
	if strings.IndexFunc(a, unicode.IsControl) >= 0 {
		return fmt.Errorf("%w: control characters in %q", ErrUsage, a)
	}
	if strings.HasPrefix(a, "^") {
		return fmt.Errorf("%w: revision set %q", ErrUsage, a)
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
		return Scope{}, revisionSetError(left, err)
	}
	if s.Right, err = s.commitID(ctx, right); err != nil {
		return Scope{}, revisionSetError(right, err)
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
	return s.setCommitParent(ctx, commit)
}

func (s *Scope) setCommitParent(ctx context.Context, commit commitObject) error {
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
