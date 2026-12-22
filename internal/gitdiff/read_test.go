package gitdiff

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

type gotSection struct {
	header []string
	binary bool
	body   string
}

type gotFile struct {
	File
	sections []gotSection
}

// readAll reads every file and every section body.
func readAll(t *testing.T, s Scope) []gotFile {
	t.Helper()
	var files []gotFile
	err := Read(context.Background(), s, func(f *File) error {
		g := gotFile{File: *f}
		for {
			sec, err := f.Next()
			if err == io.EOF {
				break
			}
			if err != nil {
				return err
			}
			body, err := io.ReadAll(sec.Body)
			if err != nil {
				return err
			}
			g.sections = append(g.sections, gotSection{sec.Header, sec.Binary, string(body)})
		}
		files = append(files, g)
		return nil
	})
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	return files
}

func (r *testRepo) scope(args ...string) Scope {
	r.t.Helper()
	s, err := Resolve(context.Background(), r.runner(), args)
	if err != nil {
		r.t.Fatalf("Resolve: %v", err)
	}
	return s
}

// cacheinfo stages a blob at any path, including names the file system would
// refuse.
func (r *testRepo) cacheinfo(mode, path, content string) {
	r.t.Helper()
	out, errOut, err := r.gitRaw(r.Dir, []byte(content), "hash-object", "-w", "--stdin")
	if err != nil {
		r.t.Fatalf("hash-object: %v\n%s", err, errOut)
	}
	r.git("update-index", "--add", "--cacheinfo", mode, strings.TrimSpace(string(out)), path)
}

func nameStatus(files []gotFile) string {
	var got strings.Builder
	for _, f := range files {
		got.WriteByte(f.Status)
		if f.Status == 'R' || f.Status == 'C' {
			fmt.Fprintf(&got, "%03d", f.Score)
			got.WriteByte(0)
			got.Write(f.OldPath)
		}
		got.WriteByte(0)
		got.Write(f.NewPath)
		got.WriteByte(0)
	}
	return got.String()
}

