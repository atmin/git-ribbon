package gitdiff

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

type fixtureCase struct {
	Name   string `json:"name"`
	Status string `json:"status"` // "" for a modified file, A added, D deleted
	Old    string `json:"old"`
	New    string `json:"new"`
	Record any    `json:"record"`
}

// loadFixture reads the one fixture that the viewer's roundtrip test also reads.
func loadFixture(t *testing.T) []fixtureCase {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "viewer", "test", "roundtrip.json"))
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Cases []fixtureCase `json:"cases"`
	}
	if err := json.Unmarshal(data, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Cases) == 0 {
		t.Fatal("empty fixture")
	}
	return f.Cases
}

type prepared struct {
	Path   string
	Status byte
	Prepared
}

// prepareAll runs Read and Prepare over every file of the scope.
func prepareAll(t *testing.T, s Scope) []prepared {
	t.Helper()
	var out []prepared
	err := Read(context.Background(), s, func(f *File) error {
		p, err := Prepare(context.Background(), s, f)
		if err != nil {
			return err
		}
		out = append(out, prepared{string(f.NewPath), f.Status, p})
		return nil
	})
	if err != nil {
		t.Fatalf("Read and Prepare: %v", err)
	}
	return out
}

// asAny converts a record the way the page receives it: through JSON.
func asAny(t *testing.T, v any) any {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

// rebuild applies a record, as the viewer does, and returns both sides. It is written
// from the contract in viewer/doc.go and shares no code with Prepare.
func rebuild(t *testing.T, rec any) (oldText, newText string) {
	t.Helper()
	m := rec.(map[string]any)
	original := m["original"].(string)
	lines := strings.SplitAfter(original, "\n")
	if lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	var nb strings.Builder
	at := 0
	for _, e := range m["edits"].([]any) {
		edit := e.([]any)
		keep, remove := int(edit[0].(float64)), int(edit[1].(float64))
		nb.WriteString(strings.Join(lines[at:at+keep], ""))
		nb.WriteString(edit[2].(string))
		at += keep + remove
	}
	nb.WriteString(strings.Join(lines[at:], ""))
	return original, nb.String()
}

// recorder is a Git stand-in that logs its arguments and runs the real Git.
func recorder(t *testing.T) (git, log string) {
	t.Helper()
	dir := t.TempDir()
	git, log = filepath.Join(dir, "git"), filepath.Join(dir, "calls")
	script := "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$RIBBON_LOG\"\nexec git \"$@\"\n"
	if err := os.WriteFile(git, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return git, log
}

func numbered(n int, prefix string) string {
	var b strings.Builder
	for i := 1; i <= n; i++ {
		fmt.Fprintf(&b, "%s%d\n", prefix, i)
	}
	return b.String()
}

func TestPrepare(t *testing.T) {
	t.Run("shared fixture", func(t *testing.T) {
		for _, c := range loadFixture(t) {
			t.Run(c.Name, func(t *testing.T) {
				r := newRepo(t)
				r.commit("base", map[string]string{"keep.txt": "k\n"})
				switch c.Status {
				case "A":
					r.write("f.txt", c.New)
					r.git("add", "f.txt")
				case "D":
					r.commit("file", map[string]string{"f.txt": c.Old})
					r.git("rm", "--quiet", "f.txt")
				default:
					r.commit("file", map[string]string{"f.txt": c.Old})
					r.write("f.txt", c.New)
				}
				got := prepareAll(t, r.scope("HEAD"))
				if len(got) != 1 || got[0].Record == nil {
					t.Fatalf("got %+v", got)
				}
				rec := asAny(t, got[0].Record)
				if !reflect.DeepEqual(rec, c.Record) {
					t.Fatalf("record\n got %v\nwant %v", rec, c.Record)
				}
				o, n := rebuild(t, rec)
				if o != c.Old || n != c.New {
					t.Fatalf("rebuilt %q and %q, want %q and %q", o, n, c.Old, c.New)
				}
			})
		}
	})

	t.Run("working and staged sides match Git", func(t *testing.T) {
		r := newRepo(t)
		base := numbered(12, "l")
		r.commit("base", map[string]string{"f.txt": base})
		staged := strings.Replace(base, "l2\n", "two\n", 1)
		r.write("f.txt", staged)
		r.git("add", "f.txt")
		final := strings.Replace(staged, "l9\n", "nine\n", 1)
		r.write("f.txt", final)

		got := prepareAll(t, r.scope())
		if len(got) != 1 || got[0].Record == nil {
			t.Fatalf("got %+v", got)
		}
		o, n := rebuild(t, asAny(t, got[0].Record))
		if o != staged || n != final {
			t.Fatalf("working tree rebuilt %q, %q", o, n)
		}
		got = prepareAll(t, r.scope("HEAD"))
		o, n = rebuild(t, asAny(t, got[0].Record))
		if o != base || n != final {
			t.Fatalf("combined changes rebuilt %q, %q", o, n)
		}
		got = prepareAll(t, r.scope("--staged"))
		o, n = rebuild(t, asAny(t, got[0].Record))
		if o != base || n != staged {
			t.Fatalf("index rebuilt %q, %q", o, n)
		}
	})

	t.Run("an edit staged and undone is reversed in the working comparison", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{"f.txt": "a\nb\n"})
		r.write("f.txt", "a\nX\n")
		r.git("add", "f.txt")
		r.write("f.txt", "a\nb\n")
		got := prepareAll(t, r.scope())
		if len(got) != 1 || got[0].Record == nil {
			t.Fatalf("got %+v", got)
		}
		o, n := rebuild(t, asAny(t, got[0].Record))
		if o != "a\nX\n" || n != "a\nb\n" {
			t.Fatalf("reversed changes rebuilt %q, %q", o, n)
		}
		if got := prepareAll(t, r.scope("HEAD")); len(got) != 0 {
			t.Fatalf("combined comparison got %+v", got)
		}
	})

	t.Run("whitespace filters use numbered excerpts with actual side bytes", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{
			"mix":    "keep  spaces\nold\r\nnear  context\r\nlast",
			"insert": "before\nafter\n", "delete": "before\ngone\nafter\n",
		})
		r.write("mix", "keep spaces\nnew\r\nnear context\r\nlast!")
		r.write("insert", "before\ninserted\nafter\n")
		r.write("delete", "before\nafter\n")
		expected := map[string][]Excerpt{
			"mix": {
				{OldStart: 2, OldCount: 1, NewStart: 2, NewCount: 1, Original: "old\r\n", Edits: []Edit{{Remove: 1, Insert: "new\r\n"}}},
				{OldStart: 4, OldCount: 1, NewStart: 4, NewCount: 1, Original: "last", Edits: []Edit{{Remove: 1, Insert: "last!"}}},
			},
			"insert": {{OldStart: 2, NewStart: 2, NewCount: 1, Edits: []Edit{{Insert: "inserted\n"}}}},
			"delete": {{OldStart: 2, OldCount: 1, NewStart: 2, Original: "gone\n", Edits: []Edit{{Remove: 1}}}},
		}
		got := prepareAll(t, r.scope("-w"))
		if len(got) != len(expected) {
			t.Fatalf("got %+v", got)
		}
		for _, p := range got {
			if p.Record != nil || p.Excerpt == nil || p.Info.Kind != "excerpt" ||
				!strings.Contains(strings.ToLower(p.Info.Reason), "whitespace") ||
				!reflect.DeepEqual(p.Excerpt.Excerpts, expected[p.Path]) {
				t.Errorf("%s: got %+v and excerpt %+v, want %+v", p.Path, p.Info, p.Excerpt, expected[p.Path])
			}
		}
	})

	t.Run("whitespace excerpts reject removed text that differs from the original", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{"small": "old\n", "long": "old\n" + strings.Repeat("x\n", MaxSideLines)})
		for _, path := range []string{"small", "long"} {
			hunks, err := ParseHunks(strings.NewReader("@@ -1 +1 @@\n-wrong\n+new\n"))
			if err != nil {
				t.Fatal(err)
			}
			f := &File{
				Status: 'M', OldMode: "100644", NewMode: "100644",
				OldID: r.git("rev-parse", "HEAD:"+path), OldPath: []byte(path), NewPath: []byte(path),
				filtered: &filteredStat{counts: Counts{Additions: 1, Removals: 1}},
			}
			if _, err := Classify(context.Background(), r.runner(), f, *hunks); !errors.Is(err, ErrMismatch) {
				t.Errorf("%s: got %v, want %v", path, err, ErrMismatch)
			}
		}
	})

	t.Run("each whitespace switch leaves its ignored-only change out", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{
			"any": "a b\n", "amount": "a b\n", "line-end": "a\n", "crlf": "a\r\n",
		})
		r.write("any", "ab\n")
		r.write("amount", "a  b\n")
		r.write("line-end", "a \n")
		r.write("crlf", "a\n")
		for _, c := range []struct{ flag, path string }{
			{"-w", "any"}, {"--ignore-all-space", "any"},
			{"-b", "amount"}, {"--ignore-space-change", "amount"},
			{"--ignore-space-at-eol", "line-end"}, {"--ignore-cr-at-eol", "crlf"},
		} {
			if got := prepareAll(t, r.scope(c.flag, "--", c.path)); len(got) != 0 {
				t.Errorf("%s %s: got %+v", c.flag, c.path, got)
			}
		}
	})

	t.Run("commit and range", func(t *testing.T) {
		r := newRepo(t)
		base := numbered(30, "n")
		r.commit("base", map[string]string{"f.txt": base})
		r.git("switch", "--quiet", "-c", "topic")
		one := strings.Replace(base, "n5\n", "five\n", 1)
		r.commit("one", map[string]string{"f.txt": one})
		two := strings.Replace(one, "n25\n", "", 1)
		r.commit("two", map[string]string{"f.txt": two})

		got := prepareAll(t, r.scope("HEAD^!"))
		o, n := rebuild(t, asAny(t, got[0].Record))
		if o != one || n != two {
			t.Fatalf("commit rebuilt %q, %q", o, n)
		}
		got = prepareAll(t, r.scope("main...topic"))
		o, n = rebuild(t, asAny(t, got[0].Record))
		if o != base || n != two {
			t.Fatalf("range rebuilt %q, %q", o, n)
		}
	})

	t.Run("rename with edits reads the old blob", func(t *testing.T) {
		r := newRepo(t)
		body := numbered(20, "line")
		r.commit("base", map[string]string{"old.txt": body})
		r.git("mv", "old.txt", "new.txt")
		next := strings.Replace(body, "line3\n", "three\n", 1)
		r.commit("move", map[string]string{"new.txt": next})
		got := prepareAll(t, r.scope("HEAD^!"))
		if len(got) != 1 || got[0].Status != 'R' || got[0].Record == nil {
			t.Fatalf("got %+v", got)
		}
		rec := got[0].Record
		if rec.OldName != "old.txt" || rec.NewName != "new.txt" {
			t.Fatalf("names %q, %q", rec.OldName, rec.NewName)
		}
		o, n := rebuild(t, asAny(t, rec))
		if o != body || n != next {
			t.Fatalf("rebuilt %q, %q", o, n)
		}
	})

	t.Run("the new side comes from the patch alone", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{"f.txt": "unique-context-line\nb\nc\n"})
		r.write("f.txt", "unique-context-line\nB\nc\n")
		id := r.git("rev-parse", "HEAD:f.txt")
		git, log := recorder(t)
		s := r.scope()
		s.Runner.Git = git
		s.Runner.Env = []string{"RIBBON_LOG=" + log}
		got := prepareAll(t, s)
		if len(got) != 1 || got[0].Record == nil {
			t.Fatalf("got %+v", got)
		}
		data, _ := json.Marshal(got[0].Record)
		if n := strings.Count(string(data), "unique-context-line"); n != 1 {
			t.Fatalf("the unchanged line is stored %d times in %s", n, data)
		}
		calls, err := os.ReadFile(log)
		if err != nil {
			t.Fatal(err)
		}
		var blobs []string
		for _, call := range strings.Split(strings.TrimSpace(string(calls)), "\n") {
			if strings.Contains(call, "cat-file") {
				blobs = append(blobs, call)
			}
			if strings.Contains(call, "f.txt") && !strings.Contains(call, "diff") {
				t.Fatalf("a call named the path: %s", call)
			}
		}
		want := []string{"--no-lazy-fetch cat-file -s " + id, "--no-lazy-fetch cat-file blob " + id}
		if !reflect.DeepEqual(blobs, want) {
			t.Fatalf("object reads %q, want %q", blobs, want)
		}
	})

	t.Run("files without visible changes get summaries", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{
			"bin.dat": "a\x00b\n", "latin.txt": "caf\xe9\n", "plain.txt": "x\n", "was.txt": "y\n",
			"exec.sh": "z\n", "move.txt": "same\nsame\n", "big.txt": strings.Repeat("a", MaxSideBytes+1),
		})
		r.write("bin.dat", "a\x00c\n")
		r.write("latin.txt", "caf\xe9\nmore\n")
		r.write("plain.txt", "x\nadded\n")
		if err := os.Remove(filepath.Join(r.Dir, "was.txt")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("plain.txt", filepath.Join(r.Dir, "was.txt")); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(filepath.Join(r.Dir, "exec.sh"), 0o755); err != nil {
			t.Fatal(err)
		}
		r.write("big.txt", strings.Repeat("a", MaxSideBytes+1)+"\nmore\n")
		r.git("mv", "move.txt", "moved.txt")

		git, log := recorder(t)
		s := r.scope("HEAD")
		s.Runner.Git = git
		s.Runner.Env = []string{"RIBBON_LOG=" + log}
		bigID := r.git("rev-parse", "HEAD:big.txt")
		got := map[string]prepared{}
		for _, p := range prepareAll(t, s) {
			got[p.Path] = p
		}
		for _, name := range []string{"bin.dat", "latin.txt", "was.txt", "exec.sh", "moved.txt", "big.txt"} {
			p, ok := got[name]
			if !ok {
				t.Fatalf("no result for %s: %v", name, got)
			}
			if p.Record != nil || p.Excerpt != nil || p.Info.Reason == "" {
				t.Errorf("%s: %+v, want a summary", name, p.Prepared)
			}
		}
		if got["plain.txt"].Record == nil {
			t.Errorf("plain.txt should be supported: %+v", got["plain.txt"])
		}
		calls, _ := os.ReadFile(log)
		if strings.Contains(string(calls), "cat-file blob "+bigID) {
			t.Errorf("an oversized original was fetched:\n%s", calls)
		}
	})

	t.Run("a type change has one summary", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{"f.txt": "a\n", "t": "target\n"})
		if err := os.Remove(filepath.Join(r.Dir, "f.txt")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("t", filepath.Join(r.Dir, "f.txt")); err != nil {
			t.Fatal(err)
		}
		got := prepareAll(t, r.scope())
		if len(got) != 1 || got[0].Status != 'T' || got[0].Info.Kind != "summary" || got[0].Info.Reason != ReasonTypeChange {
			t.Fatalf("got %+v", got)
		}
	})

	t.Run("the new side is checked against the limits too", func(t *testing.T) {
		r := newRepo(t)
		many := strings.Repeat("\n", MaxSideLines-1)
		r.commit("lines", map[string]string{"h.txt": many})
		// The original fits at the limit. One inserted line makes the new side too long.
		r.write("h.txt", many+"x\n")
		got := prepareAll(t, r.scope())
		if len(got) != 1 || got[0].Excerpt == nil || got[0].Info.Reason != "new side has 10,001 lines (limit 10,000)" {
			t.Fatalf("got %+v", got)
		}
		// Replacing one line keeps both sides at the limit.
		r.write("h.txt", "x\n"+many[1:])
		got = prepareAll(t, r.scope())
		if len(got) != 1 || got[0].Record == nil {
			t.Fatalf("got %+v", got)
		}
	})

	t.Run("line limits count one plus each LF on both sides", func(t *testing.T) {
		// text has n lines in the viewer's count: n-1 LF, with or without a last LF.
		text := func(n int, finalLF bool) string {
			s := strings.Repeat("x\n", n-1)
			if !finalLF {
				s += "x"
			}
			return s
		}
		check := func(t *testing.T, r *testRepo, want bool) {
			t.Helper()
			got := prepareAll(t, r.scope())
			if len(got) != 1 {
				t.Fatalf("got %+v", got)
			}
			if want && got[0].Record == nil {
				t.Fatalf("want a record, got %q", got[0].Info.Reason)
			}
			if !want && (got[0].Record != nil || got[0].Info.Reason == "") {
				t.Fatalf("want reduced context or a summary, got %+v", got[0])
			}
		}
		for _, n := range []int{MaxSideLines, MaxSideLines + 1} {
			for _, finalLF := range []bool{true, false} {
				name := fmt.Sprintf("%d lines final LF %v", n, finalLF)
				t.Run("new side "+name, func(t *testing.T) {
					r := newRepo(t)
					r.commit("one", map[string]string{"h.txt": "o\n"})
					r.write("h.txt", text(n, finalLF))
					check(t, r, n == MaxSideLines)
				})
				t.Run("old side "+name, func(t *testing.T) {
					r := newRepo(t)
					r.commit("big", map[string]string{"h.txt": text(n, finalLF)})
					r.write("h.txt", "o\n")
					check(t, r, n == MaxSideLines)
				})
			}
		}
		t.Run("addition without a final LF at the limit", func(t *testing.T) {
			r := newRepo(t)
			r.commit("other", map[string]string{"o.txt": "o\n"})
			r.write("h.txt", text(MaxSideLines, false))
			r.git("add", "-N", "h.txt")
			got := prepareAll(t, r.scope())
			for _, p := range got {
				if p.Path == "h.txt" && p.Record == nil {
					t.Fatalf("got %+v", p)
				}
			}
		})
		t.Run("unterminated original replaced by an oversized text with a final LF", func(t *testing.T) {
			r := newRepo(t)
			r.commit("big", map[string]string{"h.txt": text(MaxSideLines, false)})
			r.write("h.txt", strings.Repeat("x\n", MaxSideLines-1)+"y\n")
			check(t, r, false)
		})
	})
}

