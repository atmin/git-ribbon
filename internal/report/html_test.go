package report

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/atmin/git-ribbon/internal/gitdiff"
	"github.com/atmin/git-ribbon/viewer"
)

func TestWrite(t *testing.T) {
	const hostile = "</script><img src=x onerror=alert(1)>"
	scope := gitdiff.Scope{Title: "Commit bbbbbbb", Subject: "Review " + hostile, Left: strings.Repeat("a", 40), Right: strings.Repeat("b", 40)}
	files := func(visit func(gitdiff.Prepared) error) error {
		return sampleFiles(func(p gitdiff.Prepared) error {
			if p.Record != nil {
				p.Info.Status = "R"
				p.Info.OldName = "old/" + hostile
				p.Info.NewName = "new/" + hostile
				p.Info.NewMode = "100755"
				p.Record.OldName, p.Record.NewName = p.Info.OldName, p.Info.NewName
				p.Record.Original = hostile + "\r\nold"
				p.Record.Edits[0].Insert = hostile + "\n"
			}
			return visit(p)
		})
	}
	var out bytes.Buffer
	size, err := Write(&out, scope, files)
	if err != nil {
		t.Fatal(err)
	}
	html := out.String()
	if size != int64(len(html)) || size == 0 {
		t.Fatalf("reported %d bytes, wrote %d", size, len(html))
	}
	if strings.Contains(html, "\r") || strings.Contains(html, hostile) || strings.Contains(html, "café") {
		t.Fatal("unescaped data or CR in the document")
	}
	csp := regexp.MustCompile(`<meta http-equiv="Content-Security-Policy" content="([^"]+)">`).FindStringSubmatch(html)
	if csp == nil || strings.Index(html, csp[0]) > strings.Index(html, "<style") || strings.Index(html, csp[0]) > strings.Index(html, "<script") {
		t.Fatal("the policy must precede all scripts and styles")
	}
	for _, directive := range []string{"default-src 'none'", "connect-src 'none'", "frame-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'"} {
		if !strings.Contains(csp[1], directive) {
			t.Errorf("missing %s in %s", directive, csp[1])
		}
	}
	// Native GIF playback needs blob images and nothing else.
	if !strings.Contains("; "+csp[1]+";", "; img-src blob:;") || strings.Count(csp[1], "img-src") != 1 {
		t.Errorf("expected exactly img-src blob: in %s", csp[1])
	}
	theme, err := viewer.Assets.ReadFile("ribbon-theme.css")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(html, string(theme)) != 1 || !strings.Contains(html, `<html lang="en" class="gr-theme">`) {
		t.Fatal("expected a single theme and a themed report root")
	}
	const entry = "\nstartReport(document, mountFiles, (container, record, options) => mount(container, record, { ...options, prism: reportPrism, formatter: reportMarkdown }), undefined, { ...reportImages, gif: reportGIF });\n"
	for _, asset := range []struct{ tag, start, name, host, tail string }{
		{"style", "<style>", "viewer.css", "page.css", ""},
		{"script", `<script type="module">`, "viewer.js", "page.js", entry},
	} {
		source, err := viewer.Assets.ReadFile(asset.name)
		if err != nil {
			t.Fatal(err)
		}
		host, err := os.ReadFile(asset.host)
		if err != nil {
			t.Fatal(err)
		}
		if asset.tag == "style" {
			reader, err := viewer.Assets.ReadFile("ribbon-reader.css")
			if err != nil {
				t.Fatal(err)
			}
			source = bytes.Join([][]byte{theme, source, reader}, []byte("\n"))
		}
		if asset.tag == "script" {
			comments, err := os.ReadFile("comments.js")
			if err != nil {
				t.Fatal(err)
			}
			prism, err := os.ReadFile("prism.js")
			if err != nil {
				t.Fatal(err)
			}
			if got := fmt.Sprintf("%x", sha256.Sum256(prism)); got != "bac9ff47267f687b8f78c28d62cbfba4d9628ca65d169c9b38223843bd420f46" {
				t.Errorf("unexpected Prism tokenizer hash %s", got)
			}
			if strings.Count(html, string(prism)) != 1 || strings.Count(html, "export const reportPrism") != 1 ||
				strings.Count(html, "Copyright (c) 2012 Lea Verou") != 1 {
				t.Error("expected one copy of the Prism tokenizer and its notice")
			}
			markdown, err := viewer.Assets.ReadFile("ribbon-markdown.js")
			if err != nil {
				t.Fatal(err)
			}
			if strings.Count(html, string(markdown)) != 1 || strings.Count(html, "export function reportMarkdown") != 1 {
				t.Error("expected one copy of the Markdown formatter")
			}
			gif, err := os.ReadFile("gif.js")
			if err != nil {
				t.Fatal(err)
			}
			if strings.Count(html, string(gif)) != 1 {
				t.Error("expected one copy of the GIF helpers")
			}
			images, err := os.ReadFile("images.js")
			if err != nil {
				t.Fatal(err)
			}
			if strings.Count(html, string(images)) != 1 || strings.Count(html, "export const reportImages") != 1 {
				t.Error("expected one copy of the image helpers")
			}
			reader, err := viewer.Assets.ReadFile("ribbon-reader.js")
			if err != nil {
				t.Fatal(err)
			}
			if strings.Count(html, string(reader)) != 1 || strings.Count(html, "export function mountFiles") != 1 {
				t.Error("expected one copy of the file reader")
			}
			host = bytes.Join([][]byte{prism, markdown, reader, comments, gif, images, host}, []byte("\n"))
		}
		_, after, found := strings.Cut(html, asset.start)
		trusted, _, end := strings.Cut(after, "</"+asset.tag+">")
		if !found || !end || strings.Count(html, asset.start) != 1 || trusted != string(source)+"\n"+string(host)+asset.tail {
			t.Fatalf("unexpected %s source", asset.tag)
		}
		sum := sha256.Sum256([]byte(trusted))
		want := asset.tag + "-src 'sha256-" + base64.StdEncoding.EncodeToString(sum[:]) + "'"
		if !strings.Contains(csp[1]+";", want+";") {
			t.Errorf("expected a single source hash for %s in %s", asset.tag, csp[1])
		}
	}
	for _, bad := range []string{"unsafe-inline", "unsafe-eval", " src=", " href=", "@import", "url(", "\nimport ", "import(", "innerHTML", "eval(", "<!--"} {
		if strings.Contains(html, bad) {
			t.Errorf("unexpected %q", bad)
		}
	}
	records := regexp.MustCompile(`<script type="application/octet-stream" id="ribbon-([a-z0-9-]+)">([A-Za-z0-9+/=]+)</script>`).FindAllStringSubmatch(html, -1)
	if len(records) != 3 || strings.Count(html, "<script") != 4 || strings.Count(html, "<style") != 1 {
		t.Fatal("expected one module, one style, two files and one index")
	}
	for i, id := range []string{"file-0", "file-2", "index"} {
		if records[i][1] != id {
			t.Errorf("record %d is %q, want %q", i, records[i][1], id)
		}
	}
	index := unpack(t, records[2][2], false).(map[string]any)
	if index["scope"].(map[string]any)["subject"] != scope.Subject || len(index["files"].([]any)) != 3 {
		t.Errorf("wrong scope or files: %v", index)
	}
	first := unpack(t, records[0][2], true).(map[string]any)
	if first["oldName"] != "old/"+hostile || first["original"] != hostile+"\r\nold" {
		t.Errorf("wrong record: %v", first)
	}

	t.Run("a summary alone still opens", func(t *testing.T) {
		var out bytes.Buffer
		n, err := Write(&out, scope, func(visit func(gitdiff.Prepared) error) error {
			return visit(gitdiff.Prepared{Info: gitdiff.FileInfo{Kind: "summary", OldName: "a", NewName: "a", Reason: "empty file"}})
		})
		if err != nil || n != int64(out.Len()) || !strings.Contains(out.String(), `id="ribbon-index"`) || strings.Contains(out.String(), `id="ribbon-file-`) {
			t.Errorf("summary: %d bytes, %v", n, err)
		}
	})

	t.Run("empty input writes nothing", func(t *testing.T) {
		var out bytes.Buffer
		n, err := Write(&out, scope, func(func(gitdiff.Prepared) error) error { return nil })
		if n != 0 || err != nil || out.Len() != 0 {
			t.Errorf("empty scope: reported %d, wrote %d, %v", n, out.Len(), err)
		}
	})

	t.Run("write failures include partial bytes", func(t *testing.T) {
		for _, at := range []int{1, len(html) / 2, len(html) - 1} {
			for _, cause := range []error{nil, errors.New("stop")} {
				w := &shortWriter{limit: at, cause: cause}
				n, err := Write(w, scope, files)
				want := cause
				if want == nil {
					want = io.ErrShortWrite
				}
				if !errors.Is(err, want) || n != int64(at) {
					t.Errorf("got %d, %v, want %d, %v", n, err, at, want)
				}
			}
		}
	})

	if path := os.Getenv("RIBBON_SAMPLE"); path != "" {
		f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			t.Fatal(err)
		}
		scope.Subject = "Make the greeting script executable and accept a name"
		n, err := Write(f, scope, pageSample)
		if closeErr := f.Close(); closeErr != nil {
			t.Fatal(closeErr)
		}
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("%d bytes in %s", n, path)
	}
}

