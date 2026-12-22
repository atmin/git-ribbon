package gitdiff

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
)

// setInvocation uses Git's physical repository prefix even when the caller
// entered through a symlink.
func (s *Scope) setInvocation(ctx context.Context, caller Runner) error {
	out, err := caller.Output(ctx, nil, "rev-parse", "--show-prefix")
	if err != nil {
		return err
	}
	s.invocationPrefix = strings.TrimSuffix(string(out), "\n")
	s.invocationDir = filepath.Join(s.Root, s.invocationPrefix)
	return nil
}

type comparisonRequest struct {
	form          Form
	left, right   string
	mergeBase     bool
	positionals   []string
	pathSeparator bool
	paths         []string
	filters       []string
	lastOption    string
	optionAt      int
}

// parseArgs reads the recognized options before --. Every argument after the
// separator is a pathspec, including options and names that contain newlines.
func parseArgs(args []string) (comparisonRequest, error) {
	var req comparisonRequest
	options := args
	if i := slices.Index(args, "--"); i >= 0 {
		req.pathSeparator = true
		req.paths = slices.Clone(args[i+1:])
		options = args[:i]
	}
	for i := 0; i < len(options); i++ {
		a := options[i]
		option := a
		switch {
		case a == "--cached" || a == "--staged":
			req.form = Staged
		case a == "--merge-base":
			req.mergeBase = true
		case a == "-S" || a == "-G" || a == "--diff-filter":
			if i+1 == len(options) {
				return comparisonRequest{}, fmt.Errorf("%w: %q requires a value", ErrUsage, a)
			}
			value := options[i+1]
			i++
			if a == "--diff-filter" {
				a += "="
			} else if value == "" {
				return comparisonRequest{}, fmt.Errorf("%w: %q requires a non-empty argument", ErrUsage, a)
			}
			// Bind values to their options so Git never sees an option-like
			// value as a distinct token, even in its early no-index check.
			req.filters = append(req.filters, a+value)
		case isFileFilter(a):
			req.filters = append(req.filters, a)
		default:
			if a == "" || strings.HasPrefix(a, "-") {
				return comparisonRequest{}, fmt.Errorf("%w: %q", ErrUsage, a)
			}
			req.positionals = append(req.positionals, a)
			continue
		}
		req.lastOption, req.optionAt = option, len(req.positionals)
	}
	return req, nil
}

// isFileFilter recognizes complete flags and their attached-value forms.
// Git validates filter letters, regular expressions and similarity values.
func isFileFilter(arg string) bool {
	switch arg {
	case "--pickaxe-all", "--pickaxe-regex", "--find-renames", "--no-renames":
		return true
	}
	return isWhitespaceFilter(arg) || strings.HasPrefix(arg, "--diff-filter=") || strings.HasPrefix(arg, "--find-renames=") ||
		strings.HasPrefix(arg, "-S") || strings.HasPrefix(arg, "-G") || strings.HasPrefix(arg, "-M")
}

func (req comparisonRequest) resolvePaths(ctx context.Context, runner Runner) (comparisonRequest, error) {
	revisions := req.positionals
	if !req.pathSeparator && len(revisions) > 0 {
		n, err := implicitRevisionCount(ctx, runner, revisions)
		if err != nil {
			return comparisonRequest{}, err
		}
		if n < req.optionAt {
			return comparisonRequest{}, fmt.Errorf("%w: option %q must come before paths", ErrUsage, req.lastOption)
		}
		req.paths = revisions[n:]
		revisions = revisions[:n]
	}
	for _, rev := range revisions {
		if err := checkRevisionArg(rev); err != nil {
			return comparisonRequest{}, err
		}
	}
	if req.form == Staged && len(revisions) > 1 {
		return comparisonRequest{}, fmt.Errorf("%w: staging accepts only one revision", ErrUsage)
	}
	switch len(revisions) {
	case 0:
		if req.mergeBase && req.form != Staged {
			return comparisonRequest{}, fmt.Errorf("%w: --merge-base needs a revision", ErrUsage)
		}
	case 1:
		req.left = revisions[0]
	case 2:
		req.form, req.left, req.right = Direct, revisions[0], revisions[1]
	default:
		return comparisonRequest{}, fmt.Errorf("%w: expected at most two revisions, got %d", ErrUsage, len(revisions))
	}
	if len(req.paths) > 0 {
		// Check paths with Git before diff can infer --no-index. ls-files
		// accepts absent paths, and its output is unneeded.
		args := append([]string{"ls-files", "--"}, req.paths...)
		if _, err := runner.run(ctx, nil, nil, args...); err != nil {
			return comparisonRequest{}, classifyGitArgumentError(ErrUsage, err)
		}
	}
	return req, nil
}

func implicitRevisionCount(ctx context.Context, runner Runner, args []string) (int, error) {
	output, err := runner.Output(ctx, nil, append([]string{"rev-parse", "--no-revs", "--no-flags", "--end-of-options"}, args...)...)
	if err != nil {
		return 0, classifyGitArgumentError(ErrRevision, err)
	}

	// rev-parse prints the path suffix without quoting. Match the bytes
	// against the original arguments so LF inside a path stays intact.
	n := len(args)
	for len(output) != 0 && n > 0 {
		token := []byte(args[n-1] + "\n")
		var ok bool
		output, ok = bytes.CutSuffix(output, token)
		if !ok {
			return 0, fmt.Errorf("%w: Git returned an unexpected path suffix", ErrRevision)
		}
		n--
	}
	if len(output) != 0 {
		return 0, fmt.Errorf("%w: Git returned an unexpected path suffix", ErrRevision)
	}
	if n > 0 {
		// Unlike rev-parse, rev-list reports revisions that are also paths.
		// A count of zero asks it to parse without walking the history.
		checkArgs := append([]string{"rev-list", "--no-walk", "--max-count=0", "--end-of-options"}, args[:n]...)
		if _, err := runner.run(ctx, nil, nil, checkArgs...); err != nil {
			return 0, classifyGitArgumentError(ErrRevision, err)
		}
	}
	return n, nil
}

func classifyGitArgumentError(kind, err error) error {
	var gitErr *GitError
	if errors.As(err, &gitErr) {
		return fmt.Errorf("%w: %w", kind, err)
	}
	return err
}
