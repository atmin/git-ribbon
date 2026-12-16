package gitdiff

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// isolateGit gives the test a Git environment that ignores the developer's
// configuration and any repository the test process was started from.
func isolateGit(t testing.TB) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, "xdg"))
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_SYSTEM", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	t.Setenv("GIT_AUTHOR_NAME", "Test Author")
	t.Setenv("GIT_AUTHOR_EMAIL", "author@example.invalid")
	t.Setenv("GIT_COMMITTER_NAME", "Test Committer")
	t.Setenv("GIT_COMMITTER_EMAIL", "committer@example.invalid")
	t.Setenv("GIT_TERMINAL_PROMPT", "0")
}

// testRepo is a disposable repository. Create it with newRepo.
type testRepo struct {
	t   testing.TB
	Dir string
}

// newRepo initializes an empty repository whose branch is main. The branch is
// unborn until the first commit.
func newRepo(t testing.TB) *testRepo {
	t.Helper()
	isolateGit(t)
	// Resolve symlinks so paths compare equal to what Git prints.
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	r := &testRepo{t: t, Dir: dir}
	r.git("init", "--quiet", "--initial-branch=main")
	r.git("config", "commit.gpgsign", "false")
	r.git("config", "core.autocrlf", "false")
	return r
}

// git runs Git in the repository and returns standard output without its
// final newline. Any failure stops the test.
func (r *testRepo) git(args ...string) string {
	r.t.Helper()
	return r.gitIn(r.Dir, args...)
}

// gitIn is git run from another directory, such as a subdirectory.
func (r *testRepo) gitIn(dir string, args ...string) string {
	r.t.Helper()
	out, errOut, err := r.gitRaw(dir, nil, args...)
	if err != nil {
		r.t.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, errOut)
	}
	return strings.TrimSuffix(string(out), "\n")
}

// gitRaw returns both streams and the error so a test can expect a failure.
func (r *testRepo) gitRaw(dir string, stdin []byte, args ...string) ([]byte, []byte, error) {
	r.t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = sanitizedEnv(os.Environ())
	if stdin != nil {
		cmd.Stdin = bytes.NewReader(stdin)
	}
	var out, errOut bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errOut
	err := cmd.Run()
	return out.Bytes(), errOut.Bytes(), err
}

// write creates or replaces a file, making parent directories as needed.
func (r *testRepo) write(path, content string) {
	r.t.Helper()
	full := filepath.Join(r.Dir, filepath.FromSlash(path))
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		r.t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		r.t.Fatal(err)
	}
}

// commit writes the files, stages everything and commits. It returns the full
// commit ID.
func (r *testRepo) commit(message string, files map[string]string) string {
	r.t.Helper()
	for path, content := range files {
		r.write(path, content)
	}
	r.git("add", "--all")
	r.git("commit", "--quiet", "--allow-empty", "-m", message)
	return r.git("rev-parse", "HEAD")
}

// emptyTree is the ID of the empty tree in this repository's hash format.
func (r *testRepo) emptyTree() string {
	r.t.Helper()
	out, errOut, err := r.gitRaw(r.Dir, []byte{}, "hash-object", "-t", "tree", "--stdin")
	if err != nil {
		r.t.Fatalf("hash-object: %v\n%s", err, errOut)
	}
	return strings.TrimSpace(string(out))
}

// runner returns the production runner aimed at the repository.
func (r *testRepo) runner() Runner { return Runner{Dir: r.Dir} }
