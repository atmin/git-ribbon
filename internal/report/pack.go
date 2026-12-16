// Package report writes a local comparison for the offline viewer.
package report

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/atmin/git-ribbon/internal/gitdiff"
)

// Files visits prepared files in ordinal order. It stops on the first error.
type Files func(visit func(gitdiff.Prepared) error) error

// Keep the checkout path, the Git executable and its environment out of the report.
type scopeInfo struct {
	Title     string `json:"title"`
	Subject   string `json:"subject,omitempty"`
	Left      string `json:"left"`
	Right     string `json:"right,omitempty"`
	LeftEmpty bool   `json:"leftEmpty,omitempty"`
	Unborn    bool   `json:"unborn,omitempty"`
}

type fileIndex struct {
	Scope scopeInfo          `json:"scope"`
	Files []gitdiff.FileInfo `json:"files"`
}

// Pack emits one base64 gzip record per file with visible text. It returns the
// base64 JSON index after the last file, or an empty string for no changes.
// A summary needs only its entry in the index.
func Pack(scope gitdiff.Scope, files Files, emit func(ordinal int, data string) error) (string, error) {
	index := fileIndex{Scope: scopeInfo{
		Title: scope.Title, Subject: scope.Subject, Left: scope.Left, Right: scope.Right,
		LeftEmpty: scope.LeftEmpty, Unborn: scope.Unborn,
	}}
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
		index.Files = append(index.Files, info)
		var record any
		switch {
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
