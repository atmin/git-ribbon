package history

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/atmin/git-ribbon/internal/gitdiff"
)

const testHost = "127.0.0.1:38159"
const testPrefix = "/session/5bce41015a049a74f5a4215b44bd3a23/"
const testOrigin = "http://" + testHost

func testHandler(t *testing.T, extra int) (http.Handler, string, string) {
	t.Helper()
	runner, git := historyRepo(t)
	name := filepath.Join(runner.Dir, "guide.txt")
	if err := os.WriteFile(name, []byte("before\n"), 0600); err != nil {
		t.Fatal(err)
	}
	git("add", ".")
	git("commit", "-qm", "root")
	root := git("rev-parse", "HEAD")
	if extra > 0 {
		tree := git("rev-parse", "HEAD^{tree}")
		tip := root
		for range extra {
			tip = git("commit-tree", tree, "-p", tip, "-m", "intermediate")
		}
		git("update-ref", "refs/heads/main", tip)
	}
	if err := os.WriteFile(name, []byte("after\n"), 0600); err != nil {
		t.Fatal(err)
	}
	git("commit", "-qam", "after")
	tip := git("rev-parse", "HEAD")
	session, err := gitdiff.OpenHistory(context.Background(), runner, "")
	if err != nil {
		t.Fatal(err)
	}
	store := NewComparisons(t.TempDir())
	t.Cleanup(func() { _ = store.Close() })
	handler := Handler(testHost, testPrefix, session, store, map[string][]byte{
		"": []byte("<!doctype html><title>History</title>"), "history.js": []byte("export {};"),
	})
	return handler, root, tip
}

func TestRoutes(t *testing.T) {
	handler, root, tip := testHandler(t, 100)
	get := func(route string, status int) *httptest.ResponseRecorder {
		t.Helper()
		w := httptest.NewRecorder()
		r := httptest.NewRequest(http.MethodGet, testOrigin+testPrefix+route, nil)
		r.Header.Set("X-Git-Ribbon-History", "1")
		r.Header.Set("Origin", testOrigin)
		handler.ServeHTTP(w, r)
		if w.Code != status || w.Header().Get("Location") != "" {
			t.Fatalf("GET %s: %d %v %s", route, w.Code, w.Header(), w.Body)
		}
		return w
	}
	query := "comparison?first=" + tip + "&last=" + tip
	get(query, http.StatusBadRequest)
	if page := get("", http.StatusOK); !strings.Contains(page.Header().Get("Content-Type"), "text/html") {
		t.Fatalf("page MIME: %v", page.Header())
	}
	if js := get("history.js", http.StatusOK); !strings.Contains(js.Header().Get("Content-Type"), "javascript") {
		t.Fatalf("script MIME: %v", js.Header())
	}

	var page struct {
		Tip string
		gitdiff.HistoryPage
	}
	if err := json.Unmarshal(get("commits", http.StatusOK).Body.Bytes(), &page); err != nil ||
		page.Tip != tip || len(page.Entries) != 100 || page.Entries[99].ID != tip || !page.HasEarlier || page.Next == "" {
		t.Fatalf("history page: %+v, %v", page, err)
	}
	get("commits?cursor="+root, http.StatusBadRequest)
	earlierRoute := "commits?cursor=" + page.Next
	earlierResponse := get(earlierRoute, http.StatusOK)
	var earlier gitdiff.HistoryPage
	if err := json.Unmarshal(earlierResponse.Body.Bytes(), &earlier); err != nil ||
		len(earlier.Entries) != 2 || earlier.Entries[0].ID != root || earlier.Entries[1].ID != page.Next ||
		earlier.HasEarlier || earlier.Next != "" {
		t.Fatalf("earlier page: %+v, %v", earlier, err)
	}
	if retry := get(earlierRoute, http.StatusOK); retry.Body.String() != earlierResponse.Body.String() {
		t.Fatal("retry changed the earlier page")
	}
	for _, route := range []string{
		"commits?cursor=" + root, "commits?cursor=" + root + "&cursor=" + tip, "commits?other=1",
		"comparison?first=HEAD&last=" + tip, "comparison?first=" + tip + "&last=" + root,
		query + "&last=" + tip, query + "&path=private", "comparison?first=..%2Fcheckout&last=" + tip,
		"counts?ids=" + tip + "," + tip, "counts?ids=" + tip + "&ids=" + root, "counts?ids=HEAD",
	} {
		get(route, http.StatusBadRequest)
	}
	var counts []gitdiff.HistoryCount
	if err := json.Unmarshal(get("counts?ids="+tip, http.StatusOK).Body.Bytes(), &counts); err != nil ||
		len(counts) != 1 || counts[0].Additions == nil || *counts[0].Additions != 1 {
		t.Fatalf("counts: %+v, %v", counts, err)
	}

	var index ComparisonIndex
	if err := json.Unmarshal(get(query, http.StatusOK).Body.Bytes(), &index); err != nil ||
		index.Key == "" || index.Index == "" {
		t.Fatalf("comparison: %+v, %v", index, err)
	}
	rec := "file?key=" + index.Key + "&ordinal="
	for _, ordinal := range []string{"-1", "00", "1%00", "0&ordinal=1"} {
		get(rec+ordinal, http.StatusBadRequest)
	}
	get(rec+"1", http.StatusNotFound)
	var record struct {
		NewName, Original string
	}
	decodePacked(t, get(rec+"0", http.StatusOK).Body.String(), true, &record)
	if record.NewName != "guide.txt" || record.Original != "before\n" {
		t.Fatalf("file record: %+v", record)
	}
	get("comparison?first="+root+"&last="+root, http.StatusOK)
	stale := get(rec+"0", http.StatusConflict)
	if !strings.Contains(stale.Body.String(), `"code":"stale"`) {
		t.Fatalf("missing stale-key code: %s", stale.Body)
	}
}

