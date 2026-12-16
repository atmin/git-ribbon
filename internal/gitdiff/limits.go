package gitdiff

import (
	"bytes"
	"context"
	"fmt"
	"strings"
	"unicode/utf8"
)

// Limits on what is kept from one file while its patch is streamed. They are the
// thresholds of the memcore viewer. A side counts one line plus each LF, so a last
// line without a newline adds only its text. A side fits when it reaches either
// number, inclusive.
const (
	// MaxSideBytes is the most UTF-8 bytes of one side.
	MaxSideBytes = 262144
	// MaxSideLines is the most lines of one side.
	MaxSideLines = 10000
	// MaxLineBytes is the longest line text, without its newline. A longer line
	// cannot fit on a side, so the reader stops keeping text when it meets one.
	MaxLineBytes = MaxSideBytes
)

// Reasons that ParseHunks gives when it keeps nothing.
const (
	ReasonLineTooLong   = "a line is longer than the limit"
	ReasonTooManyRows   = "the patch has more lines than the limit"
	ReasonTooManyBytes  = "the patch has more bytes than the limit"
	ReasonHunkTooLarge  = "a hunk declares more lines than the limit"
	maxPosition         = 1<<31 - 1
	maxLineWithEnding   = MaxLineBytes + 2 // the sign, the text and the LF
	hunkReadBufferBytes = 64 << 10
)

// Reasons for a summary or a reduced comparison.
const (
	ReasonBinary       = "binary content"
	ReasonNotUTF8      = "the text is not valid UTF-8"
	ReasonLink         = "symbolic link"
	ReasonSubmodule    = "submodule"
	ReasonTypeChange   = "the file type changed"
	ReasonEmpty        = "empty file"
	ReasonRename       = "the file was renamed without text changes"
	ReasonMode         = "only the file mode changed"
	ReasonNoTextChange = "no changed lines"
	ReasonOriginalSize = "the original is larger than the limit"
	ReasonResultSize   = "the new text is larger than the limit"
)

// FileInfo is the index entry for one file. A summary needs only this entry.
type FileInfo struct {
	Ordinal int     `json:"ordinal"`
	Kind    string  `json:"kind"`
	Status  string  `json:"status"`
	OldName string  `json:"oldName"`
	NewName string  `json:"newName"`
	OldMode string  `json:"oldMode"`
	NewMode string  `json:"newMode"`
	Counts  *Counts `json:"counts"`
	Changes int     `json:"changes"`
	Reason  string  `json:"reason,omitempty"`
	// Binary describes the sides of a binary change. It has no bytes.
	Binary *BinaryInfo `json:"binary,omitempty"`
}

// BinaryInfo describes both sides of a binary file. A nil side is absent.
type BinaryInfo struct {
	Old *SideInfo `json:"old"`
	New *SideInfo `json:"new"`
}

// SideInfo is what is known of one present side. A nil Size is unknown, which
// differs from zero. Format is empty unless the headers of an image were valid.
type SideInfo struct {
	Size   *int64 `json:"size,omitempty"`
	Format string `json:"format,omitempty"`
	Width  int    `json:"width,omitempty"`
	Height int    `json:"height,omitempty"`
	Frames int    `json:"frames,omitempty"`
}

// Counts holds changed line totals. A nil *Counts means they are unavailable.
type Counts struct {
	Additions int `json:"additions"`
	Removals  int `json:"removals"`
}

// ExcerptRecord holds only the visible parts of a large comparison.
type ExcerptRecord struct {
	OldName  string    `json:"oldName"`
	NewName  string    `json:"newName"`
	Reason   string    `json:"reason"`
	Excerpts []Excerpt `json:"excerpts"`
}

// Excerpt is a continuous span of visible lines, numbered from one on each
// side. Each edit is relative to this span, as in viewer/doc.go.
type Excerpt struct {
	OldStart int    `json:"oldStart"`
	OldCount int    `json:"oldCount"`
	NewStart int    `json:"newStart"`
	NewCount int    `json:"newCount"`
	Original string `json:"original"`
	Edits    []Edit `json:"edits"`
}

