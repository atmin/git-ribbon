package gitdiff

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync"
)

var (
	ErrUnbornHistory = errors.New("the branch has no commits")
	ErrHistoryCursor = errors.New("unknown history cursor")
)

const historyPageSize = 100

// HistoryEntry holds the display metadata for one commit.
type HistoryEntry struct {
	ID      string `json:"id"`
	Unix    int64  `json:"unix"`
	Subject string `json:"subject"`
}

// HistoryPage holds one oldest-first slice. Boundary is the oldest readable
// commit when its first parent is unavailable. Next names an earlier page.
type HistoryPage struct {
	Entries    []HistoryEntry `json:"entries"`
	Next       string         `json:"next,omitempty"`
	Boundary   string         `json:"boundary,omitempty"`
	HasEarlier bool           `json:"hasEarlier"`
}

// History pages through one pinned first-parent chain.
type History struct {
	base Scope
	tip  string

	mu    sync.Mutex
	pages map[string]HistoryPage
	next  string
	order map[string]int
}

// OpenHistory resolves the tip once, including tips with unavailable parents.
func OpenHistory(ctx context.Context, r Runner, tip string) (*History, error) {
	base, err := openRepository(ctx, r)
	if err != nil {
		return nil, err
	}
	var id string
	if tip == "" || tip == "HEAD" {
		var unborn bool
		id, unborn, err = base.head(ctx)
		if unborn {
			return nil, ErrUnbornHistory
		}
	} else {
		id, err = base.commitID(ctx, tip)
	}
	if err != nil {
		return nil, err
	}
	if !validID(id) {
		return nil, fmt.Errorf("%w: invalid history tip ID", ErrMismatch)
	}
	base.Runner.Env = append(base.Runner.Env, "GIT_GRAFT_FILE="+os.DevNull)
	return &History{base: base, tip: id, pages: make(map[string]HistoryPage), order: make(map[string]int)}, nil
}

func (h *History) Tip() string { return h.tip }

// Page accepts the empty cursor for the initial page or a cursor it issued.
func (h *History) Page(ctx context.Context, cursor string) (HistoryPage, error) {
	if err := ctx.Err(); err != nil {
		return HistoryPage{}, err
	}
	h.mu.Lock()
	cached, ok := h.pages[cursor]
	allowed := cursor == h.next
	h.mu.Unlock()
	if ok {
		return clonePage(cached), nil
	}
	if !allowed {
		return HistoryPage{}, ErrHistoryCursor
	}
	start := cursor
	if start == "" {
		start = h.tip
	}
	page, err := h.readPage(ctx, start)
	if err != nil {
		return HistoryPage{}, err
	}

	h.mu.Lock()
	defer h.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return HistoryPage{}, err
	}
	if cached, ok := h.pages[cursor]; ok {
		return clonePage(cached), nil
	}
	for i := len(page.Entries) - 1; i >= 0; i-- {
		h.order[page.Entries[i].ID] = len(h.order)
	}
	h.pages[cursor] = page
	h.next = page.Next
	return clonePage(page), nil
}

func clonePage(page HistoryPage) HistoryPage {
	page.Entries = slices.Clone(page.Entries)
	return page
}

func (h *History) readPage(ctx context.Context, start string) (HistoryPage, error) {
	entries, err := readHistoryLog(ctx, h.base.Runner, "--first-parent", start)
	if err != nil {
		var gitErr *GitError
		if errors.As(err, &gitErr) && strings.Contains(gitErr.Stderr, "Failed to traverse parents of commit") {
			return h.recoverPage(ctx, start, err)
		}
		return HistoryPage{}, err
	}
	if len(entries) == 0 || entries[0].ID != start {
		return HistoryPage{}, fmt.Errorf("%w: history walk did not start at the expected commit", ErrMismatch)
	}
	boundary := ""
	if len(entries) <= historyPageSize {
		last := entries[len(entries)-1].ID
		object, err := readCommitObject(ctx, h.base.Runner, last)
		if err != nil {
			return HistoryPage{}, err
		}
		if object.parent != "" {
			boundary = last
		}
	}
	return makeHistoryPage(entries, boundary), nil
}

func makeHistoryPage(entries []HistoryEntry, boundary string) HistoryPage {
	page := HistoryPage{Entries: entries, Boundary: boundary, HasEarlier: boundary != ""}
	if len(entries) > historyPageSize {
		page.Next = entries[historyPageSize].ID
		page.Entries = entries[:historyPageSize]
		page.Boundary = ""
		page.HasEarlier = true
	}
	slices.Reverse(page.Entries)
	return page
}

