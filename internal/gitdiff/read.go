package gitdiff

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Errors that callers can test with errors.Is.
var (
	// ErrUnmerged marks a comparison that includes an unmerged path.
	ErrUnmerged = errors.New("unmerged path")
	// ErrMismatch marks Git output whose patch disagrees with its raw records.
	ErrMismatch = errors.New("patch does not match the raw records")
	// ErrTruncated marks Git output that ends inside a record or a line.
	ErrTruncated = errors.New("truncated Git output")
)

// diffArgs holds the shared settings for patches and line totals.
var diffArgs = []string{
	"--no-pager", "-c", "core.quotePath=true", "-c", "diff.autoRefreshIndex=true", "diff", "-z",
	"--no-ext-diff", "--no-textconv", "--default-prefix", "--no-color", "--submodule=short",
}

// Keep history comparisons and totals on fixed settings.
var historyDiffOptions = []string{"--find-renames", "--diff-algorithm=myers", "-O/dev/null"}

// The patch carries the real names, modes and full object IDs.
var patchArgs = []string{"-p", "--full-index", "--no-abbrev",
	"--inter-hunk-context=0", "--output-indicator-new=+", "--output-indicator-old=-", "--output-indicator-context= "}

const (
	// maxLine bounds a raw path or a patch header line.
	maxLine = 64 << 10
	// maxHeaderLines bounds the extended header of one section.
	maxHeaderLines = 32
	diffPrefix     = "diff --git "
)

// File is one raw record. Paths are bytes and need not be UTF-8. For an
// addition or deletion both paths are the one name Git reported. Ordinal is the
// position in Git's order and does not depend on the displayed names.
type File struct {
	Ordinal int
	// Status is one of A, C, D, M, R or T. Score is the similarity of a rename
	// or copy, and zero otherwise.
	Status           byte
	Score            int
	OldMode, NewMode string
	// A zero ID is not a deletion. Git can also supply the working file ID.
	OldID, NewID     string
	OldPath, NewPath []byte

	// rightID is the full ID that a checked index header gave for the right
	// side. It is empty without a well-formed one. In a working comparison it
	// names the working bytes and need not be a stored blob.
	rightID string
	// filtered holds the same-operation line totals for a whitespace filter.
	filtered    *filteredStat
	patchCounts Counts

	p    *patch
	want int
	done int
	body *body
}

// Section is one patch of a file. A type change has two.
type Section struct {
	// Header holds every line before the hunks, without line ends.
	Header []string
	// Binary is set when Git only reported that the files differ.
	Binary bool
	// Body is the stream of hunk lines. It ends before the next section and is
	// only valid until the next call to Next or the end of the visit.
	Body io.Reader

	deletion, creation bool
}

// Read runs the comparison and calls visit for each file in Git's order. Git's
// output is consumed as a stream. Within visit, call Next to read the sections
// of the file in order. Sections that visit does not read are skipped, so
// memory stays bounded however large the patch is.
func Read(ctx context.Context, s Scope, visit func(*File) error) error {
	runner := s.Runner
	if s.invocationDir != "" {
		runner.Dir = s.invocationDir
	}
	prefix, relative, err := readRelative(ctx, runner, s.invocationPrefix)
	if err != nil {
		return err
	}
	filtered := slices.ContainsFunc(s.filters, isWhitespaceFilter)
	if s.Form == Working || filtered && s.Form == Staged {
		// Working diffs can refresh index stat data. Filtered diffs also need
		// every pass to compare with the same index.
		cleanup, err := privateIndex(ctx, &runner, s.TempDir)
		if err != nil {
			return err
		}
		defer cleanup()
	}
	diff := func(output, filters []string, consume func(io.Reader) error) error {
		args := append(slices.Clone(diffArgs), output...)
		if s.Form == HistoryRange {
			args = append(args, historyDiffOptions...)
		}
		if relative != "" {
			args = append(args, relative)
		}
		args = append(args, filters...)
		args = append(append(append(args, s.DiffArgs()...), "--"), s.paths...)
		return readDiff(ctx, runner, args, consume)
	}
	if locale := regexFilterLocale(s.filters); locale != nil {
		runner.Env = append(slices.Clone(runner.Env), locale...)
	}
	if filtered {
		return readFiltered(ctx, s, diff, prefix, visit)
	}
	output := append([]string{"--raw"}, patchArgs...)
	return diff(append(output, "-U3"), s.filters, func(r io.Reader) error {
		return readStream(r, patch{prefix: prefix}, visit)
	})
}

