package gitdiff

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strconv"
	"strings"
	"unicode/utf8"
)

// Reasons that Prepare gives when it returns no record. Step 9 turns them into
// excerpts and summaries.
const (
	ReasonBinary       = "binary content"
	ReasonNotUTF8      = "the text is not valid UTF-8"
	ReasonLink         = "a symbolic link or submodule"
	ReasonTypeChange   = "the file type changed"
	ReasonNoTextChange = "no changed lines"
	ReasonOriginalSize = "the original is larger than the limit"
	ReasonResultSize   = "a side is larger than the limit"
)

// Edit is one change of a Record: Keep lines stay, Remove lines go and Insert
// replaces them. It is encoded as [keep, remove, "inserted text"].
type Edit struct {
	Keep, Remove int
	Insert       string
}

// MarshalJSON writes the array form that viewer/doc.go defines.
func (e Edit) MarshalJSON() ([]byte, error) {
	return json.Marshal([]any{e.Keep, e.Remove, e.Insert})
}

// Record is the prepared input of the viewer, as defined in viewer/doc.go. The
// new side is not stored: it is the kept lines and the inserted text.
type Record struct {
	OldName  string `json:"oldName"`
	NewName  string `json:"newName"`
	Original string `json:"original"`
	Edits    []Edit `json:"edits"`
}

// Prepared is the result of Prepare. Exactly one field is set: Record for text
// that the viewer can show in full, or Unsupported with one of the reasons above.
type Prepared struct {
	Record      *Record
	Unsupported string
}

// Prepare reads the sections of f and builds its record. The old side comes from
// the blob that the raw record names, fetched by ID after checking its size.
// The new side is never read: its text is the inserted lines of the patch.
// An addition has an empty original and a deletion removes every line.
// Binary, link, type-change and over-limit input, or text that is not valid
// UTF-8, returns an Unsupported result and no error. A patch that disagrees
// with the original is an error wrapping ErrMismatch.
func Prepare(ctx context.Context, s Scope, f *File) (Prepared, error) {
	none := func(reason string) (Prepared, error) { return Prepared{Unsupported: reason}, nil }
	if f.Status == 'T' {
		return none(ReasonTypeChange)
	}
	if isLink(f.OldMode) || isLink(f.NewMode) {
		return none(ReasonLink)
	}
	var all []Hunk
	for {
		sec, err := f.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return Prepared{}, err
		}
		if sec.Binary {
			return none(ReasonBinary)
		}
		h, err := ParseHunks(sec.Body)
		if err != nil {
			return Prepared{}, err
		}
		if h.Unsupported != "" {
			return none(h.Unsupported)
		}
		all = append(all, h.List...)
	}
	if len(all) == 0 {
		return none(ReasonNoTextChange)
	}

	original := ""
	if f.OldMode != "000000" {
		var reason string
		var err error
		if original, reason, err = readOriginal(ctx, s.Runner, f.OldID); err != nil || reason != "" {
			return Prepared{Unsupported: reason}, err
		}
	}
	edits, err := buildEdits(original, all)
	if err != nil {
		return Prepared{}, fmt.Errorf("%w: %s", err, DisplayPath(f.NewPath))
	}
	rec := &Record{OldName: DisplayPath(f.OldPath), NewName: DisplayPath(f.NewPath), Original: original, Edits: edits}
	if reason := checkResult(rec); reason != "" {
		return none(reason)
	}
	return Prepared{Record: rec}, nil
}

func isLink(mode string) bool { return mode == "120000" || mode == "160000" }

