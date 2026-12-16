package gitdiff

import (
	"errors"
	"fmt"
	"io"
	"reflect"
	"strings"
	"testing"
)

// rowsOf renders rows as "<kind><text>" with "!" after a row that has no final newline.
func rowsOf(h Hunk) []string {
	var out []string
	for _, r := range h.Rows {
		s := string(r.Kind) + string(r.Text)
		if r.NoEOL {
			s += "!"
		}
		out = append(out, s)
	}
	return out
}

type countingReader struct {
	r io.Reader
	n int
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += n
	return n, err
}

type failingReader struct {
	data string
	err  error
}

func (f *failingReader) Read(p []byte) (int, error) {
	if f.data == "" {
		return 0, f.err
	}
	n := copy(p, f.data)
	f.data = f.data[n:]
	return n, nil
}

func TestParseHunks(t *testing.T) {
	t.Run("ranges and runs", func(t *testing.T) {
		in := "@@ -3 +3 @@ func heading\n-a\n+b\n" +
			"@@ -10,7 +10,7 @@\n c1\n c2\n-x\n-y\n+X\n+Y\n+Z\n c3\n-q\n c4\n"
		hs, err := ParseHunks(strings.NewReader(in))
		if err != nil {
			t.Fatal(err)
		}
		if hs.Unsupported != "" || len(hs.List) != 2 {
			t.Fatalf("got %+v", hs)
		}
		h0, h1 := hs.List[0], hs.List[1]
		if h0.OldStart != 3 || h0.OldCount != 1 || h0.NewStart != 3 || h0.NewCount != 1 {
			t.Errorf("omitted lengths mean one: %+v", h0)
		}
		if h1.OldStart != 10 || h1.OldCount != 7 || h1.NewStart != 10 || h1.NewCount != 7 {
			t.Errorf("explicit lengths: %+v", h1)
		}
		wantRows := []string{" c1", " c2", "-x", "-y", "+X", "+Y", "+Z", " c3", "-q", " c4"}
		if got := rowsOf(h1); !reflect.DeepEqual(got, wantRows) {
			t.Errorf("rows %q, want %q", got, wantRows)
		}
		wantRuns := []Run{{Row: 2, Removed: 2, Inserted: 3}, {Row: 8, Removed: 1}}
		if !reflect.DeepEqual(h1.Runs, wantRuns) {
			t.Errorf("two runs in one hunk: %+v, want %+v", h1.Runs, wantRuns)
		}
		if !reflect.DeepEqual(h0.Runs, []Run{{Row: 0, Removed: 1, Inserted: 1}}) {
			t.Errorf("run %+v", h0.Runs)
		}
	})

	t.Run("interleaved changed rows are one run", func(t *testing.T) {
		hs, err := ParseHunks(strings.NewReader("@@ -1,3 +1,3 @@\n-a\n+A\n-b\n+B\n c\n"))
		if err != nil {
			t.Fatal(err)
		}
		if want := []Run{{Row: 0, Removed: 2, Inserted: 2}}; !reflect.DeepEqual(hs.List[0].Runs, want) {
			t.Errorf("%+v, want %+v", hs.List[0].Runs, want)
		}
	})

	t.Run("zero counts keep their start", func(t *testing.T) {
		hs, err := ParseHunks(strings.NewReader("@@ -0,0 +1,2 @@\n+a\n+b\n"))
		if err != nil {
			t.Fatal(err)
		}
		h := hs.List[0]
		if h.OldStart != 0 || h.OldCount != 0 || h.NewStart != 1 || h.NewCount != 2 {
			t.Fatalf("creation: %+v", h)
		}
		if h.OldFirst() != 1 || h.NewFirst() != 1 {
			t.Errorf("first lines %d %d", h.OldFirst(), h.NewFirst())
		}
		hs, err = ParseHunks(strings.NewReader("@@ -5,0 +6,2 @@\n+a\n+b\n@@ -5,2 +8,0 @@\n-c\n-d\n"))
		if err == nil {
			t.Fatalf("overlapping second hunk accepted: %+v", hs)
		}
		hs, err = ParseHunks(strings.NewReader("@@ -5,0 +6,2 @@\n+a\n+b\n@@ -8,2 +9,0 @@\n-c\n-d\n"))
		if err != nil {
			t.Fatal(err)
		}
		if h := hs.List[0]; h.OldStart != 5 || h.OldCount != 0 || h.OldFirst() != 6 {
			t.Errorf("insertion after line 5: %+v", h)
		}
		if h := hs.List[1]; h.OldStart != 8 || h.OldCount != 2 || h.NewStart != 9 || h.NewCount != 0 || h.NewFirst() != 10 {
			t.Errorf("deletion before new line 10: %+v", h)
		}
		hs, err = ParseHunks(strings.NewReader("@@ -1,2 +0,0 @@\n-a\n-b\n"))
		if err != nil {
			t.Fatal(err)
		}
		if h := hs.List[0]; h.NewStart != 0 || h.NewCount != 0 || h.OldCount != 2 {
			t.Errorf("deletion of a file: %+v", h)
		}
	})

	t.Run("CRLF and newline markers", func(t *testing.T) {
		in := "@@ -1,3 +1,3 @@\n a\r\n-b\r\n+c\r\n d\r\n\\ No newline at end of file\n"
		hs, err := ParseHunks(strings.NewReader(in))
		if err != nil {
			t.Fatal(err)
		}
		want := []string{" a\r", "-b\r", "+c\r", " d\r!"}
		if got := rowsOf(hs.List[0]); !reflect.DeepEqual(got, want) {
			t.Errorf("CRLF kept, context marker covers both sides: %q, want %q", got, want)
		}
		// Newline-only change: the old side has a final newline and the new side lacks it.
		in = "@@ -1 +1 @@\n-a\n+a\n\\ No newline at end of file\n"
		hs, err = ParseHunks(strings.NewReader(in))
		if err != nil {
			t.Fatal(err)
		}
		if got, want := rowsOf(hs.List[0]), []string{"-a", "+a!"}; !reflect.DeepEqual(got, want) {
			t.Errorf("%q, want %q", got, want)
		}
		// A marker after each side.
		in = "@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+a\n"
		hs, err = ParseHunks(strings.NewReader(in))
		if err != nil {
			t.Fatal(err)
		}
		if got, want := rowsOf(hs.List[0]), []string{"-a!", "+a"}; !reflect.DeepEqual(got, want) {
			t.Errorf("%q, want %q", got, want)
		}
		in = "@@ -1 +1 @@\n-a\r\n\\ No newline at end of file\n+a\r\n\\ No newline at end of file\n"
		hs, err = ParseHunks(strings.NewReader(in))
		if err != nil {
			t.Fatal(err)
		}
		if got, want := rowsOf(hs.List[0]), []string{"-a\r!", "+a\r!"}; !reflect.DeepEqual(got, want) {
			t.Errorf("%q, want %q", got, want)
		}
		// An empty line is a row with no text.
		hs, err = ParseHunks(strings.NewReader("@@ -1,2 +1,2 @@\n \n-\n+x\n"))
		if err != nil {
			t.Fatal(err)
		}
		if got, want := rowsOf(hs.List[0]), []string{" ", "-", "+x"}; !reflect.DeepEqual(got, want) {
			t.Errorf("%q, want %q", got, want)
		}
	})

	t.Run("empty body", func(t *testing.T) {
		hs, err := ParseHunks(strings.NewReader(""))
		if err != nil || len(hs.List) != 0 || hs.Unsupported != "" {
			t.Fatalf("%+v %v", hs, err)
		}
	})

	t.Run("limits are inclusive", func(t *testing.T) {
		fits := func(in string) *Hunks {
			t.Helper()
			hs, err := ParseHunks(strings.NewReader(in))
			if err != nil {
				t.Fatal(err)
			}
			return hs
		}
		rows := func(n int) string {
			return fmt.Sprintf("@@ -0,0 +1,%d @@\n", n) + strings.Repeat("+x\n", n)
		}
		// A side counts one line plus each LF, so a last row with its LF adds one.
		if hs := fits(rows(MaxSideLines - 1)); hs.Unsupported != "" {
			t.Errorf("%d rows: %q", MaxSideLines-1, hs.Unsupported)
		}
		if hs := fits(rows(MaxSideLines)); hs.Unsupported == "" || len(hs.List) != 0 {
			t.Errorf("%d rows with a final LF: %+v", MaxSideLines, hs)
		}
		noLF := fmt.Sprintf("@@ -0,0 +1,%d @@\n", MaxSideLines) + strings.Repeat("+x\n", MaxSideLines) + "\\ No newline at end of file\n"
		if hs := fits(noLF); hs.Unsupported != "" {
			t.Errorf("%d rows, last without LF: %q", MaxSideLines, hs.Unsupported)
		}
		if hs := fits(rows(MaxSideLines + 1)); hs.Unsupported == "" || len(hs.List) != 0 {
			t.Errorf("one row over: %+v", hs)
		}
		line := func(n int) string {
			return "@@ -0,0 +1 @@\n+" + strings.Repeat("y", n) + "\n"
		}
		if hs := fits(line(MaxSideBytes - 1)); hs.Unsupported != "" {
			t.Errorf("line plus LF at the limit: %q", hs.Unsupported)
		}
		if hs := fits(line(MaxSideBytes)); hs.Unsupported == "" {
			t.Errorf("one byte over")
		}
		noEOL := "@@ -0,0 +1 @@\n+" + strings.Repeat("y", MaxSideBytes) + "\n\\ No newline at end of file\n"
		if hs := fits(noEOL); hs.Unsupported != "" {
			t.Errorf("a last line without LF counts no LF: %q", hs.Unsupported)
		}
		// A removal counts on the old side only.
		over := "@@ -1,2 +1,2 @@\n-" + strings.Repeat("a", MaxSideBytes-3) + "\n b\n+c\n"
		if hs := fits(over); hs.Unsupported != "" {
			t.Errorf("old side exactly full: %q", hs.Unsupported)
		}
		over = "@@ -1,2 +1,2 @@\n-" + strings.Repeat("a", MaxSideBytes-2) + "\n b\n+c\n"
		if hs := fits(over); hs.Unsupported == "" {
			t.Errorf("old side one byte over")
		}
	})

	t.Run("oversized input is drained without retaining it", func(t *testing.T) {
		huge := "@@ -0,0 +1 @@\n+" + strings.Repeat("y", 5*MaxSideBytes) + "\n" + "garbage that is never parsed\n"
		cr := &countingReader{r: strings.NewReader(huge)}
		hs, err := ParseHunks(cr)
		if err != nil {
			t.Fatal(err)
		}
		if hs.Unsupported == "" || len(hs.List) != 0 {
			t.Fatalf("%+v", hs)
		}
		if cr.n != len(huge) {
			t.Errorf("read %d of %d bytes", cr.n, len(huge))
		}
		// A declared count over the limit is unsupported without reading the rows.
		hs, err = ParseHunks(strings.NewReader("@@ -1,2147483647 +1,2147483647 @@\n x\n"))
		if err != nil || hs.Unsupported == "" {
			t.Fatalf("%+v %v", hs, err)
		}
		// A read error while draining still surfaces.
		boom := errors.New("boom")
		_, err = ParseHunks(&failingReader{data: "@@ -0,0 +1 @@\n+" + strings.Repeat("y", 2*MaxSideBytes), err: boom})
		if !errors.Is(err, boom) {
			t.Errorf("got %v", err)
		}
	})

	t.Run("malformed input", func(t *testing.T) {
		boom := errors.New("boom")
		cases := []struct {
			name, in string
			want     error
		}{
			{"text before a header", "x\n@@ -1 +1 @@\n-a\n+b\n", ErrMismatch},
			{"bad header", "@@ -1 @@\n-a\n", ErrMismatch},
			{"combined header", "@@@ -1 -1 +1 @@@\n-a\n", ErrMismatch},
			{"no closing marks", "@@ -1 +1\n-a\n+b\n", ErrMismatch},
			{"junk in a number", "@@ -1x +1 @@\n-a\n+b\n", ErrMismatch},
			{"signed number", "@@ -+1 +1 @@\n-a\n+b\n", ErrMismatch},
			{"empty length", "@@ -1, +1 @@\n-a\n+b\n", ErrMismatch},
			{"overflowing start", "@@ -99999999999999999999 +1 @@\n-a\n+b\n", ErrMismatch},
			{"overflowing count", "@@ -1,99999999999999999999 +1 @@\n-a\n+b\n", ErrMismatch},
			{"start and count past the limit", "@@ -2147483647,2 +1 @@\n-a\n+b\n", ErrMismatch},
			{"zero start with lines", "@@ -0,1 +1 @@\n-a\n+b\n", ErrMismatch},
			{"too few rows", "@@ -1,2 +1,2 @@\n-a\n+b\n", ErrTruncated},
			{"ends inside a hunk", "@@ -1,2 +1,1 @@\n-a\n", ErrTruncated},
			{"header inside a hunk", "@@ -1,2 +1,1 @@\n-a\n@@ -9 +8 @@\n-b\n+c\n", ErrTruncated},
			{"too many old rows", "@@ -1 +1,2 @@\n-a\n-b\n+c\n+d\n", ErrMismatch},
			{"too many new rows", "@@ -1 +1 @@\n-a\n+b\n+c\n", ErrMismatch},
			{"row after the hunk", "@@ -1 +1 @@\n-a\n+b\n c\n", ErrMismatch},
			{"unknown sign", "@@ -1 +1 @@\n-a\n*b\n", ErrMismatch},
			{"line without a sign", "@@ -1 +1 @@\n-a\n\n+b\n", ErrMismatch},
			{"marker first", "@@ -1 +1 @@\n\\ No newline at end of file\n-a\n+b\n", ErrMismatch},
			{"marker twice", "@@ -1 +1 @@\n-a\n\\ No newline at end of file\n\\ No newline at end of file\n+b\n", ErrMismatch},
			{"marker text", "@@ -1 +1 @@\n-a\n\\ No newline\n+b\n", ErrMismatch},
			{"row after the old marker", "@@ -1,2 +1 @@\n-a\n\\ No newline at end of file\n-b\n+c\n", ErrMismatch},
			{"row after the new marker", "@@ -1 +1,2 @@\n-a\n+b\n\\ No newline at end of file\n+c\n", ErrMismatch},
			{"context before the context marker", "@@ -1,2 +1,2 @@\n a\n\\ No newline at end of file\n-b\n+c\n", ErrMismatch},
			{"hunk without a change", "@@ -1 +1 @@\n a\n", ErrMismatch},
			{"missing final newline", "@@ -1 +1 @@\n-a\n+b", ErrTruncated},
			{"hunks overlap in the old file", "@@ -1,3 +1,3 @@\n-a\n b\n c\n+d\n@@ -3 +3 @@\n-e\n+f\n", ErrMismatch},
			{"hunks out of order", "@@ -5 +5 @@\n-a\n+b\n@@ -2 +2 @@\n-c\n+d\n", ErrMismatch},
			{"gaps disagree", "@@ -1 +1 @@\n-a\n+b\n@@ -5 +6 @@\n-c\n+d\n", ErrMismatch},
			{"first gap disagrees", "@@ -2 +3 @@\n-a\n+b\n", ErrMismatch},
			{"read error", "", boom},
		}
		for _, c := range cases {
			var r io.Reader = strings.NewReader(c.in)
			if c.want == boom {
				r = &failingReader{data: "@@ -1 +1 @@\n-a\n", err: boom}
			}
			hs, err := ParseHunks(r)
			if !errors.Is(err, c.want) {
				t.Errorf("%s: got %v (%+v), want %v", c.name, err, hs, c.want)
			}
		}
	})
}