func readDiff(ctx context.Context, runner Runner, args []string, consume func(io.Reader) error) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := runner.Command(ctx, args...)
	stderr := &limitedBuffer{max: maxStderr}
	cmd.Stderr = stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	perr := consume(stdout)
	if perr != nil {
		cancel()
	}
	werr := cmd.Wait()
	var exit *exec.ExitError
	if errors.As(werr, &exit) && exit.ExitCode() > 0 {
		return &GitError{Args: args, ExitCode: exit.ExitCode(), Stderr: strings.TrimSpace(stderr.String())}
	}
	if perr != nil {
		return perr
	}
	if parent := ctx.Err(); parent != nil {
		return parent
	}
	return werr
}

// regexFilterLocale preserves the caller's regex locale while keeping Git's
// diagnostics in English. Other Git calls continue to use LC_ALL=C.
func regexFilterLocale(filters []string) []string {
	pickaxeRegex := slices.Contains(filters, "--pickaxe-regex")
	for _, f := range filters {
		if strings.HasPrefix(f, "-G") || (pickaxeRegex && strings.HasPrefix(f, "-S")) {
			all := os.Getenv("LC_ALL")
			lang := cmp.Or(os.Getenv("LANG"), "C")
			return []string{
				"LC_ALL=", "LANG=C", "LANGUAGE=C", "LC_MESSAGES=C",
				"LC_CTYPE=" + cmp.Or(all, os.Getenv("LC_CTYPE"), lang),
				"LC_COLLATE=" + cmp.Or(all, os.Getenv("LC_COLLATE"), lang),
			}
		}
	}
	return nil
}

// readRelative pins the format used by Git before interpreting its paths.
func readRelative(ctx context.Context, runner Runner, prefix string) (string, string, error) {
	if prefix == "" {
		return "", "", nil
	}
	out, err := runner.Output(ctx, nil, "config", "--type=bool", "--get", "diff.relative")
	if err != nil {
		var ge *GitError
		if errors.As(err, &ge) && ge.ExitCode == 1 && ge.Stderr == "" {
			return "", "--no-relative", nil
		}
		return "", "", err
	}
	switch strings.TrimSpace(string(out)) {
	case "true":
		return prefix, "--relative", nil
	case "false":
		return "", "--no-relative", nil
	default:
		return "", "", fmt.Errorf("unexpected Git diff.relative value %q", out)
	}
}

// privateIndex points r at a temporary copy of the index, or a private path
// with no index if there was none to copy.
func privateIndex(ctx context.Context, r *Runner, tempDir string) (cleanup func(), err error) {
	out, err := r.Output(ctx, nil, "rev-parse", "--path-format=absolute", "--git-path", "index")
	if err != nil {
		return nil, err
	}
	orig := strings.TrimSuffix(string(out), "\n")
	src, err := os.Open(orig)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	if src != nil {
		defer src.Close()
	}
	dir, err := os.MkdirTemp(tempDir, "git-ribbon-index-")
	if err != nil {
		return nil, err
	}
	path := filepath.Join(dir, "index")
	if src != nil {
		if err := copyIndex(path, src); err != nil {
			os.RemoveAll(dir)
			return nil, err
		}
	}

	r.Env = append(append([]string{}, r.Env...), "GIT_INDEX_FILE="+path)
	return func() { os.RemoveAll(dir) }, nil
}

func copyIndex(path string, src *os.File) error {
	info, err := src.Stat()
	if err != nil {
		return err
	}
	if err := copyFile(path, src); err != nil {
		return err
	}
	// Keep the index time so Git treats racily clean entries as before.
	return os.Chtimes(path, info.ModTime(), info.ModTime())
}

