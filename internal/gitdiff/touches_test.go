package gitdiff

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestHistoryTouches(t *testing.T) {
	ctx := context.Background()
	r := newRepo(t)
	t.Setenv("GIT_AUTHOR_DATE", "2025-02-02T03:04:05Z")
	t.Setenv("GIT_COMMITTER_DATE", "2025-02-02T03:04:05Z")
	old := "old\tline\n.txt"
	root := r.commit("root", map[string]string{
		old: "original\n", "binary": "old\x00binary", "mode": "script\n", "revert": "original\n",
	})
	edited := r.commit("edit", map[string]string{old: "revised\n", "revert": "revised\n"})
	r.git("mv", old, "middle.txt")
	r.git("update-index", "--chmod=+x", "mode")
	if err := os.Chmod(filepath.Join(r.Dir, "mode"), 0o755); err != nil {
		t.Fatal(err)
	}
	firstRename := r.commit("rename and other changes", map[string]string{"binary": "new\x00binary"})
	empty := r.commit("empty", nil)
	r.git("mv", "middle.txt", "survivor.txt")
	t.Setenv("GIT_COMMITTER_DATE", "2025-02-01T03:04:05Z")
	secondRename := r.commit("rename and undo edit", map[string]string{"revert": "original\n"})
	copied := r.commit("copy", map[string]string{"copy.txt": "revised\n"})
	r.git("rm", "survivor.txt")
	deleted := r.commit("delete", nil)
	if err := os.Remove(filepath.Join(r.Dir, "revert")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("copy.txt", filepath.Join(r.Dir, "revert")); err != nil {
		t.Fatal(err)
	}
	recreated := r.commit("reuse the path and change a type", map[string]string{"survivor.txt": "new identity\n"})
	r.git("checkout", "--detach", root)
	side := r.commit("side branch", map[string]string{"survivor.txt": "merge result\n"})
	r.git("checkout", "main")
	r.write("survivor.txt", "merge result\n")
	r.git("add", "survivor.txt")
	tree := r.git("write-tree")
	merge := r.git("commit-tree", tree, "-p", recreated, "-p", side, "-m", "merge")
	tip := merge
	for i := range 101 {
		tip = historyCommit(t, r, tree, tip, fmt.Sprintf("empty %d", i))
	}
	r.git("config", "diff.renames", "false")
	r.git("config", "diff.algorithm", "histogram")
	h, err := OpenHistory(ctx, r.runner(), tip)
	if err != nil {
		t.Fatal(err)
	}
	page, err := h.Page(ctx, "")
	if err != nil || page.Next == "" {
		t.Fatalf("initial page: %v, %v", page, err)
	}
	if _, err := h.Touches(ctx, root, tip); !errors.Is(err, ErrHistorySelection) {
		t.Fatalf("range with an unloaded endpoint: %v", err)
	}
	if _, err := h.Page(ctx, page.Next); err != nil {
		t.Fatal(err)
	}
	index, err := h.Touches(ctx, root, tip)
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		path, commit string
		before       bool
		want         []string
	}{
		{"middle.txt", firstRename, false, []string{root, edited, firstRename, secondRename, deleted}},
		{"survivor.txt", deleted, true, []string{root, edited, firstRename, secondRename, deleted}},
		{"survivor.txt", tip, false, []string{recreated, merge}},
		{"copy.txt", tip, false, []string{copied}},
		{"mode", tip, false, []string{root, firstRename}},
		{"binary", tip, false, []string{root, firstRename}},
		{"revert", tip, false, []string{root, edited, secondRename, recreated}},
		{"absent", empty, false, nil},
	} {
		got, err := index.Match(ctx, []byte(test.path), test.commit, test.before)
		if err != nil || !slices.Equal(got, test.want) {
			t.Errorf("%s at %s: %v, %v; want %v", test.path, test.commit, got, err, test.want)
		}
	}
	limited, err := h.Touches(ctx, firstRename, secondRename)
	if err != nil {
		t.Fatal(err)
	}
	got, err := limited.Match(ctx, []byte("survivor.txt"), secondRename, false)
	if err != nil || !slices.Equal(got, []string{firstRename, secondRename}) {
		t.Fatalf("range with an external parent: %v, %v", got, err)
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := h.Touches(canceled, root, tip); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled metadata: %v", err)
	}
	if _, err := index.Match(canceled, []byte("binary"), tip, false); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled match: %v", err)
	}

	t.Run("cancel Git after it starts", func(t *testing.T) {
		dir := t.TempDir()
		wrapper := filepath.Join(dir, "block-diff-tree")
		started := filepath.Join(dir, "started")
		script := `#!/bin/sh
for arg do
	if test "$arg" = diff-tree; then
		: > "$RIBBON_STARTED"
		exec sleep 30
	fi
done
exec git "$@"
`
		if err := os.WriteFile(wrapper, []byte(script), 0700); err != nil {
			t.Fatal(err)
		}
		t.Setenv("RIBBON_STARTED", started)
		runner := Runner{Dir: r.Dir, Git: wrapper}
		history, err := OpenHistory(ctx, runner, tip)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := history.Page(ctx, ""); err != nil {
			t.Fatal(err)
		}
		run, cancel := context.WithCancel(ctx)
		defer cancel()
		finished := make(chan error, 1)
		go func() {
			result, err := history.Touches(run, tip, tip)
			if result != nil {
				err = fmt.Errorf("canceled walk returned an index")
			}
			finished <- err
		}()
		deadline := time.After(5 * time.Second)
		tick := time.NewTicker(5 * time.Millisecond)
		defer tick.Stop()
		for {
			if _, err := os.Stat(started); err == nil {
				cancel()
				break
			}
			select {
			case err := <-finished:
				t.Fatalf("walk ended before the wrapper started: %v", err)
			case <-deadline:
				t.Fatal("walk did not start")
			case <-tick.C:
			}
		}
		select {
		case err := <-finished:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("canceled walk: %v", err)
			}
		case <-deadline:
			t.Fatal("canceled walk remained blocked")
		}
	})
	t.Run("shallow boundary", func(t *testing.T) {
		r.git("update-ref", "refs/heads/main", tip)
		dir := t.TempDir()
		r.git("clone", "--quiet", "--depth=1", "file://"+r.Dir, dir)
		history, err := OpenHistory(ctx, Runner{Dir: dir}, "")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := history.Page(ctx, ""); err != nil {
			t.Fatal(err)
		}
		if _, err := history.Touches(ctx, tip, tip); !errors.Is(err, ErrHistoryParent) {
			t.Fatalf("shallow boundary: %v", err)
		}
	})
	t.Run("SHA-256", func(t *testing.T) {
		dir := t.TempDir()
		if _, _, err := r.gitRaw(dir, nil, "init", "--object-format=sha256", "--initial-branch=main"); err != nil {
			t.Skip("Git cannot initialize SHA-256 repositories")
		}
		repo := &testRepo{t: t, Dir: dir}
		id := repo.commit("root", map[string]string{"file": "text\n"})
		history, err := OpenHistory(ctx, repo.runner(), "")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := history.Page(ctx, ""); err != nil {
			t.Fatal(err)
		}
		index, err := history.Touches(ctx, id, id)
		if err != nil {
			t.Fatal(err)
		}
		got, err := index.Match(ctx, []byte("file"), id, false)
		if err != nil || !slices.Equal(got, []string{id}) || len(id) != 64 {
			t.Fatalf("SHA-256 root: %v, %v", got, err)
		}
	})
}

