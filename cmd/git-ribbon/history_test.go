package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/atmin/git-ribbon/internal/gitdiff"
	"github.com/atmin/git-ribbon/internal/report"
)

func historyCheckout(t *testing.T) (string, string, func(...string) string, func(string) string) {
	t.Helper()
	home := t.TempDir()
	root, tmp := filepath.Join(home, "checkout"), filepath.Join(home, "private")
	for _, dir := range []string{root, tmp} {
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", home)
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	t.Setenv("GIT_AUTHOR_NAME", "History Fixture")
	t.Setenv("GIT_AUTHOR_EMAIL", "history@example.invalid")
	t.Setenv("GIT_COMMITTER_NAME", "History Fixture")
	t.Setenv("GIT_COMMITTER_EMAIL", "history@example.invalid")
	t.Setenv("TMPDIR", tmp)
	t.Chdir(root)
	runner := gitdiff.Runner{Dir: root}
	git := func(args ...string) string {
		t.Helper()
		base := []string{"-c", "core.hooksPath=" + os.DevNull, "-c", "commit.gpgsign=false"}
		out, err := runner.Output(context.Background(), nil, append(base, args...)...)
		if err != nil {
			t.Fatalf("git %v: %v", args, err)
		}
		return strings.TrimSpace(string(out))
	}
	git("init", "--quiet", "--initial-branch=main")
	commit := func(text string) string {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, "guide.txt"), []byte(text+"\n"), 0600); err != nil {
			t.Fatal(err)
		}
		git("add", "guide.txt")
		git("commit", "-qm", text)
		return git("rev-parse", "HEAD")
	}
	return root, tmp, git, commit
}

type runningHistory struct {
	address          string
	out, diagnostics bytes.Buffer
	cancel           context.CancelFunc
	done             chan struct{}
	status           int
}

func startHistory(t *testing.T, args []string, open func(context.Context) error) *runningHistory {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	h := &runningHistory{cancel: cancel, done: make(chan struct{})}
	opened := make(chan string, 1)
	cmd := command{
		stdout: &h.out, stderr: &h.diagnostics, write: report.Write,
		open: func(ctx context.Context, address string) error {
			opened <- address
			return open(ctx)
		},
	}
	go func() {
		h.status = run(ctx, args, cmd)
		close(h.done)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-h.done:
		case <-time.After(5 * time.Second):
			t.Error("history shutdown did not finish")
		}
	})
	select {
	case h.address = <-opened:
	case <-h.done:
		t.Fatalf("history exited before serving: %d %s", h.status, &h.diagnostics)
	case <-time.After(5 * time.Second):
		t.Fatal("history did not start")
	}
	parsed, err := url.Parse(h.address)
	if err != nil || parsed.Scheme != "http" || parsed.Hostname() != "127.0.0.1" || parsed.Port() == "" {
		t.Fatalf("expected a private IPv4 loopback URL, got %q", h.address)
	}
	return h
}

func (h *runningHistory) stop(t *testing.T) {
	t.Helper()
	h.cancel()
	select {
	case <-h.done:
		if h.status != 0 || strings.TrimSpace(h.out.String()) != h.address || !strings.Contains(h.diagnostics.String(), "Ctrl+C") {
			t.Fatalf("history shutdown: %d, out %q, err %q", h.status, &h.out, &h.diagnostics)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("history shutdown did not finish")
	}
}

func readHistoryRoute(t *testing.T, client *http.Client, address, route string) []byte {
	t.Helper()
	r, err := http.NewRequest(http.MethodGet, address+route, nil)
	if err != nil {
		t.Fatal(err)
	}
	r.Header.Set("X-Git-Ribbon-History", "1")
	res, err := client.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	if err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("GET %s: %d %v %s", route, res.StatusCode, err, body)
	}
	return body
}

