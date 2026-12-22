package gitdiff

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync"
)

var (
	ErrUnbornHistory    = errors.New("the branch has no commits")
	ErrHistoryCursor    = errors.New("unknown history cursor")
	ErrHistorySelection = errors.New("history selection must use loaded commits in history order")
	ErrHistoryParent    = errors.New("the first parent is unavailable")
)

const historyPageSize = 100

// MaxHistoryCountBatch bounds the number of row comparisons in one request.
const MaxHistoryCountBatch = 32

// HistoryEntry holds the display metadata for one commit.
type HistoryEntry struct {
	ID        string `json:"id"`
	Unix      int64  `json:"unix"`
	Subject   string `json:"subject"`
	Committer string `json:"committer"`
}

// HistoryIdentity retains the original author or committer identity and offset.
type HistoryIdentity struct {
	Name  string `json:"name"`
	Email string `json:"email"`
	Date  string `json:"date"`
}

// HistoryDetails contains the display metadata for one loaded commit.
// The message includes up to 64 KiB, and each identity field up to 4 KiB
// before UTF-8 normalization.
type HistoryDetails struct {
	ID               string          `json:"id"`
	Parents          []string        `json:"parents"`
	Author           HistoryIdentity `json:"author"`
	Committer        HistoryIdentity `json:"committer"`
	Message          string          `json:"message"`
	MessageTruncated bool            `json:"messageTruncated"`
}

const historyMessageLimit = 64 << 10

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

	mu       sync.Mutex
	pages    map[string]HistoryPage
	next     string
	order    map[string]int
	loaded   []string
	boundary string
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

// Root returns the absolute top of the selected working tree.
func (h *History) Root() string { return h.base.Root }

// Details reads the full ID, parents, identities and bounded message of one loaded commit.
func (h *History) Details(ctx context.Context, id string) (HistoryDetails, error) {
	if err := ctx.Err(); err != nil {
		return HistoryDetails{}, err
	}
	h.mu.Lock()
	_, loaded := h.order[id]
	h.mu.Unlock()
	if !loaded {
		return HistoryDetails{}, ErrHistorySelection
	}

	run, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := h.base.Runner.Command(run, "--no-pager", "log", "--no-walk=unsorted", "--no-notes",
		"--no-decorate", "--no-show-signature", "--encoding=UTF-8",
		"--format=format:%H%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%B", id, "--")
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		return HistoryDetails{}, err
	}
	if err := cmd.Start(); err != nil {
		return HistoryDetails{}, err
	}
	details, parseErr := scanHistoryDetails(bufio.NewReaderSize(pipe, maxHeaderLine), id)
	if parseErr != nil || details.MessageTruncated {
		cancel()
	}
	waitErr := cmd.Wait()
	if err := ctx.Err(); err != nil {
		return HistoryDetails{}, err
	}
	if parseErr != nil {
		return HistoryDetails{}, parseErr
	}
	if waitErr != nil && !details.MessageTruncated {
		return HistoryDetails{}, waitErr
	}
	// A shallow walk hides the boundary commit's parents. The raw object
	// still names them, even when their objects are missing.
	object, err := readCommitObject(ctx, h.base.Runner, id)
	if err != nil {
		return HistoryDetails{}, err
	}
	details.Parents = object.parents
	details.Author.Date = restoreZeroOffset(details.Author.Date, object.authorNegativeZero)
	details.Committer.Date = restoreZeroOffset(details.Committer.Date, object.committerNegativeZero)
	return details, nil
}

// Pretty dates render both signs of a zero offset as Z.
func restoreZeroOffset(date string, negative bool) string {
	prefix, zero := strings.CutSuffix(date, "Z")
	if !zero {
		return date
	}
	if negative {
		return prefix + "-00:00"
	}
	return prefix + "+00:00"
}