func TestPrepareMismatch(t *testing.T) {
	hunks := func(t *testing.T, patch string) []Hunk {
		t.Helper()
		h, err := ParseHunks(strings.NewReader(patch))
		if err != nil || h.Unsupported != "" {
			t.Fatalf("ParseHunks: %v %q", err, h.Unsupported)
		}
		return h.List
	}
	for _, c := range []struct{ name, original, patch string }{
		{"context differs", "a\nb\nc\n", "@@ -1,3 +1,3 @@\n a\n-X\n+B\n c\n"},
		{"removed line differs", "a\nb\nc\n", "@@ -2 +2 @@\n-x\n+y\n"},
		{"past the end", "a\n", "@@ -2,2 +2,2 @@\n b\n-c\n+d\n"},
		{"newline missing in the original", "a\nb", "@@ -2 +2 @@\n-b\n+c\n\\ No newline at end of file\n"},
		{"unexpected marker for a line with a newline", "a\nb\n", "@@ -2 +2 @@\n-b\n\\ No newline at end of file\n+c\n"},
		{"crlf differs", "a\r\nb\r\n", "@@ -1 +1 @@\n-a\n+z\n"},
	} {
		t.Run(c.name, func(t *testing.T) {
			_, err := buildEdits(c.original, hunks(t, c.patch), 1)
			if !errors.Is(err, ErrMismatch) {
				t.Fatalf("got %v, want ErrMismatch", err)
			}
		})
	}
}