func readHistoryLog(ctx context.Context, runner Runner, walk string, ids ...string) ([]HistoryEntry, error) {
	// Read commit objects instead of trusting a graph that can outlive a missing object.
	args := []string{"--no-pager", "-c", "core.commitGraph=false", "-c", "advice.graftFileDeprecated=false",
		"log", walk, "--no-notes", "--no-decorate", "--no-show-signature", "--encoding=UTF-8", "-z", "--format=%H%x00%ct%x00%s"}
	if walk == "--first-parent" {
		args = append(args, "--max-count="+strconv.Itoa(historyPageSize+1))
	}
	args = append(append(args, ids...), "--")
	cmd := runner.Command(ctx, args...)
	stderr := &limitedBuffer{max: maxStderr}
	cmd.Stderr = stderr
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	entries, parseErr := scanHistory(bufio.NewReaderSize(pipe, maxHeaderLine))
	_, _ = io.Copy(io.Discard, pipe)
	waitErr := cmd.Wait()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	var exit *exec.ExitError
	if errors.As(waitErr, &exit) {
		return nil, &GitError{Args: args, ExitCode: exit.ExitCode(), Stderr: strings.TrimSpace(stderr.String())}
	}
	if waitErr != nil {
		return nil, waitErr
	}
	return entries, parseErr
}

func scanHistory(r *bufio.Reader) ([]HistoryEntry, error) {
	entries := make([]HistoryEntry, 0, historyPageSize+1)
	for {
		id, err := readHistoryField(r)
		if err == io.EOF {
			return entries, nil
		}
		if err != nil {
			return nil, err
		}
		if !validID(id) || len(entries) > historyPageSize {
			return nil, fmt.Errorf("%w: unexpected history entry", ErrMismatch)
		}
		date, err := readHistoryField(r)
		if err != nil {
			return nil, fmt.Errorf("%w: history timestamp: %v", ErrTruncated, err)
		}
		subject, err := readHistoryField(r)
		if err != nil {
			return nil, fmt.Errorf("%w: history subject: %v", ErrTruncated, err)
		}
		unix, err := strconv.ParseInt(date, 10, 64)
		if err != nil {
			return nil, fmt.Errorf("%w: invalid committer timestamp", ErrMismatch)
		}
		entries = append(entries, HistoryEntry{ID: id, Unix: unix, Subject: strings.ToValidUTF8(subject, "�")})
	}
}

func readHistoryField(r *bufio.Reader) (string, error) {
	var kept []byte
	for {
		chunk, err := r.ReadSlice(0)
		if err == nil {
			chunk = chunk[:len(chunk)-1]
		}
		if err == io.EOF && (len(chunk) > 0 || len(kept) > 0) {
			return "", fmt.Errorf("%w: history field ends early", ErrTruncated)
		}
		if room := maxHeaderLine - len(kept); room > 0 {
			kept = append(kept, chunk[:min(room, len(chunk))]...)
		}
		if err != bufio.ErrBufferFull {
			return string(kept), err
		}
	}
}

func (h *History) recoverPage(ctx context.Context, start string, walkErr error) (HistoryPage, error) {
	runner := h.base.Runner
	ids := make([]string, 0, historyPageSize+1)
	boundary := ""
	for id := start; len(ids) <= historyPageSize; {
		object, err := readCommitObject(ctx, runner, id)
		if err != nil {
			return HistoryPage{}, err
		}
		ids = append(ids, id)
		if len(ids) > historyPageSize {
			break
		}
		if !validID(object.parent) {
			return HistoryPage{}, walkErr
		}
		out, err := runner.Output(ctx, strings.NewReader(object.parent+"\n"), "cat-file", "--batch-check=%(objectname) %(objecttype)")
		if err != nil {
			return HistoryPage{}, err
		}
		switch strings.TrimSpace(string(out)) {
		case object.parent + " missing":
			boundary = id
		case object.parent + " commit":
			id = object.parent
			continue
		default:
			return HistoryPage{}, walkErr
		}
		break
	}
	entries, err := readHistoryLog(ctx, runner, "--no-walk=unsorted", ids...)
	if err != nil {
		return HistoryPage{}, err
	}
	if len(entries) != len(ids) {
		return HistoryPage{}, walkErr
	}
	for i, entry := range entries {
		if entry.ID != ids[i] {
			return HistoryPage{}, walkErr
		}
	}
	return makeHistoryPage(entries, boundary), nil
}