// copyFile streams src into a new private file at path.
func copyFile(path string, src io.Reader) error {
	dst, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(dst, src); err != nil {
		dst.Close()
		return err
	}
	return dst.Close()
}

// readStream is Read without the process.
func readStream(r io.Reader, p patch, visit func(*File) error) error {
	br := bufio.NewReaderSize(r, 64<<10)
	files, err := readRaw(br)
	if err != nil {
		return err
	}
	if b, _ := br.Peek(1); len(b) == 1 && b[0] == 0 {
		// With -z Git separates the raw records from the patch with a NUL.
		br.Discard(1)
	}
	return readPatches(br, p, files, visit)
}

func readPatches(br *bufio.Reader, p patch, files []*File, visit func(*File) error) error {
	p.br = br
	for i, f := range files {
		f.Ordinal, f.p = i, &p
		if p.prefix != "" {
			f.OldPath = append([]byte(p.prefix), f.OldPath...)
			f.NewPath = append([]byte(p.prefix), f.NewPath...)
		}
		if f.Status == 'T' {
			f.want = 2
		} else {
			f.want = 1
		}
		if err := visit(f); err != nil {
			return err
		}
		for {
			if _, err := f.Next(); err == io.EOF {
				break
			} else if err != nil {
				return err
			}
		}
	}
	if _, err := br.Peek(1); err != io.EOF {
		return fmt.Errorf("%w: more sections than raw records", ErrMismatch)
	}
	return nil
}

type patch struct {
	br                  *bufio.Reader
	prefix              string
	checkBinaryMetadata func(*File, *Section) error
}

// readRaw reads every raw record. The records are small, one per file.
func readRaw(br *bufio.Reader) ([]*File, error) {
	var files []*File
	for {
		b, err := br.Peek(1)
		if err != nil && err != io.EOF {
			return nil, err
		}
		if len(b) == 0 || b[0] != ':' {
			return files, nil
		}
		meta, err := readUntil(br, 0)
		if err != nil {
			return nil, err
		}
		if bytes.HasPrefix(meta, []byte("::")) {
			return nil, unmergedCombined(br, meta)
		}
		f, err := parseMeta(meta)
		if err != nil {
			return nil, err
		}
		paths := 1
		if f.Status == 'R' || f.Status == 'C' {
			paths = 2
		}
		var names [2][]byte
		for i := 0; i < paths; i++ {
			if names[i], err = readUntil(br, 0); err != nil {
				return nil, err
			}
		}
		if f.Status == 'U' {
			return nil, fmt.Errorf("%w: %s", ErrUnmerged, DisplayPath(names[0]))
		}
		f.OldPath, f.NewPath = names[0], names[paths-1]
		files = append(files, f)
	}
}

// unmergedCombined identifies the two stages Git compares with a working
// file when the index is unmerged. The working file ID is all zeros.
func unmergedCombined(br *bufio.Reader, meta []byte) error {
	fields := strings.Fields(string(meta[2:]))
	if len(fields) != 7 || len(fields[6]) != 2 || strings.Trim(fields[6], "ADMTU") != "" || !isZeroID(fields[5]) {
		return fmt.Errorf("%w: raw record %q", ErrMismatch, meta)
	}
	for _, mode := range fields[:3] {
		if !validRawMode(mode) {
			return fmt.Errorf("%w: raw mode %q", ErrMismatch, mode)
		}
	}
	width := len(fields[5])
	for _, id := range fields[3:6] {
		if !validRawID(id) || len(id) != width {
			return fmt.Errorf("%w: raw object ID %q", ErrMismatch, id)
		}
	}
	name, err := readUntil(br, 0)
	if err != nil {
		return err
	}
	if len(name) == 0 {
		return fmt.Errorf("%w: empty path in raw record", ErrMismatch)
	}
	return fmt.Errorf("%w: %s", ErrUnmerged, DisplayPath(name))
}

func validRawMode(mode string) bool {
	return len(mode) == 6 && strings.Trim(mode, "01234567") == ""
}