func TestRead(t *testing.T) {
	zero := strings.Repeat("0", 40)

	t.Run("modify add delete in path order", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{"a.txt": "one\ntwo\n", "b.txt": "gone\n", "c.txt": "keep\n"})
		r.write("a.txt", "one\nTWO\n")
		r.write("b.txt", "")
		os.Remove(filepath.Join(r.Dir, "b.txt"))
		r.write("d.txt", "new\n")
		r.git("add", "-A")
		files := readAll(t, r.scope("--staged"))
		if len(files) != 3 {
			t.Fatalf("got %d files", len(files))
		}
		wantStatus := "MDA"
		wantPath := []string{"a.txt", "b.txt", "d.txt"}
		for i, f := range files {
			if f.Ordinal != i || f.Status != wantStatus[i] || string(f.NewPath) != wantPath[i] && f.Status != 'D' || len(f.sections) != 1 {
				t.Errorf("file %d: %+v", i, f.File)
			}
			if f.sections[0].header[0] != "diff --git a/"+wantPath[i]+" b/"+wantPath[i] {
				t.Errorf("header %q", f.sections[0].header)
			}
		}
		if got, want := files[0].sections[0].body, "@@ -1,2 +1,2 @@\n one\n-two\n+TWO\n"; got != want {
			t.Errorf("body %q want %q", got, want)
		}
		if files[1].NewMode != "000000" || files[2].OldMode != "000000" || files[2].OldID != zero {
			t.Errorf("modes %+v %+v", files[1].File, files[2].File)
		}
		if got, want := files[2].sections[0].body, "@@ -0,0 +1 @@\n+new\n"; got != want {
			t.Errorf("added body %q want %q", got, want)
		}
	})

	t.Run("unusual names", func(t *testing.T) {
		r := newRepo(t)
		base := r.commit("base", map[string]string{"keep": "k\n"})
		_ = base
		wantHeaders := map[string]string{
			"tab\there":                     `diff --git "a/tab\there" "b/tab\there"`,
			"line\ndiff --git a/x b/x\nend": `diff --git "a/line\ndiff --git a/x b/x\nend" "b/line\ndiff --git a/x b/x\nend"`,
			"quote\"back\\slash":            `diff --git "a/quote\"back\\slash" "b/quote\"back\\slash"`,
		}
		names := []string{
			"tab\there",
			"line\ndiff --git a/x b/x\nend",
			"x diff --git y",
			"quote\"back\\slash",
			"café ‮",
			"bad\xff\xfename",
			"sp ace",
		}
		for _, n := range names {
			r.cacheinfo("100644", n, "content of "+n+"\n")
		}
		files := readAll(t, r.scope("--staged"))
		if len(files) != len(names) {
			t.Fatalf("got %d files for %d names", len(files), len(names))
		}
		seen := map[string]bool{}
		display := map[string]bool{}
		for _, f := range files {
			seen[string(f.NewPath)] = true
			d := DisplayPath(f.NewPath)
			if display[d] {
				t.Errorf("display %q is ambiguous", d)
			}
			display[d] = true
			if len(f.sections) != 1 || !strings.Contains(f.sections[0].body, "content of") {
				t.Errorf("%q: sections %+v", f.NewPath, f.sections)
			}
			if want, ok := wantHeaders[string(f.NewPath)]; ok {
				if len(f.sections) == 1 {
					first := f.sections[0].header[0]
					if first != want {
						t.Errorf("header %q want %q", first, want)
					}
					if strings.Contains(first, "\n") || strings.ContainsAny(first, "\t\r") {
						t.Errorf("header holds a literal control character: %q", first)
					}
				}
				delete(wantHeaders, string(f.NewPath))
			}
		}
		for _, n := range names {
			if !seen[n] {
				t.Errorf("missing %q", n)
			}
		}
		if got := DisplayPath([]byte("tab\there")); got != `"tab\there"` {
			t.Errorf("display %s", got)
		}
		if got := DisplayPath([]byte("plain/café.txt")); got != "plain/café.txt" {
			t.Errorf("display %s", got)
		}
		if got := DisplayPath([]byte("bad\xff")); got != `"bad\377"` {
			t.Errorf("display %s", got)
		}
	})

	t.Run("body lines that look like headers stay in the body", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{"a": "x\n"})
		r.write("a", "x\ndiff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n")
		r.write("z", "last\n")
		r.git("add", "-A")
		files := readAll(t, r.scope("--staged"))
		if len(files) != 2 || len(files[0].sections) != 1 || len(files[1].sections) != 1 {
			t.Fatalf("%+v", files)
		}
		want := "@@ -1 +1,5 @@\n x\n+diff --git a/a b/a\n+--- a/a\n++++ b/a\n+@@ -1 +1 @@\n"
		if files[0].sections[0].body != want {
			t.Errorf("body %q", files[0].sections[0].body)
		}
	})

	t.Run("renames, modes, binary and type change", func(t *testing.T) {
		r := newRepo(t)
		long := "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n"
		r.commit("base", map[string]string{
			"mv.txt": long, "edit.txt": long + "tail\n", "mode.sh": "echo\n",
			"bin": "plain\n", "tc": "was a file\n", "zz": "z\n",
		})
		r.git("mv", "mv.txt", "renamed.txt")
		r.write("bin", "a\x00b\n")
		r.write("zz", "z2\n")
		r.git("add", "-A")
		r.git("mv", "edit.txt", "renamed-edit.txt")
		r.write("renamed-edit.txt", long+"tail changed\n")
		r.git("add", "renamed-edit.txt")
		r.git("update-index", "--chmod=+x", "mode.sh")
		r.git("rm", "-q", "--cached", "tc")
		r.cacheinfo("120000", "tc", "target")
		files := readAll(t, r.scope("--staged"))
		by := map[string]gotFile{}
		for i, f := range files {
			if f.Ordinal != i {
				t.Errorf("ordinal %d at %d", f.Ordinal, i)
			}
			by[string(f.NewPath)] = f
		}
		if len(files) != 6 {
			for _, f := range files {
				t.Logf("%c %q %q", f.Status, f.OldPath, f.NewPath)
			}
			t.Fatalf("got %d files", len(files))
		}
		pure := by["renamed.txt"]
		if pure.Status != 'R' || pure.Score != 100 || string(pure.OldPath) != "mv.txt" || len(pure.sections) != 1 || pure.sections[0].body != "" {
			t.Errorf("pure rename %+v", pure)
		}
		ed := by["renamed-edit.txt"]
		if ed.Status != 'R' || ed.Score >= 100 || string(ed.OldPath) != "edit.txt" || !strings.HasPrefix(ed.sections[0].body, "@@") {
			t.Errorf("rename edit %+v", ed)
		}
		mode := by["mode.sh"]
		if mode.OldMode != "100644" || mode.NewMode != "100755" || mode.sections[0].body != "" || mode.sections[0].binary {
			t.Errorf("mode only %+v", mode)
		}
		bin := by["bin"]
		if !bin.sections[0].binary || bin.sections[0].body != "" {
			t.Errorf("binary %+v", bin)
		}
		tc := by["tc"]
		if tc.Status != 'T' || len(tc.sections) != 2 {
			t.Fatalf("type change %+v", tc)
		}
		if !strings.Contains(strings.Join(tc.sections[0].header, "\n"), "deleted file mode 100644") ||
			!strings.Contains(strings.Join(tc.sections[1].header, "\n"), "new file mode 120000") {
			t.Errorf("type change sections %+v", tc.sections)
		}
		if got := by["zz"]; len(got.sections) != 1 || !strings.Contains(got.sections[0].body, "+z2") {
			t.Errorf("file after a type change %+v", got)
		}
	})

	t.Run("pathspecs select Git's paths from a subdirectory", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{
			"root.txt": "root\n", "sub/old.txt": "rename\n", "sub/deleted.txt": "delete\n",
			"sub/edited.txt": "old\n", "sub/weird\nname\t.txt": "old\n",
			"sub/keep.md": "old\n", "sub/HEAD..foo": "old\n",
		})
		// Commit this name through the index. Some file systems reject non-UTF-8 names.
		r.cacheinfo("100644", "sub/byte\xff.txt", "old\n")
		r.git("commit", "--quiet", "-m", "file with a non-UTF-8 name")
		sub := filepath.Join(r.Dir, "sub")
		r.git("mv", "sub/old.txt", "sub/moved.txt")
		remove(t, filepath.Join(r.Dir, "sub", "deleted.txt"))
		for _, path := range []string{"root.txt", "sub/edited.txt", "sub/weird\nname\t.txt", "sub/keep.md", "sub/HEAD..foo"} {
			r.write(path, "new\n")
		}
		for _, args := range [][]string{
			nil, {"--"}, {"."}, {".."}, {"HEAD", "."}, {"HEAD", "--"}, {"HEAD", "--", "*.txt", ":!edited.txt"},
			{"HEAD", "*.txt"}, {":(top)root.txt"}, {"HEAD..foo"}, {"weird\nname\t.txt"},
			{"--", "byte\xff.txt"}, {"--", "missing"}, {"--", filepath.Join(r.Dir, "root.txt")},
		} {
			scope, err := Resolve(context.Background(), Runner{Dir: sub}, args)
			if err != nil {
				t.Fatalf("%v: %v", args, err)
			}
			files := readAll(t, scope)
			gitArgs := append([]string{"diff", "--no-ext-diff", "--no-textconv", "--find-renames", "--name-status", "-z"}, args...)
			want := r.gitIn(sub, gitArgs...)
			if got := nameStatus(files); got != want {
				t.Errorf("%v: statuses and paths %q, want %q", args, got, want)
			}
		}
	})

	t.Run("filters and repository settings follow Git's ordered patches", func(t *testing.T) {
		r := newRepo(t)
		base := r.commit("base", map[string]string{
			"a.txt": "plain\n", "gone.txt": "target\n", "old.txt": "same text on every other line\nsame\nold\nsame text on every other line\nsame\n",
			"algo.txt": "a\na\nd\nb\nd\nb\nd\n", "z.txt": "literal a42\n",
		})
		r.git("mv", "old.txt", "moved.txt")
		remove(t, filepath.Join(r.Dir, "gone.txt"))
		tip := r.commit("change", map[string]string{
			"a.txt": "target\n", "new.txt": "target B12\n",
			"moved.txt": "same text on every other line\nsame\nedit\nsame text on every other line\nsame\n",
			"algo.txt":  "c\nd\nc\nd\na\nb\na\n", "z.txt": "literal a42\n-needle\n--output=pwned\n--no-index\n",
		})
		r.write("z.txt", "unstaged marker\n")
		r.write("order", "z.txt\nalgo.txt\n")
		r.git("config", "diff.renames", "false")
		r.git("config", "diff.orderFile", "order")
		r.git("config", "diff.algorithm", "histogram")

		for _, args := range [][]string{
			{base, tip},
			{"--diff-filter", "M", base, tip},
			{"--diff-filter=D", base, tip},
			{"--diff-filter=a", base, tip},
			{"--diff-filter=R", "-M", base, tip},
			{"--diff-filter=R", "--find-renames=100%", base, tip},
			{"--no-renames", "-M", base, tip},
			{"-M", "--no-renames", base, tip},
			{"-M70%", base, tip},
			{"-S", "target", base, tip},
			{"-Starget", "--pickaxe-all", base, tip, "--", "*.txt", ":!gone.txt"},
			{"-G", "B[[:digit:]]+", base, tip},
			{"-G-needle", base, tip},
			{"-G", "-needle", base, tip, "z.txt"},
			{"-S", "--output=pwned", base, tip, "--", "z.txt"},
			{"-S--no-index", base, tip},
			{"-SB[[:digit:]]+", "--pickaxe-regex", "--cached", base, "--", "new.txt"},
			{"-Gunstaged", "."},
			{"-Sabsent", base, tip},
		} {
			scope := r.scope(args...)
			files := readAll(t, scope)
			prefix := []string{"diff", "--no-ext-diff", "--no-textconv"}
			want := r.git(append(append(slices.Clone(prefix), "--name-status", "-z"), args...)...)
			if got := nameStatus(files); got != want {
				t.Errorf("%v: statuses and paths %q, want %q", args, got, want)
			}
			patch := r.git(append(append(slices.Clone(prefix), "-p"), args...)...)
			for _, f := range files {
				for _, sec := range f.sections {
					if !strings.Contains(patch+"\n", sec.body) {
						t.Errorf("%v: patch for %s had unexpected edits %q", args, f.NewPath, sec.body)
					}
				}
			}
		}

		params := []string{"diff", "--no-ext-diff", "--no-textconv", "-p"}
		histogram := r.git(append(slices.Clone(params), base, tip, "--", "algo.txt")...)
		myers := r.git(append(slices.Clone(params), "--diff-algorithm=myers", base, tip, "--", "algo.txt")...)
		if myers == histogram {
			t.Fatal("fixture no longer distinguishes the algorithms")
		}
		review := prepareAll(t, r.scope(base, tip, "--", "algo.txt"))
		if len(review) != 1 || review[0].Info.Counts == nil ||
			review[0].Info.Counts.Additions != 5 || review[0].Info.Counts.Removals != 5 {
			t.Errorf("histogram report counts = %+v, want +5 -5", review)
		}

		ctx := context.Background()
		history, err := OpenHistory(ctx, r.runner(), tip)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := history.Page(ctx, ""); err != nil {
			t.Fatal(err)
		}
		span, err := history.Scope(ctx, tip, tip)
		if err != nil {
			t.Fatal(err)
		}
		historyFiles := readAll(t, span)
		want := r.git("diff", "--no-ext-diff", "--no-textconv", "--find-renames", "-O/dev/null", "--diff-algorithm=myers", "--name-status", "-z", base, tip)
		if got := nameStatus(historyFiles); got != want {
			t.Errorf("history paths = %q, want %q", got, want)
		}
		for _, f := range historyFiles {
			if string(f.NewPath) == "algo.txt" && !strings.Contains(myers+"\n", f.sections[0].body) {
				t.Errorf("history algorithm differs from Myers: %q", f.sections[0].body)
			}
		}
	})

	t.Run("regex filters use Git's character locale", func(t *testing.T) {
		const utf8 = "C.UTF-8"
		locale := exec.Command("locale", "charmap")
		locale.Env = append(os.Environ(), "LC_ALL="+utf8)
		if out, err := locale.Output(); err != nil || strings.TrimSpace(string(out)) != "UTF-8" {
			t.Skipf("%s locale unavailable: %q, %v", utf8, out, err)
		}

		r := newRepo(t)
		base := r.commit("base", map[string]string{"f": "plain\n"})
		tip := r.commit("word", map[string]string{"f": "don’t\n"})
		for _, c := range []struct {
			name, all, ctype, collate, lang string
			matches                         bool
		}{
			{"LC_ALL selects UTF-8", utf8, "C", "C", "C", true},
			{"LC_ALL selects C", "C", utf8, utf8, utf8, false},
			{"LC_CTYPE selects UTF-8", "", utf8, "C", "C", true},
			{"LC_CTYPE selects C", "", "C", utf8, utf8, false},
			{"LANG selects UTF-8", "", "", "", utf8, true},
		} {
			t.Run(c.name, func(t *testing.T) {
				t.Setenv("LC_ALL", c.all)
				t.Setenv("LC_CTYPE", c.ctype)
				t.Setenv("LC_COLLATE", c.collate)
				t.Setenv("LANG", c.lang)
				for _, filters := range [][]string{{"-Gdon.t"}, {"-Sdon.t", "--pickaxe-regex"}} {
					args := append(slices.Clone(filters), base, tip)
					cmd := exec.Command("git", append([]string{"diff", "--name-status", "-z", "--no-ext-diff", "--no-textconv"}, args...)...)
					cmd.Dir = r.Dir
					cmd.Env = append(sanitizedEnv(os.Environ()), "LC_ALL="+c.all)
					want, err := cmd.Output()
					if err != nil || (len(want) > 0) != c.matches {
						t.Fatalf("Git %v = %q, %v, want match %v", filters, want, err, c.matches)
					}
					if got := nameStatus(readAll(t, r.scope(args...))); got != string(want) {
						t.Errorf("%v: statuses and paths %q, want %q", filters, got, want)
					}
				}
			})
		}
	})

	t.Run("relative diff selection keeps image paths rooted", func(t *testing.T) {
		r := newRepo(t)
		rootOld, rootNew := pngHeader(3, 2), pngHeader(4, 2)
		subOld, subNew := pngHeader(5, 2), pngHeader(6, 2)
		r.commit("base", map[string]string{"image.png": string(rootOld), "sub/image.png": string(subOld)})
		r.write("image.png", string(rootNew))
		r.write("sub/image.png", string(subNew))
		sub := filepath.Join(r.Dir, "sub")
		for _, relative := range []string{"false", "true"} {
			r.git("config", "diff.relative", relative)
			scope, err := Resolve(context.Background(), Runner{Dir: sub}, nil)
			if err != nil {
				t.Fatal(err)
			}
			want := map[string]pair{"sub/image.png": {present(string(subOld)), present(string(subNew))}}
			if relative == "false" {
				want["image.png"] = pair{present(string(rootOld)), present(string(rootNew))}
			}
			got := sourcesOf(t, scope, maxSourceBytes, nil)
			if !reflect.DeepEqual(got, want) {
				t.Errorf("diff.relative=%s: sources %+v, want %+v", relative, got, want)
			}
			paths := r.gitIn(sub, "diff", "--name-only", "-z")
			if relative == "false" && paths != "image.png\x00sub/image.png\x00" || relative == "true" && paths != "image.png\x00" {
				t.Errorf("diff.relative=%s: Git paths %q", relative, paths)
			}
		}
	})

	t.Run("working tree side has zero IDs", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{"a": "1\n", "b": "2\n"})
		r.write("a", "changed\n")
		os.Remove(filepath.Join(r.Dir, "b"))
		files := readAll(t, r.scope())
		if len(files) != 2 {
			t.Fatalf("got %d", len(files))
		}
		a := files[0]
		if a.Status != 'M' || a.NewID != zero || a.OldID == zero || !strings.Contains(a.sections[0].body, "+changed") {
			t.Errorf("a %+v", a.File)
		}
		if files[1].Status != 'D' || files[1].NewID != zero {
			t.Errorf("b %+v", files[1].File)
		}
	})

	t.Run("unmerged path is rejected", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{"f": "base\n"})
		r.git("checkout", "-q", "-b", "side")
		r.commit("side", map[string]string{"f": "side\n"})
		r.git("checkout", "-q", "main")
		r.commit("main", map[string]string{"f": "main\n"})
		if _, _, err := r.gitRaw(r.Dir, nil, "merge", "side"); err == nil {
			t.Fatal("merge should conflict")
		}
		for _, args := range [][]string{nil, {"--staged"}, {"--cached", "HEAD"}} {
			err := Read(context.Background(), r.scope(args...), func(*File) error {
				t.Errorf("%v: visited a file despite the conflict", args)
				return nil
			})
			if !errors.Is(err, ErrUnmerged) || !strings.Contains(err.Error(), "f") {
				t.Errorf("%v: got %v", args, err)
			}
		}
		// With an explicit left commit, Git returns a regular patch against
		// the working file even though the index has unmerged stages.
		files := readAll(t, r.scope("HEAD"))
		if len(files) != 1 || files[0].Status != 'M' || !strings.Contains(files[0].sections[0].body, "+<<<<<<<") {
			t.Fatalf("explicit HEAD comparison: %+v", files)
		}
	})

	t.Run("git failure", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{"f": "x\n"})
		s := r.scope()
		s.Left = strings.Repeat("1", 40)
		err := Read(context.Background(), s, func(*File) error { return nil })
		var ge *GitError
		if !errors.As(err, &ge) || ge.ExitCode == 0 {
			t.Fatalf("got %v", err)
		}
	})

	t.Run("unconsumed sections are drained and errors stop the read", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{"a": "1\n", "b": "1\n", "c": "1\n"})
		for _, n := range []string{"a", "b", "c"} {
			r.write(n, "2\n")
		}
		var seen []int
		err := Read(context.Background(), r.scope(), func(f *File) error {
			seen = append(seen, f.Ordinal)
			return nil
		})
		if err != nil || len(seen) != 3 {
			t.Fatalf("seen %v err %v", seen, err)
		}
		stop := errors.New("stop")
		err = Read(context.Background(), r.scope(), func(f *File) error { return stop })
		if !errors.Is(err, stop) {
			t.Fatalf("got %v", err)
		}
	})

	t.Run("reading leaves the index bytes alone", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{"f": "x\n", "g": "y\n"})
		path := filepath.Join(r.Dir, "f")
		old := time.Now().Add(-48 * time.Hour)
		if err := os.Chtimes(path, old, old); err != nil {
			t.Fatal(err)
		}
		index := filepath.Join(r.Dir, ".git", "index")
		before, err := os.ReadFile(index)
		if err != nil {
			t.Fatal(err)
		}
		readAll(t, r.scope())
		after, err := os.ReadFile(index)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(before, after) {
			t.Error("index changed")
		}
	})

	t.Run("gitlink and changed gitlink target", func(t *testing.T) {
		r := newRepo(t)
		first, second := strings.Repeat("1", 40), strings.Repeat("2", 40)
		r.commit("base", map[string]string{"keep": "k\n"})
		r.git("update-index", "--add", "--cacheinfo", "160000,"+first+",sub")
		r.git("commit", "--quiet", "-m", "add gitlink")
		r.git("update-index", "--cacheinfo", "160000,"+second+",sub")
		files := readAll(t, r.scope("--staged"))
		if len(files) != 1 {
			t.Fatalf("got %d files", len(files))
		}
		f := files[0]
		if string(f.NewPath) != "sub" || f.Status != 'M' || f.OldMode != "160000" || f.NewMode != "160000" ||
			f.OldID != first || f.NewID != second || len(f.sections) != 1 {
			t.Fatalf("gitlink %+v", f.File)
		}
		want := "@@ -1 +1 @@\n-Subproject commit " + first + "\n+Subproject commit " + second + "\n"
		if f.sections[0].body != want {
			t.Errorf("body %q want %q", f.sections[0].body, want)
		}
	})

	t.Run("user config that disables the index refresh adds no raw-only rows", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{"touched": "same\n", "edited": "1\n"})
		r.git("config", "diff.autoRefreshIndex", "false")
		old := time.Now().Add(-48 * time.Hour)
		if err := os.Chtimes(filepath.Join(r.Dir, "touched"), old, old); err != nil {
			t.Fatal(err)
		}
		r.write("edited", "2\n")
		files := readAll(t, r.scope())
		if len(files) != 1 || string(files[0].NewPath) != "edited" || len(files[0].sections) != 1 {
			t.Fatalf("got %+v", files)
		}
	})

	t.Run("stream", testReadStream)
	t.Run("bounded body", testReadBoundedBody)
}

