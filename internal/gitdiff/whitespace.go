package gitdiff

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"slices"
	"strconv"
	"strings"
)

func isWhitespaceFilter(arg string) bool {
	switch arg {
	case "-w", "-b", "--ignore-all-space", "--ignore-space-change", "--ignore-space-at-eol", "--ignore-cr-at-eol":
		return true
	}
	return false
}

// filteredStat comes from the numstat pass of a whitespace-filtered diff.
type filteredStat struct {
	counts Counts
	binary bool
}

type diffPass func(output, filters []string, consume func(io.Reader) error) error

func readFiltered(ctx context.Context, s Scope, diff diffPass, prefix string, visit func(*File) error) error {
	// Git can reuse the previous file's driver or reread a working file
	// when one diff invocation requests several output formats.
	raw := func(filters []string) (files []*File, err error) {
		err = diff([]string{"--raw", "--no-abbrev"}, filters, func(r io.Reader) error {
			br := bufio.NewReaderSize(r, maxLine)
			var err error
			files, err = readRaw(br)
			if err != nil {
				return err
			}
			if _, err := br.Peek(1); err != io.EOF {
				return fmt.Errorf("%w: unexpected data after raw records", ErrMismatch)
			}
			return nil
		})
		return files, err
	}
	var snapshot *workingSnapshot
	var candidates []*File
	unfiltered := func() ([]*File, error) { return raw([]string{"--no-renames"}) }
	if s.Form == Working {
		var err error
		candidates, err = unfiltered()
		if err != nil {
			return err
		}
		snapshot, err = snapshotWorking(s.Root, prefix, candidates)
		if err != nil {
			return err
		}
		defer snapshot.root.Close()
	}
	files, err := raw(s.filters)
	if err != nil {
		return err
	}
	if snapshot != nil {
		for _, f := range files {
			if _, ok := snapshot.paths[prefix+string(f.NewPath)]; !ok {
				return fmt.Errorf("%w: new working diff candidate %s", ErrMismatch, DisplayPath(f.NewPath))
			}
		}
	}
	if err := snapshot.check(); err != nil {
		return err
	}
	if err := diff([]string{"--numstat"}, s.filters, func(r io.Reader) error {
		var err error
		files, err = matchFilteredStats(bufio.NewReaderSize(r, maxLine), files)
		return err
	}); err != nil {
		return err
	}
	if err := snapshot.check(); err != nil {
		return err
	}
	p := patch{
		prefix: prefix,
		checkBinaryMetadata: func(f *File, sec *Section) error {
			return checkFilteredBinaryMetadata(ctx, s, f, sec)
		},
	}
	output := append(slices.Clone(patchArgs), "-U0")
	if err := diff(output, s.filters, func(r io.Reader) error {
		return readPatches(bufio.NewReaderSize(r, maxLine), p, files, visit)
	}); err != nil {
		return err
	}
	if snapshot == nil {
		return nil
	}
	current, err := unfiltered()
	if err != nil {
		return err
	}
	if !slices.EqualFunc(candidates, current, sameCandidate) {
		return fmt.Errorf("%w: working diff candidates changed", ErrMismatch)
	}
	return snapshot.check()
}

// matchFilteredStats checks the numstat records before visiting any files.
// Older Git versions leave ignored-only files in --raw but omit them from
// --numstat and the patch. Match the ordered file identities before dropping
// an omitted record.
func matchFilteredStats(br *bufio.Reader, raw []*File) ([]*File, error) {
	seen := make(map[string]bool, len(raw))
	for _, f := range raw {
		name := string(f.NewPath)
		if name == "" || len(f.OldPath) == 0 || seen[name] {
			return nil, fmt.Errorf("%w: empty or repeated raw path %q", ErrMismatch, name)
		}
		seen[name] = true
	}
	files := raw[:0]
	next := 0
	for {
		if _, err := br.Peek(1); err == io.EOF {
			break
		} else if err != nil {
			return nil, err
		}
		stat, old, newPath, pair, err := readFilteredStat(br)
		if err != nil {
			return nil, err
		}
		for next < len(raw) && !matchesStat(raw[next], old, newPath, pair) {
			if err := verifyOmission(raw[next]); err != nil {
				return nil, err
			}
			next++
		}
		if next == len(raw) {
			return nil, fmt.Errorf("%w: unexpected numstat path %s", ErrMismatch, DisplayPath(newPath))
		}
		raw[next].filtered = &stat
		files = append(files, raw[next])
		next++
	}
	for _, f := range raw[next:] {
		if err := verifyOmission(f); err != nil {
			return nil, err
		}
	}
	return files, nil
}

func verifyOmission(f *File) error {
	if f.Status != 'M' || f.OldMode != f.NewMode {
		return fmt.Errorf("%w: no numstat for %s", ErrMismatch, DisplayPath(f.NewPath))
	}
	return nil
}

func matchesStat(f *File, old, newPath []byte, pair bool) bool {
	return pair == (f.Status == 'R' || f.Status == 'C') &&
		bytes.Equal(f.OldPath, old) && bytes.Equal(f.NewPath, newPath)
}

