package history

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"path"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/atmin/git-ribbon/internal/gitdiff"
)

const dataHeader = "X-Git-Ribbon-History"

const historyPolicy = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; " +
	"img-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"

// Handler serves one history under a private prefix with a trailing slash.
// The asset map contains exact paths relative to that prefix. An empty path
// names the HTML page.
func Handler(host, prefix string, session *gitdiff.History, comparisons *Comparisons, assets map[string][]byte) http.Handler {
	origin := "http://" + host
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Security-Policy", historyPolicy)
		w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("X-Frame-Options", "DENY")
		origins := r.Header.Values("Origin")
		if r.Host != host || len(origins) > 1 || len(origins) == 1 && origins[0] != origin {
			writeHistoryError(w, http.StatusForbidden, "forbidden", "This origin cannot open the history session.")
			return
		}
		route, ok := strings.CutPrefix(r.URL.Path, prefix)
		if !ok || r.URL.EscapedPath() != r.URL.Path {
			http.NotFound(w, r)
			return
		}
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			writeHistoryError(w, http.StatusMethodNotAllowed, "method", "Use GET to read history.")
			return
		}
		if data, known := assets[route]; known {
			if r.URL.RawQuery != "" || r.URL.ForceQuery {
				badHistoryQuery(w)
				return
			}
			contentType := mime.TypeByExtension(path.Ext(route))
			if route == "" {
				contentType = "text/html; charset=utf-8"
			}
			w.Header().Set("Content-Type", contentType)
			_, _ = w.Write(data)
			return
		}
		switch route {
		case "commits", "details", "counts", "comparison", "file", "touches":
		default:
			http.NotFound(w, r)
			return
		}
		headers := r.Header.Values(dataHeader)
		if len(headers) != 1 || headers[0] != "1" {
			writeHistoryError(w, http.StatusForbidden, "forbidden", "History data requires a same-origin request.")
			return
		}

		switch route {
		case "commits":
			serveCommits(w, r, session)
		case "details":
			serveDetails(w, r, session)
		case "counts":
			serveCounts(w, r, session)
		case "comparison":
			serveComparison(w, r, session, comparisons)
		case "file":
			serveRecord(w, r, comparisons)
		case "touches":
			serveTouches(w, r, session, comparisons)
		}
	})
}

func serveCommits(w http.ResponseWriter, r *http.Request, session *gitdiff.History) {
	cursor := ""
	if r.URL.RawQuery != "" {
		args, valid := historyQuery(r.URL, "cursor")
		if !valid {
			badHistoryQuery(w)
			return
		}
		cursor = args[0]
	}
	page, err := session.Page(r.Context(), cursor)
	if err != nil {
		historyFailure(w, err, "Could not load commits.")
		return
	}
	writeHistoryJSON(w, http.StatusOK, struct {
		Tip        string `json:"tip"`
		Repository string `json:"repository"`
		gitdiff.HistoryPage
	}{session.Tip(), filepath.Base(session.Root()), page})
}

func serveDetails(w http.ResponseWriter, r *http.Request, session *gitdiff.History) {
	args, valid := historyQuery(r.URL, "id")
	if !valid {
		badHistoryQuery(w)
		return
	}
	details, err := session.Details(r.Context(), args[0])
	if err != nil {
		historyFailure(w, err, "Could not load commit details.")
		return
	}
	writeHistoryJSON(w, http.StatusOK, details)
}

func serveCounts(w http.ResponseWriter, r *http.Request, session *gitdiff.History) {
	args, valid := historyQuery(r.URL, "ids")
	if !valid {
		badHistoryQuery(w)
		return
	}
	ids := strings.SplitN(args[0], ",", gitdiff.MaxHistoryCountBatch+1)
	counts, err := session.Counts(r.Context(), ids)
	if err != nil {
		historyFailure(w, err, "Could not load commit totals.")
		return
	}
	writeHistoryJSON(w, http.StatusOK, counts)
}

