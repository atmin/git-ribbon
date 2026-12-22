package gitdiff

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
)

// blob makes bytes that Git treats as binary.
func blob(s string) string { return "\x00" + s }

func present(data string) binarySide {
	return binarySide{Present: true, Size: int64(len(data)), Data: []byte(data)}
}

var absentSide = binarySide{Size: -1}

func refused(reason string) binarySide { return binarySide{Present: true, Size: -1, Reason: reason} }

type pair struct{ old, new binarySide }

// drain reads every section, as Prepare does before it asks for sources.
func drain(f *File) error {
	for {
		if _, err := f.Next(); err == io.EOF {
			return nil
		} else if err != nil {
			return err
		}
	}
}

// sourcesOf reads the sources of every file in the scope. between runs once
// the sections are read and before the bytes are, so it can change the tree.
func sourcesOf(t *testing.T, s Scope, limit int64, between func(*File)) map[string]pair {
	t.Helper()
	got := map[string]pair{}
	err := Read(context.Background(), s, func(f *File) error {
		if err := drain(f); err != nil {
			return err
		}
		if between != nil {
			between(f)
		}
		o, n, err := binarySources(context.Background(), s, f, limit)
		got[string(f.NewPath)] = pair{o, n}
		return err
	})
	if err != nil {
		t.Fatalf("Read: %v", err)
	}
	return got
}

func newRepoSHA256(t *testing.T) *testRepo {
	t.Helper()
	isolateGit(t)
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	r := &testRepo{t: t, Dir: dir}
	r.git("init", "--quiet", "--initial-branch=main", "--object-format=sha256")
	r.git("config", "commit.gpgsign", "false")
	return r
}