func readFilteredStat(br *bufio.Reader) (stat filteredStat, old, newPath []byte, pair bool, err error) {
	record, err := readUntil(br, 0)
	if err != nil {
		return filteredStat{}, nil, nil, false, err
	}
	add, rest, hasAdd := bytes.Cut(record, []byte{'\t'})
	del, path, hasDel := bytes.Cut(rest, []byte{'\t'})
	if !hasAdd || !hasDel {
		return filteredStat{}, nil, nil, false, fmt.Errorf("%w: malformed numstat record", ErrMismatch)
	}
	stat.binary = string(add) == "-" && string(del) == "-"
	if !stat.binary {
		a, aerr := strconv.Atoi(string(add))
		d, derr := strconv.Atoi(string(del))
		if aerr != nil || derr != nil || a < 0 || d < 0 || strconv.Itoa(a) != string(add) || strconv.Itoa(d) != string(del) {
			return filteredStat{}, nil, nil, false, fmt.Errorf("%w: invalid numstat counts %q %q", ErrMismatch, add, del)
		}
		stat.counts = Counts{Additions: a, Removals: d}
	}
	if len(path) != 0 {
		return stat, path, path, false, nil
	}
	old, err = readUntil(br, 0)
	if err != nil {
		return filteredStat{}, nil, nil, false, err
	}
	newPath, err = readUntil(br, 0)
	if err != nil {
		return filteredStat{}, nil, nil, false, err
	}
	if len(old) == 0 || len(newPath) == 0 {
		return filteredStat{}, nil, nil, false, fmt.Errorf("%w: empty path in numstat pair", ErrMismatch)
	}
	return stat, old, newPath, true, nil
}

// checkFilteredBinaryMetadata handles Git's binary numstat rows without a
// binary patch. Only verified empty blobs or unchanged content can lack it.
func checkFilteredBinaryMetadata(ctx context.Context, s Scope, f *File, sec *Section) error {
	mismatch := func() error {
		return fmt.Errorf("%w: missing binary patch for %s", ErrMismatch, DisplayPath(f.NewPath))
	}
	var want []string
	switch f.Status {
	case 'A', 'D':
		out, err := s.Runner.Output(ctx, bytes.NewReader(nil), "hash-object", "--no-filters", "--stdin")
		if err != nil {
			return err
		}
		empty := strings.TrimSpace(string(out))
		if !validID(empty) || len(empty) != len(f.OldID) {
			return mismatch()
		}
		zero := strings.Repeat("0", len(empty))
		if f.Status == 'A' && f.rightID == empty {
			want = []string{"new file mode " + f.NewMode, "index " + zero + ".." + empty}
		} else if f.Status == 'D' && f.OldID == empty {
			want = []string{"deleted file mode " + f.OldMode, "index " + empty + ".." + zero}
		} else {
			return mismatch()
		}
	case 'M', 'R', 'C':
		if f.OldMode != f.NewMode {
			want = []string{"old mode " + f.OldMode, "new mode " + f.NewMode}
		}
		switch f.Status {
		case 'R', 'C':
			if f.Score != 100 || !validID(f.OldID) || f.OldID != f.NewID {
				return mismatch()
			}
			want = append(want, f.renameLines()...)
		case 'M':
			if len(want) == 0 || !validID(f.OldID) {
				return mismatch()
			}
			if f.OldID != f.NewID {
				if s.Form != Working || !isZeroID(f.NewID) || !slices.Equal(sec.Header[1:], want) {
					return mismatch()
				}
				// Old Git leaves the working ID zero even if a chmod also
				// changes bytes. Verify that this is really only a chmod.
				id, err := hashWorking(ctx, s.Root, string(f.NewPath), len(f.OldID))
				if ctx.Err() != nil {
					return ctx.Err()
				}
				if err != nil || id != f.OldID {
					return mismatch()
				}
			}
		}
	default:
		return mismatch()
	}
	if !slices.Equal(sec.Header[1:], want) {
		return mismatch()
	}
	return nil
}

// checkFilteredTextMetadata ensures a header-only patch really describes the
// metadata change reported by Git.
func (f *File) checkFilteredTextMetadata(sec *Section) error {
	if f.Status == 'T' {
		return nil // Section creation and deletion modes are checked separately.
	}
	var want []string
	if f.OldMode != f.NewMode && !sec.creation && !sec.deletion {
		want = append(want, "old mode "+f.OldMode, "new mode "+f.NewMode)
	}
	if f.Status == 'R' || f.Status == 'C' {
		want = append(want, f.renameLines()...)
	}
	for _, line := range want {
		if !slices.Contains(sec.Header[1:], line) {
			return fmt.Errorf("%w: missing header %q for %s", ErrMismatch, line, DisplayPath(f.NewPath))
		}
	}
	return nil
}

func (f *File) renameLines() []string {
	kind := "rename"
	if f.Status == 'C' {
		kind = "copy"
	}
	prefix := len(f.p.prefix)
	return []string{
		"similarity index " + strconv.Itoa(f.Score) + "%",
		kind + " from " + gitQuote("", f.OldPath[prefix:]),
		kind + " to " + gitQuote("", f.NewPath[prefix:]),
	}
}
