package report

import (
	"bytes"
	"path"
	"regexp"
	"strings"
	"testing"

	"github.com/atmin/git-ribbon/viewer"
)

func TestHistoryAssets(t *testing.T) {
	assets, err := HistoryAssets()
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{
		"", "viewer/viewer.js", "viewer/viewer.css", "viewer/ribbon-history.js", "viewer/ribbon-history.css", "viewer/ribbon-theme.css",
		"internal/report/history.js", "internal/report/history.css", "internal/report/history-load.js",
		"internal/report/page.js", "internal/report/page.css", "internal/report/prism.js",
		"viewer/ribbon-markdown.js", "viewer/ribbon-reader.js", "viewer/ribbon-reader.css",
		"viewer/ribbon-inspector.js", "viewer/ribbon-inspector.css",
		"internal/report/images.js", "internal/report/gif.js",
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
	for _, name := range []string{"ribbon-markdown.js", "ribbon-reader.js", "ribbon-reader.css"} {
		want, err := viewer.Assets.ReadFile(name)
		if err != nil || !bytes.Equal(assets["viewer/"+name], want) {
			t.Errorf("history does not serve the shared %s unchanged", name)
		}
	}
	if _, ok := assets["internal/report/markdown.js"]; ok {
		t.Error("history serves a second Markdown module")
	}
	if strings.Contains(entry, "request(") || strings.Contains(entry, "navigator.clipboard") {
		t.Error("history interaction reads private data through the Git adapter")
	}
	inspector := string(assets["viewer/ribbon-inspector.js"])
	if !strings.Contains(entry, "mountHistoryInspector(container,") || !strings.Contains(inspector, "createComparisonLoader(") ||
		strings.Contains(inspector, "getElementById") || strings.Contains(inspector, "innerHTML") {
		t.Error("history must construct the shared inspector with local references")
	}
	loader := string(assets["internal/report/history-load.js"])
	if !strings.Contains(loader, "mountFiles(node,") || !strings.Contains(loader, "fetchRecord: task.record") {
		t.Error("history does not mount the shared Files reader with on-demand records")
	}
	html := string(assets[""])
	if !strings.Contains(inspector, `id: "commits-divider", "data-resize-panel": true`) ||
		!bytes.Contains(assets["viewer/ribbon-reader.css"], []byte(`.ribbon-divider:where([data-resize-panel]) {`)) {
		t.Error("the Commits divider must opt in to the shared grip styles")
	}
	for _, name := range []string{"ribbon-reader.css", "ribbon-inspector.css"} {
		if strings.Count(html, `href="viewer/`+name+`"`) != 1 {
			t.Errorf("history must link %s exactly once", name)
		}
	}
	theme, err := viewer.Assets.ReadFile("ribbon-theme.css")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(assets["viewer/ribbon-theme.css"], theme) ||
		strings.Count(html, `href="viewer/ribbon-theme.css"`) != 1 ||
		!strings.Contains(html, `<html lang="en" class="gr-theme">`) {
		t.Error("history must use the exact theme asset once on its root")
	}
	for _, removed := range []string{`id="file-list"`, `id="previous-file"`, `id="next-file"`} {
		if strings.Contains(html, removed) {
			t.Errorf("history duplicates the reader control %s", removed)
		}
	}
}
