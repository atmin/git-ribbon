package history

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/atmin/git-ribbon/internal/gitdiff"
)

func historyRepo(t *testing.T) (gitdiff.Runner, func(...string) string) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, "xdg"))
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	t.Setenv("GIT_AUTHOR_NAME", "History Test")
	t.Setenv("GIT_AUTHOR_EMAIL", "history@example.invalid")
	t.Setenv("GIT_COMMITTER_NAME", "History Test")
	t.Setenv("GIT_COMMITTER_EMAIL", "history@example.invalid")
	runner := gitdiff.Runner{Dir: t.TempDir()}
	git := func(args ...string) string {
		t.Helper()
		cmd := runner.Command(context.Background(), append([]string{"-c", "core.hooksPath=" + os.DevNull, "-c", "commit.gpgsign=false"}, args...)...)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v: %s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	git("init", "--quiet", "--initial-branch=main")
	return runner, git
}

func decodePacked(t *testing.T, data string, compressed bool, value any) {
	t.Helper()
	raw, err := base64.StdEncoding.DecodeString(data)
	if err != nil {
		t.Fatal(err)
	}
	var reader io.Reader = bytes.NewReader(raw)
	if compressed {
		gz, err := gzip.NewReader(reader)
		if err != nil {
			t.Fatal(err)
		}
		defer gz.Close()
		reader = gz
	}
	if err := json.NewDecoder(reader).Decode(value); err != nil {
		t.Fatal(err)
	}
}

func TestTouchTarget(t *testing.T) {
	store, session, ids := touchFixture(t)
	ctx := t.Context()
	first, last := ids[1], ids[3]
	scope, err := session.Scope(ctx, first, first)
	if err != nil {
		t.Fatal(err)
	}
	comparison, err := store.Build(ctx, scope, first, first)
	if err != nil {
		t.Fatal(err)
	}
	target, err := store.touchTarget(comparison.Key, 1, commitRange{first, last})
	if err != nil || target.path != "old\tname.bin" || target.commit != first || !target.before {
		t.Fatalf("deletion target: %+v, %v", target, err)
	}
	if _, err := store.Record(ctx, comparison.Key, 1); !errors.Is(err, ErrRecordOrdinal) {
		t.Fatalf("summary record: %v", err)
	}
	if _, err := store.touchTarget(comparison.Key, 20, commitRange{first, last}); !errors.Is(err, ErrRecordOrdinal) {
		t.Fatalf("unknown ordinal: %v", err)
	}
	scope, err = session.Scope(ctx, first, ids[2])
	if err != nil {
		t.Fatal(err)
	}
	subrange, err := store.Build(ctx, scope, first, ids[2])
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.touchTarget(subrange.Key, 1, commitRange{first, last}); !errors.Is(err, gitdiff.ErrHistorySelection) {
		t.Fatalf("strict subrange: %v", err)
	}
	if _, err := store.touchTarget(comparison.Key, 1, commitRange{first, last}); !errors.Is(err, ErrComparisonStale) {
		t.Fatalf("old key: %v", err)
	}
}

