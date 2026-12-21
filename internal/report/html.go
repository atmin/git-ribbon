package report

import (
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"fmt"
	"io"
	"strconv"

	"github.com/atmin/git-ribbon/internal/gitdiff"
	"github.com/atmin/git-ribbon/viewer"
)

//go:embed prism.js
var prismJS string

//go:embed comments.js
var commentsJS string

//go:embed gif.js
var gifJS string

//go:embed images.js
var imagesJS string

//go:embed page.js
var pageJS string

//go:embed page.css
var pageCSS string

func sourceHash(source string) string {
	sum := sha256.Sum256([]byte(source))
	return "'sha256-" + base64.StdEncoding.EncodeToString(sum[:]) + "'"
}

type documentWriter struct {
	w io.Writer
	n int64
}

func (d *documentWriter) write(parts ...string) error {
	for _, part := range parts {
		n, err := io.WriteString(d.w, part)
		d.n += int64(n)
		if err == nil && n != len(part) {
			err = io.ErrShortWrite
		}
		if err != nil {
			return fmt.Errorf("write review HTML: %w", err)
		}
	}
	return nil
}

// Write streams a complete offline review and counts the bytes written, even on
// failure. An empty comparison writes nothing. The caller owns the destination.
func Write(w io.Writer, scope gitdiff.Scope, files Files) (int64, error) {
	theme, err := viewer.Assets.ReadFile("ribbon-theme.css")
	if err != nil {
		return 0, fmt.Errorf("read Ribbon theme: %w", err)
	}
	css, err := viewer.Assets.ReadFile("viewer.css")
	if err != nil {
		return 0, fmt.Errorf("read viewer styles: %w", err)
	}
	js, err := viewer.Assets.ReadFile("viewer.js")
	if err != nil {
		return 0, fmt.Errorf("read viewer module: %w", err)
	}
	readerCSS, err := viewer.Assets.ReadFile("ribbon-reader.css")
	if err != nil {
		return 0, fmt.Errorf("read reader styles: %w", err)
	}
	readerJS, err := viewer.Assets.ReadFile("ribbon-reader.js")
	if err != nil {
		return 0, fmt.Errorf("read reader module: %w", err)
	}
	markdownJS, err := viewer.Assets.ReadFile("ribbon-markdown.js")
	if err != nil {
		return 0, fmt.Errorf("read Markdown formatter: %w", err)
	}
	style := string(theme) + "\n" + string(css) + "\n" + string(readerCSS) + "\n" + pageCSS
	script := string(js) + "\n" + prismJS + "\n" + string(markdownJS) + "\n" + string(readerJS) + "\n" +
		commentsJS + "\n" + gifJS + "\n" + imagesJS + "\n" + pageJS +
		"\nstartReport(document, mountFiles, (container, record, options) => mount(container, record, { ...options, prism: reportPrism, formatter: reportMarkdown }), undefined, { ...reportImages, gif: reportGIF });\n"
	policy := "default-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'; " +
		"img-src blob:; style-src " + sourceHash(style) + "; script-src " + sourceHash(script)
	d := documentWriter{w: w}
	// The first compressed record starts the document. For a comparison of
	// summaries alone, the index is the first data element.
	data := func(id, encoded string) error {
		if d.n == 0 {
			if err := d.write(`<!doctype html>
<html lang="en" class="gr-theme">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="`, policy, `">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Git Ribbon</title>
<style>`, style, `</style>
</head>
<body>
<main id="ribbon"></main>
<noscript>Enable JavaScript to read this review.</noscript>
`); err != nil {
				return err
			}
		}
		// IDs come from ordinals. All repository data stays inside base64.
		return d.write(`<script type="application/octet-stream" id="ribbon-`, id, `">`, encoded, "</script>\n")
	}
	index, err := Pack(scope, files, func(i int, encoded string) error {
		return data("file-"+strconv.Itoa(i), encoded)
	})
	if err != nil || index == "" {
		return d.n, err
	}
	if err := data("index", index); err != nil {
		return d.n, err
	}
	err = d.write(`<script type="module">`, script, "</script>\n</body>\n</html>\n")
	return d.n, err
}
