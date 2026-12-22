package gitdiff

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestClassify(t *testing.T) {
	t.Run("full sides and excerpt sides include both limits", func(t *testing.T) {
		if MaxSideBytes != 1<<20 || MaxSideLines != 10_000 || MaxLineBytes != 256<<10 {
			t.Errorf("side limits %d bytes and %d lines, patch line limit %d bytes", MaxSideBytes, MaxSideLines, MaxLineBytes)
		}
		// In the first two pairs the large prefix stays outside the hunk.
		// In the last two pairs the hunk has three rows of leading context.
		context := "1\n2\n3\n"
		prefix := strings.Repeat("ø", (MaxSideBytes-len(context)-4)/2) + "\n" + context
		lines := strings.Repeat("a\n", MaxSideLines-2)
		hidden := "omitted\n" + context
		// Split the visible text across lines to stay within the patch line limit.
		visible := strings.Repeat(strings.Repeat("x", (256<<10)-1)+"\n", 3) + strings.Repeat("x", (256<<10)-len(context))
		cases := []struct{ name, common, at, over, smaller, kind, overKind string }{
			{"bytes", prefix, "xx\n", "xxx\n", "y\n", "full", "excerpt"},
			{"lines", lines, "x\n", "x\nx\n", "y", "full", "excerpt"},
			{"excerpt-bytes", hidden, visible, visible + "x", "y\n", "excerpt", "summary"},
			{"excerpt-lines", hidden, strings.Repeat("x\n", MaxSideLines-4), strings.Repeat("x\n", MaxSideLines-3), "y\n", "excerpt", "summary"},
		}
		r := newRepo(t)
		before, after, want := map[string]string{}, map[string]string{}, map[string]string{}
		for _, c := range cases {
			for where, text := range map[string]string{"at": c.at, "over": c.over} {
				for _, side := range []string{"old", "new"} {
					path := c.name + "-" + side + "-" + where
					a, b := c.common+text, c.common+c.smaller
					if side == "new" {
						a, b = b, a
					}
					before[path], after[path] = a, b
					want[path] = c.kind
					if where == "over" {
						want[path] = c.overKind
					}
				}
			}
		}
		r.commit("base", before)
		r.commit("edit", after)
		git, log := recorder(t)
		s := r.scope("HEAD^!")
		s.Runner.Git = git
		s.Runner.Env = []string{"RIBBON_LOG=" + log}
		reasons := map[string]string{
			"bytes-old-over": "old side has 1,048,577 bytes (limit 1 MiB)",
			"bytes-new-over": "new side has 1,048,577 bytes (limit 1 MiB)",
			"lines-old-over": "old side has 10,001 lines (limit 10,000)",
			"lines-new-over": "new side has 10,001 lines (limit 10,000)",
		}
		for _, p := range prepareAll(t, s) {
			if reason := reasons[p.Path]; reason != "" && (p.Info.Reason != reason || p.Excerpt == nil || p.Excerpt.Reason != reason) {
				t.Errorf("%s: reason %q, want %q in the index and excerpt", p.Path, p.Info.Reason, reason)
			}
			if p.Info.Kind != want[p.Path] || (p.Record != nil) != (p.Info.Kind == "full") ||
				(p.Excerpt != nil) != (p.Info.Kind == "excerpt") || (p.Info.Reason == "") != (p.Info.Kind == "full") {
				t.Errorf("%s: got %+v, want %s", p.Path, p.Prepared, want[p.Path])
			}
			if (p.Info.Counts == nil) != (p.Info.Kind == "summary") || (p.Info.Changes == 0) != (p.Info.Kind == "summary") {
				t.Errorf("%s: counts in %+v", p.Path, p.Info)
			}
			delete(want, p.Path)
		}
		if len(want) != 0 {
			t.Errorf("missing files: %v", want)
		}
		calls, err := os.ReadFile(log)
		if err != nil {
			t.Fatal(err)
		}
		id := r.git("rev-parse", "HEAD^:bytes-old-over")
		if !strings.Contains(string(calls), "cat-file -s "+id) || strings.Contains(string(calls), "cat-file blob "+id) {
			t.Errorf("should read the size alone for %s:\n%s", id, calls)
		}
	})

	t.Run("larger sizes use MiB", func(t *testing.T) {
		r := newRepo(t)
		prefix := strings.Repeat("x", 1_500_000) + "\n1\n2\n3\n"
		r.commit("base", map[string]string{"f": prefix + "old\n"})
		r.write("f", prefix+"new\n")
		got := prepareAll(t, r.scope())
		if len(got) != 1 || got[0].Excerpt == nil || got[0].Info.Reason != "old side has 1.4 MiB (limit 1 MiB)" {
			t.Fatalf("got %+v", got)
		}
	})

	t.Run("numbered excerpts keep context and line ends", func(t *testing.T) {
		r := newRepo(t)
		old := numbered(MaxSideLines, "l")
		r.commit("base", map[string]string{"f": old})
		changed := strings.Replace(old, "l100\n", "one\r\ntwo\n", 1)
		r.write("f", strings.Replace(changed, "l10000\n", "last", 1))
		got := prepareAll(t, r.scope())
		if len(got) != 1 || got[0].Excerpt == nil || got[0].Record != nil {
			t.Fatalf("got %+v", got)
		}
		p := got[0]
		if p.Info.Changes != 2 || p.Info.Counts == nil || *p.Info.Counts != (Counts{Additions: 3, Removals: 2}) {
			t.Fatalf("wrong counts: %+v", p.Info)
		}
		var want any
		if err := json.Unmarshal([]byte(`{
			"oldName":"f","newName":"f","reason":"old side has 10,001 lines (limit 10,000)",
			"excerpts":[
				{"oldStart":97,"oldCount":7,"newStart":97,"newCount":8,
				"original":"l97\nl98\nl99\nl100\nl101\nl102\nl103\n","edits":[[3,1,"one\r\ntwo\n"]]},
				{"oldStart":9997,"oldCount":4,"newStart":9998,"newCount":4,
				"original":"l9997\nl9998\nl9999\nl10000\n","edits":[[3,1,"last"]]}
			]
		}`), &want); err != nil {
			t.Fatal(err)
		}
		if actual := asAny(t, p.Excerpt); !reflect.DeepEqual(actual, want) {
			t.Errorf("excerpt\n got %v\nwant %v", actual, want)
		}
	})

	t.Run("touching hunks share an edit and empty sides start at the next line", func(t *testing.T) {
		hunks, err := ParseHunks(strings.NewReader(
			"@@ -5,0 +6 @@\n+x\n@@ -6 +7 @@\n-y\n+z\n" +
				"@@ -10 +10,0 @@\n-q\n@@ -15,0 +16 @@\n+w\n"))
		if err != nil {
			t.Fatal(err)
		}
		got, err := excerpts(hunks.List)
		if err != nil {
			t.Fatal(err)
		}
		want := []Excerpt{
			{OldStart: 6, OldCount: 1, NewStart: 6, NewCount: 2, Original: "y\n", Edits: []Edit{{Remove: 1, Insert: "x\nz\n"}}},
			{OldStart: 10, OldCount: 1, NewStart: 11, Original: "q\n", Edits: []Edit{{Remove: 1}}},
			{OldStart: 16, NewStart: 16, NewCount: 1, Edits: []Edit{{Insert: "w\n"}}},
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("got %+v, want %+v", got, want)
		}
	})

	t.Run("summaries and changed modes", func(t *testing.T) {
		r := newRepo(t)
		large := strings.Repeat("a\n", MaxSideLines)
		base := r.commit("base", map[string]string{
			"mode": "same\n", "edit": "old\n", "before\tname": "same name\n",
			"bad-old": large + "old\xff\n", "bad-new": large + "old\n", "type": "file\n",
			"pic.png": string(pngHeader(3, 2)), "exec.png": string(pngHeader(4, 2)),
		})
		r.git("mv", "before\tname", "after\tname")
		r.git("mv", "pic.png", "moved.png")
		r.git("rm", "--quiet", "type")
		for _, name := range []string{"link", "type"} {
			if err := os.Symlink("missing", filepath.Join(r.Dir, name)); err != nil {
				t.Fatal(err)
			}
		}
		for name, content := range map[string]string{
			"bad-old": large + "new\n", "bad-new": large + "new\xff\n", "binary": "a\x00b",
			"edit": "new\n", "empty": "", "huge": strings.Repeat("x", 5*MaxLineBytes),
			"after\\tname": "", "z": "last\n",
		} {
			r.write(name, content)
		}
		r.git("add", "--all")
		r.git("update-index", "--chmod=+x", "mode", "edit", "exec.png")
		r.git("update-index", "--add", "--cacheinfo", "160000,"+base+",module")
		want := map[string]struct {
			status, oldMode, newMode, reason string
			counts                           *Counts
		}{
			"after\tname":  {"R", "100644", "100644", ReasonRename, &Counts{}},
			"after\\tname": {"A", "000000", "100644", ReasonEmpty, &Counts{}},
			"bad-old":      {"M", "100644", "100644", ReasonNotUTF8, &Counts{1, 1}},
			"bad-new":      {"M", "100644", "100644", ReasonNotUTF8, &Counts{1, 1}},
			"binary":       {"A", "000000", "100644", ReasonBinary, nil},
			"edit":         {"M", "100644", "100755", "", &Counts{1, 1}},
			"empty":        {"A", "000000", "100644", ReasonEmpty, &Counts{}},
			"exec.png":     {"M", "100644", "100755", ReasonMode, &Counts{}},
			"moved.png":    {"R", "100644", "100644", ReasonRename, &Counts{}},
			"huge":         {"A", "000000", "100644", ReasonLineTooLong, nil},
			"link":         {"A", "000000", "120000", ReasonLink, nil},
			"mode":         {"M", "100644", "100755", ReasonMode, &Counts{}},
			"module":       {"A", "000000", "160000", ReasonSubmodule, nil},
			"type":         {"T", "100644", "120000", ReasonTypeChange, nil},
			"z":            {"A", "000000", "100644", "", &Counts{1, 0}},
		}
		names := make(map[string]bool)
		for index, p := range prepareAll(t, r.scope("--staged")) {
			info := p.Info
			w, ok := want[p.Path]
			if !ok || info.Ordinal != index || info.Status != w.status || info.OldMode != w.oldMode || info.NewMode != w.newMode ||
				info.Reason != w.reason || !reflect.DeepEqual(info.Counts, w.counts) {
				t.Errorf("%q: got %+v, counts %+v, want %+v", p.Path, info, info.Counts, w)
			}
			if names[info.NewName] || info.NewName != DisplayPath([]byte(p.Path)) || p.Path == "after\tname" && info.OldName != `"before\tname"` {
				t.Errorf("wrong or duplicate display names: %+v", info)
			}
			names[info.NewName] = true
			// Only unknown binary content gains sizes. Pure renames and mode changes of an image stay as they were.
			if wantBinary := p.Path == "binary"; (info.Binary != nil) != wantBinary ||
				wantBinary && (info.Binary.Old != nil || info.Binary.New == nil || *info.Binary.New.Size != 3 || info.Binary.New.Format != "") {
				t.Errorf("%q: binary metadata %+v", p.Path, info.Binary)
			}
			if w.reason != "" {
				if info.Kind != "summary" || p.Record != nil || p.Excerpt != nil || info.Changes != 0 {
					t.Errorf("unexpected text in summary: %+v", p)
				}
			} else if info.Kind != "full" || p.Record == nil || info.Changes != 1 {
				t.Errorf("missing text: %+v", p)
			}
			delete(want, p.Path)
		}
		if len(want) != 0 {
			t.Errorf("missing files: %v", want)
		}
	})
}
