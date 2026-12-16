package report

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/atmin/git-ribbon/internal/gitdiff"
)

type packedSample struct {
	Index   string
	Records map[int]string
}

func sampleFiles(visit func(gitdiff.Prepared) error) error {
	for i, name := range []string{"café.txt", "a.bin", "long.txt"} {
		info := gitdiff.FileInfo{
			Ordinal: i, Status: "M", OldName: name, NewName: name, OldMode: "100644", NewMode: "100644",
			Counts: &gitdiff.Counts{Additions: 1, Removals: 1}, Changes: 1,
		}
		p := gitdiff.Prepared{}
		switch i {
		case 0:
			info.Kind = "full"
			p.Record = &gitdiff.Record{OldName: name, NewName: name, Original: "a\r\nold", Edits: []gitdiff.Edit{{Keep: 1, Remove: 1, Insert: "new 世界\n"}}}
		case 1:
			info.Kind, info.Reason = "summary", gitdiff.ReasonBinary
			info.Counts, info.Changes = nil, 0
		case 2:
			info.Kind, info.Reason = "excerpt", gitdiff.ReasonOriginalSize
			p.Excerpt = &gitdiff.ExcerptRecord{OldName: name, NewName: name, Reason: info.Reason, Excerpts: []gitdiff.Excerpt{
				{OldStart: 700, NewStart: 700, OldCount: 1, NewCount: 1, Original: "was\n", Edits: []gitdiff.Edit{{Remove: 1, Insert: "now\n"}}},
			}}
		}
		p.Info = info
		if err := visit(p); err != nil {
			return err
		}
	}
	return nil
}

func unpack(t *testing.T, data string, compressed bool) any {
	t.Helper()
	raw, err := base64.StdEncoding.DecodeString(data)
	if err != nil {
		t.Fatal(err)
	}
	if compressed {
		r, err := gzip.NewReader(bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		defer r.Close()
		if raw, err = io.ReadAll(r); err != nil {
			t.Fatal(err)
		}
	}
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestPack(t *testing.T) {
	s := gitdiff.Scope{
		Form: gitdiff.Commit, Title: "Commit bbbbbbb", Subject: "review </script>",
		Left: strings.Repeat("a", 40), Right: strings.Repeat("b", 40),
		Root: "/private/checkout", Runner: gitdiff.Runner{Git: "private-program", Env: []string{"TOKEN=secret"}},
	}
	t.Run("shared fixture", func(t *testing.T) {
		got := packedSample{Records: make(map[int]string)}
		var err error
		got.Index, err = Pack(s, sampleFiles, func(i int, data string) error {
			if _, found := got.Records[i]; found {
				t.Fatalf("duplicate ordinal %d", i)
			}
			got.Records[i] = data
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
		if len(got.Records) != 2 || got.Records[1] != "" {
			t.Fatal("only full text and excerpts need compressed records")
		}
		if os.Getenv("RIBBON_REGENERATE_PACK") == "1" {
			data, err := json.MarshalIndent(got, "", "  ")
			if err != nil {
				t.Fatal(err)
			}
			t.Logf("Packed fixture\n%s", data)
		}
		data, err := os.ReadFile("../../viewer/test/packed.json")
		if err != nil {
			t.Fatal(err)
		}
		var want packedSample
		if err := json.Unmarshal(data, &want); err != nil {
			t.Fatal(err)
		}
		// Compare decoded JSON because the gzip bytes can change between Go versions.
		index := unpack(t, got.Index, false)
		if !reflect.DeepEqual(index, unpack(t, want.Index, false)) {
			t.Fatalf("unexpected index: %v", index)
		}
		for _, i := range []int{0, 2} {
			record := unpack(t, got.Records[i], true)
			if !reflect.DeepEqual(record, unpack(t, want.Records[i], true)) {
				t.Errorf("unexpected record %d: %v", i, record)
			}
		}
		raw, _ := base64.StdEncoding.DecodeString(got.Index)
		for _, forbidden := range []string{"private", "secret", "original\"", "edits\"", "世界"} {
			if bytes.Contains(raw, []byte(forbidden)) {
				t.Errorf("index includes %q", forbidden)
			}
		}
	})

	t.Run("emit before visiting the next file", func(t *testing.T) {
		sent := false
		files := func(visit func(gitdiff.Prepared) error) error {
			return sampleFiles(func(p gitdiff.Prepared) error {
				sent = false
				if err := visit(p); err != nil {
					return err
				}
				if sent != (p.Info.Kind != "summary") {
					t.Fatalf("record %d pending or unexpected", p.Info.Ordinal)
				}
				return nil
			})
		}
		if _, err := Pack(s, files, func(int, string) error { sent = true; return nil }); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("empty and failed inputs have no index", func(t *testing.T) {
		failed := errors.New("stop")
		emit := func(int, string) error { return failed }
		for _, c := range []struct {
			files Files
			want  error
		}{
			{func(func(gitdiff.Prepared) error) error { return nil }, nil},
			{func(func(gitdiff.Prepared) error) error { return failed }, failed},
			{sampleFiles, failed},
		} {
			index, err := Pack(s, c.files, emit)
			if index != "" || !errors.Is(err, c.want) {
				t.Errorf("got %q, %v, want no index and %v", index, err, c.want)
			}
		}
	})

	t.Run("invalid file metadata or missing body", func(t *testing.T) {
		for _, p := range []gitdiff.Prepared{
			{Info: gitdiff.FileInfo{Kind: "summary", Reason: "empty", Ordinal: 1}},
			{Info: gitdiff.FileInfo{Kind: "full", Changes: 1}},
			{Info: gitdiff.FileInfo{Kind: "excerpt", Changes: 1}},
			{Info: gitdiff.FileInfo{Kind: "other", Changes: 1}},
			{Info: gitdiff.FileInfo{Kind: "summary"}},
			{Info: gitdiff.FileInfo{Kind: "summary", Reason: "  "}},
			{Info: gitdiff.FileInfo{Kind: "summary", Reason: "empty", Changes: 1}},
			{Info: gitdiff.FileInfo{Kind: "full", Changes: -1}, Record: &gitdiff.Record{}},
			{Info: gitdiff.FileInfo{Kind: "full"}, Record: &gitdiff.Record{}},
			{Info: gitdiff.FileInfo{Kind: "excerpt"}, Excerpt: &gitdiff.ExcerptRecord{}},
			{Info: gitdiff.FileInfo{Kind: "summary", Reason: "empty", Counts: &gitdiff.Counts{Additions: -1}}},
			{Info: gitdiff.FileInfo{Kind: "summary", Reason: "empty", Counts: &gitdiff.Counts{Removals: -1}}},
		} {
			index, err := Pack(s, func(visit func(gitdiff.Prepared) error) error {
				return visit(p)
			}, func(int, string) error { t.Error("unexpected record"); return nil })
			if index != "" || err == nil {
				t.Errorf("accepted %+v", p.Info)
			}
		}
	})
}
