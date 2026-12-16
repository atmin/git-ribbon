package viewer

import (
	"io/fs"
	"reflect"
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
	if want := []string{"viewer.js"}; !reflect.DeepEqual(names, want) {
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
	for _, want := range []string{"export function diffOps", "export function wordRuns", "export function diffRows", "export function changeBlocks"} {
		if !strings.Contains(src, want) {
			t.Errorf("viewer.js lacks %q", want)
		}
	}
	for _, bad := range []string{"\nimport ", "require(", "document.", "window."} {
		if strings.Contains(src, bad) {
			t.Errorf("viewer.js holds %q, which the algorithms must not need", bad)
		}
	}
}