func TestDetails(t *testing.T) {
	handler, root, tip := testHandler(t, 100)
	get := func(route, origin string, header bool, status int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, testOrigin+testPrefix+route, nil)
		req.Header.Set("Origin", origin)
		if header {
			req.Header.Set(dataHeader, "1")
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != status {
			t.Fatalf("%s: %d, want %d: %s", route, w.Code, status, w.Body)
		}
		return w
	}
	details := "details?id=" + tip
	get(details, testOrigin, true, http.StatusBadRequest)
	page := get("commits", testOrigin, true, http.StatusOK)
	var meta struct{ Tip, Repository string }
	if err := json.Unmarshal(page.Body.Bytes(), &meta); err != nil || meta.Tip != tip || meta.Repository == "" ||
		filepath.Base(meta.Repository) != meta.Repository {
		t.Fatalf("history metadata: %+v, %v", meta, err)
	}
	var record gitdiff.HistoryDetails
	w := get(details, testOrigin, true, http.StatusOK)
	if err := json.Unmarshal(w.Body.Bytes(), &record); err != nil || record.ID != tip || record.Message != "after\n" ||
		record.Committer.Name != "History Test" {
		t.Fatalf("details: %+v, %v", record, err)
	}
	for _, query := range []string{"", "?id=", "?id=HEAD", "?id=" + root, "?id=" + tip + "^",
		"?id=" + tip[:7], "?id=" + tip + "&id=" + tip, "?id=" + tip + "&path=private"} {
		get("details"+query, testOrigin, true, http.StatusBadRequest)
	}
	get(details, testOrigin, false, http.StatusForbidden)
	get(details, "http://other.example", true, http.StatusForbidden)
}

func TestAccess(t *testing.T) {
	handler, _, _ := testHandler(t, 0)
	for _, tc := range []struct {
		name, method, path, host, origin, custom string
		status                                   int
	}{
		{"page", "GET", testPrefix, testHost, "", "", 200},
		{"wrong host", "GET", testPrefix, "localhost:38159", "", "", 403},
		{"foreign origin", "GET", testPrefix, testHost, "http://other.example", "", 403},
		{"opaque origin", "GET", testPrefix, testHost, "null", "", 403},
		{"missing header", "GET", testPrefix + "commits", testHost, "", "", 403},
		{"bad header", "GET", testPrefix + "commits", testHost, testOrigin, "2", 403},
		{"missing prefix", "GET", "/history.js", testHost, "", "", 404},
		{"wrong prefix", "GET", "/session/wrong/history.js", testHost, "", "", 404},
		{"no slash", "GET", strings.TrimSuffix(testPrefix, "/"), testHost, "", "", 404},
		{"encoded path", "GET", testPrefix + "%68istory.js", testHost, "", "", 404},
		{"encoded traversal", "GET", testPrefix + "%2e%2e/history.js", testHost, "", "", 404},
		{"traversal", "GET", testPrefix + "../history.js", testHost, "", "", 404},
		{"extra query", "GET", testPrefix + "history.js?other=1", testHost, "", "", 400},
		{"no HEAD", "HEAD", testPrefix, testHost, "", "", 405},
		{"no preflight", "OPTIONS", testPrefix + "commits", testHost, "", "", 405},
		{"no writes", "POST", testPrefix + "comparison", testHost, "", "", 405},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(tc.method, testOrigin+tc.path, nil)
			r.Host = tc.host
			if tc.origin != "" {
				r.Header.Set("Origin", tc.origin)
			}
			if tc.custom != "" {
				r.Header.Set("X-Git-Ribbon-History", tc.custom)
			}
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, r)
			if w.Code != tc.status {
				t.Fatalf("status %d, want %d: %s", w.Code, tc.status, w.Body)
			}
			for header, want := range map[string]string{
				"Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
				"X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
				"Cross-Origin-Resource-Policy": "same-origin",
			} {
				if w.Header().Get(header) != want {
					t.Errorf("%s = %q", header, w.Header().Get(header))
				}
			}
			policy := w.Header().Get("Content-Security-Policy")
			for _, rule := range []string{"script-src 'self'", "style-src 'self'", "connect-src 'self'", "img-src 'self' blob:", "frame-ancestors 'none'"} {
				if !strings.Contains(policy, rule) {
					t.Errorf("missing CSP rule %q", rule)
				}
			}
			for _, header := range []string{"Access-Control-Allow-Origin", "Location"} {
				if w.Header().Get(header) != "" {
					t.Errorf("unexpected response header %s", header)
				}
			}
		})
	}

	r := httptest.NewRequest("GET", testOrigin+testPrefix+"commits", nil)
	r.Header.Set("X-Git-Ribbon-History", "1")
	ctx, cancel := context.WithCancel(r.Context())
	cancel()
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, r.WithContext(ctx))
	if w.Code != http.StatusRequestTimeout || !strings.Contains(w.Body.String(), `"code":"canceled"`) {
		t.Fatalf("canceled request: %d %s", w.Code, w.Body)
	}
}
