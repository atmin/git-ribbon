// Package report writes a local comparison for the offline viewer.
package report

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/atmin/git-ribbon/internal/gitdiff"
)

// Files visits prepared files in ordinal order. It stops on the first error.
type Files func(visit func(gitdiff.Prepared) error) error

// Keep the checkout path, the Git executable and its environment out of the report.
type scopeInfo struct {
	Kind          string `json:"kind,omitempty"`
	Title         string `json:"title"`
	Subject       string `json:"subject,omitempty"`
	Left          string `json:"left"`
	Right         string `json:"right,omitempty"`
	LeftEmpty     bool   `json:"leftEmpty,omitempty"`
	LeftTree      bool   `json:"leftTree,omitempty"`
	RightTree     bool   `json:"rightTree,omitempty"`
	LeftMergeBase bool   `json:"leftMergeBase,omitempty"`
	Unborn        bool   `json:"unborn,omitempty"`
}

type fileIndex struct {
	Scope scopeInfo          `json:"scope"`
	Files []gitdiff.FileInfo `json:"files"`
}

// sidesOf says which sides, old and new, a status has. Any other status has no
// entry and no binary metadata.
var sidesOf = map[string][2]bool{"A": {false, true}, "D": {true, false}, "M": {true, true}, "R": {true, true}, "C": {true, true}}

// sideMode accepts a regular file mode for a present side and 000000 for an absent one.
func sideMode(mode string, present bool) bool {
	if present {
		return mode == "100644" || mode == "100755"
	}
	return mode == "000000"
}

// checkBinary validates the binary metadata and the image record of a file.
// Only summaries and images carry metadata, and only images carry a record.
func checkBinary(p gitdiff.Prepared) error {
	info, b := p.Info, p.Info.Binary
	if b == nil && info.Kind != "image" && p.Image == nil {
		return nil
	}
	want, known := sidesOf[info.Status]
	if b == nil || info.Kind != "summary" && info.Kind != "image" || info.Counts != nil || !known ||
		!sideMode(info.OldMode, b.Old != nil) || !sideMode(info.NewMode, b.New != nil) ||
		want != [2]bool{b.Old != nil, b.New != nil} {
		return errors.New("invalid binary metadata")
	}
	sides := []struct {
		meta *gitdiff.SideInfo
		body []byte
	}{{b.Old, nil}, {b.New, nil}}
	if info.Kind == "image" {
		if p.Image == nil || info.Counts != nil || info.Changes != 1 || info.Reason != "" ||
			p.Image.Ordinal != info.Ordinal || p.Image.OldName != info.OldName || p.Image.NewName != info.NewName {
			return errors.New("invalid image record")
		}
		sides[0].body, sides[1].body = p.Image.Old, p.Image.New
	} else if p.Image != nil {
		return errors.New("image record on a summary")
	}
	for _, s := range sides {
		switch {
		case s.meta == nil && len(s.body) > 0:
			return errors.New("image bytes without a side")
		case s.meta != nil && info.Kind == "image" && len(s.body) == 0:
			return errors.New("image side without bytes")
		case s.meta != nil:
			if err := s.meta.Check(s.body); err != nil {
				return fmt.Errorf("invalid binary side: %w", err)
			}
		}
	}
	return nil
}

// Pack emits one base64 gzip record per file with visible text or an image
// preview. It returns the base64 JSON index after the last file, or an empty
// string for no changes. A summary needs only its entry in the index.
func Pack(scope gitdiff.Scope, files Files, emit func(ordinal int, data string) error) (string, error) {
	index := fileIndex{Scope: scopeInfo{
		Title: scope.Title, Subject: scope.Subject, Left: scope.Left, Right: scope.Right,
		LeftEmpty: scope.LeftEmpty, Unborn: scope.Unborn,
		LeftTree: scope.LeftTree, RightTree: scope.RightTree, LeftMergeBase: scope.LeftMergeBase,
	}}
	switch scope.Form {
	case gitdiff.Working:
		index.Scope.Kind = "working"
	case gitdiff.Staged:
		index.Scope.Kind = "staged"
	case gitdiff.Direct:
		index.Scope.Kind = "direct"
	case gitdiff.Range:
		index.Scope.Kind = "merge-base"
	}
	var compressed bytes.Buffer
	zip := gzip.NewWriter(&compressed)
	err := files(func(p gitdiff.Prepared) error {
		info := p.Info
		if info.Ordinal != len(index.Files) {
			return fmt.Errorf("file ordinal %d, expected %d", info.Ordinal, len(index.Files))
		}
		if info.Kind == "summary" && strings.TrimSpace(info.Reason) == "" {
			return fmt.Errorf("missing summary reason for %s", info.NewName)
		}
		if info.Changes < 0 || (info.Kind == "summary") != (info.Changes == 0) {
			return fmt.Errorf("invalid change count for %s", info.NewName)
		}
		if counts := info.Counts; counts != nil && (counts.Additions < 0 || counts.Removals < 0) {
			return fmt.Errorf("negative line count for %s", info.NewName)
		}
		if err := checkBinary(p); err != nil {
			return fmt.Errorf("%w for %s", err, info.NewName)
		}
		index.Files = append(index.Files, info)
		var record any
		switch {
		case info.Kind == "image" && p.Image != nil && p.Record == nil && p.Excerpt == nil:
			record = p.Image.WithGIFFrames()
		case info.Kind == "summary" && p.Record == nil && p.Excerpt == nil:
			return nil
		case info.Kind == "full" && p.Record != nil && p.Excerpt == nil:
			record = p.Record
		case info.Kind == "excerpt" && p.Excerpt != nil && p.Record == nil:
			record = p.Excerpt
		default:
			return fmt.Errorf("invalid %q record for %s", info.Kind, info.NewName)
		}

		// Reuse the compressor, starting a separate stream for each file.
		compressed.Reset()
		zip.Reset(&compressed)
		if err := json.NewEncoder(zip).Encode(record); err != nil {
			return fmt.Errorf("encode %s: %w", info.NewName, err)
		}
		if err := zip.Close(); err != nil {
			return fmt.Errorf("compress %s: %w", info.NewName, err)
		}
		if err := emit(info.Ordinal, base64.StdEncoding.EncodeToString(compressed.Bytes())); err != nil {
			return fmt.Errorf("write %s: %w", info.NewName, err)
		}
		return nil
	})
	if err != nil || len(index.Files) == 0 {
		return "", err
	}
	data, err := json.Marshal(index)
	if err != nil {
		return "", fmt.Errorf("encode file index: %w", err)
	}
	return base64.StdEncoding.EncodeToString(data), nil
}
