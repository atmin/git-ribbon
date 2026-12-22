package gitdiff

import (
	"bytes"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"strings"
)

// A working diff can have zero object IDs for changed files, including files
// omitted by the whitespace filter. Remember their on-disk identities.
type workingSnapshot struct {
	root  *os.Root
	dir   fs.FileInfo
	paths map[string][]fs.FileInfo
}

func snapshotWorking(dir, prefix string, candidates []*File) (*workingSnapshot, error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	info, err := root.Stat(".")
	if err != nil {
		root.Close()
		return nil, err
	}
	s := &workingSnapshot{root: root, dir: info, paths: make(map[string][]fs.FileInfo, len(candidates))}
	for _, f := range candidates {
		path := prefix + string(f.NewPath)
		chain, err := candidateChain(root, path)
		if err != nil {
			root.Close()
			return nil, err
		}
		s.paths[path] = chain
	}
	return s, nil
}

func (s *workingSnapshot) check() error {
	if s == nil {
		return nil
	}
	info, err := os.Stat(s.root.Name())
	if err != nil || !os.SameFile(s.dir, info) {
		return fmt.Errorf("%w: working tree root changed", ErrMismatch)
	}
	for path, before := range s.paths {
		after, err := candidateChain(s.root, path)
		if err != nil || len(before) != len(after) {
			return fmt.Errorf("%w: working path changed: %s", ErrMismatch, DisplayPath([]byte(path)))
		}
		for i, old := range before {
			current := after[i]
			leaf := !old.IsDir() || i == strings.Count(path, "/")
			if !os.SameFile(old, current) || old.Mode() != current.Mode() ||
				leaf && (old.Size() != current.Size() || !old.ModTime().Equal(current.ModTime())) {
				return fmt.Errorf("%w: working path changed: %s", ErrMismatch, DisplayPath([]byte(path)))
			}
		}
	}
	return nil
}

// Stop at the first missing component or non-directory. Git sees a tracked
// file as deleted when an ancestor is replaced by a file or a symlink.
func candidateChain(root *os.Root, path string) ([]fs.FileInfo, error) {
	parts, err := workingParts(path)
	if err != nil {
		return nil, err
	}
	var chain []fs.FileInfo
	for i := range parts {
		info, err := root.Lstat(strings.Join(parts[:i+1], "/"))
		if errors.Is(err, fs.ErrNotExist) {
			break
		}
		if err != nil {
			return nil, err
		}
		chain = append(chain, info)
		if !info.IsDir() {
			break
		}
	}
	return chain, nil
}

func sameCandidate(a, b *File) bool {
	return a.Status == b.Status && a.Score == b.Score &&
		a.OldMode == b.OldMode && a.NewMode == b.NewMode &&
		a.OldID == b.OldID && a.NewID == b.NewID &&
		bytes.Equal(a.OldPath, b.OldPath) && bytes.Equal(a.NewPath, b.NewPath)
}
