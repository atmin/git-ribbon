package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/png"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/atmin/git-ribbon/internal/gitdiff"
	"github.com/atmin/git-ribbon/internal/report"
)

func TestRun(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", home)
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	root := filepath.Join(home, "checkout")
	sub := filepath.Join(root, "sub")
	tmp := filepath.Join(home, "temporary files")
	for _, dir := range []string{sub, tmp} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("TMPDIR", tmp)
	t.Chdir(sub)
	gitCommand := func(dir string, args ...string) *exec.Cmd {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		for _, kv := range os.Environ() {
			if !strings.HasPrefix(kv, "GIT_") {
				cmd.Env = append(cmd.Env, kv)
			}
		}
		cmd.Env = append(cmd.Env, "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL="+os.DevNull)
		return cmd
	}
	gitIn := func(dir string, args ...string) string {
		t.Helper()
		b, err := gitCommand(dir, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %s (%v)", args, b, err)
		}
		return strings.TrimSpace(string(b))
	}
	git := func(args ...string) string {
		t.Helper()
		return gitIn(root, args...)
	}
	write := func(name, text string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, name), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	git("init", "--quiet", "--initial-branch=main")
	git("config", "user.name", "Reviewer")
	git("config", "user.email", "test@example.invalid")
	commit := func(text string) string {
		write("f", text+"\n")
		git("add", "f")
		git("commit", "-qm", text)
		return git("rev-parse", "HEAD")
	}
	base := commit("base")
	write("sub/untracked", "skip\n")
	var out, diagnostics bytes.Buffer
	ctx := context.Background()
	commandForTest := func(t *testing.T) command {
		out.Reset()
		diagnostics.Reset()
		return command{
			stdout: &out, stderr: &diagnostics, write: report.Write,
			open: func(_ context.Context, path string) error {
				t.Fatalf("unexpected opener call for %q", path)
				return nil
			},
		}
	}
	emptyDir := func(t *testing.T) {
		t.Helper()
		files, err := os.ReadDir(tmp)
		if err != nil || len(files) != 0 {
			t.Fatalf("temporary files %v, %v", files, err)
		}
	}

	t.Run("help empty and invalid comparisons leave no output file", func(t *testing.T) {
		for _, c := range []struct {
			args    []string
			status  int
			message string
		}{
			{[]string{"-h"}, 0, "git ribbon"},
			{[]string{"--help"}, 0, "<left>..<right>"},
			{nil, 0, "No changes"},
			{[]string{"--staged"}, 0, "No changes"},
			{[]string{"--not-an-option"}, 2, "usage"},
			{[]string{"main", "HEAD"}, 0, "No changes"},
			{[]string{"main..."}, 0, "No changes"},
			{[]string{"..."}, 0, "No changes"},
			{[]string{".."}, 0, "No changes."},
			{[]string{"main", "HEAD", "main"}, 2, "usage"},
			{[]string{"missing-commit"}, 1, "missing-commit"},
			{[]string{"--merge-base"}, 2, "usage"},
			{[]string{"--merge-base", "main..HEAD"}, 2, "does not work with ranges"},
			{[]string{"--merge-base", "HEAD^{tree}"}, 1, "commit"},
			{[]string{"HEAD:f", "HEAD"}, 1, "blob"},
			{[]string{"--cached", "--merge-base"}, 0, "No changes."},
		} {
			code := run(ctx, c.args, commandForTest(t))
			message := out.String()
			if c.status != 0 {
				message = diagnostics.String()
			}
			if code != c.status || !strings.Contains(message, c.message) {
				t.Errorf("args %v: code %d, out %q, err %q", c.args, code, out.String(), diagnostics.String())
			}
			emptyDir(t)
		}
	})

	t.Run("warn about multiple merge bases even when there are no changes", func(t *testing.T) {
		tree := git("rev-parse", base+"^{tree}")
		x := git("commit-tree", tree, "-p", base, "-m", "x")
		y := git("commit-tree", tree, "-p", base, "-m", "y")
		left := git("commit-tree", tree, "-p", x, "-p", y, "-m", "left")
		right := git("commit-tree", tree, "-p", y, "-p", x, "-m", "right")
		rangeArg := left + "..." + right
		want := git("diff", "--no-patch", rangeArg, "--")
		if !strings.Contains(want, "multiple merge bases, using ") {
			t.Fatalf("git did not warn about multiple merge bases: %q", want)
		}
		before := snapshot(t, root)
		code := run(ctx, []string{rangeArg}, commandForTest(t))
		if code != 0 || out.String() != "No changes.\n" || !strings.Contains(diagnostics.String(), want) {
			t.Errorf("code %d, out %q, err %q, want %q", code, out.String(), diagnostics.String(), want)
		}
		code = run(ctx, []string{"--merge-base", left, right}, commandForTest(t))
		if code != 1 || out.Len() != 0 || !strings.Contains(diagnostics.String(), "multiple merge bases") {
			t.Errorf("explicit merge base: code %d, out %q, err %q", code, out.String(), diagnostics.String())
		}
		if !reflect.DeepEqual(snapshot(t, root), before) {
			t.Error("the reviewed repository changed")
		}
		emptyDir(t)
	})

	git("switch", "-qc", "topic")
	parent := commit("first")
	head := commit("second")
	write("f", "staged\n")
	git("add", "f")
	write("f", "working\n")
	baseTree := git("rev-parse", "main^{tree}")
	git("tag", "-a", "-m", "annotated tree", "base-tree", baseTree)
	git("tag", "-a", "-m", "annotated commit", "base-commit", base)
	before := snapshot(t, root)
	refs := git("show-ref")

	t.Run("all comparisons from a subdirectory", func(t *testing.T) {
		for _, c := range []struct {
			args                        []string
			left, right, old, new, kind string
			flags                       []string
		}{
			{nil, "", "", "staged", "working", "working", nil},
			{[]string{"-G", "working", "--", "../f"}, "", "", "staged", "working", "working", nil},
			{[]string{"HEAD", "--diff-filter", "M", "../f"}, head, "", "second", "working", "working", nil},
			{[]string{"--cached", "-Sstaged", "HEAD", "--", "../f"}, head, "", "second", "staged", "staged", nil},
			{[]string{"HEAD"}, head, "", "second", "working", "working", nil},
			{[]string{"HEAD^"}, parent, "", "first", "working", "working", nil},
			{[]string{"--staged"}, head, "", "second", "staged", "staged", nil},
			{[]string{"--cached", "main"}, base, "", "base", "staged", "staged", nil},
			{[]string{"main", "--cached", "--staged"}, base, "", "base", "staged", "staged", nil},
			{[]string{"HEAD^!"}, parent, head, "first", "second", "", nil},
			{[]string{"HEAD^-1"}, parent, head, "first", "second", "direct", nil},
			{[]string{"main...HEAD"}, base, head, "base", "second", "merge-base", nil},
			{[]string{"main", "HEAD"}, base, head, "base", "second", "direct", nil},
			{[]string{"HEAD..main"}, head, base, "second", "base", "direct", nil},
			{[]string{"..main"}, head, base, "second", "base", "direct", nil},
			{[]string{"--merge-base", "base-commit"}, base, "", "base", "working", "working", []string{"leftMergeBase"}},
			{[]string{"--staged", "--merge-base", "main"}, base, "", "base", "staged", "staged", []string{"leftMergeBase"}},
			{[]string{"--merge-base", "base-commit", "HEAD"}, base, head, "base", "second", "merge-base", nil},
			{[]string{"base-tree", "HEAD"}, baseTree, head, "base", "second", "direct", []string{"leftTree"}},
			{[]string{"HEAD..base-tree"}, head, baseTree, "second", "base", "direct", []string{"rightTree"}},
			{[]string{"base-tree"}, baseTree, "", "base", "working", "working", []string{"leftTree"}},
			{[]string{"--cached", "base-tree"}, baseTree, "", "base", "staged", "staged", []string{"leftTree"}},
		} {
			cmd := commandForTest(t)
			var opened []string
			cmd.open = func(_ context.Context, path string) error {
				opened = append(opened, path)
				checkPath(t, path, out.String())
				data, err := os.ReadFile(path)
				if err != nil || !bytes.HasSuffix(data, []byte("</html>\n")) {
					t.Fatalf("incomplete report: %v", err)
				}
				index := decodeElement(t, data, "index")
				scope := index["scope"].(map[string]any)
				right, _ := scope["right"].(string)
				kind, _ := scope["kind"].(string)
				if scope["left"] != c.left || right != c.right || kind != c.kind || len(index["files"].([]any)) != 1 {
					t.Errorf("wrong scope or files: %v", index)
				}
				for _, flag := range []string{"leftMergeBase", "leftTree", "rightTree"} {
					if (scope[flag] == true) != slices.Contains(c.flags, flag) {
						t.Errorf("%v: scope flag %s in %v", c.args, flag, scope)
					}
				}
				file := decodeElement(t, data, "file-0")
				edit := file["edits"].([]any)[0].([]any)
				if file["original"] != c.old+"\n" || edit[2] != c.new+"\n" {
					t.Errorf("args %v: wrong comparison %v", c.args, file)
				}
				return nil
			}
			if code := run(ctx, c.args, cmd); code != 0 || diagnostics.Len() != 0 || len(opened) != 1 {
				t.Fatalf("args %v: code %d, opened %v, diagnostics %q", c.args, code, opened, diagnostics.String())
			}
			if err := os.Remove(opened[0]); err != nil {
				t.Fatal(err)
			}
			emptyDir(t)
		}
	})

	t.Run("filter values are literal and empty or invalid filters leave no report", func(t *testing.T) {
		for _, c := range []struct {
			args   []string
			status int
			text   string
		}{
			{[]string{"-S", "--output=pwned"}, 0, "No changes."},
			{[]string{"-G", "--no-index", "--", "../f"}, 0, "No changes."},
			{[]string{"-G["}, 1, "invalid regex"},
			{[]string{"--diff-filter", "Z"}, 1, "unknown change class"},
			{[]string{"--find-renames=wrong"}, 1, "invalid argument to find-renames"},
			{[]string{"-S", "--", "../f"}, 2, "requires a value"},
			{[]string{"-S", ""}, 2, "non-empty argument"},
			{[]string{"-Sworking", "-Gworking"}, 1, "cannot be used together"},
			{[]string{"../f", "-Sworking"}, 2, "must come before paths"},
			{[]string{"-Sworking", "--output=pwned"}, 2, "unsupported request"},
		} {
			code := run(ctx, c.args, commandForTest(t))
			if code != c.status || !strings.Contains(out.String()+diagnostics.String(), c.text) {
				t.Errorf("%v: code %d, out %q, err %q", c.args, code, out.String(), diagnostics.String())
			}
			emptyDir(t)
		}
		if _, err := os.Stat(filepath.Join(root, "pwned")); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("an option-like filter value reached Git as an option: %v", err)
		}
	})

	t.Run("the temporary directory may resolve into the working tree", func(t *testing.T) {
		link := filepath.Join(home, "temp-link")
		if err := os.Symlink(sub, link); err != nil {
			t.Fatal(err)
		}
		t.Setenv("TMPDIR", link)
		cmd := commandForTest(t)
		// During the visit Git still has its private copy of the index.
		cmd.write = func(w io.Writer, scope gitdiff.Scope, files report.Files) (int64, error) {
			return report.Write(w, scope, func(visit func(gitdiff.Prepared) error) error {
				return files(func(p gitdiff.Prepared) error {
					names, err := os.ReadDir(sub)
					if err != nil || len(names) != 1 || names[0].Name() != "untracked" {
						t.Errorf("temporary files in checkout: %v, %v", names, err)
					}
					return visit(p)
				})
			})
		}
		var opened string
		cmd.open = func(_ context.Context, path string) error {
			opened = path
			checkPath(t, path, out.String())
			return nil
		}
		if code := run(ctx, nil, cmd); code != 0 || opened == "" {
			t.Fatalf("code %d: %s", code, diagnostics.String())
		}
		defer os.Remove(opened)
		dir, err := os.Stat(filepath.Dir(opened))
		check, err2 := os.Stat(sub)
		if err != nil || err2 != nil || os.SameFile(dir, check) {
			t.Fatalf("unsafe destination %q: %v %v", opened, err, err2)
		}
	})

	t.Run("a partial report is removed", func(t *testing.T) {
		cmd := commandForTest(t)
		cmd.write = func(w io.Writer, _ gitdiff.Scope, _ report.Files) (int64, error) {
			n, err := io.WriteString(w, "partial")
			if err != nil {
				t.Fatal(err)
			}
			return int64(n), errors.New("disk full")
		}
		if code := run(ctx, nil, cmd); code != 1 || out.Len() != 0 || !strings.Contains(diagnostics.String(), "disk full") {
			t.Fatalf("code %d, out %q, err %q", code, out.String(), diagnostics.String())
		}
		emptyDir(t)
	})

	t.Run("a failed opener keeps the report and gives the path", func(t *testing.T) {
		cmd := commandForTest(t)
		var opened string
		cmd.open = func(_ context.Context, path string) error {
			opened = path
			return errors.New("no browser")
		}
		if code := run(ctx, nil, cmd); code != 1 || !strings.Contains(diagnostics.String(), opened) || !strings.Contains(diagnostics.String(), "no browser") {
			t.Fatalf("code %d, path %q, err %q", code, opened, diagnostics.String())
		}
		checkPath(t, opened, out.String())
		if err := os.Remove(opened); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("warn only above 32 MiB before opening the complete file", func(t *testing.T) {
		for _, size := range []int64{33554432, 33554433} {
			cmd := commandForTest(t)
			cmd.write = func(w io.Writer, s gitdiff.Scope, files report.Files) (int64, error) {
				n, err := report.Write(w, s, files)
				padding := strings.Repeat(" ", 32<<10)
				for err == nil && n < size {
					var m int
					m, err = io.WriteString(w, padding[:min(size-n, int64(len(padding)))])
					n += int64(m)
				}
				return n, err
			}
			var opened string
			cmd.open = func(_ context.Context, path string) error {
				opened = path
				checkPath(t, path, out.String())
				st, err := os.Stat(path)
				if err != nil || st.Size() != size {
					t.Fatalf("size %d: %v, %v", size, st, err)
				}
				if (diagnostics.Len() > 0) != (size > 33554432) || (size > 33554432 && !strings.Contains(diagnostics.String(), "32 MiB")) {
					t.Errorf("size %d: %s", size, diagnostics.String())
				}
				return nil
			}
			if code := run(ctx, nil, cmd); code != 0 || opened == "" {
				t.Fatalf("size %d: %s", size, diagnostics.String())
			}
			if err := os.Remove(opened); err != nil {
				t.Fatal(err)
			}
		}
	})
	t.Run("mixed reports embed only verified images and warn once about them", func(t *testing.T) {
		mix := filepath.Join(home, "mixed")
		if err := os.MkdirAll(mix, 0o700); err != nil {
			t.Fatal(err)
		}
		t.Chdir(mix)
		g := func(args ...string) string {
			t.Helper()
			return gitIn(mix, args...)
		}
		// The width tells the images apart.
		pic := func(width int) []byte {
			img := image.NewGray(image.Rect(0, 0, width, 2))
			for i := range img.Pix {
				img.Pix[i] = uint8(width * 10)
			}
			var b bytes.Buffer
			if err := png.Encode(&b, img); err != nil {
				t.Fatal(err)
			}
			return b.Bytes()
		}
		put := func(name string, data []byte) {
			t.Helper()
			if err := os.WriteFile(filepath.Join(mix, name), data, 0o600); err != nil {
				t.Fatal(err)
			}
		}
		save := func(message string) string {
			g("add", ".")
			g("commit", "-qm", message)
			return g("rev-parse", "HEAD")
		}
		g("init", "--quiet", "--initial-branch=main")
		g("config", "user.name", "Reviewer")
		g("config", "user.email", "test@example.invalid")
		put("pic.png", pic(2))
		put("moved.png", pic(6))
		put("exec.png", pic(7))
		put("data.bin", []byte("a\x00one"))
		put("text.txt", []byte("one\n"))
		base := save("base")
		g("mv", "moved.png", "renamed.png")
		if err := os.Chmod(filepath.Join(mix, "exec.png"), 0o755); err != nil {
			t.Fatal(err)
		}
		put("pic.png", pic(3))
		put("data.bin", []byte("a\x00two"))
		put("text.txt", []byte("two\n"))
		second := save("second")
		put("data.bin", []byte("a\x00three"))
		binary := save("binary only")
		put("pic.png", pic(4))
		g("add", "pic.png")
		put("pic.png", pic(5))
		refs, before := g("show-ref"), snapshot(t, mix)

		type entry struct {
			kind, reason string
			binary       bool
		}
		picture, data := entry{"image", "", true}, entry{"summary", gitdiff.ReasonBinary, true}
		cases := []struct {
			name       string
			args       []string
			files      map[string]entry
			old, new   []byte // the image bytes, nil without an image
			size, warn bool   // add the 32 MiB warning, expect the image warning
		}{
			{"working", nil, map[string]entry{"pic.png": picture}, pic(4), pic(5), false, true},
			{"combined", []string{"HEAD"}, map[string]entry{"pic.png": picture}, pic(3), pic(5), false, true},
			{"staged", []string{"--staged"}, map[string]entry{"pic.png": picture}, pic(3), pic(4), false, true},
			{"commit", []string{second + "^!"}, map[string]entry{
				"pic.png": picture, "data.bin": data, "text.txt": {"full", "", false},
				"renamed.png": {"summary", gitdiff.ReasonRename, false}, "exec.png": {"summary", gitdiff.ReasonMode, false},
			}, pic(2), pic(3), true, true},
			{"range", []string{base + "..." + second}, map[string]entry{
				"pic.png": picture, "data.bin": data, "text.txt": {"full", "", false},
				"renamed.png": {"summary", gitdiff.ReasonRename, false}, "exec.png": {"summary", gitdiff.ReasonMode, false},
			}, pic(2), pic(3), false, true},
			{"summaries alone", []string{binary + "^!"}, map[string]entry{"data.bin": data}, nil, nil, false, false},
		}
		for _, c := range cases {
			cmd := commandForTest(t)
			if c.size {
				cmd.write = func(w io.Writer, s gitdiff.Scope, files report.Files) (int64, error) {
					n, err := report.Write(w, s, files)
					padding := strings.Repeat(" ", 32<<10)
					for err == nil && n <= warnAbove {
						var m int
						m, err = io.WriteString(w, padding)
						n += int64(m)
					}
					return n, err
				}
			}
			var opened string
			cmd.open = func(_ context.Context, path string) error {
				opened = path
				checkPath(t, path, out.String())
				// Both warnings come before the browser starts.
				warnings := diagnostics.String()
				if strings.Count(warnings, "embeds the original image files") != map[bool]int{true: 1}[c.warn] ||
					strings.Contains(warnings, "32 MiB") != c.size || strings.Count(warnings, "\n") != strings.Count(warnings, "warning") {
					t.Errorf("%s: warnings %q", c.name, warnings)
				}
				data, err := os.ReadFile(path)
				if err != nil {
					t.Fatal(err)
				}
				// The index and the records are encoded, so check their decoded strings and keys.
				var names func(any, string) bool
				names = func(v any, private string) bool {
					switch v := v.(type) {
					case string:
						return strings.Contains(v, private)
					case []any:
						return slices.ContainsFunc(v, func(e any) bool { return names(e, private) })
					case map[string]any:
						for k, e := range v {
							if strings.Contains(k, private) || names(e, private) {
								return true
							}
						}
					}
					return false
				}
				private := func(what string, v any) {
					for _, dir := range []string{mix, home, tmp} {
						if names(v, dir) {
							t.Errorf("%s: %s names %q", c.name, what, dir)
						}
					}
				}
				private("the HTML", string(data))
				index := decodeElement(t, data, "index")
				private("the index", index)
				files := index["files"].([]any)
				if len(files) != len(c.files) {
					t.Fatalf("%s: %d files, want %d", c.name, len(files), len(c.files))
				}
				for _, f := range files {
					f := f.(map[string]any)
					name, want := f["newName"].(string), c.files[f["newName"].(string)]
					_, binary := f["binary"]
					reason, _ := f["reason"].(string)
					if f["kind"] != want.kind || reason != want.reason || binary != want.binary {
						t.Errorf("%s: %s is %v, want %+v", c.name, name, f, want)
					}
					// Only an image carries bytes.
					record := fmt.Sprintf(`id="ribbon-file-%v"`, f["ordinal"])
					has := bytes.Contains(data, []byte(record))
					if has != (want.kind != "summary") {
						t.Errorf("%s: %s has a record %v", c.name, name, has)
					}
					if has {
						file := decodeElement(t, data, fmt.Sprintf("file-%v", f["ordinal"]))
						private("the record of "+name, file)
						if want.kind != "image" {
							continue
						}
						enc := base64.StdEncoding.EncodeToString
						if file["old"] != enc(c.old) || file["new"] != enc(c.new) {
							t.Errorf("%s: wrong image bytes %v", c.name, file)
						}
					}
				}
				return nil
			}
			if code := run(ctx, c.args, cmd); code != 0 || opened == "" {
				t.Fatalf("%s: code %d, %s", c.name, code, diagnostics.String())
			}
			if err := os.Remove(opened); err != nil {
				t.Fatal(err)
			}
			emptyDir(t)
		}
		if refs != g("show-ref") || !reflect.DeepEqual(before, snapshot(t, mix)) {
			t.Fatal("the reviewed repository changed, including its refs, index or files")
		}
	})

	t.Run("unborn and conflicted index", func(t *testing.T) {
		dir, err := os.MkdirTemp(home, "unborn-and-conflicted-")
		if err != nil {
			t.Fatal(err)
		}
		t.Chdir(dir)
		git := func(args ...string) string { return gitIn(dir, args...) }
		git("init", "--quiet", "--initial-branch=main")
		git("config", "user.name", "Reviewer")
		git("config", "user.email", "test@example.invalid")
		put := func(text string) {
			t.Helper()
			if err := os.WriteFile(filepath.Join(dir, "f"), []byte(text+"\n"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		put("base")
		git("add", "f")
		unborn := snapshot(t, dir)
		for _, c := range []struct {
			args   []string
			status int
			text   string
		}{
			{nil, 0, "No changes."},
			{[]string{"HEAD"}, 1, "invalid revision"},
			{[]string{"HEAD", "--cached"}, 1, "invalid revision"},
			{[]string{"--merge-base", "HEAD"}, 1, "invalid revision"},
			{[]string{"--cached", "--merge-base"}, 1, "invalid revision"},
		} {
			code := run(ctx, c.args, commandForTest(t))
			if code != c.status || !strings.Contains(out.String()+diagnostics.String(), c.text) {
				t.Errorf("%v: code %d, out %q, err %q", c.args, code, out.String(), diagnostics.String())
			}
			emptyDir(t)
		}
		cmd := commandForTest(t)
		cmd.open = func(_ context.Context, path string) error {
			defer os.Remove(path)
			data, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			scope := decodeElement(t, data, "index")["scope"].(map[string]any)
			if scope["kind"] != "staged" || scope["title"] != "Empty tree to index" || scope["leftEmpty"] != true {
				t.Errorf("unborn scope %+v", scope)
			}
			return nil
		}
		if code := run(ctx, []string{"--cached"}, cmd); code != 0 || diagnostics.Len() != 0 {
			t.Errorf("unborn staged: code %d, out %q, err %q", code, out.String(), diagnostics.String())
		}
		emptyDir(t)
		if !reflect.DeepEqual(unborn, snapshot(t, dir)) {
			t.Fatal("review changed the unborn repository")
		}

		git("commit", "--quiet", "-m", "base")
		git("switch", "-qc", "side")
		put("side")
		git("commit", "-qam", "side")
		git("switch", "-q", "main")
		put("main")
		git("commit", "-qam", "main")
		cmdMerge := gitCommand(dir, "-c", "core.hooksPath="+os.DevNull, "merge", "side")
		if out, err := cmdMerge.CombinedOutput(); err == nil || git("ls-files", "-u") == "" {
			t.Fatalf("merge did not conflict: %s (%v)", out, err)
		}
		before := snapshot(t, dir)
		for _, args := range [][]string{nil, {"--staged"}, {"--cached", "HEAD"}} {
			code := run(ctx, args, commandForTest(t))
			if code != 1 || out.Len() != 0 || !strings.Contains(diagnostics.String(), "unmerged path: f") {
				t.Errorf("%v: code %d, out %q, err %q", args, code, out.String(), diagnostics.String())
			}
			emptyDir(t)
		}
		if !reflect.DeepEqual(before, snapshot(t, dir)) {
			t.Fatal("review changed the conflicted repository")
		}
	})

	t.Run("pathspecs preserve names and keep no-index comparisons out", func(t *testing.T) {
		dir := filepath.Join(home, "pathspecs")
		sub := filepath.Join(dir, "sub")
		if err := os.MkdirAll(sub, 0o700); err != nil {
			t.Fatal(err)
		}
		t.Chdir(sub)
		g := func(args ...string) string { return gitIn(dir, args...) }
		g("init", "--quiet", "--initial-branch=main")
		g("config", "user.name", "Reviewer")
		g("config", "user.email", "test@example.invalid")
		put := func(path, text string) {
			t.Helper()
			if err := os.WriteFile(path, []byte(text+"\n"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		weird := "weird\t\nname"
		names := []string{"root", "sub/file", "sub/--output=pwned", "sub/--no-index", "sub/" + weird}
		for _, name := range names {
			put(filepath.Join(dir, name), "before")
		}
		g("add", ".")
		g("commit", "-qm", "base")
		g("branch", "file")
		for _, name := range names {
			put(filepath.Join(dir, name), "after")
		}
		outside := filepath.Join(home, "outside")
		put(outside, "unrelated bytes")
		before := snapshot(t, dir)
		for _, c := range []struct {
			args, files []string
		}{
			{nil, names},
			{[]string{"--"}, names},
			{[]string{"--", "--output=pwned", "--no-index"}, []string{"sub/--output=pwned", "sub/--no-index"}},
			{[]string{"HEAD", "--", weird}, []string{"sub/" + weird}},
			{[]string{weird}, []string{"sub/" + weird}},
			{[]string{"file", "--", "file"}, []string{"sub/file"}},
			{[]string{"./file"}, []string{"sub/file"}},
			{[]string{"../root"}, []string{"root"}},
		} {
			cmd := commandForTest(t)
			var opened bool
			cmd.open = func(_ context.Context, path string) error {
				opened = true
				defer os.Remove(path)
				data, err := os.ReadFile(path)
				if err != nil {
					return err
				}
				index := decodeElement(t, data, "index")
				var paths []string
				for _, item := range index["files"].([]any) {
					paths = append(paths, item.(map[string]any)["newName"].(string))
				}
				var want []string
				for _, name := range c.files {
					want = append(want, gitdiff.DisplayPath([]byte(name)))
				}
				slices.Sort(paths)
				slices.Sort(want)
				if !slices.Equal(paths, want) {
					t.Errorf("%v: paths %q, want %q", c.args, paths, want)
				}
				return nil
			}
			if code := run(ctx, c.args, cmd); code != 0 || !opened {
				t.Fatalf("%v: code %d, out %q, stderr %q", c.args, code, out.String(), diagnostics.String())
			}
			emptyDir(t)
		}
		for _, c := range []struct {
			args   []string
			status int
			text   string
		}{
			{[]string{"--", "missing", "byte-\xff"}, 0, "No changes."},
			{[]string{"file"}, 1, "both revision and filename"},
			{[]string{"missing"}, 1, "unknown revision or path"},
			{[]string{"--output=pwned"}, 2, "unsupported request"},
			{[]string{"./file", "../../outside"}, 2, "outside repository"},
			{[]string{"./file", outside}, 2, "outside repository"},
			{[]string{"--", "file", "../../outside"}, 2, "outside repository"},
			{[]string{"--", "file", outside}, 2, "outside repository"},
		} {
			cmd := commandForTest(t)
			if c.status != 0 {
				cmd.write = func(io.Writer, gitdiff.Scope, report.Files) (int64, error) {
					t.Fatalf("%v: started a report for rejected arguments", c.args)
					return 0, nil
				}
			}
			if code := run(ctx, c.args, cmd); code != c.status || !strings.Contains(out.String()+diagnostics.String(), c.text) {
				t.Errorf("%v: code %d, out %q, stderr %q", c.args, code, out.String(), diagnostics.String())
			}
			emptyDir(t)
		}
		if !reflect.DeepEqual(before, snapshot(t, dir)) {
			t.Fatal("review changed the repository")
		}
	})

	t.Run("whitespace filtering leaves only numbered changed rows", func(t *testing.T) {
		dir := filepath.Join(home, "whitespace")
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		t.Chdir(dir)
		g := func(args ...string) string { return gitIn(dir, args...) }
		g("init", "--quiet", "--initial-branch=main")
		g("config", "user.name", "Reviewer")
		g("config", "user.email", "test@example.invalid")
		put := func(path, text string) {
			t.Helper()
			if err := os.WriteFile(filepath.Join(dir, path), []byte(text), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		put("ignored", "a  b\n")
		put("visible", "keep  spaces\nold\n")
		g("add", ".")
		g("commit", "-qm", "base")
		put("ignored", "a b\n")
		put("visible", "keep spaces\nnew\n")
		before := snapshot(t, dir)
		if code := run(ctx, []string{"-w", "--", "ignored"}, commandForTest(t)); code != 0 || out.String() != "No changes.\n" {
			t.Fatalf("ignored comparison: code %d, out %q, stderr %q", code, out.String(), diagnostics.String())
		}
		emptyDir(t)
		cmd := commandForTest(t)
		opened := false
		cmd.open = func(_ context.Context, path string) error {
			opened = true
			defer os.Remove(path)
			data, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			index := decodeElement(t, data, "index")
			files := index["files"].([]any)
			if len(files) != 1 {
				t.Fatalf("files %v, want only visible", files)
			}
			file := files[0].(map[string]any)
			if file["kind"] != "excerpt" || file["newName"] != "visible" {
				t.Errorf("file %v, want a numbered excerpt", file)
			}
			record := decodeElement(t, data, "file-0")
			row := record["excerpts"].([]any)[0].(map[string]any)
			if row["oldStart"] != float64(2) || row["newStart"] != float64(2) || row["original"] != "old\n" {
				t.Errorf("incorrect excerpt %v", row)
			}
			return nil
		}
		if code := run(ctx, []string{"-w"}, cmd); code != 0 || !opened {
			t.Errorf("code %d, out %q, stderr %q", code, out.String(), diagnostics.String())
		}
		emptyDir(t)
		if !reflect.DeepEqual(before, snapshot(t, dir)) {
			t.Fatal("review changed the repository")
		}
	})

	t.Run("platform openers get the absolute path as a single argument", func(t *testing.T) {
		path := filepath.Join(tmp, "A $file.html")
		for platform, want := range map[string]string{"darwin": "open", "linux": "xdg-open"} {
			cmd, err := openCommand(ctx, platform, path)
			if err != nil || !reflect.DeepEqual(cmd.Args, []string{want, path}) {
				t.Fatalf("%s: %v, %v", platform, cmd, err)
			}
		}
	})
	emptyDir(t)
	if refs != git("show-ref") || !reflect.DeepEqual(before, snapshot(t, root)) {
		t.Fatal("the reviewed repository changed, including its refs, index or files")
	}
}

func checkPath(t *testing.T, path, printed string) {
	t.Helper()
	ok, err := filepath.Match("git-ribbon-*.html", filepath.Base(path))
	if err != nil || !ok || !filepath.IsAbs(path) || printed != path+"\n" {
		t.Fatalf("path %q, printed %q", path, printed)
	}
	st, err := os.Stat(path)
	if err != nil || !st.Mode().IsRegular() || st.Mode().Perm() != 0o600 {
		t.Fatalf("expected a private file, got %v, %v", st, err)
	}
}

func snapshot(t *testing.T, root string) map[string][32]byte {
	t.Helper()
	files := map[string][32]byte{}
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := os.ReadFile(path)
		files[path] = sha256.Sum256(data)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return files
}

func decodeElement(t *testing.T, html []byte, id string) map[string]any {
	t.Helper()
	m := regexp.MustCompile(`id="ribbon-` + id + `">([^<]+)</script>`).FindSubmatch(html)
	if m == nil {
		t.Fatalf("no %s in report", id)
	}
	raw, err := base64.StdEncoding.DecodeString(string(m[1]))
	if err != nil {
		t.Fatal(err)
	}
	if id != "index" {
		r, err := gzip.NewReader(bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		defer r.Close()
		raw, err = io.ReadAll(r)
		if err != nil {
			t.Fatal(err)
		}
	}
	var record map[string]any
	if err := json.Unmarshal(raw, &record); err != nil {
		t.Fatal(err)
	}
	return record
}
