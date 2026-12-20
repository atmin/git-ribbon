package gitdiff

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
)

// ErrTouchLimit means the selected range exceeds the file metadata budget.
var ErrTouchLimit = errors.New("too many changes to highlight")

const (
	touchInputLimit    = 16 << 20
	touchRetainedLimit = 24 << 20
	touchCommitCost    = 128
)

type touchBudget struct {
	input    int64
	retained int
}

type touchEvent struct {
	position int
	other    string
}

// TouchIndex holds the file changes in one loaded first-parent range.
// Its path keys are raw Git bytes. Each direction keeps events in track order.
type TouchIndex struct {
	ids       []string
	positions map[string]int
	incoming  map[string][]touchEvent
	outgoing  map[string][]touchEvent
}

// CheckTouchRange verifies a loaded outer range and a file boundary commit.
// It uses only the pinned first-parent order and does not run Git.
func (h *History) CheckTouchRange(first, last, boundary string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	start, hasStart := h.order[first]
	end, hasEnd := h.order[last]
	position, hasBoundary := h.order[boundary]
	if !hasStart || !hasEnd || !hasBoundary || position > start || position < end {
		return ErrHistorySelection
	}
	if first == h.boundary {
		return ErrHistoryParent
	}
	return nil
}

// Touches reads one bounded metadata walk over the loaded range.
func (h *History) Touches(ctx context.Context, first, last string) (*TouchIndex, error) {
	scope, err := h.Scope(ctx, first, last)
	if err != nil {
		return nil, err
	}
	budget := touchBudget{input: touchInputLimit, retained: touchRetainedLimit}
	h.mu.Lock()
	start, end := h.order[first], h.order[last]
	if start-end+1 > budget.retained/touchCommitCost {
		h.mu.Unlock()
		return nil, ErrTouchLimit
	}
	ids := slices.Clone(h.loaded[end : start+1])
	h.mu.Unlock()
	slices.Reverse(ids)

	// A line with one ID means a true root. Every other line names
	// the expected first parent explicitly, including at a merge.
	var input strings.Builder
	parent := scope.Left
	if scope.LeftEmpty {
		parent = ""
	}
	for _, id := range ids {
		input.WriteString(id)
		if parent != "" {
			input.WriteByte(' ')
			input.WriteString(parent)
		}
		input.WriteByte('\n')
		parent = id
	}

	run, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := scope.Runner.Command(run, "--no-pager", "-c", "core.quotePath=true", "diff-tree",
		"--stdin", "--root", "--always", "-r", "--raw", "-z", "--no-abbrev", "--find-renames",
		"--no-ext-diff", "--no-textconv", "--no-color", "--diff-algorithm=myers", "--submodule=short", "-O/dev/null")
	cmd.Stdin = strings.NewReader(input.String())
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	index, parseErr := readTouchStream(stdout, ids, budget)
	if parseErr != nil {
		cancel()
	}
	waitErr := cmd.Wait()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if parseErr != nil {
		return nil, parseErr
	}
	if waitErr != nil {
		return nil, waitErr
	}
	return index, nil
}

// touchInput probes beyond an exhausted budget. A record ending at the budget
// is valid only when there are no bytes left in the stream.
type touchInput struct {
	source io.Reader
	left   int64
}

func (r *touchInput) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if r.left > 0 {
		n, err := r.source.Read(p[:min(int64(len(p)), r.left)])
		r.left -= int64(n)
		return n, err
	}
	var extra [1]byte
	n, err := r.source.Read(extra[:])
	if n != 0 {
		return 0, ErrTouchLimit
	}
	return 0, err
}

func readTouchStream(r io.Reader, ids []string, budget touchBudget) (*TouchIndex, error) {
	if len(ids) > budget.retained/touchCommitCost {
		return nil, ErrTouchLimit
	}
	retained := len(ids) * touchCommitCost
	br := bufio.NewReaderSize(&touchInput{source: r, left: budget.input}, maxLine)
	index := &TouchIndex{
		ids: ids, positions: make(map[string]int, len(ids)),
		incoming: make(map[string][]touchEvent), outgoing: make(map[string][]touchEvent),
	}
	for position, id := range ids {
		field, err := readUntil(br, 0)
		if err != nil {
			return nil, err
		}
		if string(field) != id {
			return nil, fmt.Errorf("%w: unexpected commit in file changes", ErrMismatch)
		}
		index.positions[id] = position
		files, err := readRaw(br)
		if err != nil {
			return nil, err
		}
		for _, file := range files {
			// Charge for both directional entries, including map and slice
			// overhead and each path that can survive the current commit.
			retained += 256 + 2*(len(file.OldPath)+len(file.NewPath))
			if retained > budget.retained {
				return nil, ErrTouchLimit
			}
			oldPath, newPath := string(file.OldPath), string(file.NewPath)
			switch file.Status {
			case 'A', 'C':
				err = addTouchEvent(index.incoming, newPath, touchEvent{position, ""})
			case 'D':
				err = addTouchEvent(index.outgoing, oldPath, touchEvent{position, ""})
			default:
				err = addTouchEvent(index.incoming, newPath, touchEvent{position, oldPath})
				if err == nil {
					err = addTouchEvent(index.outgoing, oldPath, touchEvent{position, newPath})
				}
			}
			if err != nil {
				return nil, err
			}
		}
	}
	if _, err := br.Peek(1); err != io.EOF {
		if err != nil {
			return nil, err
		}
		return nil, fmt.Errorf("%w: extra data in file changes", ErrMismatch)
	}
	return index, nil
}

func addTouchEvent(paths map[string][]touchEvent, path string, event touchEvent) error {
	events := paths[path]
	if path == "" || len(events) > 0 && events[len(events)-1].position == event.position {
		return fmt.Errorf("%w: ambiguous path in file changes", ErrMismatch)
	}
	paths[path] = append(events, event)
	return nil
}

// Match follows a file in both directions from the named commit. Set before
// for a deletion, when the requested path still exists in the commit's parent.
func (index *TouchIndex) Match(ctx context.Context, path []byte, commit string, before bool) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	position, ok := index.positions[commit]
	if !ok || len(path) == 0 {
		return nil, ErrHistorySelection
	}
	if before {
		position--
	}
	start := string(path)
	matches := make([]string, 0)
	for name, limit := start, position+1; name != ""; {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		event, ok := findTouchEvent(index.incoming[name], limit, true)
		if !ok {
			break
		}
		matches = append(matches, index.ids[event.position])
		name, limit = event.other, event.position
	}
	slices.Reverse(matches)
	for name, limit := start, position+1; name != ""; {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		event, ok := findTouchEvent(index.outgoing[name], limit, false)
		if !ok {
			break
		}
		matches = append(matches, index.ids[event.position])
		name, limit = event.other, event.position+1
	}
	return matches, nil
}

// findTouchEvent selects the last change before the cut or the first after
// it. Following one event moves the cut past the entire commit.
func findTouchEvent(events []touchEvent, cut int, backward bool) (touchEvent, bool) {
	position, _ := slices.BinarySearchFunc(events, cut, func(event touchEvent, target int) int {
		return event.position - target
	})
	if backward {
		position--
	}
	if position < 0 || position >= len(events) {
		return touchEvent{}, false
	}
	return events[position], true
}
