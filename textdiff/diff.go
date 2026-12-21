// Package textdiff compares text with the Go standard library.
// Use Compare once to get both line counts and a unified patch.
// The patch format matches raw Unified in the browser viewer.
package textdiff

import (
	"fmt"
	"slices"
	"strconv"
	"strings"
)

const (
	contextLines = 3
	traceBudget  = 1 << 22
)

type operation struct {
	kind byte
	line string
}

// Diff is the result of a text comparison. Its zero value represents equal texts.
type Diff struct {
	ops            []operation
	added, removed int
}

// Compare compares two strings by LF-delimited lines. It preserves CR bytes and missing final newlines.
// It retains common ends and replaces the middle if the search exceeds its trace budget.
// An empty string has zero lines.
func Compare(oldText, newText string) Diff {
	if oldText == newText {
		return Diff{}
	}
	oldLines, newLines := splitLines(oldText), splitLines(newText)
	start := 0
	for start < len(oldLines) && start < len(newLines) && oldLines[start] == newLines[start] {
		start++
	}
	oldEnd, newEnd := len(oldLines), len(newLines)
	for oldEnd > start && newEnd > start && oldLines[oldEnd-1] == newLines[newEnd-1] {
		oldEnd--
		newEnd--
	}
	oldMiddle := oldLines[start:oldEnd]
	newMiddle := newLines[start:newEnd]

	ops := make([]operation, 0, max(len(oldLines), len(newLines)))
	ops = appendLines(ops, ' ', oldLines[:start])
	middle := shortest(oldMiddle, newMiddle)
	if middle == nil {
		ops = appendLines(ops, '-', oldMiddle)
		ops = appendLines(ops, '+', newMiddle)
	} else {
		ops = append(ops, middle...)
	}
	ops = appendLines(ops, ' ', oldLines[oldEnd:])

	diff := Diff{ops: ops}
	for _, op := range ops {
		switch op.kind {
		case '+':
			diff.added++
		case '-':
			diff.removed++
		}
	}
	return diff
}

func splitLines(text string) []string {
	lines := strings.SplitAfter(text, "\n")
	if lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	return lines
}

func appendLines(ops []operation, kind byte, lines []string) []operation {
	for _, line := range lines {
		ops = append(ops, operation{kind, line})
	}
	return ops
}

// shortest uses Myers's algorithm with the same tie rule and trace cell budget as the viewer.
func shortest(oldLines, newLines []string) []operation {
	if len(oldLines) == 0 || len(newLines) == 0 {
		return nil
	}
	most := len(oldLines) + len(newLines)
	offset := most + 1
	frontier := make([]int, 2*most+3)
	var trace [][]int
	cells := 0
	for distance := 0; distance <= most; distance++ {
		cells += 2*distance + 3
		if cells > traceBudget {
			return nil
		}
		trace = append(trace, slices.Clone(frontier[offset-distance-1:offset+distance+2]))
		for diagonal := -distance; diagonal <= distance; diagonal += 2 {
			previous := previousDiagonal(frontier, offset, distance, diagonal)
			x := frontier[offset+previous]
			if previous < diagonal {
				x++
			}
			y := x - diagonal
			for x < len(oldLines) && y < len(newLines) && oldLines[x] == newLines[y] {
				x++
				y++
			}
			frontier[offset+diagonal] = x
			if x >= len(oldLines) && y >= len(newLines) {
				return backtrack(trace, oldLines, newLines)
			}
		}
	}
	return nil
}

func previousDiagonal(frontier []int, offset, distance, diagonal int) int {
	if diagonal == -distance || (diagonal != distance && frontier[offset+diagonal-1] < frontier[offset+diagonal+1]) {
		return diagonal + 1
	}
	return diagonal - 1
}

func backtrack(trace [][]int, oldLines, newLines []string) []operation {
	x, y := len(oldLines), len(newLines)
	ops := make([]operation, 0, max(x, y))
	for distance := len(trace) - 1; distance >= 0; distance-- {
		frontier, offset := trace[distance], distance+1
		previous := previousDiagonal(frontier, offset, distance, x-y)
		prevX := frontier[offset+previous]
		prevY := prevX - previous
		for x > prevX && y > prevY {
			x--
			y--
			ops = append(ops, operation{' ', oldLines[x]})
		}
		if distance == 0 {
			break
		}
		if x == prevX {
			ops = append(ops, operation{'+', newLines[prevY]})
		} else {
			ops = append(ops, operation{'-', oldLines[prevX]})
		}
		x, y = prevX, prevY
	}
	slices.Reverse(ops)
	return ops
}

// Counts returns the numbers of added and removed lines in that order.
// A changed line contributes one addition and one removal.
func (d Diff) Counts() (added, removed int) {
	return d.added, d.removed
}

// Unified returns a unified patch with up to three lines of context on each side of a change.
// Pass display names for the old and new file headers.
// A missing final newline appears as a patch marker. Equal texts produce an empty string.
func (d Diff) Unified(oldName, newName string) string {
	if d.added == 0 && d.removed == 0 {
		return ""
	}
	oldAt, newAt := make([]int, len(d.ops)+1), make([]int, len(d.ops)+1)
	for i, op := range d.ops {
		oldAt[i+1], newAt[i+1] = oldAt[i], newAt[i]
		if op.kind != '+' {
			oldAt[i+1]++
		}
		if op.kind != '-' {
			newAt[i+1]++
		}
	}

	var patch strings.Builder
	fmt.Fprintf(&patch, "--- %s\n+++ %s\n", oldName, newName)
	for i := 0; i < len(d.ops); {
		if d.ops[i].kind == ' ' {
			i++
			continue
		}
		start := max(0, i-contextLines)
		last := i
		for j := i + 1; j < len(d.ops) && j-last <= 2*contextLines+1; j++ {
			if d.ops[j].kind != ' ' {
				last = j
			}
		}
		end := min(len(d.ops), last+contextLines+1)
		fmt.Fprintf(&patch, "@@ -%s +%s @@\n", hunkRange(oldAt[start], oldAt[end]), hunkRange(newAt[start], newAt[end]))
		for _, op := range d.ops[start:end] {
			patch.WriteByte(op.kind)
			patch.WriteString(op.line)
			if !strings.HasSuffix(op.line, "\n") {
				patch.WriteString("\n\\ No newline at end of file\n")
			}
		}
		i = end
	}
	return patch.String()
}

func hunkRange(from, to int) string {
	switch to - from {
	case 0:
		return strconv.Itoa(from) + ",0"
	case 1:
		return strconv.Itoa(from + 1)
	default:
		return strconv.Itoa(from+1) + "," + strconv.Itoa(to-from)
	}
}
