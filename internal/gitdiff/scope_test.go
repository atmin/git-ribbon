package gitdiff

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// fakeGit writes a stand-in executable that records its arguments and
// environment, and answers `version` according to FAKE_MODE.
func fakeGit(t *testing.T, mode string) (bin, log string) {
	t.Helper()
	dir := t.TempDir()
	bin = filepath.Join(dir, "git")
	log = filepath.Join(dir, "log")
	script := `#!/bin/sh
echo "ARGS $*" >> "$FAKE_LOG"
echo "ENV lazy=$GIT_NO_LAZY_FETCH locks=$GIT_OPTIONAL_LOCKS lc=$LC_ALL gitdir=${GIT_DIR-unset} index=${GIT_INDEX_FILE-unset}" >> "$FAKE_LOG"
case "$FAKE_MODE" in
old) echo "git version 2.44.0" ;;
noflag) echo "error: unknown option: no-lazy-fetch" >&2; exit 129 ;;
apple) echo "git version 2.50.1 (Apple Git-155)" ;;
junk) echo "something else" ;;
*) echo "git version 2.45.0" ;;
esac
`
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FAKE_LOG", log)
	t.Setenv("FAKE_MODE", mode)
	return bin, log
}

func readLog(t *testing.T, log string) []string {
	t.Helper()
	b, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimSpace(string(b)), "\n")
}

