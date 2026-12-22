package gitdiff

import (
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

	t.Run("working tree from a subdirectory", func(t *testing.T) {
		r := newRepo(t)
		head := r.commit("one", map[string]string{"sub/dir/a.txt": "a\n"})
		sub := filepath.Join(r.Dir, "sub", "dir")
		s, err := Resolve(ctx, Runner{Dir: sub}, nil)
		if err != nil {
			t.Fatal(err)
		}
		if s.Form != Working || s.Root != r.Dir || s.Runner.Dir != r.Dir {
			t.Errorf("scope = %+v", s)
		}
		if s.Left != head || s.Right != "" || s.Cached || s.Unborn {
			t.Errorf("sides = %q %q cached=%v unborn=%v", s.Left, s.Right, s.Cached, s.Unborn)
		}
		if s.Title != "HEAD to working tree" {
			t.Errorf("title = %q", s.Title)
		}
		if got := strings.Join(s.DiffArgs(), " "); got != head {
			t.Errorf("DiffArgs = %q", got)
		}
	})

	t.Run("staged", func(t *testing.T) {
		r := newRepo(t)
		head := r.commit("one", map[string]string{"a.txt": "a\n"})
		s, err := Resolve(ctx, r.runner(), []string{"--staged"})
		if err != nil {
			t.Fatal(err)
		}
		if s.Form != Staged || !s.Cached || s.Left != head || s.Right != "" {
			t.Errorf("scope = %+v", s)
		}
		if got := strings.Join(s.DiffArgs(), " "); got != "--cached "+head {
			t.Errorf("DiffArgs = %q", got)
		}
		if s.Title != "HEAD to index" {
			t.Errorf("title = %q", s.Title)
		}
	})

	t.Run("commit uses the first parent", func(t *testing.T) {
		r := newRepo(t)
		first := r.commit("first", map[string]string{"a.txt": "a\n"})
		second := r.commit("second subject", map[string]string{"a.txt": "b\n"})
		s, err := Resolve(ctx, r.runner(), []string{"HEAD"})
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
		for _, rev := range []string{"v1", "main", second[:10], "HEAD~0"} {
			s, err := Resolve(ctx, r.runner(), []string{rev})
			if err != nil || s.Right != second {
				t.Errorf("%s: %+v %v", rev, s, err)
			}
		}
		// An annotated tag peels to its commit.
		r.git("tag", "-a", "-m", "note", "v2", second)
		if s, err := Resolve(ctx, r.runner(), []string{"v2"}); err != nil || s.Right != second {
			t.Errorf("annotated tag: %+v %v", s, err)
		}
	})

	t.Run("root commit compares against the empty tree", func(t *testing.T) {
		r := newRepo(t)
		root := r.commit("root", map[string]string{"a.txt": "a\n"})
		r.commit("next", map[string]string{"a.txt": "b\n"})
		s, err := Resolve(ctx, r.runner(), []string{root})
		if err != nil {
			t.Fatal(err)
		}
		if s.Left != r.emptyTree() || s.Right != root || !s.LeftEmpty {
			t.Errorf("scope = %+v, empty tree %s", s, r.emptyTree())
		}
		// The raw diff against that side lists the whole file as added.
		out := r.git("diff", "--raw", "--no-abbrev", s.Left, s.Right)
		if !strings.Contains(out, "A\ta.txt") {
			t.Errorf("raw diff = %q", out)
		}
	})

	t.Run("merge commit uses the first parent", func(t *testing.T) {
		r := newRepo(t)
		base := r.commit("base", map[string]string{"a.txt": "a\n"})
		r.git("switch", "--quiet", "-c", "topic")
		r.commit("topic", map[string]string{"t.txt": "t\n"})
		r.git("switch", "--quiet", "main")
		mainTip := r.commit("main work", map[string]string{"m.txt": "m\n"})
		r.git("merge", "--quiet", "--no-ff", "-m", "merge topic", "topic")
		merge := r.git("rev-parse", "HEAD")
		s, err := Resolve(ctx, r.runner(), []string{"HEAD"})
		if err != nil {
			t.Fatal(err)
		}
		if s.Left != mainTip || s.Right != merge || s.LeftEmpty {
			t.Errorf("scope = %+v (base %s)", s, base)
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
			if err != nil || s.Form != Commit || s.Left != base || s.Right != main {
				t.Errorf("single revision %q: %+v, %v", rev, s, err)
			}
		}
		if _, err := Resolve(ctx, r.runner(), []string{"main...unrelated"}); !errors.Is(err, ErrMergeBase) {
			t.Errorf("unrelated: err = %v", err)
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
	})

	t.Run("a shallow boundary is not a root", func(t *testing.T) {
		r := newRepo(t)
		r.commit("one", map[string]string{"a.txt": "a\n"})
		r.commit("two", map[string]string{"a.txt": "b\n"})
		clone := filepath.Join(filepath.Dir(r.Dir), "shallow-"+filepath.Base(r.Dir))
		r.git("clone", "--quiet", "--depth=1", "file://"+r.Dir, clone)
		s, err := Resolve(ctx, Runner{Dir: clone}, []string{"HEAD"})
		if err == nil {
			t.Fatalf("scope = %+v, want an error for the unavailable parent", s)
		}
	})

	t.Run("a long first line is bounded", func(t *testing.T) {
		r := newRepo(t)
		long := strings.Repeat("x", 1<<20)
		out, errOut, err := r.gitRaw(r.Dir, []byte(long+"\n\nbody\n"), "commit-tree", r.emptyTree())
		if err != nil {
			t.Fatalf("commit-tree: %v\n%s", err, errOut)
		}
		r.git("update-ref", "refs/heads/main", strings.TrimSpace(string(out)))
		s, err := Resolve(ctx, r.runner(), []string{"HEAD"})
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
		for _, arg := range []string{"main...\x1b[31mmain", "ma\nin...main", "main...ma\x7fin"} {
			if _, err := Resolve(ctx, r.runner(), []string{arg}); !errors.Is(err, ErrUsage) {
				t.Errorf("%q: err = %v, want ErrUsage", arg, err)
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
		for _, c := range []struct {
			args   []string
			cached bool
			form   Form
		}{{nil, false, Working}, {[]string{"--staged"}, true, Staged}} {
			s, err := Resolve(ctx, Runner{Dir: filepath.Join(r.Dir, "sub")}, c.args)
			if err != nil {
				t.Fatalf("%v: %v", c.args, err)
			}
			if !s.Unborn || !s.LeftEmpty || s.Left != empty || s.Right != "" || s.Form != c.form || s.Cached != c.cached {
				t.Errorf("%v: scope = %+v", c.args, s)
			}
			// Only paths known to the index appear, never the untracked file.
			out := r.git(append(append([]string{"diff", "--raw", "--no-abbrev", "--name-only"}, s.DiffArgs()...), "--")...)
			if out != "sub/a.txt" {
				t.Errorf("%v: diff lists %q", c.args, out)
			}
		}
		// Naming HEAD or a commit on an unborn branch is an error, not unborn.
		if _, err := Resolve(ctx, r.runner(), []string{"HEAD"}); !errors.Is(err, ErrRevision) {
			t.Errorf("HEAD: err = %v", err)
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
		s, err := Resolve(ctx, r.runner(), nil)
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
			{[]string{"--cached"}, ErrUsage},
			{[]string{"--staged", "--staged"}, ErrUsage},
			{[]string{"--staged", "HEAD"}, ErrUsage},
			{[]string{"HEAD", "--staged"}, ErrUsage},
			{[]string{"HEAD", "HEAD~1", "HEAD"}, ErrUsage},
			{[]string{"HEAD", "--"}, ErrUsage},
			{[]string{"--"}, ErrUsage},
			{[]string{"--output=pwned"}, ErrUsage},
			{[]string{"-HEAD"}, ErrUsage},
			{[]string{""}, ErrUsage},
			{[]string{"HEAD", "a.txt"}, ErrRevision},
			{[]string{"nosuchrev"}, ErrRevision},
			{[]string{"HEAD~9"}, ErrRevision},
			{[]string{"HEAD:a.txt"}, ErrRevision}, // a blob is not a commit
			{[]string{".."}, ErrUsage},
			{[]string{"HEAD....HEAD"}, ErrRevision},
			{[]string{"HEAD...HEAD..HEAD"}, ErrRevision},
			{[]string{"HEAD..HEAD...HEAD"}, ErrRevision},
			{[]string{"HEAD...--output=pwned"}, ErrUsage},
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