func scanHistoryDetails(r *bufio.Reader, id string) (HistoryDetails, error) {
	var fields [7]string
	for i := range fields {
		field, err := readHistoryField(r)
		if err != nil {
			return HistoryDetails{}, fmt.Errorf("%w: commit details field: %v", ErrTruncated, err)
		}
		fields[i] = strings.ToValidUTF8(field, "�")
	}
	if fields[0] != id {
		return HistoryDetails{}, fmt.Errorf("%w: unexpected commit details ID", ErrMismatch)
	}
	// Git leaves the date placeholder intact if its identity header is absent.
	if fields[3] == "%aI" {
		fields[3] = ""
	}
	if fields[6] == "%cI" {
		fields[6] = ""
	}
	message, err := io.ReadAll(io.LimitReader(r, historyMessageLimit+1))
	if err != nil {
		return HistoryDetails{}, err
	}
	truncated := len(message) > historyMessageLimit
	return HistoryDetails{
		ID:               id,
		Author:           HistoryIdentity{fields[1], fields[2], fields[3]},
		Committer:        HistoryIdentity{fields[4], fields[5], fields[6]},
		Message:          strings.ToValidUTF8(string(message[:min(len(message), historyMessageLimit)]), "�"),
		MessageTruncated: truncated,
	}, nil
}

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
		id := page.Entries[i].ID
		h.order[id] = len(h.loaded)
		h.loaded = append(h.loaded, id)
	}
	h.pages[cursor] = page
	h.next = page.Next
	h.boundary = page.Boundary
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
		if len(object.parents) != 0 {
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
		"log", walk, "--no-notes", "--no-decorate", "--no-show-signature", "--encoding=UTF-8", "-z", "--format=%H%x00%ct%x00%s%x00%cn"}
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
		committer, err := readHistoryField(r)
		if err != nil {
			return nil, fmt.Errorf("%w: history committer: %v", ErrTruncated, err)
		}
		unix, err := strconv.ParseInt(date, 10, 64)
		if err != nil {
			return nil, fmt.Errorf("%w: invalid committer timestamp", ErrMismatch)
		}
		entries = append(entries, HistoryEntry{ID: id, Unix: unix, Subject: strings.ToValidUTF8(subject, "�"),
			Committer: strings.ToValidUTF8(committer, "�")})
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
		if len(object.parents) == 0 {
			return HistoryPage{}, walkErr
		}
		parent := object.parents[0]
		out, err := runner.Output(ctx, strings.NewReader(parent+"\n"), "cat-file", "--batch-check=%(objectname) %(objecttype)")
		if err != nil {
			return HistoryPage{}, err
		}
		switch strings.TrimSpace(string(out)) {
		case parent + " missing":
			boundary = id
		case parent + " commit":
			id = parent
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

// Scope compares the inclusive first-parent span between loaded endpoints.
func (h *History) Scope(ctx context.Context, first, last string) (Scope, error) {
	if err := ctx.Err(); err != nil {
		return Scope{}, err
	}
	h.mu.Lock()
	start, hasStart := h.order[first]
	end, hasEnd := h.order[last]
	boundary := h.boundary
	h.mu.Unlock()
	if !hasStart || !hasEnd || start < end {
		return Scope{}, ErrHistorySelection
	}
	if first == boundary {
		return Scope{}, ErrHistoryParent
	}
	scope := h.base
	scope.Form = HistoryRange
	scope.Right = first
	if err := scope.readCommit(ctx); err != nil {
		if errors.Is(err, ErrRevision) {
			return Scope{}, fmt.Errorf("%w: %w", ErrHistoryParent, err)
		}
		return Scope{}, err
	}
	scope.Right = last
	if first != last {
		scope.Subject = ""
	}
	scope.Title = "History " + first[:7] + " through " + last[:7]
	return scope, nil
}

// HistoryCount gives exact line totals when every file has numeric counts.
type HistoryCount struct {
	ID        string `json:"id"`
	Additions *int64 `json:"additions,omitempty"`
	Removals  *int64 `json:"removals,omitempty"`
}

// Counts computes only the requested rows. A missing parent or a binary
// change leaves the row totals unknown.
func (h *History) Counts(ctx context.Context, ids []string) ([]HistoryCount, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !h.validCountBatch(ids) {
		return nil, ErrHistorySelection
	}
	counts := make([]HistoryCount, 0, len(ids))
	for _, id := range ids {
		row := HistoryCount{ID: id}
		scope, err := h.Scope(ctx, id, id)
		switch {
		case errors.Is(err, ErrHistoryParent):
		case err != nil:
			return nil, err
		default:
			add, remove, known, err := lineCounts(ctx, scope)
			if err != nil {
				return nil, err
			}
			if known {
				row.Additions, row.Removals = &add, &remove
			}
		}
		counts = append(counts, row)
	}
	return counts, nil
}

func (h *History) validCountBatch(ids []string) bool {
	if len(ids) == 0 || len(ids) > MaxHistoryCountBatch {
		return false
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		if _, loaded := h.order[id]; !loaded || seen[id] {
			return false
		}
		seen[id] = true
	}
	return true
}

func lineCounts(ctx context.Context, scope Scope) (int64, int64, bool, error) {
	args := append(slices.Clone(diffArgs), historyDiffOptions...)
	args = append(args, "--numstat")
	args = append(append(args, scope.DiffArgs()...), "--")
	cmd := scope.Runner.Command(ctx, args...)
	stderr := &limitedBuffer{max: maxStderr}
	cmd.Stderr = stderr
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		return 0, 0, false, err
	}
	if err := cmd.Start(); err != nil {
		return 0, 0, false, err
	}
	add, remove, known, parseErr := scanNumstat(bufio.NewReader(pipe))
	_, _ = io.Copy(io.Discard, pipe)
	waitErr := cmd.Wait()
	if ctx.Err() != nil {
		return 0, 0, false, ctx.Err()
	}
	var exit *exec.ExitError
	if errors.As(waitErr, &exit) {
		return 0, 0, false, &GitError{Args: args, ExitCode: exit.ExitCode(), Stderr: strings.TrimSpace(stderr.String())}
	}
	if waitErr != nil {
		return 0, 0, false, waitErr
	}
	return add, remove, known, parseErr
}

func scanNumstat(r *bufio.Reader) (add, remove int64, known bool, err error) {
	known = true
	for {
		if _, err := r.Peek(1); err == io.EOF {
			return add, remove, known, nil
		} else if err != nil {
			return 0, 0, false, err
		}
		record, err := readUntil(r, 0)
		if err != nil {
			return 0, 0, false, err
		}
		fields := strings.SplitN(string(record), "\t", 3)
		if len(fields) != 3 {
			return 0, 0, false, fmt.Errorf("%w: malformed line counts", ErrMismatch)
		}
		if fields[2] == "" {
			// A rename or copy uses an empty path followed by both NUL-terminated names.
			for range 2 {
				if _, err := readUntil(r, 0); err != nil {
					return 0, 0, false, err
				}
			}
		}
		if fields[0] == "-" && fields[1] == "-" {
			known = false
			continue
		}
		a, aerr := strconv.ParseInt(fields[0], 10, 64)
		d, derr := strconv.ParseInt(fields[1], 10, 64)
		if aerr != nil || derr != nil || a < 0 || d < 0 || a > math.MaxInt64-add || d > math.MaxInt64-remove {
			return 0, 0, false, fmt.Errorf("%w: invalid line count", ErrMismatch)
		}
		add += a
		remove += d
	}
}
