package viewer

import (
	"io/fs"
	"reflect"
	"regexp"
	"strings"
	"testing"
)

func TestAssets(t *testing.T) {
	var names []string
	err := fs.WalkDir(Assets, ".", func(p string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() {
			names = append(names, p)
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"ribbon-comparison.js", "ribbon-history.css", "ribbon-history.js", "ribbon-inspector.css", "ribbon-inspector.js", "ribbon-markdown.js", "ribbon-reader.css", "ribbon-reader.js", "ribbon-theme.css", "viewer.css", "viewer.js"}; !reflect.DeepEqual(names, want) {
		t.Fatalf("assets = %v, want %v", names, want)
	}
	for _, name := range []string{"ribbon-reader.js", "ribbon-markdown.js"} {
		data, err := Assets.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		for _, bad := range []string{"\r", "\nimport ", "innerHTML", "createReview(", "mountReportControls(", "writeText(", "startReport(", "DecompressionStream"} {
			if strings.Contains(string(data), bad) {
				t.Errorf("%s unexpectedly contains %q", name, bad)
			}
		}
	}
	history, err := Assets.ReadFile("ribbon-history.js")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"mountTimeline", "mountCommitList"} {
		if !strings.Contains(string(history), "export function "+name+"(") {
			t.Errorf("ribbon-history.js lacks %s", name)
		}
	}
	data, err := Assets.ReadFile("viewer.js")
	if err != nil {
		t.Fatal(err)
	}
	src := string(data)
	if strings.Contains(src, "\r") {
		t.Error("viewer.js has CR characters; trusted assets use LF")
	}
	for _, want := range []string{"export function diffOps", "export function wordRuns", "export function syntaxRuns", "export function diffRows", "export function changeBlocks", "export function preparedLines", "export function mount"} {
		if !strings.Contains(src, want) {
			t.Errorf("viewer.js lacks %q", want)
		}
	}
	// Hosts pass a tokenizer through options.prism. Only the viewport
	// needs a global fallback.
	code := regexp.MustCompile(`(?s)/\*.*?\*/|//[^\n]*`).ReplaceAllString(src, " ")
	if !strings.Contains(code, "doc.defaultView || globalThis") {
		t.Error("viewer.js lacks the viewport fallback")
	}
	if regexp.MustCompile(`\bPrism\b`).MatchString(code) {
		t.Error("viewer.js refers to a global Prism")
	}
	// The viewer reads languages[language] but defines no grammars.
	registry := `\blanguages\b["']?\s*[:=]\s*\{`
	assignment := `\blanguages\s*(?:\.\s*[\w$]+|\[[^\]\n]+\])\s*=[^=]`
	if regexp.MustCompile(registry + "|" + assignment).MatchString(code) {
		t.Error("viewer.js defines syntax grammars")
	}
	for _, bad := range []string{
		"reportPrism", "languages.insertBefore", "languages.extend",
		"\nimport ", "require(", "document.", "window.", "innerHTML", "eval(", `setAttribute("style"`,
	} {
		if strings.Contains(src, bad) {
			t.Errorf("viewer.js holds %q, which the viewer must not need", bad)
		}
	}
}

func TestStyles(t *testing.T) {
	t.Run("history", testHistoryStyles)
	t.Run("theme", testThemeStyles)
	t.Run("reader", testReaderStyles)
	t.Run("inspector", testInspectorStyles)
	data, err := Assets.ReadFile("viewer.css")
	if err != nil {
		t.Fatal(err)
	}
	css := regexp.MustCompile(`(?s)/\*.*?\*/`).ReplaceAllString(string(data), "")
	if strings.Contains(css, "\r") {
		t.Error("viewer.css has CR characters; trusted assets use LF")
	}
	for _, bad := range []string{"@import", "url(", "@font-face"} {
		if strings.Contains(css, bad) {
			t.Errorf("viewer.css holds %q; the viewer loads nothing", bad)
		}
	}
	// Every selector sits under the viewer's own class. At-rule preludes are not selectors.
	prelude := regexp.MustCompile(`([^{}]+)\{`)
	count := 0
	for _, m := range prelude.FindAllStringSubmatch(css, -1) {
		head := strings.TrimSpace(m[1])
		if strings.HasPrefix(head, "@") {
			continue
		}
		for _, sel := range strings.Split(head, ",") {
			count++
			if sel = strings.TrimSpace(sel); !strings.HasPrefix(sel, ".gr-viewer") {
				t.Errorf("selector %q is not scoped to .gr-viewer", sel)
			}
		}
	}
	if count == 0 {
		t.Fatal("viewer.css has no rules")
	}
	if !strings.Contains(css, "@media (prefers-color-scheme: dark)") {
		t.Error("viewer.css lacks a dark theme")
	}
	for _, name := range []string{"--gr-add", "--gr-del", "--gr-chg", "--gr-fg", "--gr-bg", "--gr-add-stroke", "--gr-del-stroke", "--gr-chg-stroke", "--gr-active"} {
		if strings.Count(css, name+":") < 2 {
			t.Errorf("%s needs a light and a dark value", name)
		}
	}
	light, dark, _ := strings.Cut(css, "@media (prefers-color-scheme: dark)")
	for _, color := range []struct{ name, light, dark string }{
		{"chg", "#fdf6e3", "#342e1d"},
		{"add", "#ebf7ee", "#182e22"},
		{"del", "#fceeed", "#362324"},
		{"add-word", "#ccebd6", "#254e3b"},
		{"del-word", "#f6d2cf", "#603335"},
		{"syntax-keyword", "#77349c", "#d8afff"},
		{"syntax-function", "#165699", "#8ac5ff"},
		{"syntax-string", "#006365", "#81d7d1"},
		{"syntax-literal", "#824710", "#f2c38a"},
		{"syntax-comment", "#61625c", "#b4b6b3"},
	} {
		property := "--gr-" + color.name + ": "
		if !strings.Contains(light, property+color.light+";") || !strings.Contains(dark, property+color.dark+";") {
			t.Errorf("unexpected light or dark color for %s", color.name)
		}
	}
	normal, forced, _ := strings.Cut(css, "@media (forced-colors: active)")
	for _, mark := range []struct{ kind, outline string }{{"del", "dotted"}, {"add", "solid"}} {
		rule := `\.gr-word-` + mark.kind + `\s*\{[^}]*`
		if !regexp.MustCompile(rule + `background: var\(--gr-` + mark.kind + `-word\)`).MatchString(normal) {
			t.Errorf("missing phrase fill for %s", mark.kind)
		}
		if !regexp.MustCompile(rule + "outline: 1px " + mark.outline).MatchString(forced) {
			t.Errorf("missing forced-color outline for %s", mark.kind)
		}
	}
	if regexp.MustCompile(`\.gr-word[^{}]*\{[^}]*(text-decoration|text-underline|outline:)`).MatchString(normal) {
		t.Error("ordinary word marks should use only their background")
	}
	checkRule := func(sheet, selector string, properties ...string) {
		t.Helper()
		rule := regexp.QuoteMeta(".gr-viewer "+selector) + `(?:, [^{}]+)?\s*\{[^}]*`
		for _, property := range properties {
			if !regexp.MustCompile(rule + regexp.QuoteMeta(property+";")).MatchString(sheet) {
				t.Errorf("%s lacks %q", selector, property)
			}
		}
	}
	for _, role := range []string{"keyword", "function", "string", "literal", "comment"} {
		checkRule(normal, ".gr-syntax-"+role, "color: var(--gr-syntax-"+role+")")
	}
	if regexp.MustCompile(`\.gr-syntax[^{}]*\{[^}]*(font|display|white-space|overflow-wrap|user-select|padding|margin|letter-spacing|line-height)`).MatchString(css) {
		t.Error("syntax colors must preserve source layout and selection")
	}
	checkRule(normal, ".gr-word", "color: var(--gr-fg)")
	// Split has a full-width overlay. No gap border or row stripe cuts
	// through a change. Only the perimeter and its opposite line take strokes.
	checkRule(normal, ".gr-body", "position: relative", "isolation: isolate")
	checkRule(normal, ".gr-gap", "background: var(--gr-gap)")
	if regexp.MustCompile(`\.gr-gap\s*\{[^}]*(border|outline)`).MatchString(css) || strings.Contains(css, ".gr-line.gr-active") {
		t.Error("Split has internal borders or active stripes")
	}
	checkRule(normal, ".gr-bands", "position: absolute", "inset: 0", "z-index: 1", "pointer-events: none")
	checkRule(normal, ".gr-fill", "stroke: none", "fill: var(--gr-fill)", "fill: color-mix(in srgb, var(--gr-fill) 80%, var(--gr-gap))")
	checkRule(normal, ".gr-band", "fill: none", "stroke-width: 1px", "stroke-linejoin: round")
	checkRule(normal, ".gr-anchor", "fill: none", "stroke-width: 1px", "stroke-linecap: butt")
	for _, kind := range []struct{ name, color string }{{"change", "chg"}, {"add", "add"}, {"del", "del"}} {
		checkRule(normal, ".gr-fill-"+kind.name, "--gr-fill: var(--gr-"+kind.color+")")
		stroke := "stroke: var(--gr-" + kind.color + "-stroke)"
		checkRule(normal, ".gr-band-"+kind.name, stroke)
		checkRule(normal, ".gr-block-"+kind.name+"::before", "border-color: var(--gr-"+kind.color+"-stroke)")
		if kind.name != "change" {
			checkRule(normal, ".gr-anchor-"+kind.name, stroke)
		}
	}
	checkRule(normal, ".gr-band.gr-active", "stroke: var(--gr-active)", "stroke-width: 2px")
	checkRule(forced, ".gr-bands", "forced-color-adjust: none")
	checkRule(forced, ".gr-fill", "fill: Canvas")
	checkRule(forced, ".gr-band", "stroke: CanvasText")
	checkRule(forced, ".gr-anchor", "stroke: CanvasText")
	checkRule(forced, ".gr-band.gr-active", "stroke: Highlight")
	checkRule(normal, ".gr-focus:focus-visible", "outline: 2px solid var(--gr-active)")
	checkRule(normal, ".gr-end", "height: 0")
	// The pseudo-element keeps all four edges inside each group of Unified
	// rows. Only the first and last row close a horizontal edge.
	checkRule(normal, ".gr-urow[data-block]", "position: relative")
	checkRule(normal, ".gr-urow[data-block]::before", `content: ""`, "position: absolute", "inset: 0",
		"pointer-events: none", "border-style: none solid", "border-width: 1px")
	checkRule(normal, ".gr-urow.gr-first::before", "border-top-style: solid")
	checkRule(normal, ".gr-urow.gr-last::before", "border-bottom-style: solid")
	checkRule(normal, ".gr-urow.gr-active::before", "border-width: 2px", "border-color: var(--gr-active)")
	checkRule(forced, ".gr-urow[data-block]::before", "border-color: CanvasText", "forced-color-adjust: none")
	checkRule(forced, ".gr-urow.gr-active::before", "border-color: Highlight")
	rowRule := `(?:\.gr-urow|\.gr-block-[\w-]+|\[data-block\b)[^{}]*\{[^}]*`
	if regexp.MustCompile(rowRule + `(box-shadow|outline)\s*:`).MatchString(css) {
		t.Error("Unified has a stripe or an outline on each row")
	}
	// Signs and numbers come from data attributes and stay out of selection.
	for _, want := range []string{"content: attr(data-n)", "content: attr(data-sign)"} {
		if !strings.Contains(css, want) {
			t.Errorf("viewer.css lacks %q", want)
		}
	}
	for _, class := range []string{".gr-num", ".gr-sign", ".gr-reduced", ".gr-omitted"} {
		for _, property := range []string{"user-select", "-webkit-user-select"} {
			if !regexp.MustCompile(regexp.QuoteMeta(class) + `[^{}]*\{[^}]*\s` + property + `: none`).MatchString(css) {
				t.Errorf("%s lacks %s: none", class, property)
			}
		}
	}
	if regexp.MustCompile(`\.gr-text[^{}]*\{[^}]*user-select: none`).MatchString(css) {
		t.Error("source text must stay selectable")
	}
}

func testHistoryStyles(t *testing.T) {
	data, err := Assets.ReadFile("ribbon-history.css")
	if err != nil {
		t.Fatal(err)
	}
	rules := regexp.MustCompile(`([^{}]+)\{`).FindAllStringSubmatch(string(data), -1)
	if len(rules) == 0 {
		t.Fatal("ribbon-history.css has no rules")
	}
	rootClass := regexp.MustCompile(`^\.gr-(timeline|commit-list)(?:$|[ :\[>])`)
	for _, rule := range rules {
		head := strings.TrimSpace(rule[1])
		if strings.HasPrefix(head, "@media ") || strings.HasPrefix(head, "@container ") {
			continue
		}
		for _, selector := range strings.Split(head, ",") {
			root := strings.TrimSpace(selector)
			if !rootClass.MatchString(root) {
				t.Errorf("history selector %q is not scoped to a history component", root)
			}
		}
	}
	for _, bad := range []string{"@import", "url(", "@font-face", "\r"} {
		if strings.Contains(string(data), bad) {
			t.Errorf("history styles contain %q", bad)
		}
	}
}

func testThemeStyles(t *testing.T) {
	data, err := Assets.ReadFile("ribbon-theme.css")
	if err != nil {
		t.Fatal(err)
	}
	css := regexp.MustCompile(`(?s)/\*.*?\*/`).ReplaceAllString(string(data), "")
	scope := regexp.MustCompile(`^\.gr-theme(?:$|[ :\[>])`)
	for _, rule := range regexp.MustCompile(`([^{}]+)\{`).FindAllStringSubmatch(css, -1) {
		head := strings.TrimSpace(rule[1])
		if strings.HasPrefix(head, "@media ") {
			continue
		}
		for _, selector := range strings.Split(head, ",") {
			if !scope.MatchString(strings.TrimSpace(selector)) {
				t.Errorf("theme selector %q is not scoped", selector)
			}
		}
	}
	for _, text := range []string{
		"--gr-theme-paper:", "--gr-theme-ink:", "--gr-theme-muted:", "--gr-theme-bar:", "--gr-theme-border:",
		"--gr-theme-focus:", "--gr-theme-selection:", "--gr-theme-added:", "--gr-theme-removed:",
		"--gr-theme-sans:", "--gr-theme-mono:", "--gr-theme-text-size:", "--gr-theme-line-height:",
		"--gr-theme-space:", "--gr-theme-radius:",
		".gr-nav", ".gr-link", ".gr-action", ".gr-search", ".gr-result", ".gr-notice",
		".gr-prose", ".gr-list", ".gr-table", ".gr-code",
		":hover", ":focus-visible", "aria-pressed", ":disabled", "(prefers-color-scheme: dark)",
		"(forced-colors: active)", "(pointer: coarse)",
	} {
		if !strings.Contains(css, text) {
			t.Errorf("theme styles lack %q", text)
		}
	}
	_, forced, _ := strings.Cut(css, "@media (forced-colors: active)")
	selected := regexp.MustCompile(`\.gr-result\[aria-current\][^{]*\{([^}]*)\}`).FindStringSubmatch(forced)
	if len(selected) != 2 || !strings.Contains(selected[1], "background: Highlight;") || strings.Contains(selected[1], "outline") {
		t.Error("forced-color selection must leave the outline available for keyboard focus")
	}
	for _, bad := range []string{"@import", "url(", "@font-face", "\r"} {
		if strings.Contains(string(data), bad) {
			t.Errorf("theme styles contain %q", bad)
		}
	}
}

func testReaderStyles(t *testing.T) {
	data, err := Assets.ReadFile("ribbon-reader.css")
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"@import", "url(", "@font-face", "\r", ".ribbon-copy", ".ribbon-editor"} {
		if strings.Contains(string(data), bad) {
			t.Errorf("reader styles contain %q", bad)
		}
	}
	css := regexp.MustCompile(`(?s)/\*.*?\*/`).ReplaceAllString(string(data), "")
	css = regexp.MustCompile(`:is\([^()]*\)`).ReplaceAllString(css, "")
	rules := regexp.MustCompile(`([^{}]+)\{`).FindAllStringSubmatch(css, -1)
	if len(rules) == 0 {
		t.Fatal("ribbon-reader.css has no rules")
	}
	for _, rule := range rules {
		head := strings.TrimSpace(rule[1])
		if strings.HasPrefix(head, "@media ") {
			continue
		}
		for _, selector := range strings.Split(head, ",") {
			selector = strings.TrimSpace(selector)
			if !strings.HasPrefix(selector, ":where(.ribbon-reader)") &&
				!strings.HasPrefix(selector, ".ribbon-divider:where([data-resize-panel])") &&
				!strings.HasPrefix(selector, ".ribbon-comparison-mount") {
				t.Errorf("reader selector %q is not scoped to its mount", selector)
			}
		}
	}
}