func validRawID(id string) bool {
	return (len(id) == 40 || len(id) == 64) && strings.Trim(id, "0123456789abcdef") == ""
}

// parseMeta reads ":oldmode newmode oldid newid status".
func parseMeta(meta []byte) (*File, error) {
	fields := strings.Fields(string(meta))
	if len(fields) != 5 || !strings.HasPrefix(fields[0], ":") {
		return nil, fmt.Errorf("%w: raw record %q", ErrMismatch, meta)
	}
	f := &File{OldMode: fields[0][1:], NewMode: fields[1], OldID: fields[2], NewID: fields[3]}
	status := fields[4]
	f.Status = status[0]
	if len(status) > 1 {
		n, err := strconv.Atoi(status[1:])
		if err != nil {
			return nil, fmt.Errorf("%w: raw status %q", ErrMismatch, status)
		}
		f.Score = n
	}
	if !strings.ContainsRune("ACDMRTU", rune(f.Status)) {
		return nil, fmt.Errorf("%w: raw status %q", ErrMismatch, status)
	}
	for _, m := range []string{f.OldMode, f.NewMode} {
		if !validRawMode(m) {
			return nil, fmt.Errorf("%w: raw mode %q", ErrMismatch, m)
		}
	}
	for _, id := range []string{f.OldID, f.NewID} {
		if !validRawID(id) {
			return nil, fmt.Errorf("%w: raw object ID %q", ErrMismatch, id)
		}
	}
	if len(f.OldID) != len(f.NewID) {
		return nil, fmt.Errorf("%w: raw object IDs have different widths", ErrMismatch)
	}
	return f, nil
}

// readUntil reads through delim and returns the bytes before it.
func readUntil(br *bufio.Reader, delim byte) ([]byte, error) {
	var out []byte
	for {
		chunk, err := br.ReadSlice(delim)
		if len(out)+len(chunk) > maxLine+1 {
			return nil, fmt.Errorf("%w: record over %d bytes", ErrMismatch, maxLine)
		}
		out = append(out, chunk...)
		switch err {
		case nil:
			return out[:len(out)-1], nil
		case bufio.ErrBufferFull:
		case io.EOF:
			return nil, fmt.Errorf("%w: record ends early", ErrTruncated)
		default:
			return nil, err
		}
	}
}

func aheadIsHeader(br *bufio.Reader) bool {
	b, _ := br.Peek(len(diffPrefix))
	return string(b) == diffPrefix
}

// Next returns the next patch section of the file, or io.EOF after the last.
// Reading it ends the previous section's body.
func (f *File) Next() (*Section, error) {
	if f.body != nil {
		if _, err := io.Copy(io.Discard, f.body); err != nil {
			return nil, err
		}
		f.body = nil
	}
	if f.done == f.want {
		if f.checkFilteredCounts() && f.patchCounts != f.filtered.counts {
			return nil, fmt.Errorf("%w: numstat and patch counts differ in %s", ErrMismatch, DisplayPath(f.NewPath))
		}
		return nil, io.EOF
	}
	br := f.p.br
	if _, err := br.Peek(1); err != nil {
		if err == io.EOF {
			return nil, fmt.Errorf("%w: no patch for %s", ErrTruncated, DisplayPath(f.NewPath))
		}
		return nil, err
	}
	sec := &Section{}
	for n := 0; ; n++ {
		if n >= maxHeaderLines {
			return nil, fmt.Errorf("%w: header over %d lines", ErrMismatch, maxHeaderLines)
		}
		if n > 0 {
			if _, err := br.Peek(1); err == io.EOF || aheadIsHeader(br) {
				break
			}
		}
		line, err := readUntil(br, '\n')
		if err != nil {
			return nil, err
		}
		text := string(line)
		if n == 0 && !strings.HasPrefix(text, diffPrefix) {
			return nil, fmt.Errorf("%w: expected a diff header, found %.40q", ErrMismatch, text)
		}
		sec.Header = append(sec.Header, text)
		if strings.HasPrefix(text, "--- ") {
			plus, err := readUntil(br, '\n')
			if err != nil {
				return nil, err
			}
			if !bytes.HasPrefix(plus, []byte("+++ ")) {
				return nil, fmt.Errorf("%w: missing +++ line", ErrMismatch)
			}
			sec.Header = append(sec.Header, string(plus))
			break
		}
		if strings.HasPrefix(text, "Binary files ") {
			sec.Binary = true
			break
		}
	}
	if err := f.check(sec); err != nil {
		return nil, err
	}
	if f.filtered != nil && f.Status != 'T' && f.filtered.binary != sec.Binary {
		if !f.filtered.binary || f.p.checkBinaryMetadata == nil {
			return nil, fmt.Errorf("%w: numstat and patch disagree on binary content in %s", ErrMismatch, DisplayPath(f.NewPath))
		}
		if err := f.p.checkBinaryMetadata(f, sec); err != nil {
			return nil, err
		}
	}
	if f.checkFilteredCounts() && f.filtered.counts == (Counts{}) {
		if err := f.checkFilteredTextMetadata(sec); err != nil {
			return nil, err
		}
	}
	f.done++
	f.body = &body{br: br, atStart: true}
	if f.checkFilteredCounts() {
		f.body.counts = &f.patchCounts
	}
	sec.Body = f.body
	return sec, nil
}