func serveComparison(w http.ResponseWriter, r *http.Request, session *gitdiff.History, comparisons *Comparisons) {
	args, valid := historyQuery(r.URL, "first", "last")
	if !valid {
		badHistoryQuery(w)
		return
	}
	scope, err := session.Scope(r.Context(), args[0], args[1])
	if err != nil {
		historyFailure(w, err, "Could not resolve this comparison.")
		return
	}
	index, err := comparisons.Build(r.Context(), scope, args[0], args[1])
	if err != nil {
		historyFailure(w, err, "Could not prepare this comparison.")
		return
	}
	writeHistoryJSON(w, http.StatusOK, index)
}

func serveRecord(w http.ResponseWriter, r *http.Request, comparisons *Comparisons) {
	args, valid := historyQuery(r.URL, "key", "ordinal")
	if !valid {
		badHistoryQuery(w)
		return
	}
	ordinal, valid := historyOrdinal(args[0], args[1])
	if !valid {
		badHistoryQuery(w)
		return
	}
	record, err := comparisons.Record(r.Context(), args[0], ordinal)
	if err != nil {
		historyFailure(w, err, "Could not load this file.")
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	_, _ = io.WriteString(w, record)
}

func serveTouches(w http.ResponseWriter, r *http.Request, session *gitdiff.History, comparisons *Comparisons) {
	args, valid := historyQuery(r.URL, "key", "ordinal", "first", "last")
	if !valid {
		badHistoryQuery(w)
		return
	}
	ordinal, valid := historyOrdinal(args[0], args[1])
	if !valid {
		badHistoryQuery(w)
		return
	}
	ids, err := comparisons.touches(r.Context(), session, args[0], ordinal, commitRange{args[2], args[3]})
	if err != nil {
		historyFailure(w, err, "Could not find commits that changed this file.")
		return
	}
	writeHistoryJSON(w, http.StatusOK, ids)
}

func historyOrdinal(keyText, ordinalText string) (int, bool) {
	key, keyErr := strconv.ParseUint(keyText, 10, 64)
	ordinal, ordinalErr := strconv.Atoi(ordinalText)
	return ordinal, keyErr == nil && key > 0 && strconv.FormatUint(key, 10) == keyText &&
		ordinalErr == nil && ordinal >= 0 && strconv.Itoa(ordinal) == ordinalText
}

func historyQuery(u *url.URL, names ...string) ([]string, bool) {
	values, err := url.ParseQuery(u.RawQuery)
	if err != nil || len(values) != len(names) {
		return nil, false
	}
	args := make([]string, len(names))
	for i, name := range names {
		items := values[name]
		if len(items) != 1 || items[0] == "" {
			return nil, false
		}
		args[i] = items[0]
	}
	return args, true
}

func badHistoryQuery(w http.ResponseWriter) {
	writeHistoryError(w, http.StatusBadRequest, "parameters", "Invalid history request parameters.")
}

func historyFailure(w http.ResponseWriter, err error, message string) {
	switch {
	case errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded):
		writeHistoryError(w, http.StatusRequestTimeout, "canceled", "The request was canceled.")
	case errors.Is(err, gitdiff.ErrHistoryCursor):
		writeHistoryError(w, http.StatusBadRequest, "cursor", "This history page is unavailable.")
	case errors.Is(err, gitdiff.ErrHistorySelection):
		writeHistoryError(w, http.StatusBadRequest, "selection", "Select loaded commits in history order.")
	case errors.Is(err, gitdiff.ErrHistoryParent):
		writeHistoryError(w, http.StatusUnprocessableEntity, "parent", "The first parent is unavailable.")
	case errors.Is(err, gitdiff.ErrTouchLimit):
		writeHistoryError(w, http.StatusUnprocessableEntity, "touch-limit", "Too many changes to highlight. Select a smaller range.")
	case errors.Is(err, ErrComparisonStale):
		writeHistoryError(w, http.StatusConflict, "stale", "Reload this comparison to read the file.")
	case errors.Is(err, ErrRecordOrdinal):
		writeHistoryError(w, http.StatusNotFound, "record", "This file has no comparison record.")
	default:
		writeHistoryError(w, http.StatusInternalServerError, "failed", message)
	}
}

func writeHistoryError(w http.ResponseWriter, status int, code, message string) {
	writeHistoryJSON(w, status, struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	}{code, message})
}

func writeHistoryJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