// stream is a hand-written output of the diff command.
func raw(status, path string) string {
	oid := strings.Repeat("a", 40)
	return ":100644 100644 " + oid + " " + oid + " " + status + "\x00" + path + "\x00"
}

func testReadStream(t *testing.T) {
	run := func(in string) error {
		return readStream(strings.NewReader(in), "", func(f *File) error {
			for {
				sec, err := f.Next()
				if err == io.EOF {
					return nil
				}
				if err != nil {
					return err
				}
				if _, err := io.Copy(io.Discard, sec.Body); err != nil {
					return err
				}
			}
		})
	}
	hdr := "diff --git a/f b/f\nindex " + strings.Repeat("a", 40) + ".." + strings.Repeat("a", 40) + " 100644\n--- a/f\n+++ b/f\n"
	if err := run(raw("M", "f") + "\x00" + hdr + "@@ -1 +1 @@\n-a\n+b\n"); err != nil {
		t.Fatalf("valid stream: %v", err)
	}
	if err := run(""); err != nil {
		t.Fatalf("empty stream: %v", err)
	}
	oid := strings.Repeat("a", 40)
	combined := "::100644 100755 100644 " + oid + " " + oid + " " + strings.Repeat("0", 40) + " MM"
	if err := run(combined + "\x00f\x00"); !errors.Is(err, ErrUnmerged) {
		t.Errorf("combined unmerged: %v", err)
	}
	bad := map[string]string{
		"raw record cut":          raw("M", "f")[:30],
		"raw path cut":            raw("M", "f")[:len(raw("M", "f"))-1],
		"missing section":         raw("M", "f") + "\x00",
		"header cut":              raw("M", "f") + "\x00diff --git a/f b/f\nindex",
		"body cut":                raw("M", "f") + "\x00" + hdr + "@@ -1 +1 @@\n-a\n+b",
		"wrong path":              raw("M", "f") + "\x00diff --git a/g b/g\n--- a/g\n+++ b/g\n",
		"wrong id":                raw("M", "f") + "\x00diff --git a/f b/f\nindex " + strings.Repeat("b", 40) + ".." + strings.Repeat("a", 40) + " 100644\n--- a/f\n+++ b/f\n",
		"extra section":           raw("M", "f") + "\x00" + hdr + "diff --git a/f b/f\n--- a/f\n+++ b/f\n",
		"unquoted odd path":       raw("M", "t\tb") + "\x00diff --git a/t\tb b/t\tb\n--- a/t\tb\n+++ b/t\tb\n",
		"type change one patch":   raw("T", "f") + "\x00" + hdr,
		"malformed combined mode": strings.Replace(combined, "100755", "999999", 1) + "\x00f\x00",
		"malformed combined ID":   strings.Replace(combined, oid, "x", 1) + "\x00f\x00",
		"truncated combined path": combined + "\x00f",
		"unknown status":          raw("X", "f") + "\x00" + hdr,
	}
	for name, in := range bad {
		if err := run(in); err == nil {
			t.Errorf("%s: no error", name)
		} else if !errors.Is(err, ErrTruncated) && !errors.Is(err, ErrMismatch) {
			t.Errorf("%s: unclassified error %v", name, err)
		}
	}
	unmerged := raw("U", "f") + "\x00* Unmerged path f\n"
	if err := run(unmerged); !errors.Is(err, ErrUnmerged) {
		t.Errorf("unmerged: %v", err)
	}
	for name, input := range map[string]string{
		"invalid mode":      strings.Replace(unmerged, "100644", "999999", 1),
		"invalid object ID": strings.Replace(unmerged, oid, "x", 1),
		"mixed ID widths":   strings.Replace(unmerged, oid, strings.Repeat("b", 64), 1),
	} {
		if err := run(input); !errors.Is(err, ErrMismatch) {
			t.Errorf("unmerged %s: %v, want %v", name, err, ErrMismatch)
		}
	}
}

func testReadBoundedBody(t *testing.T) {
	// A single enormous line streams through a small reader without being
	// held in memory by the reader.
	oid := strings.Repeat("a", 40)
	big := strings.Repeat("x", 3<<20)
	in := raw("M", "f") + "\x00diff --git a/f b/f\nindex " + oid + ".." + oid + " 100644\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n+" + big + "\n\\ No newline at end of file\n"
	var total int
	err := readStream(strings.NewReader(in), "", func(f *File) error {
		sec, err := f.Next()
		if err != nil {
			return err
		}
		buf := make([]byte, 100)
		for {
			n, err := sec.Body.Read(buf)
			total += n
			if err == io.EOF {
				return nil
			}
			if err != nil {
				return err
			}
		}
	})
	if err != nil || total < len(big) {
		t.Fatalf("total %d err %v", total, err)
	}
}