// A type change has separate deletion and creation patches. Its numstat
// compares their contents directly, so the two totals can legitimately differ.
func (f *File) checkFilteredCounts() bool {
	return f.filtered != nil && !f.filtered.binary && f.Status != 'T'
}

// check compares a section with the raw record it belongs to.
func (f *File) check(sec *Section) error {
	oldID, newID, oldMode, newMode := f.OldID, f.NewID, f.OldMode, f.NewMode
	// Git's patch uses the raw names. File paths exposed to the caller
	// include the prefix so a validated name can be read from the root.
	prefix := len(f.p.prefix)
	oldName, newName := f.OldPath[prefix:], f.NewPath[prefix:]
	for _, l := range sec.Header[1:] {
		switch {
		case strings.HasPrefix(l, "deleted file mode "):
			sec.deletion = true
		case strings.HasPrefix(l, "new file mode "):
			sec.creation = true
		}
	}
	if f.Status == 'T' {
		// Git reports a deletion and then a creation.
		if f.done == 0 && (!sec.deletion || sec.creation) || f.done == 1 && (!sec.creation || sec.deletion) {
			return fmt.Errorf("%w: type change of %s", ErrMismatch, DisplayPath(f.NewPath))
		}
		if sec.deletion {
			newID, newMode = "", "000000"
		} else {
			oldID, oldMode = "", "000000"
		}
	}
	if sec.deletion != (newMode == "000000") || sec.creation != (oldMode == "000000") {
		return fmt.Errorf("%w: deletion or creation of %s", ErrMismatch, DisplayPath(f.NewPath))
	}
	if want := diffPrefix + gitQuote("a/", oldName) + " " + gitQuote("b/", newName); sec.Header[0] != want {
		return fmt.Errorf("%w: header %q, expected %q", ErrMismatch, sec.Header[0], want)
	}
	for _, l := range sec.Header[1:] {
		var err error
		switch {
		case strings.HasPrefix(l, "index "):
			ids, mode, _ := strings.Cut(strings.TrimPrefix(l, "index "), " ")
			l, r, ok := strings.Cut(ids, "..")
			err = mismatch(!ok || !sameID(l, oldID) || !sameID(r, newID) || mode != "" && mode != newMode, l)
			if err == nil && validID(r) && len(r) == len(f.NewID) {
				f.rightID = r
			}
		case strings.HasPrefix(l, "old mode "):
			err = mismatch(strings.TrimPrefix(l, "old mode ") != oldMode, l)
		case strings.HasPrefix(l, "new mode "):
			err = mismatch(strings.TrimPrefix(l, "new mode ") != newMode, l)
		case strings.HasPrefix(l, "deleted file mode "):
			err = mismatch(strings.TrimPrefix(l, "deleted file mode ") != oldMode, l)
		case strings.HasPrefix(l, "new file mode "):
			err = mismatch(strings.TrimPrefix(l, "new file mode ") != newMode, l)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func mismatch(bad bool, line string) error {
	if bad {
		return fmt.Errorf("%w: header line %q", ErrMismatch, line)
	}
	return nil
}

// sameID compares an ID from the patch with the raw ID. An unknown or zero raw
// ID, as on the working tree side, accepts anything.
func sameID(patchID, rawID string) bool {
	return rawID == "" || strings.Trim(rawID, "0") == "" || patchID == rawID
}

// body streams the lines after a header. A line that starts with "diff --git "
// ends it, since every hunk line starts with a space, +, - or a backslash.
type body struct {
	br      *bufio.Reader
	atStart bool
	done    bool
	counts  *Counts
}

func (b *body) Read(p []byte) (int, error) {
	if b.done {
		return 0, io.EOF
	}
	if len(p) == 0 {
		return 0, nil
	}
	_, err := b.br.Peek(1)
	if b.atStart && (err == io.EOF || err == nil && aheadIsHeader(b.br)) {
		b.done = true
		return 0, io.EOF
	}
	if err == io.EOF {
		return 0, fmt.Errorf("%w: patch ends inside a line", ErrTruncated)
	}
	if err != nil {
		return 0, err
	}
	data, _ := b.br.Peek(min(len(p), b.br.Buffered()))
	if i := bytes.IndexByte(data, '\n'); i >= 0 {
		data = data[:i+1]
	}
	if b.counts != nil && b.atStart {
		switch data[0] {
		case '+':
			b.counts.Additions++
		case '-':
			b.counts.Removals++
		case ' ':
			return 0, fmt.Errorf("%w: unexpected context in a whitespace-filtered patch", ErrMismatch)
		}
	}
	n := copy(p, data)
	b.atStart = data[n-1] == '\n'
	b.br.Discard(n)
	return n, nil
}

// gitQuote writes prefix+path as Git does with core.quotePath=true.
func gitQuote(prefix string, path []byte) string {
	full := append([]byte(prefix), path...)
	for _, c := range full {
		if c < 0x20 || c == 0x7f || c == '"' || c == '\\' || c >= 0x80 {
			return quote(full, false)
		}
	}
	return string(full)
}

// DisplayPath shows a path unambiguously. A name that is valid, printable text
// appears as it is. Any other name is double-quoted with C escapes and octal
// bytes, so control characters and invalid UTF-8 are visible.
func DisplayPath(path []byte) string {
	if utf8.Valid(path) {
		plain := true
		for _, r := range string(path) {
			if !unicode.IsPrint(r) || r == '"' || r == '\\' {
				plain = false
				break
			}
		}
		if plain {
			return string(path)
		}
	}
	return quote(path, true)
}

// quote double-quotes b. With keepText, printable UTF-8 stays as it is.
func quote(b []byte, keepText bool) string {
	var sb strings.Builder
	sb.WriteByte('"')
	for len(b) > 0 {
		r, size := utf8.DecodeRune(b)
		if keepText && r != utf8.RuneError && r >= 0x80 && unicode.IsPrint(r) {
			sb.Write(b[:size])
			b = b[size:]
			continue
		}
		c := b[0]
		b = b[1:]
		switch c {
		case '\a':
			sb.WriteString(`\a`)
		case '\b':
			sb.WriteString(`\b`)
		case '\t':
			sb.WriteString(`\t`)
		case '\n':
			sb.WriteString(`\n`)
		case '\v':
			sb.WriteString(`\v`)
		case '\f':
			sb.WriteString(`\f`)
		case '\r':
			sb.WriteString(`\r`)
		case '"':
			sb.WriteString(`\"`)
		case '\\':
			sb.WriteString(`\\`)
		default:
			if c < 0x20 || c >= 0x7f {
				fmt.Fprintf(&sb, `\%03o`, c)
			} else {
				sb.WriteByte(c)
			}
		}
	}
	sb.WriteByte('"')
	return sb.String()
}
