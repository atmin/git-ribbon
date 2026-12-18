package gitdiff

import (
	"errors"
	"fmt"
	"io"
	"strings"
	"testing"
)

const noEOLMarkerLine = "\\ No newline at end of file\n"

func TestParseHunksNoFinalNewlineCarriesAcrossHunks(t *testing.T) {
	cases := []struct {
		name, in string
		reject   bool
	}{
		{"old row after old marker", "@@ -1 +1 @@\n-a\n" + noEOLMarkerLine + "+b\n@@ -3 +3 @@\n-c\n+d\n", true},
		{"new row after new marker", "@@ -1 +1 @@\n-a\n+b\n" + noEOLMarkerLine + "@@ -3 +3 @@\n-c\n+d\n", true},
		{"context after context marker", "@@ -1,2 +1,2 @@\n-a\n+b\n c\n" + noEOLMarkerLine + "@@ -4 +4 @@\n-d\n+e\n", true},
		{"context after old marker", "@@ -1 +1 @@\n-a\n" + noEOLMarkerLine + "+b\n@@ -2,2 +2,2 @@\n c\n-d\n+e\n", true},
		{"removal after old marker only", "@@ -1 +1 @@\n-a\n" + noEOLMarkerLine + "+b\n@@ -3 +2,0 @@\n-c\n", true},
		{"insertion after new marker only", "@@ -1 +1 @@\n-a\n+b\n" + noEOLMarkerLine + "@@ -2,0 +3 @@\n+c\n", true},
		{"other side may continue", "@@ -1 +1 @@\n-a\n" + noEOLMarkerLine + "+b\n@@ -2,0 +3 @@\n+c\n", false},
	}
	for _, c := range cases {
		hs, err := ParseHunks(strings.NewReader(c.in))
		if c.reject {
			if !errors.Is(err, ErrMismatch) {
				t.Errorf("%s: got %v (%+v), want ErrMismatch", c.name, err, hs)
			}
		} else if err != nil || len(hs.List) != 2 {
			t.Errorf("%s: got %v (%+v)", c.name, err, hs)
		}
	}
}

// chunkReader returns at most n bytes per Read.
type chunkReader struct {
	s string
	n int
}

func (c *chunkReader) Read(p []byte) (int, error) {
	if c.s == "" {
		return 0, io.EOF
	}
	n := min(c.n, len(p), len(c.s))
	copy(p, c.s[:n])
	c.s = c.s[n:]
	return n, nil
}

func TestParseHunksLineLimitAndFragmentation(t *testing.T) {
	line := func(n int) string {
		return "@@ -0,0 +1 @@\n+" + strings.Repeat("y", n) + "\n" + noEOLMarkerLine
	}
	for _, n := range []int{1, 7, 4096, 64 << 10, 64<<10 + 1} {
		hs, err := ParseHunks(&chunkReader{s: line(MaxLineBytes), n: n})
		if err != nil || hs.Unsupported != "" || len(hs.List) != 1 || len(hs.List[0].Rows[0].Text) != MaxLineBytes {
			t.Errorf("chunk %d: exact MaxLineBytes without final LF: %v %+v", n, err, hs)
		}
		hs, err = ParseHunks(&chunkReader{s: line(MaxLineBytes + 1), n: n})
		if err != nil || hs.Unsupported != ReasonLineTooLong || len(hs.List) != 0 {
			t.Errorf("chunk %d: one over: %v %+v", n, err, hs)
		}
	}
	// A line spanning several 64 KiB buffer fills is reassembled intact.
	text := strings.Repeat("0123456789abcdef", 3*(64<<10)/16)
	hs, err := ParseHunks(&chunkReader{s: "@@ -0,0 +1 @@\n+" + text + "\n", n: 64 << 10})
	if err != nil || hs.Unsupported != "" || string(hs.List[0].Rows[0].Text) != text {
		t.Errorf("fragmented line: %v", err)
	}
}

// The final LF puts the new side one byte over its limit.
func fullPatchWithLF() string {
	return "@@ -0,0 +1,4 @@\n" + strings.Repeat("+"+strings.Repeat("y", MaxLineBytes-1)+"\n", 3) +
		"+" + strings.Repeat("y", MaxLineBytes) + "\n"
}

func TestParseHunksUnsupportedReasons(t *testing.T) {
	cases := []struct {
		name, in, want string
	}{
		{"line too long", "@@ -0,0 +1 @@\n+" + strings.Repeat("y", MaxLineBytes+1) + "\n", "a patch line exceeds 256 KiB"},
		{"too many rows", fmt.Sprintf("@@ -0,0 +1,%d @@\n", MaxSideLines) + strings.Repeat("+x\n", MaxSideLines) +
			"@@ -1 +10001 @@\n-a\n+b\n", "the new side of the patch exceeds 10,000 lines"},
		{"too many bytes, actual final LF counted", fullPatchWithLF(), "the new side of the patch exceeds 1 MiB"},
		{"hunk too large", fmt.Sprintf("@@ -1,%d +1 @@\n x\n", MaxSideLines+1), "the old side of a hunk exceeds 10,000 lines"},
	}
	for _, c := range cases {
		hs, err := ParseHunks(strings.NewReader(c.in))
		if err != nil || hs.Unsupported != c.want || len(hs.List) != 0 {
			t.Errorf("%s: %v %+v, want %q", c.name, err, hs, c.want)
		}
	}
}
