package viewer

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// TestHost keeps the fixture outside the module and its internal import boundary.
// Its tests exercise the handler in memory, without starting the loopback server.
func TestHost(t *testing.T) {
	root, err := filepath.Abs("..")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := os.CopyFS(dir, os.DirFS("testdata/host")); err != nil {
		t.Fatal(err)
	}
	const ribbon = "github.com/atmin/git-ribbon"
	mod := fmt.Sprintf("module example.org/host\n\ngo 1.24\n\nrequire %s v0.0.0\nreplace %s => %q\n", ribbon, ribbon, filepath.ToSlash(root))
	if err := os.WriteFile(filepath.Join(dir, "go.mod"), []byte(mod), 0600); err != nil {
		t.Fatal(err)
	}
	run := func(args ...string) string {
		t.Helper()
		cmd := exec.Command("go", args...)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(),
			"GOWORK=off", "GOENV=off", "GOTOOLCHAIN=local", "GOFLAGS=-mod=readonly", "CGO_ENABLED=0",
			"GOPROXY=off", "GONOPROXY=none", "GOSUMDB=off", "GOVCS=*:off")
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("go %s: %v\n%s", strings.Join(args, " "), err, out)
		}
		return string(out)
	}
	deps := strings.Fields(run("list", "-deps", "-f", "{{if not .Standard}}{{.ImportPath}}{{end}}", "."))
	if !slices.Equal(deps, []string{ribbon + "/viewer", "example.org/host"}) {
		t.Fatalf("unexpected host dependencies: %v", deps)
	}
	run("test", "-count=1", ".")
	run("build", "-o", "host", ".")
}
