package gitdiff

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func historyCommit(t *testing.T, r *testRepo, tree, parent, subject string) string {
	t.Helper()
	args := []string{"commit-tree", tree, "-m", subject}
	if parent != "" {
		args = append(args, "-p", parent)
	}
	return r.git(args...)
}

func TestHistoryTip(t *testing.T) {
	ctx := context.Background()
	r := newRepo(t)
	if _, err := OpenHistory(ctx, r.runner(), ""); !errors.Is(err, ErrUnbornHistory) {
		t.Fatalf("unborn HEAD: %v", err)
	}
	a := r.commit("initial", map[string]string{"sub/a": "old\n"})
	b := r.commit("new version", map[string]string{"sub/a": "new\n"})
	r.git("tag", "-a", "-m", "release", "release", a)
	for _, tc := range []struct{ tip, id string }{{"", b}, {"HEAD", b}, {"main", b}, {"release", a}} {
		history, err := OpenHistory(ctx, Runner{Dir: filepath.Join(r.Dir, "sub")}, tc.tip)
		if err != nil || history.Tip() != tc.id {
			t.Fatalf("OpenHistory(%q) = %v, %v", tc.tip, history, err)
		}
	}
	if _, err := OpenHistory(ctx, r.runner(), "unavailable"); !errors.Is(err, ErrRevision) {
		t.Fatalf("invalid tip: %v", err)
	}
}

func TestHistoryPages(t *testing.T) {
	ctx := context.Background()
	r := newRepo(t)
	t.Setenv("GIT_AUTHOR_DATE", "2005-04-04T12:31:00Z")
	t.Setenv("GIT_COMMITTER_DATE", "2024-02-29T11:00:00Z")
	root := r.commit("root", map[string]string{"a": "root\n"})
	tree := r.git("rev-parse", root+"^{tree}")
	ids := []string{root}
	side := historyCommit(t, r, tree, root, "side only")
	for i := 1; i < 104; i++ {
		ids = append(ids, historyCommit(t, r, tree, ids[i-1], fmt.Sprintf("commit %d", i)))
	}
	t.Setenv("GIT_COMMITTER_DATE", "2024-02-28T11:00:00Z")
	subject := "<img src=outside>\tUnicode 🐙"
	pinned := r.git("commit-tree", tree, "-p", ids[len(ids)-1], "-p", side, "-m", subject)
	ids = append(ids, pinned)
	r.git("update-ref", "refs/heads/main", pinned)
	r.git("notes", "add", "-m", "secret note", pinned)
	r.write(".git/info/grafts", pinned+" "+side+"\n")

	history, err := OpenHistory(ctx, r.runner(), "main")
	if err != nil {
		t.Fatal(err)
	}
	r.git("update-ref", "refs/heads/main", side)
	if _, err := history.Page(ctx, ids[4]); !errors.Is(err, ErrHistoryCursor) {
		t.Fatalf("unissued cursor: %v", err)
	}
	page, err := history.Page(ctx, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Entries) != 100 || !page.HasEarlier || page.Next == "" || page.Boundary != "" {
		t.Fatalf("first page: %+v", page)
	}
	last := page.Entries[99]
	if last.ID != pinned || last.Subject != subject || last.Unix >= page.Entries[98].Unix {
		t.Fatalf("last entry: %+v", last)
	}
	if page.Entries[1].Unix != page.Entries[0].Unix {
		t.Fatal("equal timestamps were not retained")
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := history.Page(canceled, page.Next); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled page: %v", err)
	}
	earlier, err := history.Page(ctx, page.Next)
	if err != nil || earlier.HasEarlier || earlier.Next != "" || earlier.Boundary != "" {
		t.Fatalf("earlier page: %+v, %v", earlier, err)
	}
	var actual []string
	for _, entry := range append(earlier.Entries, page.Entries...) {
		actual = append(actual, entry.ID)
	}
	if !slices.Equal(actual, ids) {
		t.Fatalf("got %d entries in the wrong order", len(actual))
	}
	retry, err := history.Page(ctx, page.Next)
	if err != nil || !reflect.DeepEqual(retry, earlier) {
		t.Fatalf("retry: %+v, %v", retry, err)
	}

	t.Run("SHA-256", func(t *testing.T) {
		dir := t.TempDir()
		if _, _, err := r.gitRaw(dir, nil, "init", "--object-format=sha256", "--initial-branch=main"); err != nil {
			t.Skip("Git cannot initialize SHA-256 repositories")
		}
		repo := &testRepo{t: t, Dir: dir}
		id := repo.commit("SHA-256", nil)
		history, err := OpenHistory(ctx, repo.runner(), "")
		if err != nil {
			t.Fatal(err)
		}
		page, err := history.Page(ctx, "")
		if err != nil || len(page.Entries) != 1 || page.Entries[0].ID != id || len(id) != 64 {
			t.Fatalf("SHA-256 history: %+v, %v", page, err)
		}
	})
}