func testInspectorStyles(t *testing.T) {
	data, err := Assets.ReadFile("ribbon-inspector.css")
	if err != nil {
		t.Fatal(err)
	}
	sheet := string(data)
	if !strings.Contains(sheet, "(max-width: 700px)") || !strings.Contains(sheet, "(width > 700px)") {
		t.Error("inspector stack and wide layout must cover fractional widths")
	}
	if !strings.Contains(sheet, "grid-template-rows: auto auto minmax(0, 1fr)") ||
		!strings.Contains(sheet, ".history-tabs .history-button { min-width: 0; }") {
		t.Error("bounded inspectors must let their comparison and tab labels shrink")
	}
	for _, bad := range []string{"@import", "url(", "@font-face", "\r", ".history-browser"} {
		if strings.Contains(sheet, bad) {
			t.Errorf("inspector styles contain %q", bad)
		}
	}
	selectors := regexp.MustCompile(`:is\([^()]*\)`).ReplaceAllString(sheet, "")
	for _, rule := range regexp.MustCompile(`([^{}]+)\{`).FindAllStringSubmatch(selectors, -1) {
		head := strings.TrimSpace(rule[1])
		if strings.HasPrefix(head, "@container ") {
			continue
		}
		for _, selector := range strings.Split(head, ",") {
			if !strings.HasPrefix(strings.TrimSpace(selector), ".gr-inspector") {
				t.Errorf("inspector selector %q is not scoped to its mount", selector)
			}
		}
	}
}