func TestTouchStream(t *testing.T) {
	ctx := context.Background()
	a, b := strings.Repeat("a", 40), strings.Repeat("b", 40)
	blob := strings.Repeat("c", 40)
	zero := strings.Repeat("0", 40)
	add := ":000000 100644 " + zero + " " + blob + " A\x00"
	move := ":100644 100644 " + blob + " " + blob + " R100\x00"
	copyRecord := ":100644 100644 " + blob + " " + blob + " C100\x00"
	path := "prefix/odd\xff\t\n"
	first := a + "\x00" + add + path + "\x00"
	data := first + b + "\x00" + move + path + "\x00moved\x00" + add + path + "\x00" +
		copyRecord + "moved\x00copy\x00"
	index, err := readTouchStream(strings.NewReader(data), []string{a, b}, touchBudget{int64(len(data)), 4096})
	if err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string][]string{path: {b}, "moved": {a, b}, "copy": {b}} {
		got, err := index.Match(ctx, []byte(name), b, false)
		if err != nil || !slices.Equal(got, want) {
			t.Errorf("%q matched %v, %v; want %v", name, got, err, want)
		}
	}
	exact := touchCommitCost + 256 + 4*len(path)
	if _, err := readTouchStream(strings.NewReader(first), []string{a}, touchBudget{int64(len(first)), exact}); err != nil {
		t.Fatalf("exact input and retained budget: %v", err)
	}
	for _, test := range []struct {
		name, input string
		ids         []string
		budget      touchBudget
		err         error
	}{
		{"mismatched order", data, []string{b, a}, touchBudget{4096, 4096}, ErrMismatch},
		{"truncated path", data[:len(data)-1], []string{a, b}, touchBudget{4096, 4096}, ErrTruncated},
		{"missing commit", first, []string{a, b}, touchBudget{4096, 4096}, ErrTruncated},
		{"input boundary between records", first + add + "next\x00", []string{a}, touchBudget{int64(len(first)), 4096}, ErrTouchLimit},
		{"retained budget", first, []string{a}, touchBudget{int64(len(first)), exact - 1}, ErrTouchLimit},
	} {
		t.Run(test.name, func(t *testing.T) {
			index, err := readTouchStream(strings.NewReader(test.input), test.ids, test.budget)
			if index != nil || !errors.Is(err, test.err) {
				t.Fatalf("index %v, error %v; want %v", index, err, test.err)
			}
		})
	}
}