func TestBinarySources(t *testing.T) {
	const limit = 1 << 20
	t.Run("comparisons", func(t *testing.T) {
		tests := []struct {
			name  string
			setup func(r *testRepo) []string
			want  map[string]pair
		}{
			{"working compares against staged bytes", func(r *testRepo) []string {
				r.commit("base", map[string]string{"a.bin": blob("v1")})
				r.write("a.bin", blob("v2"))
				r.git("add", "a.bin")
				r.write("a.bin", blob("v3"))
				return nil
			}, map[string]pair{"a.bin": {present(blob("v2")), present(blob("v3"))}}},
			{"staged ignores the working file", func(r *testRepo) []string {
				r.commit("base", map[string]string{"a.bin": blob("v1")})
				r.write("a.bin", blob("v2"))
				r.git("add", "a.bin")
				r.write("a.bin", blob("v3"))
				return []string{"--staged"}
			}, map[string]pair{"a.bin": {present(blob("v1")), present(blob("v2"))}}},
			{"combined working changes", func(r *testRepo) []string {
				r.commit("base", map[string]string{"a.bin": blob("v1")})
				r.write("a.bin", blob("v2"))
				r.git("add", "a.bin")
				r.write("a.bin", blob("v3"))
				return []string{"HEAD"}
			}, map[string]pair{"a.bin": {present(blob("v1")), present(blob("v3"))}}},
			{"ordinary commit", func(r *testRepo) []string {
				r.commit("base", map[string]string{"a.bin": blob("v1")})
				r.commit("next", map[string]string{"a.bin": blob("v2")})
				return []string{"HEAD^!"}
			}, map[string]pair{"a.bin": {present(blob("v1")), present(blob("v2"))}}},
			{"range", func(r *testRepo) []string {
				r.commit("base", map[string]string{"a.bin": blob("v1")})
				r.git("branch", "base")
				r.commit("next", map[string]string{"a.bin": blob("v2")})
				return []string{"base...HEAD"}
			}, map[string]pair{"a.bin": {present(blob("v1")), present(blob("v2"))}}},
			{"unborn HEAD", func(r *testRepo) []string {
				r.write("a.bin", blob("v1"))
				r.git("add", "a.bin")
				r.write("a.bin", blob("v2"))
				return nil
			}, map[string]pair{"a.bin": {present(blob("v1")), present(blob("v2"))}}},
			{"working deletion", func(r *testRepo) []string {
				r.commit("base", map[string]string{"a.bin": blob("v1")})
				if err := os.Remove(filepath.Join(r.Dir, "a.bin")); err != nil {
					t.Fatal(err)
				}
				return nil
			}, map[string]pair{"a.bin": {present(blob("v1")), absentSide}}},
			{"staged rename", func(r *testRepo) []string {
				r.commit("base", map[string]string{"a.bin": blob("v1")})
				r.git("mv", "a.bin", "b.bin")
				return []string{"--staged"}
			}, map[string]pair{"b.bin": {present(blob("v1")), present(blob("v1"))}}},
			{"non-UTF-8 path", func(r *testRepo) []string {
				r.cacheinfo("100644", "caf\xe9.bin", blob("v1"))
				return []string{"--cached"}
			}, map[string]pair{"caf\xe9.bin": {absentSide, present(blob("v1"))}}},
			{"executable and link modes", func(r *testRepo) []string {
				r.cacheinfo("100755", "run.bin", blob("v1"))
				r.cacheinfo("120000", "link", "run.bin")
				return []string{"--cached"}
			}, map[string]pair{
				"run.bin": {absentSide, present(blob("v1"))},
				"link":    {absentSide, refused(ReasonPreviewMode)},
			}},
		}
		for _, tc := range tests {
			t.Run(tc.name, func(t *testing.T) {
				r := newRepo(t)
				s := r.scope(tc.setup(r)...)
				if got := sourcesOf(t, s, limit, nil); !reflect.DeepEqual(got, tc.want) {
					t.Fatalf("got %+v\nwant %+v", got, tc.want)
				}
			})
		}
	})

	t.Run("history of a root commit", func(t *testing.T) {
		r := newRepo(t)
		root := r.commit("base", map[string]string{"a.bin": blob("v1")})
		ctx := context.Background()
		history, err := OpenHistory(ctx, r.runner(), root)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := history.Page(ctx, ""); err != nil {
			t.Fatal(err)
		}
		scope, err := history.Scope(ctx, root, root)
		if err != nil {
			t.Fatal(err)
		}
		want := map[string]pair{"a.bin": {absentSide, present(blob("v1"))}}
		if got := sourcesOf(t, scope, limit, nil); !reflect.DeepEqual(got, want) {
			t.Fatalf("root: got %+v, want %+v", got, want)
		}
	})

	t.Run("whitespace filters verify working images against the patch", func(t *testing.T) {
		r := newRepo(t)
		before := string(pngHeader(3, 2))
		after := string(pngHeader(4, 2))
		r.commit("base", map[string]string{"image.png": before})
		r.write("image.png", after)
		hash := r.git("hash-object", "image.png")
		if _, _, err := r.gitRaw(r.Dir, nil, "cat-file", "-e", hash); err == nil {
			t.Fatal("working image has a stored blob")
		}
		scope := r.scope("-w")
		want := map[string]pair{"image.png": {present(before), present(after)}}
		if got := sourcesOf(t, scope, limit, nil); !reflect.DeepEqual(got, want) {
			t.Errorf("working image: got %+v, want %+v", got, want)
		}
		ctx := context.Background()
		err := Read(ctx, scope, func(f *File) error {
			if err := drain(f); err != nil {
				return err
			}
			r.write("image.png", before)
			old, new, err := binarySources(ctx, scope, f, limit)
			want := pair{present(before), refused(ReasonUnverified)}
			if got := (pair{old, new}); !reflect.DeepEqual(got, want) {
				t.Errorf("intervening edit: got %+v, want %+v", got, want)
			}
			return err
		})
		if !errors.Is(err, ErrMismatch) {
			t.Errorf("intervening edit: Read returned %v, want ErrMismatch", err)
		}
	})

	t.Run("SHA-256", func(t *testing.T) {
		r := newRepoSHA256(t)
		r.commit("base", map[string]string{"a.bin": blob("v1")})
		r.write("a.bin", blob("v2"))
		want := map[string]pair{"a.bin": {present(blob("v1")), present(blob("v2"))}}
		if got := sourcesOf(t, r.scope(), limit, nil); !reflect.DeepEqual(got, want) {
			t.Fatalf("working: got %+v", got)
		}
		r.git("add", "a.bin")
		if got := sourcesOf(t, r.scope("--staged"), limit, nil); !reflect.DeepEqual(got, want) {
			t.Fatalf("staged: got %+v", got)
		}
	})

	t.Run("SHA-256 rejects a prefix", func(t *testing.T) {
		r := newRepoSHA256(t)
		r.commit("base", map[string]string{"a.bin": blob("v1")})
		id := r.git("rev-parse", "HEAD:a.bin")
		zero := strings.Repeat("0", 64)
		tests := []struct {
			name string
			file File
			want pair
		}{
			{"blob", File{OldMode: "100644", NewMode: "000000", OldID: id[:40]}, pair{refused(ReasonUnavailable), absentSide}},
			{"working", File{OldMode: "000000", NewMode: "100644", NewID: zero, rightID: id[:40], NewPath: []byte("a.bin")}, pair{absentSide, refused(ReasonUnavailable)}},
			{"control", File{OldMode: "100644", NewMode: "000000", OldID: id}, pair{present(blob("v1")), absentSide}},
		}
		for _, tc := range tests {
			o, n, err := binarySources(context.Background(), r.scope(), &tc.file, limit)
			if got := (pair{o, n}); err != nil || !reflect.DeepEqual(got, tc.want) {
				t.Errorf("%s: got %+v, %v\nwant %+v", tc.name, got, err, tc.want)
			}
		}
	})

	t.Run("path replaced after the descriptor opened", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "a.bin")
		overwrite(t, path, blob("v1"))
		root, err := os.OpenRoot(dir)
		if err != nil {
			t.Fatal(err)
		}
		defer root.Close()
		parts := []string{"a.bin"}
		chain, err := lstatChain(root, parts)
		if err != nil {
			t.Fatal(err)
		}
		f, err := root.Open("a.bin")
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		before, err := f.Stat()
		if err != nil {
			t.Fatal(err)
		}
		if err := stable(root, parts, chain, f, before); err != nil {
			t.Fatalf("unchanged file: %v", err)
		}
		// Same bytes, size, mode and time; only the inode differs.
		overwrite(t, filepath.Join(dir, "new"), blob("v1"))
		if err := os.Chtimes(filepath.Join(dir, "new"), before.ModTime(), before.ModTime()); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(filepath.Join(dir, "new"), path); err != nil {
			t.Fatal(err)
		}
		if err := stable(root, parts, chain, f, before); !errors.Is(err, errUnsafe) {
			t.Fatalf("replaced path: got %v, want errUnsafe", err)
		}
	})

	t.Run("right ID", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{"a.bin": blob("v1"), "b.txt": "one\n", "c.txt": "gone\n"})
		r.write("a.bin", blob("v2"))
		r.write("b.txt", "two\n")
		remove(t, filepath.Join(r.Dir, "c.txt"))
		hash := func(s string) string {
			out, _, err := r.gitRaw(r.Dir, []byte(s), "hash-object", "--stdin")
			if err != nil {
				t.Fatal(err)
			}
			return strings.TrimSpace(string(out))
		}
		want := map[string]string{"a.bin": hash(blob("v2")), "b.txt": hash("two\n"), "c.txt": ""}
		err := Read(context.Background(), r.scope(), func(f *File) error {
			if err := drain(f); err != nil {
				return err
			}
			if w := want[string(f.NewPath)]; f.rightID != w {
				t.Errorf("%s: right ID %q, want %q", f.NewPath, f.rightID, w)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	})

	t.Run("working file that cannot be trusted", func(t *testing.T) {
		tests := []struct {
			name   string
			change func(t *testing.T, dir string)
			want   binarySide
			limit  int64
			nested bool // the file sits in the directory d
		}{
			{"growth", func(t *testing.T, dir string) { appendTo(t, filepath.Join(dir, "a.bin"), "more") }, refused(ReasonUnverified), limit, false},
			{"overwrite in place", func(t *testing.T, dir string) { overwrite(t, filepath.Join(dir, "a.bin"), blob("v9")) }, refused(ReasonUnverified), limit, false},
			{"growth past the limit", func(t *testing.T, dir string) { appendTo(t, filepath.Join(dir, "a.bin"), "more") },
				binarySide{Present: true, Size: int64(len(blob("v2")) + 4), Reason: ReasonWorkingSize}, int64(len(blob("v2"))), false},
			{"removed", func(t *testing.T, dir string) { remove(t, filepath.Join(dir, "a.bin")) }, refused(ReasonUnavailable), limit, false},
			{"directory", func(t *testing.T, dir string) {
				remove(t, filepath.Join(dir, "a.bin"))
				mkdir(t, filepath.Join(dir, "a.bin"))
			}, refused(ReasonUnavailable), limit, false},
			{"named pipe", func(t *testing.T, dir string) {
				remove(t, filepath.Join(dir, "a.bin"))
				if err := syscall.Mkfifo(filepath.Join(dir, "a.bin"), 0o644); err != nil {
					t.Fatal(err)
				}
			}, refused(ReasonUnavailable), limit, false},
			{"link to the same bytes", func(t *testing.T, dir string) {
				data, err := os.ReadFile(filepath.Join(dir, "a.bin"))
				if err != nil {
					t.Fatal(err)
				}
				remove(t, filepath.Join(dir, "a.bin"))
				overwrite(t, filepath.Join(dir, "target"), string(data))
				if err := os.Symlink("target", filepath.Join(dir, "a.bin")); err != nil {
					t.Fatal(err)
				}
			}, refused(ReasonUnavailable), limit, false},
			{"link in a parent", func(t *testing.T, dir string) {
				if err := os.Rename(filepath.Join(dir, "d"), filepath.Join(dir, "moved")); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink("moved", filepath.Join(dir, "d")); err != nil {
					t.Fatal(err)
				}
			}, refused(ReasonUnavailable), limit, true},
		}
		for _, tc := range tests {
			t.Run(tc.name, func(t *testing.T) {
				r := newRepo(t)
				path := "a.bin"
				if tc.nested {
					path = "d/a.bin"
				}
				r.commit("base", map[string]string{path: blob("v1")})
				r.write(path, blob("v2"))
				got := sourcesOf(t, r.scope(), tc.limit, func(*File) { tc.change(t, r.Dir) })
				want := map[string]pair{path: {present(blob("v1")), tc.want}}
				if !reflect.DeepEqual(got, want) {
					t.Fatalf("got %+v\nwant %+v", got, want)
				}
			})
		}
	})

	t.Run("limits", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{"a.bin": blob("0123456789")})
		r.commit("next", map[string]string{"a.bin": blob("x")})
		oldID := r.git("rev-parse", "HEAD~1:a.bin")
		git, log := recorder(t)
		s := r.scope("HEAD^!")
		s.Runner.Git = git
		s.Runner.Env = []string{"RIBBON_LOG=" + log}
		want := pair{
			binarySide{Present: true, Size: int64(len(blob("0123456789"))), Reason: ReasonPreviewSize},
			present(blob("x")),
		}
		if got := sourcesOf(t, s, int64(len(blob("0123456789")))-1, nil)["a.bin"]; !reflect.DeepEqual(got, want) {
			t.Fatalf("got %+v\nwant %+v", got, want)
		}
		calls, err := os.ReadFile(log)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(calls), "cat-file blob "+oldID) {
			t.Fatalf("read the body of the oversized blob:\n%s", calls)
		}
		if !strings.Contains(string(calls), "cat-file -s "+oldID) {
			t.Fatalf("no size check:\n%s", calls)
		}
	})

	t.Run("missing proof", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{"a.bin": blob("v1")})
		realID := r.git("rev-parse", "HEAD:a.bin")
		zero, other := strings.Repeat("0", 40), strings.Repeat("a", 40)
		noGit := r.scope()
		noGit.Runner.Git = filepath.Join(t.TempDir(), "no-git")
		tests := []struct {
			name  string
			scope Scope
			file  File
			want  pair
		}{
			{"missing Git for a blob", noGit, File{OldMode: "100644", NewMode: "000000", OldID: realID},
				pair{refused(ReasonUnavailable), absentSide}},
			{"missing Git for a working file", noGit, File{OldMode: "000000", NewMode: "100644", NewID: zero, rightID: realID, NewPath: []byte("a.bin")},
				pair{absentSide, refused(ReasonUnavailable)}},
			{"unknown working ID", r.scope(), File{OldMode: "100644", NewMode: "100644", OldID: realID, NewID: zero, NewPath: []byte("a.bin")},
				pair{present(blob("v1")), refused(ReasonUnavailable)}},
			{"zero ID in the index", r.scope("--staged"), File{OldMode: "100644", NewMode: "100644", OldID: realID, NewID: zero, rightID: realID, NewPath: []byte("a.bin")},
				pair{present(blob("v1")), refused(ReasonUnavailable)}},
			{"zero old ID", r.scope(), File{OldMode: "100644", NewMode: "000000", OldID: zero},
				pair{refused(ReasonUnavailable), absentSide}},
			{"malformed ID", r.scope(), File{OldMode: "100644", NewMode: "000000", OldID: "abc"},
				pair{refused(ReasonUnavailable), absentSide}},
			{"missing object", r.scope(), File{OldMode: "100644", NewMode: "000000", OldID: other},
				pair{refused(ReasonUnavailable), absentSide}},
			{"working ID of the wrong width", r.scope(), File{OldMode: "000000", NewMode: "100644", NewID: zero, rightID: "abc", NewPath: []byte("a.bin")},
				pair{absentSide, refused(ReasonUnavailable)}},
			{"path escapes the root", r.scope(), File{OldMode: "000000", NewMode: "100644", NewID: zero, rightID: realID, NewPath: []byte("../a.bin")},
				pair{absentSide, refused(ReasonUnavailable)}},
			{"absolute path", r.scope(), File{OldMode: "000000", NewMode: "100644", NewID: zero, rightID: realID, NewPath: []byte("/a.bin")},
				pair{absentSide, refused(ReasonUnavailable)}},
		}
		for _, tc := range tests {
			t.Run(tc.name, func(t *testing.T) {
				o, n, err := binarySources(context.Background(), tc.scope, &tc.file, limit)
				if err != nil {
					t.Fatal(err)
				}
				if got := (pair{o, n}); !reflect.DeepEqual(got, tc.want) {
					t.Fatalf("got %+v\nwant %+v", got, tc.want)
				}
			})
		}
	})

	t.Run("cancellation", func(t *testing.T) {
		r := newRepo(t)
		r.commit("base", map[string]string{"a.bin": blob("v1")})
		r.write("a.bin", blob("v2"))
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		for _, args := range [][]string{nil, {"HEAD"}} {
			s := r.scope(args...)
			err := Read(context.Background(), s, func(f *File) error {
				_, _, err := binarySources(ctx, s, f, limit)
				return err
			})
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("%v: got %v, want cancellation", args, err)
			}
		}
	})
}