func touchFixture(t *testing.T) (*Comparisons, *gitdiff.History, []string) {
	t.Helper()
	runner, git := historyRepo(t)
	put := func(path, value string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(runner.Dir, path), []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	put("keep.txt", "before\n")
	put("old\tname.bin", "old\x00contents")
	git("add", ".")
	git("commit", "-qm", "root")
	ids := []string{git("rev-parse", "HEAD")}
	git("rm", "old\tname.bin")
	for i, value := range []string{"delete", "edit", "again"} {
		put("keep.txt", value+"\n")
		if i >= 1 {
			put("other.txt", value+"\n")
		}
		git("add", ".")
		git("commit", "-qm", value)
		ids = append(ids, git("rev-parse", "HEAD"))
	}
	session, err := gitdiff.OpenHistory(t.Context(), runner, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := session.Page(t.Context(), ""); err != nil {
		t.Fatal(err)
	}
	store := NewComparisons(t.TempDir())
	t.Cleanup(func() { _ = store.Close() })
	return store, session, ids
}

func TestComparison(t *testing.T) {
	ctx := context.Background()
	runner, git := historyRepo(t)
	put := func(path, value string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(runner.Dir, path), []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	picture := func(c color.NRGBA) string {
		t.Helper()
		img := image.NewNRGBA(image.Rect(0, 0, 1, 1))
		img.SetNRGBA(0, 0, c)
		var b bytes.Buffer
		if err := png.Encode(&b, img); err != nil {
			t.Fatal(err)
		}
		return b.String()
	}
	lines := strings.Repeat("common line\n", 10001)
	put("guide.txt", "old\n")
	put("long.txt", lines+"old\n")
	put("data.bin", "\x00old")
	put("sample.png", picture(color.NRGBA{R: 5, A: 255}))
	git("add", ".")
	git("commit", "-qm", "before")
	put("guide.txt", "new\n")
	put("long.txt", lines+"new\n")
	put("data.bin", "\x00new")
	put("sample.png", picture(color.NRGBA{R: 250, A: 255}))
	git("commit", "-qam", "after")
	edit := git("rev-parse", "HEAD")
	git("commit", "-qm", "empty", "--allow-empty")
	empty := git("rev-parse", "HEAD")

	session, err := gitdiff.OpenHistory(ctx, runner, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := session.Page(ctx, ""); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	store := NewComparisons(dir)
	t.Cleanup(func() { _ = store.Close() })
	scope, err := session.Scope(ctx, edit, edit)
	if err != nil {
		t.Fatal(err)
	}
	index, err := store.Build(ctx, scope, edit, edit)
	if err != nil || index.Empty || index.Key == "" || index.Counts != nil {
		t.Fatalf("index = %+v, %v", index, err)
	}
	var packed struct{ Files []gitdiff.FileInfo }
	decodePacked(t, index.Index, false, &packed)
	if len(packed.Files) != 4 {
		t.Fatalf("files = %+v", packed.Files)
	}
	kinds := map[string]string{"data.bin": "summary", "guide.txt": "full", "long.txt": "excerpt", "sample.png": "image"}
	for i, file := range packed.Files {
		if file.Ordinal != i || file.Kind != kinds[file.NewName] {
			t.Fatalf("unexpected file %+v", file)
		}
		data, err := store.Record(ctx, index.Key, i)
		if file.Kind == "summary" {
			if !errors.Is(err, ErrRecordOrdinal) {
				t.Fatalf("summary record: %v", err)
			}
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		var record map[string]any
		decodePacked(t, data, true, &record)
		if record["newName"] != file.NewName {
			t.Fatalf("record ordinal %d names %v", i, record["newName"])
		}
	}
	for _, ordinal := range []int{-1, 4} {
		if _, err := store.Record(ctx, index.Key, ordinal); !errors.Is(err, ErrRecordOrdinal) {
			t.Errorf("ordinal %d: %v", ordinal, err)
		}
	}
	scope, err = session.Scope(ctx, empty, empty)
	if err != nil {
		t.Fatal(err)
	}
	next, err := store.Build(ctx, scope, empty, empty)
	if err != nil || !next.Empty || next.Counts == nil || *next.Counts != (gitdiff.Counts{}) || next.Key == index.Key {
		t.Fatalf("empty index = %+v, %v", next, err)
	}
	if _, err := store.Record(ctx, index.Key, 1); !errors.Is(err, ErrComparisonStale) {
		t.Fatalf("old comparison record: %v", err)
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) != 0 {
		t.Fatalf("empty comparison spooled a file: %v, %v", files, err)
	}
}

func TestComparisonLifetime(t *testing.T) {
	t.Run("Git cancellation", testComparisonGitCancellation)
	t.Run("retry cleanup", testComparisonCleanup)
	ctx := context.Background()
	dir := t.TempDir()
	store := NewComparisons(dir)
	t.Cleanup(func() { _ = store.Close() })
	file := func(value string) gitdiff.Prepared {
		return gitdiff.Prepared{
			Info:   gitdiff.FileInfo{Kind: "full", Changes: 1, Counts: &gitdiff.Counts{Additions: 1}},
			Record: &gitdiff.Record{Original: value},
		}
	}
	first, err := store.build(ctx, gitdiff.Scope{}, &packedComparison{}, func(visit func(gitdiff.Prepared) error) error {
		return visit(file("one"))
	})
	if err != nil || first.Counts == nil || first.Counts.Additions != 1 {
		t.Fatalf("first build: %+v, %v", first, err)
	}
	onDisk, err := os.ReadDir(dir)
	if err != nil || len(onDisk) != 1 {
		t.Fatalf("spool: %v, %v", onDisk, err)
	}
	info, err := onDisk[0].Info()
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("spool permissions: %v, %v", info, err)
	}
	blocked := make(chan struct{})
	release := make(chan struct{})
	failed := errors.New("stop after emitting")
	result := make(chan error, 1)
	go func() {
		_, err := store.build(ctx, gitdiff.Scope{}, &packedComparison{}, func(visit func(gitdiff.Prepared) error) error {
			err := visit(file("discarded"))
			close(blocked)
			if err != nil {
				return err
			}
			<-release
			return failed
		})
		result <- err
	}()
	// The second build is still running when the first record is read.
	<-blocked
	_, readErr := store.Record(ctx, first.Key, 0)
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	_, waitingErr := store.Build(canceled, gitdiff.Scope{}, "", "")
	close(release)
	if readErr != nil || !errors.Is(waitingErr, context.Canceled) {
		t.Fatalf("read completed comparison or cancel queued build: %v, %v", readErr, waitingErr)
	}
	if err := <-result; !errors.Is(err, failed) {
		t.Fatalf("failed build: %v", err)
	}
	if _, err := store.Record(ctx, first.Key, 0); err != nil {
		t.Fatal(err)
	}
	during, cancel := context.WithCancel(ctx)
	defer cancel()
	if _, err := store.build(during, gitdiff.Scope{}, &packedComparison{}, func(visit func(gitdiff.Prepared) error) error {
		err := visit(file("canceled after writing"))
		cancel()
		return err
	}); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled build: %v", err)
	}
	if spools, err := os.ReadDir(dir); err != nil || len(spools) != 1 || spools[0].Name() != onDisk[0].Name() {
		t.Fatalf("discard failed and canceled spools: %v, %v", spools, err)
	}
	type buildResult struct {
		index ComparisonIndex
		err   error
	}
	ready := make(chan struct{})
	done := make(chan buildResult, 1)
	store.mu.RLock()
	go func() {
		index, err := store.build(ctx, gitdiff.Scope{}, &packedComparison{}, func(visit func(gitdiff.Prepared) error) error {
			defer close(ready)
			return visit(file("two"))
		})
		done <- buildResult{index, err}
	}()
	<-ready
	active := store.active
	if active.key != first.Key {
		store.mu.RUnlock()
		t.Fatalf("published before the active read finished: %q", active.key)
	}
	span := active.spans[0]
	byteRecord := make([]byte, span.size)
	_, readErr = active.file.ReadAt(byteRecord, span.offset)
	store.mu.RUnlock()
	if readErr != nil {
		t.Fatal(readErr)
	}
	var oldRecord gitdiff.Record
	decodePacked(t, string(byteRecord), true, &oldRecord)
	if oldRecord.Original != "one" {
		t.Fatalf("original record during replacement: %q", oldRecord.Original)
	}
	built := <-done
	next, err := built.index, built.err
	if err != nil || next.Key == first.Key {
		t.Fatalf("replacement build: %+v, %v", next, err)
	}
	data, err := store.Record(ctx, next.Key, 0)
	if err != nil {
		t.Fatal(err)
	}
	var record gitdiff.Record
	decodePacked(t, data, true, &record)
	if record.Original != "two" {
		t.Fatalf("replacement record: %q", record.Original)
	}
	if _, err := store.Record(ctx, first.Key, 0); !errors.Is(err, ErrComparisonStale) {
		t.Fatalf("replaced record: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) != 0 {
		t.Fatalf("spool not removed: %v, %v", files, err)
	}
}

func testComparisonGitCancellation(t *testing.T) {
	dir := t.TempDir()
	fake := filepath.Join(dir, "git")
	started := filepath.Join(dir, "started")
	script := `#!/bin/sh
printf ':100644 100644 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb M\000guide\000\000diff --git a/guide b/guide\n--- a/guide\n+++ b/guide\n@@ -1 +1 @@\n-old'
: > "$RIBBON_STARTED"
exec sleep 30
`
	if err := os.WriteFile(fake, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	store := NewComparisons(t.TempDir())
	t.Cleanup(func() { _ = store.Close() })
	scope := gitdiff.Scope{Form: gitdiff.HistoryRange, Runner: gitdiff.Runner{
		Git: fake, Dir: dir, Env: []string{"RIBBON_STARTED=" + started},
	}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	finished := make(chan error, 1)
	go func() {
		_, err := store.Build(ctx, scope, "", "")
		finished <- err
	}()
	tick := time.NewTicker(5 * time.Millisecond)
	defer tick.Stop()
	for {
		if _, err := os.Stat(started); err == nil {
			cancel()
			break
		}
		select {
		case err := <-finished:
			t.Fatalf("Git did not start streaming: %v", err)
		case <-ctx.Done():
			t.Fatal("Git did not start streaming")
		case <-tick.C:
		}
	}
	if err := <-finished; !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled Git patch: %v", err)
	}
}

func testComparisonCleanup(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	store := NewComparisons(dir)
	t.Cleanup(func() { _ = store.Close() })
	if _, err := store.build(ctx, gitdiff.Scope{}, &packedComparison{}, func(visit func(gitdiff.Prepared) error) error {
		return visit(gitdiff.Prepared{
			Info: gitdiff.FileInfo{Kind: "full", Changes: 1}, Record: &gitdiff.Record{Original: "data"},
		})
	}); err != nil {
		t.Fatal(err)
	}
	path := store.active.path
	if err := os.Rename(path, path+".moved"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	child := filepath.Join(path, "blocked")
	if err := os.WriteFile(child, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := store.build(ctx, gitdiff.Scope{}, &packedComparison{}, func(func(gitdiff.Prepared) error) error { return nil }); err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err == nil {
		t.Fatal("Close omitted an unresolved cleanup error")
	}
	if err := os.Remove(child); err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("Close did not retry removal: %v", err)
	}
}