// Classify chooses full text, numbered excerpts or a summary. It fetches the
// original by ID only for a text patch that fits the excerpt limits.
func Classify(ctx context.Context, r Runner, f *File, hunks Hunks) (Prepared, error) {
	info := FileInfo{
		Ordinal: f.Ordinal, Kind: "summary", Status: string(f.Status),
		OldName: DisplayPath(f.OldPath), NewName: DisplayPath(f.NewPath),
		OldMode: f.OldMode, NewMode: f.NewMode,
	}
	summary := func(reason string) (Prepared, error) {
		info.Reason = reason
		return Prepared{Info: info}, nil
	}
	if hunks.Unsupported != "" {
		return summary(hunks.Unsupported)
	}
	info.Counts = &Counts{}
	if len(hunks.List) == 0 {
		switch {
		case f.Status == 'A' || f.Status == 'D':
			return summary(ReasonEmpty)
		case f.Status == 'R':
			return summary(ReasonRename)
		case f.OldMode != f.NewMode:
			return summary(ReasonMode)
		default:
			return summary(ReasonNoTextChange)
		}
	}
	for _, h := range hunks.List {
		for _, run := range h.Runs {
			info.Counts.Additions += run.Inserted
			info.Counts.Removals += run.Removed
		}
	}
	// The old blob may exceed the size limit. Check the visible old rows
	// too, before JSON encoding can replace any invalid UTF-8.
	for _, h := range hunks.List {
		for _, row := range h.Rows {
			if reason := textReason(row.Text); reason != "" {
				return summary(reason)
			}
		}
	}

	var original, reason string
	if f.OldMode != "000000" {
		var err error
		original, reason, err = readOriginal(ctx, r, f.OldID)
		if err != nil {
			return Prepared{}, err
		}
		if reason != "" && reason != ReasonOriginalSize {
			return summary(reason)
		}
	}
	if reason == "" {
		edits, err := buildEdits(original, hunks.List, 1)
		if err != nil {
			return Prepared{}, fmt.Errorf("%w: %s", err, info.NewName)
		}
		rec := &Record{OldName: info.OldName, NewName: info.NewName, Original: original, Edits: edits}
		if reason = checkResult(rec); reason == "" {
			info.Kind, info.Changes = "full", len(edits)
			return Prepared{Info: info, Record: rec}, nil
		}
	}

	spans, err := excerpts(hunks.List)
	if err != nil {
		return Prepared{}, fmt.Errorf("%w: %s", err, info.NewName)
	}
	info.Kind, info.Reason = "excerpt", reason
	for _, span := range spans {
		info.Changes += len(span.Edits)
	}
	record := &ExcerptRecord{OldName: info.OldName, NewName: info.NewName, Reason: reason, Excerpts: spans}
	return Prepared{Info: info, Excerpt: record}, nil
}

func textReason(text []byte) string {
	switch {
	case bytes.IndexByte(text, 0) >= 0:
		return ReasonBinary
	case !utf8.Valid(text):
		return ReasonNotUTF8
	}
	return ""
}

// excerpts joins touching hunks so a run across a hunk boundary remains one
// edit. The parser already checked that both sides skip the same lines.
func excerpts(hunks []Hunk) ([]Excerpt, error) {
	var spans []Excerpt
	for len(hunks) > 0 {
		span := Excerpt{OldStart: hunks[0].OldFirst(), NewStart: hunks[0].NewFirst()}
		var old strings.Builder
		n := 0
		for n < len(hunks) && hunks[n].OldFirst() == span.OldStart+span.OldCount {
			h := hunks[n]
			span.OldCount += h.OldCount
			span.NewCount += h.NewCount
			for _, row := range h.Rows {
				if row.Kind != '+' {
					old.Write(row.Text)
					if !row.NoEOL {
						old.WriteByte('\n')
					}
				}
			}
			n++
		}
		span.Original = old.String()
		edits, err := buildEdits(span.Original, hunks[:n], span.OldStart)
		if err != nil {
			return nil, err
		}
		span.Edits = edits
		spans = append(spans, span)
		hunks = hunks[n:]
	}
	return spans, nil
}