// pageSample gives the disk check a rename with two changes, a binary and an excerpt.
func pageSample(visit func(gitdiff.Prepared) error) error {
	return sampleFiles(func(p gitdiff.Prepared) error {
		if p.Record != nil {
			p.Info.OldName, p.Info.NewName = "scripts/hello.sh", "tools/hello.sh"
			p.Info.Status, p.Info.NewMode = "R", "100755"
			p.Info.Counts, p.Info.Changes = &gitdiff.Counts{Additions: 2, Removals: 2}, 2
			p.Record = &gitdiff.Record{
				OldName: p.Info.OldName, NewName: p.Info.NewName,
				Original: "#!/bin/sh\nset -eu\n\nname=world\n\ngreet() {\n  printf 'Hello, %s.\\n' \"$1\"\n}\n\ngreet \"$name\"\n",
				Edits: []gitdiff.Edit{
					{Keep: 3, Remove: 1, Insert: "name=${1:-world}\n"},
					{Keep: 2, Remove: 1, Insert: "  printf 'Hello, %s!\\n' \"$1\"\n"},
				},
			}
		}
		return visit(p)
	})
}

type shortWriter struct {
	limit int
	cause error
}

func (w *shortWriter) Write(data []byte) (int, error) {
	if len(data) > w.limit {
		return w.limit, w.cause
	}
	w.limit -= len(data)
	return len(data), nil
}