func TestHistoryBoundary(t *testing.T) {
	ctx := context.Background()
	for _, mode := range []string{"missing", "commit graph", "shallow"} {
		t.Run(mode, func(t *testing.T) {
			r := newRepo(t)
			a := r.commit("unavailable parent", map[string]string{"a": "a\n"})
			b := r.commit("boundary line one\nline two", map[string]string{"a": "b\n"})
			c := r.commit("tip", map[string]string{"a": "c\n"})
			if mode == "shallow" {
				dst := t.TempDir()
				r.git("clone", "--quiet", "--depth=2", "file://"+r.Dir, dst)
				r = &testRepo{t: t, Dir: dst}
			} else {
				if mode == "commit graph" {
					r.git("commit-graph", "write", "--reachable")
				}
				path := filepath.Join(r.Dir, ".git", "objects", a[:2], a[2:])
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
			}
			history, err := OpenHistory(ctx, r.runner(), "")
			if err != nil {
				t.Fatal(err)
			}
			page, err := history.Page(ctx, "")
			if err != nil || page.Next != "" || !page.HasEarlier || page.Boundary != b || len(page.Entries) != 2 {
				t.Fatalf("boundary page: %+v, %v", page, err)
			}
			if page.Entries[0].ID != b || page.Entries[1].ID != c ||
				page.Entries[0].Subject != "boundary line one line two" {
				t.Fatalf("readable history: %+v", page.Entries)
			}

			atBoundary, err := OpenHistory(ctx, r.runner(), b)
			if err != nil {
				t.Fatal(err)
			}
			only, err := atBoundary.Page(ctx, "")
			if err != nil || len(only.Entries) != 1 || only.Entries[0] != page.Entries[0] ||
				only.Boundary != b || !only.HasEarlier || only.Next != "" {
				t.Fatalf("boundary tip page: %+v, %v", only, err)
			}
		})
	}

	t.Run("bounded invalid UTF-8 subject", func(t *testing.T) {
		r := newRepo(t)
		root := r.commit("normal", nil)
		raw := r.git("cat-file", "commit", root)
		header, _, _ := strings.Cut(raw, "\n\n")
		message := append([]byte("subject \xff "), bytes.Repeat([]byte("x"), maxHeaderLine*2)...)
		out, stderr, err := r.gitRaw(r.Dir, append([]byte(header+"\n\n"), message...), "hash-object", "-t", "commit", "-w", "--stdin")
		if err != nil {
			t.Fatalf("write commit: %v: %s", err, stderr)
		}
		history, err := OpenHistory(ctx, r.runner(), strings.TrimSpace(string(out)))
		if err != nil {
			t.Fatal(err)
		}
		page, err := history.Page(ctx, "")
		if err != nil || len(page.Entries) != 1 || !strings.HasPrefix(page.Entries[0].Subject, "subject � ") ||
			len(page.Entries[0].Subject) > maxHeaderLine+2 {
			t.Fatalf("unexpected long subject: entries=%d err=%v", len(page.Entries), err)
		}
	})
}