func TestHistoryCommand(t *testing.T) {
	root, tmp, git, commit := historyCheckout(t)
	var diagnostics bytes.Buffer
	cmd := command{stdout: io.Discard, stderr: &diagnostics, write: report.Write,
		open: func(context.Context, string) error { t.Error("unexpected opener call"); return nil }}
	for _, tc := range []struct {
		args     []string
		status   int
		contains string
	}{
		{[]string{"--history", "--staged"}, 2, "usage"},
		{[]string{"--history", "main...HEAD"}, 2, "usage"},
		{[]string{"--history", "main..HEAD"}, 2, "usage"},
		{[]string{"--history", "HEAD^-"}, 2, "usage"},
		{[]string{"--history", "HEAD^@"}, 2, "usage"},
		{[]string{"--history", "HEAD^!"}, 2, "usage"},
		{[]string{"--history", "^HEAD"}, 2, "usage"},
		{[]string{"--history", "HEAD", "main"}, 2, "usage"},
		{[]string{"--history", ""}, 2, "usage"},
		{[]string{"--history"}, 1, "branch has no commits"},
	} {
		diagnostics.Reset()
		if status := run(context.Background(), tc.args, cmd); status != tc.status || !strings.Contains(diagnostics.String(), tc.contains) {
			t.Errorf("%v: status %d, diagnostic %q", tc.args, status, &diagnostics)
		}
	}

	t.Run("outside a working tree", func(t *testing.T) {
		t.Chdir(tmp)
		t.Setenv("GIT_CEILING_DIRECTORIES", filepath.Dir(tmp))
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		diagnostics.Reset()
		if status := run(ctx, []string{"--history"}, cmd); status != 1 ||
			!strings.Contains(diagnostics.String(), "not a Git working tree") {
			t.Fatalf("repository failure: %d %s", status, &diagnostics)
		}
	})

	a := commit("baseline")
	b := commit("changed")
	c := commit("tip")
	git("branch", "history", b)
	diagnostics.Reset()
	if status := run(context.Background(), []string{"--history", "missing"}, cmd); status != 1 || !strings.Contains(diagnostics.String(), "invalid revision") {
		t.Fatalf("invalid revision: %d %s", status, &diagnostics)
	}
	if files, err := os.ReadDir(tmp); err != nil || len(files) != 0 {
		t.Fatalf("invalid commands left temporary files: %v, %v", files, err)
	}

	beforeOpen := snapshot(t, root)
	h := startHistory(t, []string{"--history", "main"}, func(context.Context) error { return nil })
	if afterOpen := snapshot(t, root); !reflect.DeepEqual(beforeOpen, afterOpen) {
		t.Fatal("starting history changed the repository")
	}
	git("update-ref", "refs/heads/main", b)
	before := snapshot(t, root)
	client := &http.Client{Transport: &http.Transport{}, Timeout: 5 * time.Second}
	t.Cleanup(client.CloseIdleConnections)
	if body := readHistoryRoute(t, client, h.address, ""); !bytes.Contains(body, []byte("Repository history")) {
		t.Fatal("missing history page")
	}
	var page struct {
		Tip string
		gitdiff.HistoryPage
	}
	if err := json.Unmarshal(readHistoryRoute(t, client, h.address, "commits"), &page); err != nil ||
		page.Tip != c || len(page.Entries) != 3 || page.Entries[2].ID != c {
		t.Fatalf("moving tip changed the session: %+v, %v", page, err)
	}
	var comparison struct{ Key, Index string }
	query := "comparison?first=" + b + "&last=" + c
	if err := json.Unmarshal(readHistoryRoute(t, client, h.address, query), &comparison); err != nil {
		t.Fatal(err)
	}
	index := decodeElement(t, []byte(`<script id="ribbon-index">`+comparison.Index+"</script>"), "index")
	scope := index["scope"].(map[string]any)
	if scope["left"] != a || scope["right"] != c {
		t.Fatalf("wrong Git endpoints: %v", scope)
	}
	encoded := readHistoryRoute(t, client, h.address, "file?key="+comparison.Key+"&ordinal=0")
	record := decodeElement(t, []byte(`<script id="ribbon-file-0">`+string(encoded)+"</script>"), "file-0")
	edits := record["edits"].([]any)
	if record["original"] != git("show", a+":guide.txt")+"\n" || len(edits) != 1 ||
		edits[0].([]any)[2] != git("show", c+":guide.txt")+"\n" ||
		!strings.Contains(git("diff", a, c, "--"), "+tip") {
		t.Fatalf("comparison does not match Git: %v", record)
	}
	if entries, err := os.ReadDir(tmp); err != nil || len(entries) != 1 || !entries[0].IsDir() {
		t.Fatalf("expected one private session directory: %v, %v", entries, err)
	} else if info, err := entries[0].Info(); err != nil || info.Mode().Perm() != 0700 {
		t.Fatalf("session permissions: %v, %v", info, err)
	}
	h.stop(t)
	if after := snapshot(t, root); !reflect.DeepEqual(before, after) {
		t.Fatal("history changed the index, refs or working files")
	}
	if files, err := os.ReadDir(tmp); err != nil || len(files) != 0 {
		t.Fatalf("session files after shutdown: %v, %v", files, err)
	}

	var offline string
	cmd.open = func(_ context.Context, path string) error { offline = path; return nil }
	if status := run(context.Background(), []string{"history"}, cmd); status != 0 || offline == "" {
		t.Fatalf("history ref stopped working: %d %q", status, offline)
	}
	html, err := os.ReadFile(offline)
	if err != nil || !bytes.Contains(html, []byte("startReport(document")) {
		t.Fatalf("history ref did not produce an offline review: %v", err)
	}
}

