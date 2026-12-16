package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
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
	git := func(args ...string) string {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = root
		for _, kv := range os.Environ() {
			if !strings.HasPrefix(kv, "GIT_") {
				cmd.Env = append(cmd.Env, kv)
			}
		}
		cmd.Env = append(cmd.Env, "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL="+os.DevNull)
		b, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %s (%v)", args, b, err)
		}
		return strings.TrimSpace(string(b))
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
			{[]string{"--help"}, 0, "--staged"},
			{nil, 0, "No changes"},
			{[]string{"--staged"}, 0, "No changes"},
			{[]string{"--not-an-option"}, 2, "usage"},
			{[]string{"main", "HEAD"}, 2, "usage"},
			{[]string{"main..."}, 2, "usage"},
			{[]string{"missing-commit"}, 1, "missing-commit"},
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

	git("switch", "-qc", "topic")
	parent := commit("first")
	head := commit("second")
	write("f", "staged\n")
	git("add", "f")
	write("f", "working\n")
	before := snapshot(t, root)
	refs := git("show-ref")

	t.Run("all comparisons from a subdirectory", func(t *testing.T) {
		for _, c := range []struct {
			args                  []string
			left, right, old, new string
		}{
			{nil, head, "", "second", "working"},
			{[]string{"--staged"}, head, "", "second", "staged"},
			{[]string{"HEAD"}, parent, head, "first", "second"},
			{[]string{"main...HEAD"}, base, head, "base", "second"},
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
				if scope["left"] != c.left || right != c.right || len(index["files"].([]any)) != 1 {
					t.Errorf("wrong scope or files: %v", index)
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
