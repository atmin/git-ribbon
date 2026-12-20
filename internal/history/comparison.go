// Package history serves comparisons for one local Git history session.
package history

import (
	"context"
	"errors"
	"io"
	"math"
	"os"
	"strconv"
	"sync"

	"github.com/atmin/git-ribbon/internal/gitdiff"
	"github.com/atmin/git-ribbon/internal/report"
)

var (
	ErrComparisonStale   = errors.New("comparison has expired")
	ErrRecordOrdinal     = errors.New("file record is unavailable")
	errComparisonsClosed = errors.New("comparison store is closed")
)

// ComparisonIndex contains metadata for a completed comparison.
type ComparisonIndex struct {
	Key    string          `json:"key"`
	Index  string          `json:"index,omitempty"`
	Empty  bool            `json:"empty"`
	Counts *gitdiff.Counts `json:"counts,omitempty"`
}

type recordSpan struct {
	offset int64
	size   int
}

type packedComparison struct {
	key       string
	path      string
	file      *os.File
	spans     map[int]recordSpan
	selection commitRange
	targets   []touchTarget
}

func (p *packedComparison) remove() error {
	if p == nil {
		return nil
	}
	var err error
	if p.file != nil {
		err = p.file.Close()
		p.file = nil
	}
	if p.path != "" {
		if removeErr := os.Remove(p.path); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
			return errors.Join(err, removeErr)
		}
		p.path = ""
	}
	return err
}

// Comparisons keeps one completed comparison in a private session directory.
type Comparisons struct {
	dir      string
	building chan struct{}
	retired  []*packedComparison
	cleanup  error

	mu     sync.RWMutex
	active *packedComparison
	serial uint64
	closed bool

	touch        *touchWalk
	touchGate    chan struct{}
	touchWorkers sync.WaitGroup
	walkTouches  func(context.Context, *gitdiff.History, commitRange) (*gitdiff.TouchIndex, error)
}

func NewComparisons(dir string) *Comparisons {
	return &Comparisons{dir: dir, building: make(chan struct{}, 1), touchGate: make(chan struct{}, 1)}
}

// Build reads, prepares and packs a validated Git comparison.
func (c *Comparisons) Build(ctx context.Context, scope gitdiff.Scope, first, last string) (ComparisonIndex, error) {
	pending := &packedComparison{selection: commitRange{first, last}}
	return c.build(ctx, scope, pending, func(visit func(gitdiff.Prepared) error) error {
		return gitdiff.Read(ctx, scope, func(file *gitdiff.File) error {
			target := touchTarget{path: string(file.NewPath), commit: last}
			if file.Status == 'D' {
				target = touchTarget{path: string(file.OldPath), commit: first, before: true}
			}
			pending.targets = append(pending.targets, target)
			prepared, err := gitdiff.Prepare(ctx, scope, file)
			if err != nil {
				return err
			}
			return visit(prepared)
		})
	})
}

func (c *Comparisons) build(ctx context.Context, scope gitdiff.Scope, pending *packedComparison, files report.Files) (_ ComparisonIndex, buildErr error) {
	select {
	case <-ctx.Done():
		return ComparisonIndex{}, ctx.Err()
	case c.building <- struct{}{}:
	}
	defer func() { <-c.building }()
	if err := ctx.Err(); err != nil {
		return ComparisonIndex{}, err
	}
	if c.closed {
		return ComparisonIndex{}, errComparisonsClosed
	}
	file, err := os.CreateTemp(c.dir, "comparison-*")
	if err != nil {
		return ComparisonIndex{}, err
	}
	pending.path, pending.file, pending.spans = file.Name(), file, make(map[int]recordSpan)
	defer func() {
		if err := c.retire(pending); err != nil {
			buildErr = errors.Join(buildErr, err)
		}
	}()

	totals := &gitdiff.Counts{}
	var offset int64
	index, err := report.Pack(scope, func(visit func(gitdiff.Prepared) error) error {
		return files(func(prepared gitdiff.Prepared) error {
			if err := ctx.Err(); err != nil {
				return err
			}
			if err := visit(prepared); err != nil {
				return err
			}
			// Sum the same line counts that Pack puts in the file index.
			counts := prepared.Info.Counts
			if totals == nil || counts == nil || counts.Additions > math.MaxInt-totals.Additions ||
				counts.Removals > math.MaxInt-totals.Removals {
				totals = nil
			} else {
				totals.Additions += counts.Additions
				totals.Removals += counts.Removals
			}
			return nil
		})
	}, func(ordinal int, data string) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		n, err := file.WriteString(data)
		if err != nil {
			return err
		}
		if n != len(data) {
			return io.ErrShortWrite
		}
		pending.spans[ordinal] = recordSpan{offset: offset, size: n}
		offset += int64(n)
		return nil
	})
	if ctx.Err() != nil {
		return ComparisonIndex{}, ctx.Err()
	}
	if err != nil {
		return ComparisonIndex{}, err
	}
	if len(pending.spans) == 0 {
		if err := pending.remove(); err != nil {
			return ComparisonIndex{}, err
		}
	}

	c.mu.Lock()
	if err := ctx.Err(); err != nil {
		c.mu.Unlock()
		return ComparisonIndex{}, err
	}
	c.serial++
	pending.key = strconv.FormatUint(c.serial, 10)
	key := pending.key
	previous := c.active
	// A combined comparison establishes a new outer range. A single
	// comparison can be an inspection within the current outer range.
	if selection := pending.selection; c.touch != nil && selection.first != selection.last && selection != c.touch.selection {
		c.touch.cancel()
		c.touch = nil
	}
	c.active, pending = pending, nil
	c.mu.Unlock()
	if err := c.retire(previous); err != nil && previous.path == "" {
		c.cleanup = errors.Join(c.cleanup, err)
	}
	return ComparisonIndex{Key: key, Index: index, Empty: index == "", Counts: totals}, nil
}

// retire runs with the build slot held. Close retries any remaining paths.
func (c *Comparisons) retire(comparison *packedComparison) error {
	err := comparison.remove()
	if comparison != nil && comparison.path != "" {
		c.retired = append(c.retired, comparison)
	}
	return err
}

// Record returns one compressed record for the matching comparison key.
func (c *Comparisons) Record(ctx context.Context, key string, ordinal int) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	c.mu.RLock()
	defer c.mu.RUnlock()
	active := c.active
	if active == nil || active.key != key {
		return "", ErrComparisonStale
	}
	span, ok := active.spans[ordinal]
	if !ok {
		return "", ErrRecordOrdinal
	}
	record := make([]byte, span.size)
	if _, err := active.file.ReadAt(record, span.offset); err != nil {
		return "", err
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return string(record), nil
}

// Close waits for a build and releases the final spool.
func (c *Comparisons) Close() error {
	c.building <- struct{}{}
	defer func() { <-c.building }()
	c.mu.Lock()
	c.closed = true
	last := c.active
	c.active = nil
	if c.touch != nil {
		c.touch.cancel()
		c.touch = nil
	}
	c.mu.Unlock()
	c.touchWorkers.Wait()
	retired, cleanup := c.retired, c.cleanup
	c.retired, c.cleanup = nil, nil
	cleanup = errors.Join(cleanup, c.retire(last))
	for _, comparison := range retired {
		cleanup = errors.Join(cleanup, c.retire(comparison))
	}
	return cleanup
}
