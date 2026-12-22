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
	r.git("tag", "-a", "-m", "tree tag", "tree-tag", "HEAD^{tree}")
	for _, tip := range []string{"unavailable", "HEAD^{tree}", "HEAD:sub", "tree-tag", "HEAD:sub/a"} {
		if _, err := OpenHistory(ctx, r.runner(), tip); !errors.Is(err, ErrRevision) {
			t.Errorf("invalid tip %q: %v", tip, err)
		}
	}
}

func TestHistoryDetails(t *testing.T) {
	ctx := context.Background()
	r := newRepo(t)
	t.Setenv("GIT_AUTHOR_NAME", "Author 🐙")
	t.Setenv("GIT_AUTHOR_EMAIL", "author@example.invalid")
	t.Setenv("GIT_AUTHOR_DATE", "2024-02-28T01:02:03+05:30")
	t.Setenv("GIT_COMMITTER_NAME", "Committer")
	t.Setenv("GIT_COMMITTER_EMAIL", "committer@example.invalid")
	t.Setenv("GIT_COMMITTER_DATE", "2024-02-28T04:05:06-03:30")
	root := r.commit("root", map[string]string{"a": "root\n"})
	tree := r.git("rev-parse", root+"^{tree}")
	commit := func(parent, message string) string {
		t.Helper()
		out, stderr, err := r.gitRaw(r.Dir, []byte(message), "commit-tree", tree, "-p", parent)
		if err != nil {
			t.Fatalf("commit-tree: %v: %s", err, stderr)
		}
		return strings.TrimSpace(string(out))
	}
	missingObject := "tree " + tree + "\nparent " + root +
		"\ncommitter Committer <committer@example.invalid> 1700000000 +0230\n\nMissing author\n"
	out, stderr, err := r.gitRaw(r.Dir, []byte(missingObject), "hash-object", "--literally", "-w", "-t", "commit", "--stdin")
	if err != nil {
		t.Fatalf("hash-object: %v: %s", err, stderr)
	}
	missing := strings.TrimSpace(string(out))
	message := "Subject <script>\n\nFirst line\n  Second line\n"
	id := commit(missing, message)
	invalidObject := "tree " + tree + "\nparent " + id +
		"\nauthor Author <author@example.invalid> 1700000000 -0000" +
		"\ncommitter Invalid\xff <committer@example.invalid> 1700000000 +0000\n\nInvalid\xff\n"
	out, stderr, err = r.gitRaw(r.Dir, []byte(invalidObject), "hash-object", "--literally", "-w", "-t", "commit", "--stdin")
	if err != nil {
		t.Fatalf("hash-object: %v: %s", err, stderr)
	}
	invalid := strings.TrimSpace(string(out))
	long := commit(invalid, strings.Repeat("x", 70<<10)+"\n")
	t.Setenv("GIT_AUTHOR_NAME", strings.Repeat("a", maxHeaderLine+100))
	longIdentity := commit(long, "An ordinary message\n")
	h, err := OpenHistory(ctx, r.runner(), longIdentity)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.Details(ctx, id); !errors.Is(err, ErrHistorySelection) {
		t.Fatalf("unloaded commit details: %v", err)
	}
	page, err := h.Page(ctx, "")
	if err != nil || len(page.Entries) != 6 || page.Entries[2].Committer != "Committer" ||
		page.Entries[3].Committer != "Invalid�" {
		t.Fatalf("page: %+v, %v", page, err)
	}
	got, err := h.Details(ctx, id)
	if err != nil || got.ID != id || got.Message != message || got.MessageTruncated ||
		got.Author.Name != "Author 🐙" || got.Author.Email != "author@example.invalid" || got.Author.Date != "2024-02-28T01:02:03+05:30" ||
		got.Committer.Name != "Committer" || got.Committer.Email != "committer@example.invalid" || got.Committer.Date != "2024-02-28T04:05:06-03:30" {
		t.Fatalf("details: %+v, %v", got, err)
	}
	got, err = h.Details(ctx, long)
	if err != nil || !got.MessageTruncated || len(got.Message) != 64<<10 || got.Author.Name != "Author 🐙" {
		t.Fatalf("long details: %d bytes, truncated %t: %v", len(got.Message), got.MessageTruncated, err)
	}
	got, err = h.Details(ctx, missing)
	if err != nil || got.Author != (HistoryIdentity{}) || got.Committer.Date != "2023-11-15T00:43:20+02:30" {
		t.Fatalf("missing author: %+v, %v", got, err)
	}
	got, err = h.Details(ctx, invalid)
	if err != nil || got.Message != "Invalid�\n" || got.Committer.Name != "Invalid�" ||
		got.Author.Date != "2023-11-14T22:13:20-00:00" || got.Committer.Date != "2023-11-14T22:13:20+00:00" {
		t.Fatalf("invalid text: %+v, %v", got, err)
	}
	got, err = h.Details(ctx, longIdentity)
	if err != nil || len(got.Author.Name) != maxHeaderLine || got.Message != "An ordinary message\n" {
		t.Fatalf("long identity: %d bytes, message %q: %v", len(got.Author.Name), got.Message, err)
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := h.Details(canceled, id); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled details: %v", err)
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
	if last.ID != pinned || last.Subject != subject || last.Committer == "" || last.Unix >= page.Entries[98].Unix {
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
				page.Entries[0].Subject != "boundary line one line two" || page.Entries[0].Committer != "Test Committer" {
				t.Fatalf("readable history: %+v", page.Entries)
			}
			details, err := history.Details(ctx, b)
			if err != nil || !slices.Equal(details.Parents, []string{a}) || details.Committer.Name != "Test Committer" || details.Message != "boundary line one\nline two\n" {
				t.Fatalf("boundary details: %+v, %v", details, err)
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

func TestHistoryScope(t *testing.T) {
	t.Run("boundaries", testHistoryComparisonsAtBoundaries)
	ctx := context.Background()
	r := newRepo(t)
	a := r.commit("baseline", map[string]string{"a": "baseline\n"})
	b := r.commit("one change", map[string]string{"a": "changed\n"})
	c := r.commit("another change", map[string]string{"a": "more\n"})
	d := r.commit("complete revert", map[string]string{"a": "baseline\n"})
	tree := r.git("rev-parse", d+"^{tree}")
	side := historyCommit(t, r, tree, a, "side only")
	merge := r.git("commit-tree", tree, "-p", d, "-p", side, "-m", "merge")
	history, err := OpenHistory(ctx, r.runner(), merge)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := history.Scope(ctx, b, d); !errors.Is(err, ErrHistorySelection) {
		t.Fatalf("unloaded range: %v", err)
	}
	if _, err := history.Page(ctx, ""); err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string][]string{a: {}, merge: {d, side}} {
		details, err := history.Details(ctx, id)
		if err != nil || !slices.Equal(details.Parents, want) {
			t.Fatalf("parents of %s: %v, %v, want %v", id, details.Parents, err, want)
		}
	}
	for _, tc := range []struct {
		first, last, before string
		emptyTree           bool
	}{{b, d, a, false}, {c, c, b, false}, {a, a, r.emptyTree(), true}, {merge, merge, d, false}} {
		scope, err := history.Scope(ctx, tc.first, tc.last)
		if err != nil || scope.Form != HistoryRange || scope.LeftEmpty != tc.emptyTree ||
			!slices.Equal(scope.DiffArgs(), []string{tc.before, tc.last}) {
			t.Fatalf("scope %s through %s: %+v, %v", tc.first, tc.last, scope, err)
		}
	}
	net, err := history.Scope(ctx, b, d)
	if err != nil {
		t.Fatal(err)
	}
	if net.Subject != "" {
		t.Fatalf("range inherited a single commit subject: %q", net.Subject)
	}
	if err := Read(ctx, net, func(*File) error { return errors.New("revert should leave no files") }); err != nil {
		t.Fatal(err)
	}
	for _, pair := range [][2]string{{d, b}, {b, side}, {"HEAD", d}, {a[:7], a}} {
		if _, err := history.Scope(ctx, pair[0], pair[1]); !errors.Is(err, ErrHistorySelection) {
			t.Errorf("invalid range %v: %v", pair, err)
		}
	}
}

func TestHistoryCounts(t *testing.T) {
	ctx := context.Background()
	r := newRepo(t)
	odd := "odd\tpath\n"
	a := r.commit("baseline", map[string]string{odd: "first\nsecond\n", "binary": "\x00original"})
	b := r.commit("add a line", map[string]string{odd: "first\nsecond\nthird\n"})
	r.git("mv", odd, "renamed\n")
	c := r.commit("rename", nil)
	d := r.commit("binary", map[string]string{"binary": "\x00new"})
	e := r.commit("empty", nil)
	r.git("config", "diff.renames", "false")
	r.git("config", "diff.algorithm", "histogram")
	history, err := OpenHistory(ctx, r.runner(), "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := history.Page(ctx, ""); err != nil {
		t.Fatal(err)
	}
	counts, err := history.Counts(ctx, []string{b, c, d, e, a})
	if err != nil || len(counts) != 5 {
		t.Fatalf("counts: %+v, %v", counts, err)
	}
	for i, want := range []struct {
		id    string
		add   int64
		known bool
	}{{b, 1, true}, {c, 0, true}, {d, 0, false}, {e, 0, true}, {a, 0, false}} {
		row := counts[i]
		if row.ID != want.id || (row.Additions != nil) != want.known || (row.Removals != nil) != want.known ||
			want.known && (*row.Additions != want.add || *row.Removals != 0) {
			t.Errorf("counts %d: %+v", i, row)
		}
	}
	for _, ids := range [][]string{{b, "HEAD"}, {b, b}} {
		if _, err := history.Counts(ctx, ids); !errors.Is(err, ErrHistorySelection) {
			t.Errorf("invalid counts batch: %v", err)
		}
	}

	t.Run("batch limit", func(t *testing.T) {
		tree := r.git("rev-parse", e+"^{tree}")
		tip := e
		var loaded []string
		for i := range MaxHistoryCountBatch + 1 {
			tip = historyCommit(t, r, tree, tip, fmt.Sprint("loaded ", i))
			loaded = append(loaded, tip)
		}
		history, err := OpenHistory(ctx, r.runner(), tip)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := history.Page(ctx, ""); err != nil {
			t.Fatal(err)
		}
		if _, err := history.Counts(ctx, loaded); !errors.Is(err, ErrHistorySelection) {
			t.Fatalf("oversized batch of loaded commits: %v", err)
		}
	})
}

func testHistoryComparisonsAtBoundaries(t *testing.T) {
	ctx := context.Background()
	for _, shallow := range []bool{false, true} {
		t.Run(fmt.Sprint("shallow=", shallow), func(t *testing.T) {
			r := newRepo(t)
			a := r.commit("parent", map[string]string{"file": "a\n"})
			b := r.commit("boundary", map[string]string{"file": "b\n"})
			c := r.commit("later", map[string]string{"file": "c\n"})
			if shallow {
				dst := t.TempDir()
				r.git("clone", "--quiet", "--depth=2", "file://"+r.Dir, dst)
				r = &testRepo{t: t, Dir: dst}
			} else if err := os.Remove(filepath.Join(r.Dir, ".git", "objects", a[:2], a[2:])); err != nil {
				t.Fatal(err)
			}
			history, err := OpenHistory(ctx, r.runner(), "")
			if err != nil {
				t.Fatal(err)
			}
			if _, err := history.Page(ctx, ""); err != nil {
				t.Fatal(err)
			}
			if _, err := history.Scope(ctx, b, c); !errors.Is(err, ErrHistoryParent) {
				t.Fatalf("boundary scope: %v", err)
			}
			later, err := history.Scope(ctx, c, c)
			if err != nil || later.Left != b || later.Right != c {
				t.Fatalf("later scope: %+v, %v", later, err)
			}
			counts, err := history.Counts(ctx, []string{b, c})
			if err != nil || len(counts) != 2 || counts[0].Additions != nil || counts[0].Removals != nil ||
				counts[1].Additions == nil || *counts[1].Additions != 1 || counts[1].Removals == nil || *counts[1].Removals != 1 {
				t.Fatalf("boundary counts: %+v, %v", counts, err)
			}
		})
	}
}
