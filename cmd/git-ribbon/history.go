package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/atmin/git-ribbon/internal/gitdiff"
	"github.com/atmin/git-ribbon/internal/history"
	"github.com/atmin/git-ribbon/internal/report"
)

func historyTip(args []string) (string, error) {
	if len(args) == 0 {
		return "", nil
	}
	tip := args[0]
	if len(args) != 1 || tip == "" || strings.HasPrefix(tip, "-") || strings.IndexFunc(tip, unicode.IsControl) >= 0 ||
		strings.HasPrefix(tip, "^") || strings.Contains(tip, "..") || strings.Contains(tip, "^@") ||
		strings.Contains(tip, "^!") || strings.Contains(tip, "^-") {
		return "", fmt.Errorf("%w: --history accepts at most one commit revision", gitdiff.ErrUsage)
	}
	return tip, nil
}

func runHistory(ctx context.Context, args []string, cmd command) (err error) {
	tip, err := historyTip(args)
	if err != nil {
		return err
	}
	session, err := gitdiff.OpenHistory(ctx, gitdiff.Runner{}, tip)
	if err != nil {
		if ctx.Err() != nil && errors.Is(err, ctx.Err()) {
			return nil
		}
		return err
	}
	temp, err := temporaryDir(session.Root())
	if err != nil {
		return err
	}
	dir, err := os.MkdirTemp(temp, "git-ribbon-history-")
	if err != nil {
		return fmt.Errorf("create private history directory: %w", err)
	}
	comparisons := history.NewComparisons(dir)
	defer func() {
		err = errors.Join(err, comparisons.Close(), os.RemoveAll(dir))
	}()

	assets, err := report.HistoryAssets()
	if err != nil {
		return err
	}
	var token [16]byte
	if _, err := rand.Read(token[:]); err != nil {
		return fmt.Errorf("create private history URL: %w", err)
	}
	prefix := "/history/" + hex.EncodeToString(token[:]) + "/"
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return fmt.Errorf("listen for history on loopback: %w", err)
	}
	host := listener.Addr().String()
	handler := history.Handler(host, prefix, session, comparisons, assets)
	return serveHistory(ctx, listener, "http://"+host+prefix, handler, cmd)
}

func serveHistory(ctx context.Context, listener net.Listener, address string, handler http.Handler, cmd command) (err error) {
	work, cancel := context.WithCancel(ctx)
	var workers sync.WaitGroup
	var lock sync.Mutex
	stopping := false
	server := &http.Server{
		ReadHeaderTimeout:            5 * time.Second,
		DisableGeneralOptionsHandler: true,
		BaseContext:                  func(net.Listener) context.Context { return work },
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			lock.Lock()
			if stopping {
				lock.Unlock()
				return
			}
			workers.Add(1)
			lock.Unlock()
			defer workers.Done()
			handler.ServeHTTP(w, r)
		}),
	}
	served := make(chan error, 1)
	go func() { served <- server.Serve(listener) }()
	var serveErr error
	var finished bool
	var opened chan error
	defer func() {
		cancel()
		lock.Lock()
		stopping = true
		lock.Unlock()
		closeErr := server.Close()
		workers.Wait()
		if !finished {
			serveErr = <-served
		}
		if serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			err = errors.Join(err, fmt.Errorf("serve history: %w", serveErr))
		}
		err = errors.Join(err, closeErr)
		if opened != nil {
			// Give the canceled opener time to reap its process without
			// making shutdown depend on the opener returning.
			timer := time.NewTimer(200 * time.Millisecond)
			defer timer.Stop()
			select {
			case <-opened:
			case <-timer.C:
			}
		}
	}()

	if _, err := fmt.Fprintln(cmd.stdout, address); err != nil {
		return fmt.Errorf("print private history URL: %w", err)
	}
	fmt.Fprintln(cmd.stderr, "Press Ctrl+C to stop browsing history.")
	opened = make(chan error, 1)
	openerResult := opened
	go func() { openerResult <- cmd.open(work, address) }()
	for {
		select {
		case <-ctx.Done():
			return nil
		case serveErr = <-served:
			finished = true
			return nil
		case openErr := <-opened:
			opened = nil
			if openErr != nil && work.Err() == nil {
				fmt.Fprintln(cmd.stderr, "git ribbon: cannot open history automatically. Open the printed URL in your browser.")
			}
		}
	}
}