func TestHistorySession(t *testing.T) {
	_, tmp, _, commit := historyCheckout(t)
	commit("before")
	tip := commit("after")
	client := &http.Client{Transport: &http.Transport{}, Timeout: 5 * time.Second}
	t.Cleanup(client.CloseIdleConnections)

	t.Run("general OPTIONS is rejected", func(t *testing.T) {
		h := startHistory(t, []string{"--history"}, func(context.Context) error { return nil })
		addr, err := url.Parse(h.address)
		if err != nil {
			t.Fatal(err)
		}
		conn, err := net.DialTimeout("tcp4", addr.Host, time.Second)
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		if err := conn.SetDeadline(time.Now().Add(time.Second)); err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(conn, "OPTIONS * HTTP/1.1\r\nHost: "+addr.Host+"\r\n\r\n"); err != nil {
			t.Fatal(err)
		}
		response, err := http.ReadResponse(bufio.NewReader(conn), nil)
		if err != nil {
			t.Fatal(err)
		}
		_ = response.Body.Close()
		if response.StatusCode != http.StatusNotFound {
			t.Fatalf("OPTIONS * returned %d", response.StatusCode)
		}
		h.stop(t)
	})
	t.Run("wait for opener cancellation", func(t *testing.T) {
		exited := make(chan struct{})
		h := startHistory(t, []string{"--history"}, func(ctx context.Context) error {
			<-ctx.Done()
			time.Sleep(20 * time.Millisecond)
			close(exited)
			return ctx.Err()
		})
		h.stop(t)
		select {
		case <-exited:
		default:
			t.Fatal("the command exited before the opener handled cancellation")
		}
	})
	t.Run("failed opener", func(t *testing.T) {
		h := startHistory(t, []string{"--history"}, func(context.Context) error { return errors.New("no browser") })
		readHistoryRoute(t, client, h.address, "commits")
		h.stop(t)
	})
	t.Run("blocked opener and in-flight Git", func(t *testing.T) {
		realGit, err := exec.LookPath("git")
		if err != nil {
			t.Fatal(err)
		}
		dir, err := os.MkdirTemp(filepath.Dir(tmp), "fake-git-")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(dir) })
		t.Setenv("RIBBON_TEST_REAL_GIT", realGit)
		started := filepath.Join(dir, "started")
		t.Setenv("RIBBON_TEST_STARTED", started)
		t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
		script := `#!/bin/sh
case " $* " in
  *" --numstat "*) : > "$RIBBON_TEST_STARTED"; exec sleep 30 ;;
esac
exec "$RIBBON_TEST_REAL_GIT" "$@"
`
		if err := os.WriteFile(filepath.Join(dir, "git"), []byte(script), 0700); err != nil {
			t.Fatal(err)
		}
		release := make(chan struct{})
		defer close(release)
		h := startHistory(t, []string{"--history"}, func(context.Context) error { <-release; return nil })
		readHistoryRoute(t, client, h.address, "commits")
		r, err := http.NewRequest(http.MethodGet, h.address+"counts?ids="+tip, nil)
		if err != nil {
			t.Fatal(err)
		}
		r.Header.Set("X-Git-Ribbon-History", "1")
		inflight := make(chan error, 1)
		go func() {
			res, err := client.Do(r)
			if res != nil {
				_ = res.Body.Close()
			}
			inflight <- err
		}()
		deadline := time.Now().Add(4 * time.Second)
		for {
			if _, err := os.Stat(started); err == nil {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("the count request did not start Git")
			}
			time.Sleep(5 * time.Millisecond)
		}
		h.stop(t)
		select {
		case <-inflight:
		case <-time.After(5 * time.Second):
			t.Fatal("the count request survived shutdown")
		}
		if files, err := os.ReadDir(tmp); err != nil || len(files) != 0 {
			t.Fatalf("shutdown left temporary files: %v, %v", files, err)
		}
	})
}