func appendTo(t *testing.T, path, text string) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(text); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
}

func overwrite(t *testing.T, path, text string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(text), 0o644); err != nil {
		t.Fatal(err)
	}
}

func remove(t *testing.T, path string) {
	t.Helper()
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
}

func mkdir(t *testing.T, path string) {
	t.Helper()
	if err := os.Mkdir(path, 0o755); err != nil {
		t.Fatal(err)
	}
}

func TestPrepareImages(t *testing.T) {
	r := newRepo(t)
	pngA, pngB, gifA := pngHeader(3, 2), pngHeader(4, 2), gifBytes(4, 3, rect{0, 0, 4, 3})
	// A NUL after the first 8000 bytes shows up in a text patch, after Classify counted lines.
	lateOld, lateNew := strings.Repeat("line\n", 2000)+"x\n", strings.Repeat("line\n", 2000)+"y\x00\n"
	r.commit("base", map[string]string{
		"mod.png": string(pngA), "gone.png": string(pngA), "huge.png": string(pngA), "mix.png": string(pngA), "text.txt": "one\n",
		"late.bin": lateOld,
	})
	remove(t, filepath.Join(r.Dir, "gone.png"))
	r.commit("next", map[string]string{
		"mod.png": string(pngB), "new.gif": string(gifA), "data.bin": "\x00\x01", "huge.png": string(pngHeader(4001, 4000)),
		"mix.png": "\x00plain", "text.txt": "two\n", "late.bin": lateNew,
	})

	size := func(b []byte) *int64 { n := int64(len(b)); return &n }
	png := func(b []byte, w, h int) *SideInfo {
		return &SideInfo{Size: size(b), Format: "png", Width: w, Height: h}
	}
	huge := pngHeader(4001, 4000)
	tests := []struct {
		name     string
		kind     string
		reason   string
		binary   *BinaryInfo
		old, new []byte // the bodies of an image record
	}{
		{"mod.png", "image", "", &BinaryInfo{png(pngA, 3, 2), png(pngB, 4, 2)}, pngA, pngB},
		{"new.gif", "image", "", &BinaryInfo{nil, &SideInfo{Size: size(gifA), Format: "gif", Width: 4, Height: 3, Frames: 1}}, nil, gifA},
		{"gone.png", "image", "", &BinaryInfo{png(pngA, 3, 2), nil}, pngA, nil},
		{"data.bin", "summary", ReasonBinary, &BinaryInfo{nil, &SideInfo{Size: size([]byte("\x00\x01"))}}, nil, nil},
		{"huge.png", "summary", "new side: " + ReasonImageSize, &BinaryInfo{png(pngA, 3, 2), &SideInfo{Size: size(huge)}}, nil, nil},
		{"mix.png", "summary", ReasonBinary, &BinaryInfo{png(pngA, 3, 2), &SideInfo{Size: size([]byte("\x00plain"))}}, nil, nil},
		{"late.bin", "summary", ReasonBinary, &BinaryInfo{&SideInfo{Size: size([]byte(lateOld))}, &SideInfo{Size: size([]byte(lateNew))}}, nil, nil},
		{"text.txt", "full", "", nil, nil, nil},
	}
	s := r.scope("HEAD^!")
	got := map[string]Prepared{}
	err := Read(context.Background(), s, func(f *File) error {
		p, err := Prepare(context.Background(), s, f)
		got[p.Info.NewName] = p
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != len(tests) {
		t.Fatalf("got %d files, want %d", len(got), len(tests))
	}
	for _, tc := range tests {
		p := got[tc.name]
		if p.Info.Kind != tc.kind || p.Info.Reason != tc.reason || !reflect.DeepEqual(p.Info.Binary, tc.binary) || p.Info.Counts != nil != (tc.kind == "full") {
			t.Errorf("%s: info %+v", tc.name, p.Info)
		}
		if (p.Info.Kind == "image") != (p.Image != nil) {
			t.Fatalf("%s: image record %+v", tc.name, p.Image)
		}
		if p.Image != nil {
			want := &ImageRecord{Ordinal: p.Info.Ordinal, OldName: p.Info.OldName, NewName: p.Info.NewName, Old: tc.old, New: tc.new}
			if p.Info.Changes != 1 || !reflect.DeepEqual(p.Image, want) {
				t.Errorf("%s: record %+v, changes %d", tc.name, p.Image, p.Info.Changes)
			}
		} else if p.Info.Kind == "summary" && p.Info.Changes != 0 {
			t.Errorf("%s: summary with %d changes", tc.name, p.Info.Changes)
		}
	}

	for _, repo := range []struct {
		name   string
		create func(*testing.T) *testRepo
	}{{"SHA-1", func(t *testing.T) *testRepo { return newRepo(t) }}, {"SHA-256", newRepoSHA256}} {
		t.Run(repo.name+" index and working images", func(t *testing.T) {
			r := repo.create(t)
			r.commit("base", map[string]string{"image.png": string(pngA)})
			r.write("image.png", string(pngB))
			r.git("add", "image.png")
			final := pngHeader(5, 2)
			r.write("image.png", string(final))
			for _, c := range []struct {
				args     []string
				old, new []byte
			}{{nil, pngB, final}, {[]string{"HEAD"}, pngA, final}, {[]string{"--cached"}, pngA, pngB}} {
				got := prepareAll(t, r.scope(c.args...))
				if len(got) != 1 || got[0].Info.Kind != "image" || got[0].Image == nil {
					t.Fatalf("%v: got %+v", c.args, got)
				}
				want := ImageRecord{OldName: "image.png", NewName: "image.png", Old: c.old, New: c.new}
				if !reflect.DeepEqual(*got[0].Image, want) {
					t.Errorf("%v: preview %+v, want %+v", c.args, *got[0].Image, want)
				}
			}
		})
	}

}
