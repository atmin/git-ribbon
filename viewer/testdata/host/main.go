// Command host serves a read-only viewer example on an ephemeral loopback port.
package main

import (
	"bytes"
	"embed"
	"fmt"
	"html/template"
	"log"
	"net"
	"net/http"
	"time"

	"github.com/atmin/git-ribbon/viewer"
)

// CSP and the static prefix come from memcore internal/wiki/server.go at
// 2de07e89dc7f268bdf1ab0ad8f5d3348e408da0c.
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
const static = "/-/static/"

//go:embed index.html host.css host.js start.js history.html example.css example.js example-start.js library.html library.css library.js library-start.js
var host embed.FS

var libraryPage = template.Must(template.ParseFS(host, "library.html"))

func routes() http.Handler {
	mux := http.NewServeMux()
	page := http.FileServerFS(host)
	mux.Handle("GET /{$}", page)
	mux.HandleFunc("GET /history", func(w http.ResponseWriter, r *http.Request) {
		http.ServeFileFS(w, r, host, "history.html")
	})
	for _, library := range []struct{ Path, View, Title string }{
		{"/library", "search", "Library"},
		{"/library/document", "document", "Field guide"},
		{"/library/versions", "versions", "Versions"},
		{"/library/review", "review", "Review"},
	} {
		mux.HandleFunc("GET "+library.Path, func(w http.ResponseWriter, r *http.Request) {
			var body bytes.Buffer
			if err := libraryPage.ExecuteTemplate(&body, "library.html", library); err != nil {
				http.Error(w, "Could not render the library.", http.StatusInternalServerError)
				return
			}
			http.ServeContent(w, r, "library.html", time.Time{}, bytes.NewReader(body.Bytes()))
		})
	}
	for _, name := range []string{"host.css", "host.js", "start.js", "example.css", "example.js", "example-start.js",
		"library.css", "library.js", "library-start.js"} {
		mux.Handle("GET "+static+name, http.StripPrefix(static, page))
	}
	mux.Handle("GET "+static, http.StripPrefix(static, http.FileServerFS(viewer.Assets)))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", CSP)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		mux.ServeHTTP(w, r)
	})
}

func main() {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		log.Fatalf("listen on loopback: %v", err)
	}
	server := http.Server{Handler: routes(), ReadHeaderTimeout: 5 * time.Second}
	fmt.Printf("http://%s/\n", listener.Addr())
	if err := server.Serve(listener); err != nil {
		log.Fatalf("serve viewer example: %v", err)
	}
}
