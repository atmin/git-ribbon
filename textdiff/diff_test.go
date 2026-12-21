package textdiff_test

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strings"
	"testing"

	"github.com/atmin/git-ribbon/textdiff"
)

func TestSharedPatches(t *testing.T) {
	data, err := os.ReadFile("../viewer/test/diff-cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var shared struct {
		Names []string
		Cases []struct {
			Name, Old, New, Want string
		}
	}
	if err := json.Unmarshal(data, &shared); err != nil {
		t.Fatal(err)
	}
	if len(shared.Names) != 2 || len(shared.Cases) == 0 {
		t.Fatal("missing shared patch fixtures")
	}
	for _, c := range shared.Cases {
		t.Run(c.Name, func(t *testing.T) {
			got := textdiff.Compare(c.Old, c.New).Unified(shared.Names[0], shared.Names[1])
			if got != c.Want {
				t.Errorf("patch = %q, want %q", got, c.Want)
			}
		})
	}
}

func TestCounts(t *testing.T) {
	cases := []struct {
		name, oldText, newText string
		added, removed         int
	}{
		{"empty", "", "", 0, 0},
		{"equal", "a\nb", "a\nb", 0, 0},
		{"added", "", "a\nb\n", 2, 0},
		{"removed", "a\nb\n", "", 0, 2},
		{"repeated", "a\nb\na\n", "b\na\nb\n", 1, 1},
		{"final LF", "a\nb", "a\nb\n", 1, 1},
		{"CRLF", "a\r\nb\r\n", "a\r\nb\n", 1, 1},
		{"invalid bytes", "x\xff\n", "x\xfe\n", 1, 1},
		{"mixed", "a\nb\nc\nd\n", "x\na\nc\ny\nz\n", 3, 2},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			diff := textdiff.Compare(c.oldText, c.newText)
			for range 2 {
				added, removed := diff.Counts()
				if added != c.added || removed != c.removed {
					t.Errorf("counts = (%d, %d), want (%d, %d)", added, removed, c.added, c.removed)
				}
				_ = diff.Unified("old", "new")
			}
		})
	}
}

func TestPatchBytes(t *testing.T) {
	diff := textdiff.Compare("a\r\nb\xff\r\n", "a\r\nb\xfe")
	for _, name := range []string{"new", "renamed"} {
		want := "--- old\n+++ " + name + "\n@@ -1,2 +1,2 @@\n a\r\n-b\xff\r\n+b\xfe\n\\ No newline at end of file\n"
		if got := diff.Unified("old", name); got != want {
			t.Errorf("patch = %q, want %q", got, want)
		}
	}
}

func TestTraceBudget(t *testing.T) {
	for _, size := range []int{2100, 20000} {
		t.Run(fmt.Sprint(size), func(t *testing.T) {
			var old, new, removed, added strings.Builder
			for i := range size {
				if size == 2100 && i == size/2 {
					old.WriteString("middle\n")
					new.WriteString("middle\n")
					removed.WriteString("-middle\n")
					added.WriteString("+middle\n")
				}
				fmt.Fprintf(&old, "x%d\n", i)
				fmt.Fprintf(&new, "y%d\n", i)
				fmt.Fprintf(&removed, "-x%d\n", i)
				fmt.Fprintf(&added, "+y%d\n", i)
			}
			diff := textdiff.Compare("start\n"+old.String()+"end\n", "start\n"+new.String()+"end\n")
			oldCount, newCount := strings.Count(old.String(), "\n"), strings.Count(new.String(), "\n")
			if a, r := diff.Counts(); a != newCount || r != oldCount {
				t.Errorf("counts = (%d, %d), want (%d, %d)", a, r, newCount, oldCount)
			}
			want := fmt.Sprintf("--- old\n+++ new\n@@ -1,%d +1,%d @@\n start\n", oldCount+2, newCount+2) +
				removed.String() + added.String() + " end\n"
			if diff.Unified("old", "new") != want {
				t.Error("patch did not replace the middle in removal then addition order")
			}
		})
	}
}

func TestDependencies(t *testing.T) {
	cmd := exec.Command("go", "list", "-deps", "-f", "{{if not .Standard}}{{.ImportPath}}{{end}}", "./textdiff")
	cmd.Dir = ".."
	cmd.Env = append(os.Environ(),
		"GOWORK=off", "GOENV=off", "GOTOOLCHAIN=local", "GOFLAGS=-mod=readonly", "CGO_ENABLED=0",
		"GOPROXY=off", "GONOPROXY=none", "GOSUMDB=off", "GOVCS=*:off")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("go list: %v\n%s", err, out)
	}
	if deps := strings.Fields(string(out)); !slices.Equal(deps, []string{"github.com/atmin/git-ribbon/textdiff"}) {
		t.Fatalf("unexpected dependencies: %v", deps)
	}
}