// readOriginal fetches a blob by its full ID. It reads the size first and never
// fetches a body over the limits.
func readOriginal(ctx context.Context, r Runner, id string) (text, reason string, err error) {
	if len(id) < 40 || strings.Trim(id, "0123456789abcdef") != "" || strings.Trim(id, "0") == "" {
		return "", "", fmt.Errorf("%w: object ID %.64q", ErrMismatch, id)
	}
	out, err := r.Output(ctx, nil, "cat-file", "-s", id)
	if err != nil {
		return "", "", err
	}
	size, err := strconv.Atoi(strings.TrimSpace(string(out)))
	if err != nil {
		return "", "", fmt.Errorf("object size %q: %w", out, err)
	}
	if size > MaxSideBytes {
		return "", ReasonOriginalSize, nil
	}
	body, err := r.Output(ctx, nil, "cat-file", "blob", id)
	if err != nil {
		return "", "", err
	}
	if len(body) != size {
		return "", "", fmt.Errorf("object %s has %d bytes, expected %d", id, len(body), size)
	}
	if !utf8.Valid(body) {
		return "", ReasonNotUTF8, nil
	}
	if sideLines(string(body)) > MaxSideLines {
		return "", ReasonOriginalSize, nil
	}
	return string(body), "", nil
}

// sideLines counts one line plus each LF, as the viewer does.
func sideLines(text string) int { return 1 + strings.Count(text, "\n") }

// checkResult applies the limits to both sides of a record and checks that the
// inserted text is valid UTF-8, since JSON cannot hold anything else.
func checkResult(rec *Record) string {
	newBytes, newLines := len(rec.Original), sideLines(rec.Original)
	for _, e := range rec.Edits {
		if !utf8.ValidString(e.Insert) {
			return ReasonNotUTF8
		}
	}
	oldLines := splitKeep(rec.Original)
	at := 0
	for _, e := range rec.Edits {
		for _, l := range oldLines[at+e.Keep : at+e.Keep+e.Remove] {
			newBytes -= len(l)
			newLines -= strings.Count(l, "\n")
		}
		newBytes += len(e.Insert)
		newLines += strings.Count(e.Insert, "\n")
		at += e.Keep + e.Remove
	}
	if newBytes > MaxSideBytes || newLines > MaxSideLines {
		return ReasonResultSize
	}
	return ""
}

// splitKeep splits text into lines that keep their LF.
func splitKeep(text string) []string {
	lines := strings.SplitAfter(text, "\n")
	if lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	return lines
}

// buildEdits turns hunks into the edits of a record and checks every removed and
// context row against the original, including its line end. Adjacent changed
// rows form one edit, also across hunks that touch.
func buildEdits(original string, hunks []Hunk) ([]Edit, error) {
	lines := splitKeep(original)
	edits := []Edit{}
	var cur *Edit
	var ins strings.Builder
	consumed := 0 // old lines that edits and the keeps before them cover
	at := 0       // index of the next old line
	closeEdit := func() {
		if cur == nil {
			return
		}
		cur.Insert = ins.String()
		edits = append(edits, *cur)
		cur = nil
		ins.Reset()
		consumed = at
	}
	for _, h := range hunks {
		if first := h.OldFirst() - 1; first != at {
			closeEdit()
			if first > len(lines) {
				return nil, fmt.Errorf("%w: hunk at old line %d passes the end of the original", ErrMismatch, h.OldStart)
			}
			at = first
		}
		for _, row := range h.Rows {
			if row.Kind != '+' {
				if at >= len(lines) {
					return nil, fmt.Errorf("%w: old line %d is past the end of the original", ErrMismatch, at+1)
				}
				want := lines[at]
				if row.NoEOL {
					if at != len(lines)-1 || strings.HasSuffix(want, "\n") {
						return nil, fmt.Errorf("%w: old line %d has a newline", ErrMismatch, at+1)
					}
				} else if !strings.HasSuffix(want, "\n") {
					return nil, fmt.Errorf("%w: old line %d has no newline", ErrMismatch, at+1)
				} else {
					want = want[:len(want)-1]
				}
				if want != string(row.Text) {
					return nil, fmt.Errorf("%w: old line %d is %.40q, the patch has %.40q", ErrMismatch, at+1, want, row.Text)
				}
			}
			switch row.Kind {
			case ' ':
				closeEdit()
				at++
			case '-', '+':
				if cur == nil {
					cur = &Edit{Keep: at - consumed}
				}
				if row.Kind == '-' {
					cur.Remove++
					at++
					break
				}
				ins.Write(row.Text)
				if !row.NoEOL {
					ins.WriteByte('\n')
				}
			}
		}
	}
	closeEdit()
	return edits, nil
}
