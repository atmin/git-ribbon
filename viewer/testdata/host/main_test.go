package main

import (
	"bytes"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"

	"github.com/atmin/git-ribbon/viewer"
)

func TestRoutes(t *testing.T) {
	const policy = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
	handler := routes()
	for _, tc := range []struct {
		method, path, file, mime string
		status                   int
	}{
		{"GET", "/", "index.html", "text/html", 200},
		{"GET", "/-/static/start.js", "start.js", "javascript", 200},
		{"GET", "/-/static/host.js", "host.js", "javascript", 200},
		{"GET", "/-/static/host.css", "host.css", "text/css", 200},
		{"GET", "/-/static/viewer.js", "viewer.js", "javascript", 200},
		{"GET", "/-/static/viewer.css", "viewer.css", "text/css", 200},
		{"GET", "/-/static/ribbon-history.js", "ribbon-history.js", "javascript", 200},
		{"GET", "/-/static/ribbon-history.css", "ribbon-history.css", "text/css", 200},
		{"GET", "/history", "history.html", "text/html", 200},
		{"GET", "/-/static/example-start.js", "example-start.js", "javascript", 200},
		{"GET", "/-/static/example.js", "example.js", "javascript", 200},
		{"GET", "/-/static/example.css", "example.css", "text/css", 200},
		{"HEAD", "/-/static/viewer.js", "", "javascript", 200},
		{"GET", "/-/static/page.js", "", "", 404},
		{"GET", "/-/static/comments.js", "", "", 404},
		{"GET", "/-/static/main.go", "", "", 404},
		{"POST", "/", "", "", 405},
	} {
		t.Run(tc.method+" "+tc.path, func(t *testing.T) {
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, httptest.NewRequest(tc.method, tc.path, nil))
			if w.Code != tc.status || w.Header().Get("Content-Security-Policy") != policy {
				t.Fatalf("status %d, headers %v", w.Code, w.Header())
			}
			if !strings.Contains(w.Header().Get("Content-Type"), tc.mime) {
				t.Errorf("unexpected MIME type %q", w.Header().Get("Content-Type"))
			}
			if tc.method == "HEAD" && w.Body.Len() != 0 {
				t.Error("HEAD included a body")
			}
			if tc.file == "" {
				return
			}
			fs := host
			if strings.HasPrefix(tc.file, "viewer.") || strings.HasPrefix(tc.file, "ribbon-history.") {
				fs = viewer.Assets
			}
			want, err := fs.ReadFile(tc.file)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(w.Body.Bytes(), want) {
				t.Errorf("served bytes differ from %s", tc.file)
			}
		})
	}
}

func TestReadOnlyPage(t *testing.T) {
	page, err := host.ReadFile("index.html")
	if err != nil {
		t.Fatal(err)
	}
	for _, tag := range []string{
		`<script type="module" src="/-/static/start.js"></script>`,
		`<link rel="stylesheet" href="/-/static/viewer.css">`,
		`<link rel="stylesheet" href="/-/static/host.css">`,
	} {
		if !bytes.Contains(page, []byte(tag)) {
			t.Errorf("missing %s", tag)
		}
	}
	inline := regexp.MustCompile(`(?i)\son[a-z]+\s*=|\sstyle\s*=|<style|javascript:|(src|href)="(https?:)?//`)
	if bytes.Count(page, []byte("<script")) != 1 || inline.Match(page) {
		t.Error("page requires inline or remote content")
	}
	for _, name := range []string{"viewer.js", "host.js", "start.js"} {
		fs := host
		if name == "viewer.js" {
			fs = viewer.Assets
		}
		source, err := fs.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		for _, bad := range []string{
			`innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function`,
			`(?i)setAttribute\s*\(\s*["']style["']|\.cssText\s*=`,
			`clipboard|localStorage|sessionStorage|indexedDB|document\.cookie|\bfetch\s*\(|XMLHttpRequest`,
			`createReview|startReport|formatReview|onbeforeunload`,
		} {
			if match := regexp.MustCompile(bad).Find(source); match != nil {
				t.Errorf("%s contains %q", name, match)
			}
		}
	}
}

func TestHistoryPage(t *testing.T) {
	page, err := host.ReadFile("history.html")
	if err != nil {
		t.Fatal(err)
	}
	for _, tag := range []string{
		`<link rel="stylesheet" href="/-/static/viewer.css">`,
		`<link rel="stylesheet" href="/-/static/ribbon-history.css">`,
		`<link rel="stylesheet" href="/-/static/example.css">`,
		`<script type="module" src="/-/static/example-start.js"></script>`,
		`<button id="marks" type="button" aria-pressed="true">Highlight file changes</button>`,
	} {
		if !bytes.Contains(page, []byte(tag)) {
			t.Errorf("missing %s", tag)
		}
	}
	inline := regexp.MustCompile(`(?i)\son[a-z]+\s*=|\sstyle\s*=|<style|javascript:|(src|href)="(https?:)?//`)
	if bytes.Count(page, []byte("<script")) != 1 || inline.Match(page) {
		t.Error("history example requires inline or remote content")
	}
	source, err := host.ReadFile("example.js")
	if err != nil {
		t.Fatal(err)
	}
	if regexp.MustCompile(`(?m)^import |\bfetch\s*\(|startReport|createReview`).Match(source) {
		t.Error("example.js must use only injected mounts and local fixtures")
	}
}
