package history

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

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

func TestTouches(t *testing.T) {
	store, session, ids := touchFixture(t)
	handler := Handler(testHost, testPrefix, session, store, nil)
	send := func(ctx context.Context, route, origin string, header bool) *httptest.ResponseRecorder {
		req := httptest.NewRequestWithContext(ctx, http.MethodGet, testOrigin+testPrefix+route, nil)
		req.Header.Set("Origin", origin)
		if header {
			req.Header.Set(dataHeader, "1")
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		return w
	}
	get := func(route string, status int) *httptest.ResponseRecorder {
		t.Helper()
		w := send(t.Context(), route, testOrigin, true)
		if w.Code != status {
			t.Fatalf("GET %s: %d want %d: %s", route, w.Code, status, w.Body)
		}
		return w
	}
	build := func(first, last string) string {
		t.Helper()
		var result ComparisonIndex
		w := get("comparison?first="+first+"&last="+last, http.StatusOK)
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil || result.Key == "" {
			t.Fatalf("comparison: %+v, %v", result, err)
		}
		return result.Key
	}
	query := func(key string, ordinal int, rangeFirst, rangeLast string) string {
		return "touches?key=" + key + "&ordinal=" + strconv.Itoa(ordinal) + "&first=" + rangeFirst + "&last=" + rangeLast
	}
	checkMatches := func(route string, want ...string) {
		t.Helper()
		var got []string
		w := get(route, http.StatusOK)
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || !slices.Equal(got, want) {
			t.Fatalf("matches %v, %v; want %v", got, err, want)
		}
	}
	walks := 0
	store.walkTouches = func(ctx context.Context, h *gitdiff.History, selection commitRange) (*gitdiff.TouchIndex, error) {
		walks++
		return h.Touches(ctx, selection.first, selection.last)
	}
	key := build(ids[0], ids[3])
	checkMatches(query(key, 0, ids[0], ids[3]), ids...)
	checkMatches(query(key, 1, ids[0], ids[3]), ids[2], ids[3])
	if walks != 1 {
		t.Fatalf("two files used %d walks", walks)
	}
	inspection := build(ids[1], ids[1])
	checkMatches(query(inspection, 1, ids[0], ids[3]), ids[0], ids[1])
	if walks != 1 {
		t.Fatalf("an inspection changed the cached range: %d walks", walks)
	}
	checkMatches(query(inspection, 1, ids[1], ids[3]), ids[1])
	if walks != 2 {
		t.Fatalf("outer range replacement: %d walks", walks)
	}
	get(query(key, 0, ids[0], ids[3]), http.StatusConflict)
	get(query(inspection, 0, ids[2], ids[3]), http.StatusBadRequest)
	get(query(inspection, 5, ids[0], ids[3]), http.StatusNotFound)
	for _, suffix := range []string{"&path=private", "&ordinal=1", "&first=HEAD"} {
		get(query(inspection, 0, ids[0], ids[3])+suffix, http.StatusBadRequest)
	}
	get(query(inspection, 0, "HEAD", ids[3]), http.StatusBadRequest)
	get(query(inspection, 0, ids[3], ids[0]), http.StatusBadRequest)
	get(strings.Replace(query(inspection, 1, ids[0], ids[3]), "ordinal=1", "ordinal=01", 1), http.StatusBadRequest)
	valid := query(inspection, 0, ids[1], ids[3])
	if w := send(t.Context(), valid, "http://other.example", true); w.Code != http.StatusForbidden {
		t.Fatalf("foreign touches request: %d", w.Code)
	}
	if w := send(t.Context(), valid, testOrigin, false); w.Code != http.StatusForbidden {
		t.Fatalf("touches request without header: %d", w.Code)
	}
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	if w := send(canceled, valid, testOrigin, true); w.Code != http.StatusRequestTimeout {
		t.Fatalf("canceled touches request: %d", w.Code)
	}
	store.walkTouches = func(context.Context, *gitdiff.History, commitRange) (*gitdiff.TouchIndex, error) {
		return nil, gitdiff.ErrTouchLimit
	}
	if w := get(query(inspection, 0, ids[0], ids[3]), http.StatusUnprocessableEntity); !strings.Contains(w.Body.String(), "touch-limit") {
		t.Fatalf("missing budget code: %s", w.Body)
	}
	get("file?key="+inspection+"&ordinal=0", http.StatusOK)

	t.Run("replacement cancels metadata before another lookup", func(t *testing.T) {
		store, session, ids := touchFixture(t)
		ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
		defer cancel()
		started := make(chan context.Context, 1)
		store.walkTouches = func(ctx context.Context, _ *gitdiff.History, _ commitRange) (*gitdiff.TouchIndex, error) {
			started <- ctx
			<-ctx.Done()
			return nil, ctx.Err()
		}
		build := func(selection commitRange) string {
			t.Helper()
			scope, err := session.Scope(ctx, selection.first, selection.last)
			if err != nil {
				t.Fatal(err)
			}
			report, err := store.Build(ctx, scope, selection.first, selection.last)
			if err != nil {
				t.Fatal(err)
			}
			return report.Key
		}
		original := commitRange{ids[0], ids[3]}
		key := build(original)
		finished := make(chan error, 1)
		go func() {
			_, err := store.touches(ctx, session, key, 0, original)
			finished <- err
		}()
		var walk context.Context
		select {
		case walk = <-started:
		case <-ctx.Done():
			t.Fatal("metadata walk did not start")
		}
		build(commitRange{ids[1], ids[3]})
		if walk.Err() == nil {
			t.Fatal("publishing another combined comparison left the old walk active")
		}
		store.mu.RLock()
		task := store.touch
		store.mu.RUnlock()
		if task != nil {
			t.Fatal("publishing another combined comparison retained its predecessor's cache")
		}
		select {
		case err := <-finished:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("replaced lookup: %v", err)
			}
		case <-ctx.Done():
			t.Fatal("replaced lookup did not stop")
		}
	})

	t.Run("coalesced cancellation", func(t *testing.T) {
		store, session, ids := touchFixture(t)
		started := make(chan context.Context, 3)
		finish := make(chan struct{}, 1)
		store.walkTouches = func(ctx context.Context, h *gitdiff.History, selection commitRange) (*gitdiff.TouchIndex, error) {
			started <- ctx
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-finish:
				return h.Touches(ctx, selection.first, selection.last)
			}
		}
		first, last := ids[0], ids[3]
		outer := commitRange{first, last}
		scope, err := session.Scope(t.Context(), first, last)
		if err != nil {
			t.Fatal(err)
		}
		comparison, err := store.Build(t.Context(), scope, first, last)
		if err != nil {
			t.Fatal(err)
		}
		lookup := func(ctx context.Context) <-chan error {
			answer := make(chan error, 1)
			key, selection := comparison.Key, outer
			go func() {
				_, err := store.touches(ctx, session, key, 0, selection)
				answer <- err
			}()
			return answer
		}
		waitForWalk := func() context.Context {
			t.Helper()
			select {
			case ctx := <-started:
				return ctx
			case <-time.After(5 * time.Second):
				t.Fatal("metadata walk did not start")
				return nil
			}
		}
		waitForAnswer := func(answer <-chan error) error {
			t.Helper()
			select {
			case err := <-answer:
				return err
			case <-time.After(5 * time.Second):
				t.Fatal("lookup did not finish")
				return nil
			}
		}
		waiters := func(want int) {
			t.Helper()
			deadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(deadline) {
				store.mu.RLock()
				task := store.touch
				ready := task != nil && task.waiters == want
				store.mu.RUnlock()
				if ready {
					return
				}
				time.Sleep(time.Millisecond)
			}
			t.Fatalf("did not find %d waiters", want)
		}
		one, cancelOne := context.WithCancel(t.Context())
		defer cancelOne()
		firstAnswer := lookup(one)
		walk := waitForWalk()
		two, cancelTwo := context.WithCancel(t.Context())
		defer cancelTwo()
		secondAnswer := lookup(two)
		waiters(2)
		cancelOne()
		if err := waitForAnswer(firstAnswer); !errors.Is(err, context.Canceled) || walk.Err() != nil {
			t.Fatalf("first waiter: %v, shared walk: %v", err, walk.Err())
		}
		finish <- struct{}{}
		if err := waitForAnswer(secondAnswer); err != nil {
			t.Fatalf("remaining waiter: %v", err)
		}
		select {
		case <-started:
			t.Fatal("the remaining waiter started a second walk")
		default:
		}
		outer = commitRange{ids[1], last}
		scope, err = session.Scope(t.Context(), outer.first, outer.last)
		if err != nil {
			t.Fatal(err)
		}
		comparison, err = store.Build(t.Context(), scope, outer.first, outer.last)
		if err != nil {
			t.Fatal(err)
		}
		single, cancelSingle := context.WithCancel(t.Context())
		defer cancelSingle()
		singleAnswer := lookup(single)
		walk = waitForWalk()
		cancelSingle()
		if err := waitForAnswer(singleAnswer); !errors.Is(err, context.Canceled) {
			t.Fatalf("last waiter: %v", err)
		}
		select {
		case <-walk.Done():
		case <-time.After(5 * time.Second):
			t.Fatal("abandoned walk remained active")
		}
		thirdAnswer := lookup(t.Context())
		waitForWalk()
		fourthAnswer := lookup(t.Context())
		waiters(2)
		// Normal comparison builds can evict an index while marks are still
		// being computed. Both lookups must reject the old key on return.
		comparison, err = store.Build(t.Context(), scope, outer.first, outer.last)
		if err != nil {
			t.Fatal(err)
		}
		finish <- struct{}{}
		if err := waitForAnswer(thirdAnswer); !errors.Is(err, ErrComparisonStale) {
			t.Fatalf("evicted first waiter: %v", err)
		}
		if err := waitForAnswer(fourthAnswer); !errors.Is(err, ErrComparisonStale) {
			t.Fatalf("evicted second waiter: %v", err)
		}
		thirdAnswer = lookup(t.Context())
		if err := waitForAnswer(thirdAnswer); err != nil {
			t.Fatal(err)
		}
		select {
		case <-started:
			t.Fatal("concurrent lookups did not share the new walk")
		default:
		}
	})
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
