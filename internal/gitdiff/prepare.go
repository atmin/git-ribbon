package gitdiff

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strconv"
	"strings"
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

// ImageRecord holds the original bytes of an image preview. Go encodes them as
// base64. A side that is absent has no bytes.
type ImageRecord struct {
	Ordinal int       `json:"ordinal"`
	OldName string    `json:"oldName"`
	NewName string    `json:"newName"`
	Old     []byte    `json:"old,omitempty"`
	New     []byte    `json:"new,omitempty"`
	OldGIF  *GIFTable `json:"oldGIF,omitempty"`
	NewGIF  *GIFTable `json:"newGIF,omitempty"`
}

// WithGIFFrames adds offsets into the original GIFs at packing time. With two
// 5 MiB bodies in base64, two paths escaped to six bytes per byte and two
// 512 KiB tables, JSON stays below 16 MiB and base64 gzip below 24 MiB.
func (r ImageRecord) WithGIFFrames() ImageRecord {
	r.OldGIF, r.NewGIF = nil, nil
	if len(r.OldName) <= maxLine && len(r.NewName) <= maxLine {
		r.OldGIF, r.NewGIF = gifFrames(r.Old), gifFrames(r.New)
	}
	return r
}

// Prepared holds a file's metadata and at most one record. A summary has no
// record.
type Prepared struct {
	Info    FileInfo
	Record  *Record
	Excerpt *ExcerptRecord
	Image   *ImageRecord
}

// Prepare consumes every section of f, including both parts of a type change.
// Next drains skipped bodies. Only regular files have text to compare. Binary
// content then gains its sizes and, when every side is a safe image, a preview.
func Prepare(ctx context.Context, s Scope, f *File) (Prepared, error) {
	var hunks Hunks
	switch {
	case f.Status == 'T':
		hunks.Unsupported = ReasonTypeChange
	case f.OldMode == "120000" || f.NewMode == "120000":
		hunks.Unsupported = ReasonLink
	case f.OldMode == "160000" || f.NewMode == "160000":
		hunks.Unsupported = ReasonSubmodule
	}
	for {
		sec, err := f.Next()
		if err == io.EOF {
			p, err := Classify(ctx, s.Runner, f, hunks)
			if err != nil {
				return Prepared{}, err
			}
			return PrepareBinary(ctx, s, f, p)
		}
		if err != nil {
			return Prepared{}, err
		}
		if hunks.Unsupported != "" {
			continue
		}
		if sec.Binary {
			hunks.Unsupported = ReasonBinary
			continue
		}
		h, err := ParseHunks(sec.Body)
		if err != nil {
			return Prepared{}, err
		}
		hunks = *h
	}
}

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
	if reason := textReason(body); reason != "" {
		return "", reason, nil
	}
	if sideLines(string(body)) > MaxSideLines {
		return "", ReasonOriginalSize, nil
	}
	return string(body), "", nil
}

// sideLines counts one line plus each LF, as the viewer does.
func sideLines(text string) int { return 1 + strings.Count(text, "\n") }

// checkResult counts the new side without storing it.
func checkResult(rec *Record) string {
	newBytes, newLines := len(rec.Original), sideLines(rec.Original)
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
// start is the first old line of the full text or excerpt.
func buildEdits(original string, hunks []Hunk, start int) ([]Edit, error) {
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
		if first := h.OldFirst() - start; first != at {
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