func TestResolve(t *testing.T) {
	ctx := context.Background()

	t.Run("runner settings", func(t *testing.T) {
		isolateGit(t)
		bin, log := fakeGit(t, "")
		t.Setenv("GIT_DIR", "/nonexistent/elsewhere")
		t.Setenv("GIT_INDEX_FILE", "/nonexistent/index")
		t.Setenv("GIT_OPTIONAL_LOCKS", "1")
		t.Setenv("GIT_NO_LAZY_FETCH", "0")
		t.Setenv("LC_ALL", "de_DE.UTF-8")
		r := Runner{Git: bin, Dir: t.TempDir()}
		if _, err := r.Output(ctx, nil, "version"); err != nil {
			t.Fatal(err)
		}
		got := readLog(t, log)
		if got[0] != "ARGS --no-lazy-fetch version" {
			t.Errorf("args = %q", got[0])
		}
		want := "ENV lazy=1 locks=0 lc=C gitdir=unset index=unset"
		if got[1] != want {
			t.Errorf("env = %q, want %q", got[1], want)
		}
	})

	t.Run("git version", func(t *testing.T) {
		for _, c := range []struct {
			in      string
			ok      bool
			wantErr bool
		}{
			{"git version 2.45.0", true, false},
			{"git version 2.45.0\n", true, false},
			{"git version 2.50.1 (Apple Git-155)", true, false},
			{"git version 2.47.1.windows.2", true, false},
			{"git version 3.0.0", true, false},
			{"git version 2.100.0", true, false},
			{"git version 2.44.9", false, false},
			{"git version 1.99.0", false, false},
			{"git version 2.9.5", false, false},
			{"hello", false, true},
			{"git version x.y", false, true},
		} {
			ok, err := versionSupported(c.in)
			if (err != nil) != c.wantErr || ok != c.ok {
				t.Errorf("versionSupported(%q) = %v, %v", c.in, ok, err)
			}
		}
	})

	t.Run("unsupported git", func(t *testing.T) {
		for _, mode := range []string{"old", "noflag", "junk"} {
			bin, log := fakeGit(t, mode)
			_, err := Resolve(ctx, Runner{Git: bin, Dir: t.TempDir()}, nil)
			if !errors.Is(err, ErrUnsupportedGit) {
				t.Errorf("%s: err = %v, want ErrUnsupportedGit", mode, err)
			}
			if got := readLog(t, log); len(got) != 2 {
				t.Errorf("%s: Git was called beyond the version check: %q", mode, got)
			}
		}
	})

	t.Run("apple version string is accepted", func(t *testing.T) {
		bin, _ := fakeGit(t, "apple")
		if err := (Runner{Git: bin, Dir: t.TempDir()}).Check(ctx); err != nil {
			t.Error(err)
		}
	})

	t.Run("missing git binary", func(t *testing.T) {
		_, err := Resolve(ctx, Runner{Git: filepath.Join(t.TempDir(), "nope"), Dir: t.TempDir()}, nil)
		if err == nil || errors.Is(err, ErrUnsupportedGit) {
			t.Errorf("err = %v, want a plain start failure", err)
		}
	})

	t.Run("index and working tree comparisons from a subdirectory", func(t *testing.T) {
		r := newRepo(t)
		first := r.commit("one", map[string]string{"sub/dir/a.txt": "a\n"})
		head := r.commit("two", map[string]string{"sub/dir/a.txt": "b\n"})
		r.write("sub/dir/a.txt", "staged\n")
		r.git("add", "sub/dir/a.txt")
		r.write("sub/dir/a.txt", "working\n")
		sub := filepath.Join(r.Dir, "sub", "dir")
		for _, c := range []struct {
			args        []string
			left, title string
			diff        []string
			form        Form
		}{
			{nil, "", "Index to working tree", nil, Working},
			{[]string{"HEAD"}, head, "HEAD to working tree", []string{head}, Working},
			{[]string{"HEAD^"}, first, "HEAD^ to working tree", []string{first}, Working},
			{[]string{"HEAD@{1}"}, first, "HEAD@{1} to working tree", []string{first}, Working},
			{[]string{"--staged"}, head, "HEAD to index", []string{"--cached", head}, Staged},
			{[]string{"--cached", "HEAD"}, head, "HEAD to index", []string{"--cached", head}, Staged},
			{[]string{"HEAD~", "--staged"}, first, "HEAD~ to index", []string{"--cached", first}, Staged},
			{[]string{"--staged", "--cached", "HEAD~", "--staged"}, first, "HEAD~ to index", []string{"--cached", first}, Staged},
		} {
			scope, err := Resolve(ctx, Runner{Dir: sub}, c.args)
			if err != nil {
				t.Errorf("%v: %v", c.args, err)
				continue
			}
			if scope.Form != c.form || scope.Root != r.Dir || scope.Runner.Dir != r.Dir ||
				scope.Left != c.left || scope.Right != "" || scope.Cached != (c.form == Staged) || scope.LeftEmpty || scope.Unborn ||
				scope.Title != c.title || !slices.Equal(scope.DiffArgs(), c.diff) {
				t.Errorf("%v: %+v, DiffArgs = %q", c.args, scope, scope.DiffArgs())
			}
		}
	})

	t.Run("commit uses the first parent", func(t *testing.T) {
		r := newRepo(t)
		first := r.commit("first", map[string]string{"a.txt": "a\n"})
		second := r.commit("second subject", map[string]string{"a.txt": "b\n"})
		s, err := Resolve(ctx, r.runner(), []string{"HEAD^!"})
		if err != nil {
			t.Fatal(err)
		}
		if s.Form != Commit || s.Left != first || s.Right != second {
			t.Errorf("scope = %+v", s)
		}
		if s.Title != "Commit "+second[:7] || s.Subject != "second subject" {
			t.Errorf("title = %q subject = %q", s.Title, s.Subject)
		}
		if got := strings.Join(s.DiffArgs(), " "); got != first+" "+second {
			t.Errorf("DiffArgs = %q", got)
		}
		// A tag, a branch name and an abbreviation all resolve to the same ID.
		r.git("tag", "v1", second)
		for _, rev := range []string{"v1^!", "main^!", second[:10] + "^!", "HEAD~0^!"} {
			s, err := Resolve(ctx, r.runner(), []string{rev})
			if err != nil || s.Right != second {
				t.Errorf("%s: %+v %v", rev, s, err)
			}
		}
		// An annotated tag peels to its commit.
		r.git("tag", "-a", "-m", "note", "v2", second)
		if s, err := Resolve(ctx, r.runner(), []string{"v2^!"}); err != nil || s.Right != second {
			t.Errorf("annotated tag: %+v %v", s, err)
		}
	})

	t.Run("a root with caret bang compares with the working tree", func(t *testing.T) {
		r := newRepo(t)
		root := r.commit("root", map[string]string{"a.txt": "a\n"})
		r.commit("next", map[string]string{"a.txt": "b\n"})
		r.write("a.txt", "working\n")
		arg := root + "^!"
		s, err := Resolve(ctx, r.runner(), []string{arg})
		if err != nil {
			t.Fatal(err)
		}
		if s.Form != Working || s.Left != root || s.Right != "" || s.LeftEmpty {
			t.Errorf("scope = %+v", s)
		}
		got := r.git("diff", "--raw", "--no-abbrev", s.Left, "--")
		if want := r.git("diff", "--raw", "--no-abbrev", arg, "--"); got != want {
			t.Errorf("raw diff = %q, want %q", got, want)
		}
	})

	t.Run("merge parents compare directly and combined output is rejected", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{"a.txt": "a\n"})
		r.git("switch", "--quiet", "-c", "topic")
		topic := r.commit("topic", map[string]string{"t.txt": "t\n"})
		r.git("switch", "--quiet", "main")
		main := r.commit("main work", map[string]string{"m.txt": "m\n"})
		r.git("merge", "--quiet", "--no-ff", "-m", "merge topic", "topic")
		merge := r.git("rev-parse", "HEAD")
		for _, c := range []struct{ arg, left string }{
			{"HEAD^-", main}, {"HEAD^-1", main}, {"HEAD^-2", topic},
			{"HEAD^-+1", main}, {"HEAD^-01", main}, {"HEAD^- 1", main}, {"HEAD^-  +2", topic},
		} {
			scope, err := Resolve(ctx, r.runner(), []string{c.arg})
			if err != nil || scope.Form != Direct || scope.Left != c.left || scope.Right != merge {
				t.Errorf("%s: %+v, %v", c.arg, scope, err)
				continue
			}
			got := r.git("diff", "--raw", "--no-abbrev", scope.Left, scope.Right, "--")
			if want := r.git("diff", "--raw", "--no-abbrev", c.arg, "--"); got != want {
				t.Errorf("%s: %q, want %q", c.arg, got, want)
			}
		}
		for _, c := range []struct {
			arg string
			err error
		}{
			{"HEAD^!", ErrUsage}, {"HEAD^-0", ErrRevision}, {"HEAD^- +0", ErrRevision},
			{"HEAD^-3", ErrRevision}, {"HEAD^--1", ErrRevision}, {"HEAD^-1 ", ErrRevision},
			{"HEAD^-+ 1", ErrRevision}, {"HEAD^- ", ErrRevision},
		} {
			if _, err := Resolve(ctx, r.runner(), []string{c.arg}); !errors.Is(err, c.err) {
				t.Errorf("%s: got %v, want %v", c.arg, err, c.err)
			}
		}
	})

	checkComparison := func(t *testing.T, r *testRepo, args []string, left, right string) Scope {
		t.Helper()
		prefix := []string{"diff", "--raw", "--no-abbrev", "--no-ext-diff", "--no-textconv"}
		gitArgs := append(append(slices.Clone(prefix), args...), "--")
		want, warning, err := r.gitRaw(r.Dir, nil, gitArgs...)
		if err != nil {
			t.Fatalf("git diff %v: %v: %s", args, err, warning)
		}
		s, err := Resolve(ctx, r.runner(), args)
		if err != nil {
			t.Fatalf("Resolve %v: %v", args, err)
		}
		got := r.git(append(prefix, append(s.DiffArgs(), "--")...)...)
		if got != strings.TrimSuffix(string(want), "\n") || s.Right != right || (left != "" && s.Left != left) {
			t.Errorf("%v: scope = %+v, diff = %q, want sides %q %q and diff %q", args, s, got, left, right, want)
		}
		if s.Warning != strings.TrimSpace(string(warning)) {
			t.Errorf("%v: warning = %q, want %q", args, s.Warning, warning)
		}
		return s
	}

	t.Run("compare diverged revisions in both directions", func(t *testing.T) {
		r := newRepo(t)
		base := r.commit("base", map[string]string{"a.txt": "a\n"})
		r.git("switch", "--quiet", "-c", "topic")
		topic := r.commit("topic", map[string]string{"a.txt": "t\n", "t.txt": "t\n"})
		r.git("switch", "--quiet", "main")
		main := r.commit("main work...search", map[string]string{"a.txt": "m\n", "m.txt": "m\n"})
		// Make an omitted tip distinct from the index and working tree.
		r.write("a.txt", "working\n")
		orphan := r.git("commit-tree", r.emptyTree(), "-m", "unrelated")
		r.git("branch", "unrelated", orphan)
		for _, c := range []struct {
			args               []string
			left, right, title string
			form               Form
		}{
			{[]string{"main", "topic"}, main, topic, "main..topic", Direct},
			{[]string{"topic", "main"}, topic, main, "topic..main", Direct},
			{[]string{"main..topic"}, main, topic, "main..topic", Direct},
			{[]string{"topic..main"}, topic, main, "topic..main", Direct},
			{[]string{"main...topic"}, base, topic, "main...topic", Range},
			{[]string{"topic...main"}, base, main, "topic...main", Range},
			{[]string{"..topic"}, main, topic, "HEAD..topic", Direct},
			{[]string{"topic.."}, topic, main, "topic..HEAD", Direct},
			{[]string{"...topic"}, base, topic, "HEAD...topic", Range},
			{[]string{"topic..."}, base, main, "topic...HEAD", Range},
			{[]string{"..."}, main, main, "HEAD...HEAD", Range},
			{[]string{"main...main"}, main, main, "main...main", Range},
			{[]string{"main..HEAD"}, main, main, "main..HEAD", Direct},
			{[]string{"main", "unrelated"}, main, orphan, "main..unrelated", Direct},
			{[]string{"unrelated..main"}, orphan, main, "unrelated..main", Direct},
			{[]string{"topic", "main^{/work...search}"}, topic, main, "topic..main^{/work...search}", Direct},
			{[]string{"topic...main^{/work...search}"}, base, main, "topic...main^{/work...search}", Range},
			{[]string{"topic", ":/work...search"}, topic, main, "topic..:/work...search", Direct},
			{[]string{"topic..:/work...search"}, topic, main, "topic..:/work...search", Direct},
			{[]string{"topic...:/work...search"}, base, main, "topic...:/work...search", Range},
		} {
			s := checkComparison(t, r, c.args, c.left, c.right)
			if s.Form != c.form || s.Title != c.title {
				t.Errorf("%v: scope = %+v, want form %v and title %q", c.args, s, c.form, c.title)
			}
		}
		for _, rev := range []string{"main^{/work...search}", ":/work...search"} {
			s, err := Resolve(ctx, r.runner(), []string{rev})
			if err != nil || s.Form != Working || s.Left != main || s.Right != "" {
				t.Errorf("single revision %q: %+v, %v", rev, s, err)
			}
		}
		if _, err := Resolve(ctx, r.runner(), []string{"main...unrelated"}); !errors.Is(err, ErrMergeBase) {
			t.Errorf("unrelated: err = %v", err)
		}
	})

	t.Run("explicit merge base forms use the common ancestor", func(t *testing.T) {
		r := newRepo(t)
		base := r.commit("base", map[string]string{"f": "base\n"})
		r.git("tag", "root")
		r.git("switch", "--quiet", "-c", "topic")
		topic := r.commit("topic", map[string]string{"f": "topic\n"})
		r.git("switch", "--quiet", "main")
		head := r.commit("main", map[string]string{"f": "main\n"})
		r.git("tag", "-a", "-m", "annotated", "release", topic)
		r.write("f", "staged\n")
		r.git("add", "f")
		r.write("f", "working\n")
		for _, c := range []struct {
			args        []string
			left, right string
			form        Form
		}{
			{[]string{"--merge-base", "topic"}, base, "", Working},
			{[]string{"release", "--merge-base"}, base, "", Working},
			{[]string{"--merge-base", "root^!"}, base, "", Working},
			{[]string{"--cached", "--merge-base", "topic"}, base, "", Staged},
			{[]string{"topic", "--staged", "--merge-base"}, base, "", Staged},
			{[]string{"--merge-base", "--cached"}, head, "", Staged},
			{[]string{"--staged", "--merge-base"}, head, "", Staged},
			{[]string{"--merge-base", "release", "main"}, base, head, Range},
			{[]string{"main", "--merge-base", "topic"}, base, topic, Range},
		} {
			scope := checkComparison(t, r, c.args, c.left, c.right)
			if scope.Form != c.form || (scope.Form != Range && !scope.LeftMergeBase) || scope.Warning != "" {
				t.Errorf("%v: scope = %+v", c.args, scope)
			}
		}

		orphan := r.git("commit-tree", r.emptyTree(), "-m", "unrelated")
		checkMergeBaseRejection := func(args []string, want error) {
			t.Helper()
			_, stderr, err := r.gitRaw(r.Dir, nil, append(append([]string{"diff"}, args...), "--")...)
			if err == nil {
				t.Errorf("git diff %v unexpectedly succeeded: %s", args, stderr)
			}
			if _, err := Resolve(ctx, r.runner(), args); !errors.Is(err, want) {
				t.Errorf("Resolve %v = %v, want %v", args, err, want)
			}
		}
		checkMergeBaseRejection([]string{"--merge-base"}, ErrUsage)
		checkMergeBaseRejection([]string{"--merge-base", "topic...HEAD"}, ErrUsage)
		checkMergeBaseRejection([]string{"--merge-base", "topic..HEAD"}, ErrUsage)
		checkMergeBaseRejection([]string{"--merge-base", "HEAD^!"}, ErrUsage)
		checkMergeBaseRejection([]string{"--merge-base", "HEAD^-"}, ErrUsage)
		checkMergeBaseRejection([]string{"--cached", "--merge-base", "topic..HEAD"}, ErrUsage)
		checkMergeBaseRejection([]string{"--cached", "--merge-base", "main", "topic"}, ErrUsage)
		checkMergeBaseRejection([]string{"--merge-base", orphan}, ErrMergeBase)
		checkMergeBaseRejection([]string{"--cached", "--merge-base", orphan}, ErrMergeBase)
		checkMergeBaseRejection([]string{"--merge-base", orphan, "HEAD"}, ErrMergeBase)
		checkMergeBaseRejection([]string{"--merge-base", "HEAD^{tree}"}, ErrRevision)
		checkMergeBaseRejection([]string{"--merge-base", "topic", "HEAD^{tree}"}, ErrRevision)
		r.git("symbolic-ref", "HEAD", "refs/heads/unborn")
		checkMergeBaseRejection([]string{"--merge-base", "topic"}, ErrRevision)
		checkMergeBaseRejection([]string{"--staged", "--merge-base", "topic"}, ErrRevision)
		checkMergeBaseRejection([]string{"--staged", "--merge-base"}, ErrRevision)
		checkMergeBaseRejection([]string{"--cached", "--merge-base"}, ErrRevision)
		checkComparison(t, r, []string{"--merge-base", "topic", "main"}, base, head)
	})

	t.Run("tree operands keep tree IDs and tags peel to their target", func(t *testing.T) {
		r := newRepo(t)
		old := r.commit("base", map[string]string{"f": "base\n", "sub/file": "sub base\n", "sub..dir/file": "dotted\n", "head^!": "blob\n"})
		r.git("tag", "-a", "-m", "old commit", "old", old)
		r.git("tag", "-a", "-m", "old tree", "old-tree", old+"^{tree}")
		r.git("tag", "-a", "-m", "old blob", "old-blob", old+":f")
		tip := r.commit("tip", map[string]string{"f": "tip\n", "sub/file": "sub tip\n"})
		tree1, tree2 := r.git("rev-parse", "old^{tree}"), r.git("rev-parse", "HEAD^{tree}")
		sub1, sub2 := r.git("rev-parse", "old:sub"), r.git("rev-parse", "HEAD:sub")
		dotted := r.git("rev-parse", "HEAD:sub..dir")
		r.write("f", "staged\n")
		r.git("add", "f")
		r.write("f", "working\n")
		for _, c := range []struct {
			args                []string
			left, right         string
			leftTree, rightTree bool
		}{
			{[]string{tree1, tree2}, tree1, tree2, true, true},
			{[]string{"old", "HEAD^{tree}"}, old, tree2, false, true},
			{[]string{"old-tree", "HEAD"}, tree1, tip, true, false},
			{[]string{"old-tree..HEAD"}, tree1, tip, true, false},
			{[]string{"old:sub..HEAD:sub"}, sub1, sub2, true, true},
			{[]string{"old:sub", "HEAD:sub"}, sub1, sub2, true, true},
			{[]string{"HEAD:sub..dir"}, dotted, "", true, false},
			{[]string{"old:sub"}, sub1, "", true, false},
			{[]string{"old-tree"}, tree1, "", true, false},
			{[]string{"--cached", "old-tree"}, tree1, "", true, false},
			{[]string{"HEAD:sub", "--cached"}, sub2, "", true, false},
		} {
			scope := checkComparison(t, r, c.args, c.left, c.right)
			if scope.LeftTree != c.leftTree || scope.RightTree != c.rightTree {
				t.Errorf("%v: scope = %+v", c.args, scope)
			}
		}

		for _, args := range [][]string{
			{"old-tree...HEAD"}, {"old-blob"}, {"old-blob", "HEAD"},
			{"old-blob", "HEAD:f"}, {"--cached", "HEAD:f"}, {"HEAD:head^!", "HEAD"},
		} {
			if _, err := Resolve(ctx, r.runner(), args); !errors.Is(err, ErrRevision) {
				t.Errorf("%v: got %v, want invalid revision", args, err)
			}
		}
	})

	t.Run("dotted endpoints ask Git to prefer commits", func(t *testing.T) {
		r := newRepo(t)
		first := r.commit("base", map[string]string{"sub/f": "a\n"})
		head := r.commit("next...search", map[string]string{"sub/f": "b\n"})
		tree := r.git("rev-parse", "HEAD:sub")
		abbrev := first[:10]
		git, log := recorder(t)
		t.Setenv("RIBBON_LOG", log)
		runner := Runner{Dir: r.Dir, Git: git}
		for _, c := range []struct {
			args              []string
			endpoint, rightID string
			dotted            bool
		}{
			{[]string{abbrev + "..HEAD:sub"}, "HEAD:sub", tree, true},
			{[]string{abbrev + "...:/next...search"}, ":/next...search", head, true},
			{[]string{abbrev, "HEAD:sub"}, "HEAD:sub", tree, false},
		} {
			if err := os.WriteFile(log, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			scope, err := Resolve(ctx, runner, c.args)
			if err != nil || scope.Left != first || scope.Right != c.rightID {
				t.Fatalf("%v: scope = %+v, err = %v", c.args, scope, err)
			}
			calls := readLog(t, log)
			for _, rev := range []string{abbrev, c.endpoint} {
				prefix := "--no-lazy-fetch "
				if c.dotted {
					prefix += "-c core.disambiguate=committish "
				}
				want := prefix + "rev-parse --verify --end-of-options " + rev
				if !slices.Contains(calls, want) {
					t.Errorf("%v: expected call %q, got %q", c.args, want, calls)
				}
			}
		}
	})

	t.Run("three dots choose Git's merge base and retain its warning", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{"a.txt": "a\n"})
		r.git("branch", "other")
		x1 := r.commit("x1", map[string]string{"x.txt": "x\n"})
		r.git("switch", "--quiet", "other")
		y1 := r.commit("y1", map[string]string{"y.txt": "y\n"})
		// Cross merges leave two best common ancestors: x1 and y1.
		r.git("switch", "--quiet", "-c", "left", x1)
		r.git("merge", "--quiet", "--no-ff", "-m", "left takes y", y1)
		l := r.git("rev-parse", "HEAD")
		r.git("switch", "--quiet", "-c", "right", y1)
		r.git("merge", "--quiet", "--no-ff", "-m", "right takes x", x1)
		right := r.git("rev-parse", "HEAD")
		if n := len(strings.Fields(r.git("merge-base", "--all", "left", "right"))); n != 2 {
			t.Fatalf("fixture has %d merge bases, want 2", n)
		}
		for _, c := range []struct{ arg, right string }{{"left...right", right}, {"right...left", l}} {
			s := checkComparison(t, r, []string{c.arg}, "", c.right)
			if (s.Left != x1 && s.Left != y1) || !strings.Contains(s.Warning, s.Left) {
				t.Errorf("%s: selected base and warning disagree: %+v", c.arg, s)
			}
		}
		for _, args := range [][]string{
			{"--merge-base", "left", "right"}, {"--merge-base", "left"}, {"--cached", "--merge-base", "left"},
		} {
			if _, stderr, err := r.gitRaw(r.Dir, nil, append(append([]string{"diff"}, args...), "--")...); err == nil || !bytes.Contains(stderr, []byte("multiple merge bases")) {
				t.Errorf("git diff %v: got %v, %q, want multiple merge bases error", args, err, stderr)
			}
			if _, err := Resolve(ctx, r.runner(), args); !errors.Is(err, ErrMergeBase) {
				t.Errorf("%v: got %v, want ErrMergeBase", args, err)
			}
		}
	})

	t.Run("caret bang uses Git's visible parents on a shallow boundary", func(t *testing.T) {
		r := newRepo(t)
		r.commit("one", map[string]string{"a.txt": "a\n"})
		tip := r.commit("two", map[string]string{"a.txt": "b\n"})
		clone := filepath.Join(t.TempDir(), "shallow")
		r.git("clone", "--quiet", "--depth=1", "file://"+r.Dir, clone)
		shallow := &testRepo{t: t, Dir: clone}
		shallow.write("a.txt", "working\n")
		scope := checkComparison(t, shallow, []string{"HEAD^!"}, tip, "")
		if scope.Form != Working || scope.LeftEmpty {
			t.Errorf("shallow scope = %+v", scope)
		}

		history, err := OpenHistory(ctx, shallow.runner(), tip)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := history.Page(ctx, ""); err != nil {
			t.Fatal(err)
		}
		if _, err := history.Scope(ctx, tip, tip); !errors.Is(err, ErrHistoryParent) {
			t.Fatalf("history boundary: %v", err)
		}
	})

	t.Run("a long first line is bounded", func(t *testing.T) {
		r := newRepo(t)
		long := strings.Repeat("x", 1<<20)
		parent := r.commit("parent", map[string]string{"f": "x\n"})
		out, errOut, err := r.gitRaw(r.Dir, []byte(long+"\n\nbody\n"), "commit-tree", r.emptyTree(), "-p", parent)
		if err != nil {
			t.Fatalf("commit-tree: %v\n%s", err, errOut)
		}
		r.git("update-ref", "refs/heads/main", strings.TrimSpace(string(out)))
		s, err := Resolve(ctx, r.runner(), []string{"HEAD^!"})
		if err != nil {
			t.Fatal(err)
		}
		if len(s.Subject) == 0 || len(s.Subject) > 4096 || !strings.HasPrefix(s.Subject, "xxx") {
			t.Errorf("subject length = %d", len(s.Subject))
		}
	})

	t.Run("control characters in a range are rejected", func(t *testing.T) {
		r := newRepo(t)
		r.commit("one", map[string]string{"a.txt": "a\n"})
		for _, arg := range []string{"main...\x1bmain", "ma\nin...main", "main...ma\x7fin"} {
			if _, err := Resolve(ctx, r.runner(), []string{arg}); !errors.Is(err, ErrRevision) {
				t.Errorf("%q: err = %v, want ErrRevision", arg, err)
			}
		}
	})

	t.Run("runner environment", func(t *testing.T) {
		got := sanitizedEnv([]string{
			"GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=a.b", "GIT_CONFIG_VALUE_0=c",
			"GIT_CONFIG_PARAMETERS='a.b=c'", "GIT_NO_REPLACE_OBJECTS=0",
			"GIT_CEILING_DIRECTORIES=/x", "GIT_CONFIG_GLOBAL=/g",
		})
		set := map[string]bool{}
		for _, kv := range got {
			set[kv] = true
		}
		for _, kv := range []string{"GIT_CONFIG_COUNT=1", "GIT_CONFIG_KEY_0=a.b", "GIT_CONFIG_VALUE_0=c", "GIT_CONFIG_PARAMETERS='a.b=c'", "GIT_NO_REPLACE_OBJECTS=0"} {
			if set[kv] {
				t.Errorf("%s was kept", kv)
			}
		}
		for _, kv := range []string{"GIT_NO_REPLACE_OBJECTS=1", "GIT_CEILING_DIRECTORIES=/x", "GIT_CONFIG_GLOBAL=/g"} {
			if !set[kv] {
				t.Errorf("%s is missing", kv)
			}
		}
	})

	t.Run("empty version fields do not panic", func(t *testing.T) {
		for _, in := range []string{"git version", "git version ", "git version \t"} {
			if ok, err := versionSupported(in); ok || err == nil {
				t.Errorf("%q: %v %v", in, ok, err)
			}
		}
	})

	t.Run("unborn branch", func(t *testing.T) {
		r := newRepo(t)
		empty := r.emptyTree()
		r.write("sub/a.txt", "a\n")
		r.write("untracked.txt", "u\n")
		r.git("add", "sub/a.txt")
		sub := Runner{Dir: filepath.Join(r.Dir, "sub")}
		check := func(args []string, left string, unborn bool, expected string) {
			t.Helper()
			scope, err := Resolve(ctx, sub, args)
			if err != nil {
				t.Fatal(err)
			}
			if scope.Unborn != unborn || scope.LeftEmpty != unborn || scope.Left != left || scope.Right != "" || scope.Cached != unborn {
				t.Errorf("%v: scope = %+v", args, scope)
			}
			out := r.git(append(append([]string{"diff", "--raw", "--no-abbrev", "--name-only"}, scope.DiffArgs()...), "--")...)
			if out != expected {
				t.Errorf("%v: diff lists %q, want %q", args, out, expected)
			}
		}
		check(nil, "", false, "")
		check([]string{"--staged"}, empty, true, "sub/a.txt")
		r.write("sub/a.txt", "working\n")
		check(nil, "", false, "sub/a.txt")
		for _, args := range [][]string{{"HEAD"}, {"--cached", "HEAD"}, {"HEAD", "--staged"}} {
			if _, err := Resolve(ctx, r.runner(), args); !errors.Is(err, ErrRevision) {
				t.Errorf("%v: err = %v", args, err)
			}
		}
		if _, err := Resolve(ctx, r.runner(), []string{"main...HEAD"}); !errors.Is(err, ErrRevision) {
			t.Errorf("range: err = %v", err)
		}
	})

	t.Run("a broken HEAD is a Git failure and not unborn", func(t *testing.T) {
		r := newRepo(t)
		r.commit("one", map[string]string{"a.txt": "a\n"})
		bad := strings.Repeat("1", len(r.git("rev-parse", "HEAD")))
		if err := os.WriteFile(filepath.Join(r.Dir, ".git", "refs", "heads", "main"), []byte(bad+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		s, err := Resolve(ctx, r.runner(), []string{"--staged"})
		if err == nil {
			t.Fatalf("scope = %+v, want an error", s)
		}
		var ge *GitError
		if !errors.As(err, &ge) {
			t.Errorf("err = %v, want a *GitError", err)
		}
	})

	t.Run("rejected requests", func(t *testing.T) {
		r := newRepo(t)
		r.commit("one", map[string]string{"a.txt": "a\n"})
		r.commit("two", map[string]string{"a.txt": "b\n"})
		for _, c := range []struct {
			args []string
			want error
		}{
			{[]string{"--stat"}, ErrUsage},
			{[]string{"-p"}, ErrUsage},
			{[]string{"HEAD", "--staged", "HEAD~1"}, ErrUsage},
			{[]string{"--cached", "HEAD~1..HEAD"}, ErrUsage},
			{[]string{"HEAD^@"}, ErrUsage},
			{[]string{"^HEAD"}, ErrUsage},
			{[]string{"HEAD", "HEAD~1", "HEAD"}, ErrUsage},
			{[]string{"--output=pwned"}, ErrUsage},
			{[]string{"-HEAD"}, ErrUsage},
			{[]string{""}, ErrUsage},
			{[]string{"nosuchrev"}, ErrRevision},
			{[]string{"HEAD~9"}, ErrRevision},
			{[]string{"HEAD:a.txt"}, ErrRevision}, // a blob is not a commit
			{[]string{".."}, ErrUsage},
			{[]string{"HEAD....HEAD"}, ErrRevision},
			{[]string{"HEAD...HEAD..HEAD"}, ErrRevision},
			{[]string{"HEAD..HEAD...HEAD"}, ErrRevision},
			{[]string{"HEAD...--output=pwned"}, ErrRevision},
			{[]string{"HEAD", "--output=pwned"}, ErrUsage},
			{[]string{"HEAD...nosuchrev"}, ErrRevision},
			{[]string{"nosuchrev...HEAD"}, ErrRevision},
		} {
			s, err := Resolve(ctx, r.runner(), c.args)
			if !errors.Is(err, c.want) {
				t.Errorf("%q: scope=%+v err = %v, want %v", c.args, s, err, c.want)
			}
		}
		if _, err := os.Stat(filepath.Join(r.Dir, "pwned")); err == nil {
			t.Error("a flag reached Git and wrote a file")
		}
	})

	t.Run("Git disambiguates implicit paths and resolves relative tree expressions", func(t *testing.T) {
		r := newRepo(t)
		head := r.commit("base", map[string]string{
			"f": "root\n", "sub/f": "sub\n", "sub/nested/f": "nested\n",
			"sub/HEAD..foo": "dots\n", "sub/line\nname": "newline\n",
		})
		r.git("branch", "sub")
		sub := filepath.Join(r.Dir, "sub")
		relativeTree := r.git("rev-parse", "HEAD:sub/nested")
		for _, c := range []struct {
			dir         string
			args, paths []string
			left        string
			tree        bool
		}{
			{sub, []string{"."}, []string{"."}, "", false},
			{sub, []string{".."}, []string{".."}, "", false},
			{sub, []string{"HEAD..foo"}, []string{"HEAD..foo"}, "", false},
			{sub, []string{"line\nname"}, []string{"line\nname"}, "", false},
			{sub, []string{"HEAD", "line\nname", "*.txt"}, []string{"line\nname", "*.txt"}, head, false},
			{sub, []string{"HEAD:./nested", "--", "f"}, []string{"f"}, relativeTree, true},
			{sub, []string{"HEAD", "--"}, nil, head, false},
			{sub, []string{"--"}, nil, "", false},
			{sub, []string{"--", "--output=pwned", "x\xff"}, []string{"--output=pwned", "x\xff"}, "", false},
			{r.Dir, []string{"sub", "--"}, nil, head, false},
			{r.Dir, []string{"HEAD", "--", "sub"}, []string{"sub"}, head, false},
			{r.Dir, []string{"./sub"}, []string{"./sub"}, "", false},
			{sub, []string{"HEAD", "HEAD", "--", "missing"}, []string{"missing"}, head, false},
		} {
			scope, err := Resolve(ctx, Runner{Dir: c.dir}, c.args)
			if err != nil {
				t.Errorf("%v: %v", c.args, err)
				continue
			}
			if !slices.Equal(scope.paths, c.paths) || scope.invocationDir != c.dir || scope.Runner.Dir != r.Dir ||
				scope.Left != c.left || scope.LeftTree != c.tree {
				t.Errorf("%v: scope = %+v, want paths %q from %q", c.args, scope, c.paths, c.dir)
			}
		}

		working := Runner{Dir: sub}
		if _, err := Resolve(ctx, working, []string{"HEAD", "--staged", "f"}); err != nil {
			t.Errorf("staged before a path: %v", err)
		}
		for _, args := range [][]string{{"f", "--staged"}, {"HEAD", "f", "--staged"}} {
			if _, _, err := r.gitRaw(sub, nil, append([]string{"diff", "--no-ext-diff"}, args...)...); err == nil {
				t.Fatalf("Git accepted fixture arguments %q", args)
			}
			if _, err := Resolve(ctx, working, args); !errors.Is(err, ErrUsage) {
				t.Errorf("%v: got %v, want an option ordering error", args, err)
			}
		}

		for _, args := range [][]string{{"sub"}, {"HEAD", "sub"}, {"HEAD..HEAD"}, {"no-such-path"}} {
			if args[0] == "HEAD..HEAD" {
				r.write("HEAD..HEAD", "untracked")
			}
			if _, _, err := r.gitRaw(r.Dir, nil, append([]string{"diff", "--no-ext-diff"}, args...)...); err == nil {
				t.Fatalf("Git accepted fixture arguments %q", args)
			}
			if _, err := Resolve(ctx, r.runner(), args); !errors.Is(err, ErrRevision) {
				t.Errorf("%v: got %v, want ambiguity error", args, err)
			}
		}
	})

	t.Run("file filters reserve their argument boundaries", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{"f": "base\n"})
		for _, c := range []struct {
			args, filters, paths []string
		}{
			{[]string{"HEAD", "-G", "-pattern", "f"}, []string{"-G-pattern"}, []string{"f"}},
			{[]string{"--diff-filter", "M", "-S", "--output=pwned", "--pickaxe-all", "HEAD", "--", "-G"}, []string{"--diff-filter=M", "-S--output=pwned", "--pickaxe-all"}, []string{"-G"}},
			{[]string{"-Sneedle", "--pickaxe-regex", "-M75%", "--no-renames", "--find-renames=25%", "--", "f"},
				[]string{"-Sneedle", "--pickaxe-regex", "-M75%", "--no-renames", "--find-renames=25%"}, []string{"f"}},
			{[]string{"--diff-filter", "", "-S--", "--", "f"}, []string{"--diff-filter=", "-S--"}, []string{"f"}},
			{[]string{"-M", "HEAD", "--"}, []string{"-M"}, nil},
		} {
			scope, err := Resolve(ctx, r.runner(), c.args)
			if err != nil || !slices.Equal(scope.filters, c.filters) || !slices.Equal(scope.paths, c.paths) {
				t.Errorf("%q: filters %q, paths %q, err %v", c.args, scope.filters, scope.paths, err)
			}
		}
		for _, args := range [][]string{
			{"-S"}, {"-G", ""}, {"-S", "--", "f"}, {"--diff-filter", "--", "f"}, {"HEAD", "f", "-Sneedle"},
			{"f", "--no-renames"}, {"--no-index"}, {"--ignore-blank-lines"}, {"-Ipattern"}, {"--output=pwned"},
		} {
			if _, err := Resolve(ctx, r.runner(), args); !errors.Is(err, ErrUsage) {
				t.Errorf("%q: got %v, want ErrUsage", args, err)
			}
		}
	})

	t.Run("outside a repository", func(t *testing.T) {
		isolateGit(t)
		dir, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		_, err = Resolve(ctx, Runner{Dir: dir}, nil)
		if !errors.Is(err, ErrRepository) {
			t.Errorf("err = %v, want ErrRepository", err)
		}
		// A bare repository has no working tree to compare.
		bare := filepath.Join(dir, "bare.git")
		r := &testRepo{t: t, Dir: dir}
		r.git("init", "--quiet", "--bare", bare)
		if _, err := Resolve(ctx, Runner{Dir: bare}, nil); !errors.Is(err, ErrRepository) {
			t.Errorf("bare: err = %v, want ErrRepository", err)
		}
	})

	t.Run("a canceled context stops Git", func(t *testing.T) {
		r := newRepo(t)
		r.commit("one", map[string]string{"a.txt": "a\n"})
		c, cancel := context.WithCancel(ctx)
		cancel()
		if _, err := Resolve(c, r.runner(), nil); err == nil {
			t.Error("want an error")
		}
	})
}
