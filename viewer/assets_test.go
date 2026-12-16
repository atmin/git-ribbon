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
	if want := []string{"viewer.css", "viewer.js"}; !reflect.DeepEqual(names, want) {
		t.Fatalf("assets = %v, want %v", names, want)
	}
	data, err := Assets.ReadFile("viewer.js")
	if err != nil {
		t.Fatal(err)
	}
	src := string(data)
	if strings.Contains(src, "\r") {
		t.Error("viewer.js has CR characters; trusted assets use LF")
	}
	for _, want := range []string{"export function diffOps", "export function wordRuns", "export function diffRows", "export function changeBlocks", "export function preparedLines", "export function mount"} {
		if !strings.Contains(src, want) {
			t.Errorf("viewer.js lacks %q", want)
		}
	}
	for _, bad := range []string{"\nimport ", "require(", "document.", "window.", "innerHTML", "eval(", `setAttribute("style"`} {
		if strings.Contains(src, bad) {
			t.Errorf("viewer.js holds %q, which the viewer must not need", bad)
		}
	}
}

func TestStyles(t *testing.T) {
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
	for _, fill := range []struct{ name, light, dark string }{
		{"chg", "#fdf6e3", "#342e1d"},
		{"add", "#ebf7ee", "#182e22"},
		{"del", "#fceeed", "#362324"},
		{"add-word", "#ccebd6", "#254e3b"},
		{"del-word", "#f6d2cf", "#603335"},
	} {
		property := "--gr-" + fill.name + ": "
		if !strings.Contains(light, property+fill.light+";") || !strings.Contains(dark, property+fill.dark+";") {
			t.Errorf("unexpected light or dark fill for %s", fill.name)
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
	// Split has a full-width overlay. No gap border or row stripe cuts
	// through a change. Only the perimeter and its opposite line take strokes.
	checkRule := func(sheet, selector string, properties ...string) {
		t.Helper()
		rule := regexp.QuoteMeta(".gr-viewer "+selector) + `(?:, [^{}]+)?\s*\{[^}]*`
		for _, property := range properties {
			if !regexp.MustCompile(rule + regexp.QuoteMeta(property+";")).MatchString(sheet) {
				t.Errorf("%s lacks %q", selector, property)
			}
		}
	}
	checkRule(normal, ".gr-body", "position: relative", "isolation: isolate")
	checkRule(normal, ".gr-gap", "background: var(--gr-gap)")
	if regexp.MustCompile(`\.gr-gap\s*\{[^}]*(border|outline)`).MatchString(css) || strings.Contains(css, ".gr-line.gr-active") {
		t.Error("Split has internal borders or active stripes")
	}
	checkRule(normal, ".gr-bands", "position: absolute", "inset: 0", "z-index: 1", "pointer-events: none")
	checkRule(normal, ".gr-fill", "stroke: none")
	checkRule(normal, ".gr-band", "fill: none", "stroke-width: 1px", "stroke-linejoin: round")
	checkRule(normal, ".gr-anchor", "fill: none", "stroke-width: 1px", "stroke-linecap: butt")
	for _, kind := range []struct{ name, color string }{{"change", "chg"}, {"add", "add"}, {"del", "del"}} {
		checkRule(normal, ".gr-fill-"+kind.name, "fill: var(--gr-"+kind.color+")")
		stroke := "stroke: var(--gr-" + kind.color + "-stroke)"
		checkRule(normal, ".gr-band-"+kind.name, stroke)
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
	// Unified still uses a continuous gutter mark, even when a row wraps.
	checkRule(normal, ".gr-urow.gr-active", "box-shadow: inset 3px 0 0 var(--gr-active)")
	if regexp.MustCompile(`\.gr-urow\.gr-active\s*\{[^}]*(outline|border):`).MatchString(css) {
		t.Error("Unified draws horizontal lines between active rows")
	}
	checkRule(forced, ".gr-urow.gr-active::before", "position: absolute", "background: Highlight")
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
