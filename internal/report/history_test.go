package report

import (
	"path"
	"regexp"
	"strings"
	"testing"
)

func TestHistoryAssets(t *testing.T) {
	assets, err := HistoryAssets()
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{
		"", "viewer/viewer.js", "viewer/viewer.css", "viewer/ribbon-history.js", "viewer/ribbon-history.css",
		"internal/report/history.js", "internal/report/history.css", "internal/report/history-load.js",
		"internal/report/page.js", "internal/report/page.css", "internal/report/prism.js",
		"internal/report/markdown.js", "internal/report/images.js", "internal/report/gif.js",
	} {
		if len(assets[name]) == 0 {
			t.Errorf("missing asset %q", name)
		}
	}
	refs := regexp.MustCompile(`(?:src|href)="([^"]+)"`)
	for _, ref := range refs.FindAllSubmatch(assets[""], -1) {
		if _, ok := assets[string(ref[1])]; !ok {
			t.Errorf("history HTML references unknown asset %q", ref[1])
		}
	}
	imports := regexp.MustCompile(`(?m)^import .* from "([^"]+)"`)
	for name, source := range assets {
		if path.Ext(name) != ".js" {
			continue
		}
		for _, match := range imports.FindAllSubmatch(source, -1) {
			id := string(match[1])
			if _, ok := assets[path.Join(path.Dir(name), id)]; !ok || !strings.HasPrefix(id, ".") {
				t.Errorf("%s imports unavailable module %q", name, id)
			}
		}
	}
	if _, ok := assets["internal/report/comments.js"]; ok {
		t.Fatal("history serves the comment module")
	}
	entry := string(assets["internal/report/history.js"])
	for _, bad := range []string{"createReview(", "startReport(", "onLineAction:", "innerHTML"} {
		if strings.Contains(entry, bad) {
			t.Errorf("history entry contains %q", bad)
		}
	}
}
