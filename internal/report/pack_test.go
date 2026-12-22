package report

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"hash/adler32"
	"hash/crc32"
	"image/gif"
	"io"
	"math/rand/v2"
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
			info.Kind, info.Reason = "excerpt", "old side has 10,001 lines (limit 10,000)"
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

	t.Run("explicit comparison kinds", func(t *testing.T) {
		for _, c := range []struct {
			form                     gitdiff.Form
			kind, title, left, right string
		}{
			{gitdiff.Direct, "direct", "v1..HEAD", s.Left, s.Right},
			{gitdiff.Range, "merge-base", "v1...HEAD", s.Left, s.Right},
			{gitdiff.Working, "working", "Index to working tree", "", ""},
			{gitdiff.Working, "working", "HEAD^ to working tree", s.Left, ""},
			{gitdiff.Staged, "staged", "v1 to index", s.Left, ""},
		} {
			scope := s
			scope.Form, scope.Title, scope.Subject = c.form, c.title, ""
			scope.Left, scope.Right = c.left, c.right
			scope.Warning = "private warning"
			index, err := Pack(scope, sampleFiles, func(int, string) error { return nil })
			if err != nil {
				t.Fatal(err)
			}
			got := unpack(t, index, false).(map[string]any)["scope"]
			want := map[string]any{"kind": c.kind, "title": c.title, "left": c.left}
			if c.right != "" {
				want["right"] = c.right
			}
			if !reflect.DeepEqual(got, want) {
				t.Errorf("scope = %v, want %v", got, want)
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

// testPNG is a valid image that does not depend on the encoder of the Go
// release: one stored deflate block holds the pixels.
func testPNG(w, h int, rgba [4]byte) []byte {
	var raw []byte
	for y := 0; y < h; y++ {
		raw = append(raw, 0)
		for x := 0; x < w; x++ {
			raw = append(raw, rgba[:]...)
		}
	}
	z := []byte{0x78, 0x01, 0x01}
	z = binary.LittleEndian.AppendUint16(z, uint16(len(raw)))
	z = binary.LittleEndian.AppendUint16(z, ^uint16(len(raw)))
	z = binary.BigEndian.AppendUint32(append(z, raw...), adler32.Checksum(raw))
	chunk := func(id string, data []byte) []byte {
		b := append(binary.BigEndian.AppendUint32(nil, uint32(len(data))), id...)
		b = append(b, data...)
		return binary.BigEndian.AppendUint32(b, crc32.ChecksumIEEE(b[4:]))
	}
	ihdr := binary.BigEndian.AppendUint32(binary.BigEndian.AppendUint32(nil, uint32(w)), uint32(h))
	out := []byte("\x89PNG\r\n\x1a\n")
	for _, c := range [][]byte{chunk("IHDR", append(ihdr, 8, 6, 0, 0, 0)), chunk("IDAT", z), chunk("IEND", nil)} {
		out = append(out, c...)
	}
	return out
}

var (
	oldPNG = testPNG(2, 2, [4]byte{200, 30, 30, 255})
	newPNG = testPNG(3, 2, [4]byte{30, 30, 200, 128})
	// The smallest GIF89a: one 1 x 1 image with a two-color table.
	tinyGIF, _ = hex.DecodeString(strings.Join([]string{
		"474946383961", "0100", "0100", "80", "00", "00", // header, 1 x 1, a two-color table
		"000000", "ffffff", // the table
		"21f9040100000000",                         // graphic control extension
		"2c", "0000", "0000", "0100", "0100", "00", // image descriptor
		"0202440100", // code size and one data block
		"3b",
	}, ""))
)

func i64(n int) *int64 { v := int64(n); return &v }

func side(format string, w, h, frames int, data []byte) *gitdiff.SideInfo {
	return &gitdiff.SideInfo{Size: i64(len(data)), Format: format, Width: w, Height: h, Frames: frames}
}

// pairFile is a modified image with the old and new versions.
func pairFile() gitdiff.Prepared {
	info := gitdiff.FileInfo{
		Ordinal: 0, Kind: "image", Status: "M", OldName: "pic.png", NewName: "pic.png", OldMode: "100644", NewMode: "100644", Changes: 1,
		Binary: &gitdiff.BinaryInfo{Old: side("png", 2, 2, 0, oldPNG), New: side("png", 3, 2, 0, newPNG)},
	}
	return gitdiff.Prepared{Info: info, Image: &gitdiff.ImageRecord{Ordinal: 0, OldName: "pic.png", NewName: "pic.png", Old: oldPNG, New: newPNG}}
}

func imageFiles(visit func(gitdiff.Prepared) error) error {
	add := gitdiff.Prepared{Info: gitdiff.FileInfo{
		Ordinal: 1, Kind: "image", Status: "A", OldName: "anim.gif", NewName: "anim.gif", OldMode: "000000", NewMode: "100644", Changes: 1,
		Binary: &gitdiff.BinaryInfo{New: side("gif", 1, 1, 1, tinyGIF)},
	}, Image: &gitdiff.ImageRecord{Ordinal: 1, OldName: "anim.gif", NewName: "anim.gif", New: tinyGIF}}
	del := gitdiff.Prepared{Info: gitdiff.FileInfo{
		Ordinal: 2, Kind: "image", Status: "D", OldName: "gone.png", NewName: "gone.png", OldMode: "100644", NewMode: "000000", Changes: 1,
		Binary: &gitdiff.BinaryInfo{Old: side("png", 2, 2, 0, oldPNG)},
	}, Image: &gitdiff.ImageRecord{Ordinal: 2, OldName: "gone.png", NewName: "gone.png", Old: oldPNG}}
	data := gitdiff.Prepared{Info: gitdiff.FileInfo{
		Ordinal: 3, Kind: "summary", Status: "M", OldName: "data.bin", NewName: "data.bin", OldMode: "100644", NewMode: "100644", Reason: gitdiff.ReasonBinary,
		Binary: &gitdiff.BinaryInfo{Old: &gitdiff.SideInfo{Size: i64(0)}, New: &gitdiff.SideInfo{Size: i64(7)}},
	}}
	for _, p := range []gitdiff.Prepared{pairFile(), add, del, data} {
		if err := visit(p); err != nil {
			return err
		}
	}
	return nil
}

func TestPackGIFFrames(t *testing.T) {
	// The first frame fills a 3 × 2 screen red. The old version adds a blue
	// pixel. The new one restores a green patch before adding a blue pixel.
	const head = "47494638396103000200800000ff00000000ff"
	const red = "2c0000000003000200000205044110045100"
	const blue = "2c01000000010001000002024c0100"
	const green = "2c0000010002000100c000000000ff0002020c5100"
	const last = "2c02000100010001000002024c0100"
	decode := func(s string) []byte {
		b, err := hex.DecodeString(s)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	old := decode(head + "21f904040a000000" + red + "21f9040914000000" + blue + "3b")
	next := decode(head + "21f904040f000000" + red + "21f9040d0a000000" + green + "21f9040414000000" + last + "3b")
	for _, body := range [][]byte{old, next} {
		if _, err := gif.DecodeAll(bytes.NewReader(body)); err != nil {
			t.Fatal(err)
		}
	}
	pack := func(name string, a, b []byte, framesA, framesB int) packedSample {
		p := pairFile()
		p.Info.OldName, p.Info.NewName = name, name
		p.Info.Binary = &gitdiff.BinaryInfo{Old: side("gif", 3, 2, framesA, a), New: side("gif", 3, 2, framesB, b)}
		p.Image = &gitdiff.ImageRecord{OldName: name, NewName: name, Old: a, New: b}
		got := packedSample{Records: make(map[int]string)}
		var err error
		got.Index, err = Pack(gitdiff.Scope{Title: "GIFs"}, func(visit func(gitdiff.Prepared) error) error { return visit(p) },
			func(i int, data string) error { got.Records[i] = data; return nil })
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	got := pack("anim.gif", old, next, 2, 3)
	record := unpack(t, got.Records[0], true).(map[string]any)
	if record["oldGIF"] == nil || record["newGIF"] == nil {
		t.Fatal("missing GIF tables")
	}
	index, _ := base64.StdEncoding.DecodeString(got.Index)
	if bytes.Contains(index, []byte("oldGIF")) || bytes.Contains(index, []byte("newGIF")) || bytes.Contains(index, []byte("palette")) {
		t.Fatal("GIF table in index")
	}
	largeName := pack(strings.Repeat("x", 65537), old, next, 2, 3)
	plain := unpack(t, largeName.Records[0], true).(map[string]any)
	if plain["oldGIF"] != nil || plain["newGIF"] != nil || plain["old"] != record["old"] || plain["new"] != record["new"] {
		t.Fatal("a path outside the record budget must keep both original bodies without tables")
	}
	const path = "../../viewer/test/gif.json"
	if os.Getenv("RIBBON_REGENERATE_GIF") == "1" {
		data, err := json.MarshalIndent(got, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, append(data, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	var want packedSample
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &want); err != nil {
		t.Fatal(err)
	}
	if got.Index != want.Index || !reflect.DeepEqual(record, unpack(t, want.Records[0], true)) {
		t.Fatal("unexpected GIF fixture")
	}

	t.Run("full bodies and escaped paths", func(t *testing.T) {
		random := rand.NewChaCha8([32]byte{})
		body := func(frames int) []byte {
			images := bytes.Repeat(decode("21f90404ffff0000"+red), frames)
			b := decode(head)
			// Fill the remaining space with an incompressible comment before
			// the images so all offsets need seven digits.
			b = append(b, 0x21, 0xfe)
			for left := (5 << 20) - len(b) - len(images) - 2; left > 0; {
				n := min(255, left-1)
				if left-n == 2 {
					n--
				}
				b = append(b, byte(n))
				b = append(b, make([]byte, n)...)
				random.Read(b[len(b)-n:])
				left -= n + 1
			}
			b = append(b, 0)
			return append(append(b, images...), 0x3b)
		}
		a, b := body(4096), body(4097)
		name := strings.Repeat("\x01", 65536)
		for _, frames := range []int{4096, 4097} {
			next := a
			if frames == 4097 {
				next = b
			}
			packed := pack(name, a, next, 4096, frames)
			encoded := packed.Records[0]
			raw, _ := base64.StdEncoding.DecodeString(encoded)
			reader, err := gzip.NewReader(bytes.NewReader(raw))
			if err != nil {
				t.Fatal(err)
			}
			defer reader.Close()
			jsonBytes, err := io.ReadAll(reader)
			if err != nil || len(jsonBytes) > 16<<20 || len(encoded) > 24<<20 {
				t.Fatalf("JSON %d, encoded %d, error %v", len(jsonBytes), len(encoded), err)
			}
			var fields struct {
				Old, New       []byte
				OldGIF, NewGIF json.RawMessage
			}
			if err := json.Unmarshal(jsonBytes, &fields); err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(a, fields.Old) || !bytes.Equal(next, fields.New) || len(fields.OldGIF) == 0 ||
				len(fields.OldGIF) > 512<<10 || len(fields.NewGIF) > 512<<10 || (len(fields.NewGIF) != 0) != (frames == 4096) {
				t.Fatalf("%d frames, table lengths %d, %d", frames, len(fields.OldGIF), len(fields.NewGIF))
			}
		}
	})
}

func TestPackImages(t *testing.T) {
	s := gitdiff.Scope{Form: gitdiff.Commit, Title: "Commit bbbbbbb", Left: strings.Repeat("a", 40), Right: strings.Repeat("b", 40)}

	t.Run("shared fixture", func(t *testing.T) {
		got := packedSample{Records: make(map[int]string)}
		var err error
		if got.Index, err = Pack(s, imageFiles, func(i int, data string) error { got.Records[i] = data; return nil }); err != nil {
			t.Fatal(err)
		}
		if len(got.Records) != 3 || got.Records[3] != "" {
			t.Fatalf("only images need records: %v", got.Records)
		}
		// Only this variable writes the fixture: RIBBON_REGENERATE_IMAGES=1 go test ./internal/report -run TestPackImages
		if os.Getenv("RIBBON_REGENERATE_IMAGES") == "1" {
			data, err := json.MarshalIndent(got, "", "  ")
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile("../../viewer/test/images.json", append(data, '\n'), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		data, err := os.ReadFile("../../viewer/test/images.json")
		if err != nil {
			t.Fatal(err)
		}
		var want packedSample
		if err := json.Unmarshal(data, &want); err != nil {
			t.Fatal(err)
		}
		if index := unpack(t, got.Index, false); !reflect.DeepEqual(index, unpack(t, want.Index, false)) {
			t.Fatalf("unexpected index: %v", index)
		}
		b64 := base64.StdEncoding.EncodeToString
		wants := map[int]map[string]any{
			0: {"ordinal": 0.0, "oldName": "pic.png", "newName": "pic.png", "old": b64(oldPNG), "new": b64(newPNG)},
			1: {"ordinal": 1.0, "oldName": "anim.gif", "newName": "anim.gif", "new": b64(tinyGIF)},
			2: {"ordinal": 2.0, "oldName": "gone.png", "newName": "gone.png", "old": b64(oldPNG)},
		}
		for i, w := range wants {
			record := unpack(t, got.Records[i], true)
			if !reflect.DeepEqual(record, unpack(t, want.Records[i], true)) || !reflect.DeepEqual(record, any(w)) {
				t.Errorf("unexpected record %d: %v", i, record)
			}
		}
		raw, _ := base64.StdEncoding.DecodeString(got.Index)
		for _, forbidden := range []string{b64(oldPNG[:12]), b64(newPNG[:12]), "\"old\":\"", "\"new\":\""} {
			if bytes.Contains(raw, []byte(forbidden)) {
				t.Errorf("index includes %q", forbidden)
			}
		}
		var index struct {
			Files []struct {
				Binary struct{ Old, New *map[string]any }
			}
		}
		if err := json.Unmarshal(raw, &index); err != nil {
			t.Fatal(err)
		}
		if f := index.Files; f[1].Binary.Old != nil || f[2].Binary.New != nil || f[3].Binary.Old == nil || (*f[3].Binary.Old)["size"] != 0.0 {
			t.Errorf("absent sides must be null and size 0 must stay: %s", raw)
		}
	})

	t.Run("emit before visiting the next file", func(t *testing.T) {
		var order []int
		sent := false
		files := func(visit func(gitdiff.Prepared) error) error {
			return imageFiles(func(p gitdiff.Prepared) error {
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
		if _, err := Pack(s, files, func(i int, _ string) error { sent = true; order = append(order, i); return nil }); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(order, []int{0, 1, 2}) {
			t.Fatalf("order %v", order)
		}
	})

	t.Run("failures have no index", func(t *testing.T) {
		failed := errors.New("stop")
		for _, c := range []struct {
			files Files
			emit  func(int, string) error
		}{
			{imageFiles, func(int, string) error { return failed }},
			{func(visit func(gitdiff.Prepared) error) error {
				if err := visit(pairFile()); err != nil {
					return err
				}
				return failed
			}, func(int, string) error { return nil }},
		} {
			if index, err := Pack(s, c.files, c.emit); index != "" || !errors.Is(err, failed) {
				t.Errorf("got %q, %v", index, err)
			}
		}
	})

	t.Run("invalid combinations", func(t *testing.T) {
		big, neg := int64(1)<<53, int64(-1)
		asSummary := func(p *gitdiff.Prepared) {
			p.Info.Kind, p.Info.Reason, p.Info.Changes, p.Image = "summary", "x", 0, nil
		}
		tests := []struct {
			name   string
			mutate func(*gitdiff.Prepared)
		}{
			{"record ordinal", func(p *gitdiff.Prepared) { p.Image.Ordinal = 1 }},
			{"record old name", func(p *gitdiff.Prepared) { p.Image.OldName = "other.png" }},
			{"record new name", func(p *gitdiff.Prepared) { p.Image.NewName = "other.png" }},
			{"no record", func(p *gitdiff.Prepared) { p.Image = nil }},
			{"record on a summary", func(p *gitdiff.Prepared) { p.Info.Kind, p.Info.Reason, p.Info.Changes = "summary", "x", 0 }},
			{"record on a text kind", func(p *gitdiff.Prepared) { p.Info.Kind = "full" }},
			{"record beside text", func(p *gitdiff.Prepared) { p.Record = &gitdiff.Record{} }},
			{"line counts", func(p *gitdiff.Prepared) { p.Info.Counts = &gitdiff.Counts{} }},
			{"two changes", func(p *gitdiff.Prepared) { p.Info.Changes = 2 }},
			{"reason", func(p *gitdiff.Prepared) { p.Info.Reason = "x" }},
			{"no metadata", func(p *gitdiff.Prepared) { p.Info.Binary = nil }},
			{"no sides", func(p *gitdiff.Prepared) { p.Info.Binary = &gitdiff.BinaryInfo{} }},
			{"body without a side", func(p *gitdiff.Prepared) { p.Info.Binary.Old = nil }},
			{"side without a body", func(p *gitdiff.Prepared) { p.Image.Old = nil }},
			{"other format", func(p *gitdiff.Prepared) { p.Info.Binary.New.Format = "jpeg" }},
			{"other width", func(p *gitdiff.Prepared) { p.Info.Binary.New.Width++ }},
			{"other size", func(p *gitdiff.Prepared) { p.Info.Binary.New.Size = i64(1) }},
			{"unknown size", func(p *gitdiff.Prepared) { p.Info.Binary.New.Size = nil }},
			{"corrupt body", func(p *gitdiff.Prepared) { p.Image.New = append([]byte{0}, newPNG[1:]...) }},
			{"negative size", func(p *gitdiff.Prepared) { p.Info.Binary.New.Size = &neg }},
			{"unsafe size", func(p *gitdiff.Prepared) { p.Info.Binary.New.Size = &big }},
			{"unknown format", func(p *gitdiff.Prepared) { p.Info.Binary.New.Format = "bmp" }},
			{"frames of a PNG", func(p *gitdiff.Prepared) { p.Info.Binary.New.Frames = 1 }},
			{"area over the limit", func(p *gitdiff.Prepared) { p.Info.Binary.New.Width, p.Info.Binary.New.Height = 4000, 4001 }},
			{"metadata on a text file", func(p *gitdiff.Prepared) {
				p.Info.Kind, p.Image, p.Record = "full", nil, &gitdiff.Record{}
			}},
			{"summary format without a size of the image", func(p *gitdiff.Prepared) {
				p.Info.Kind, p.Info.Reason, p.Info.Changes, p.Image = "summary", "x", 0, nil
				p.Info.Binary.New = &gitdiff.SideInfo{Format: "png"}
			}},
			{"summary frames without a format", func(p *gitdiff.Prepared) {
				p.Info.Kind, p.Info.Reason, p.Info.Changes, p.Image = "summary", "x", 0, nil
				p.Info.Binary.New = &gitdiff.SideInfo{Frames: 2}
			}},
			{"summary line counts", func(p *gitdiff.Prepared) { asSummary(p); p.Info.Counts = &gitdiff.Counts{} }},
			{"summary without sides", func(p *gitdiff.Prepared) { asSummary(p); p.Info.Binary = &gitdiff.BinaryInfo{} }},
			{"modification without an old side", func(p *gitdiff.Prepared) { p.Info.Binary.Old, p.Image.Old = nil, nil }},
			{"modification without a new side", func(p *gitdiff.Prepared) { p.Info.Binary.New, p.Image.New = nil, nil }},
			{"summary without a new side", func(p *gitdiff.Prepared) { asSummary(p); p.Info.Binary.New = nil }},
			{"no present sides", func(p *gitdiff.Prepared) {
				asSummary(p)
				p.Info.OldMode, p.Info.NewMode, p.Info.Binary = "000000", "000000", &gitdiff.BinaryInfo{}
			}},
			{"modification with an absent old side", func(p *gitdiff.Prepared) {
				p.Info.OldMode, p.Info.Binary.Old, p.Image.Old = "000000", nil, nil
			}},
			{"addition status with both sides", func(p *gitdiff.Prepared) { p.Info.Status = "A" }},
			{"deletion status with both sides", func(p *gitdiff.Prepared) { p.Info.Status = "D" }},
			{"type change status", func(p *gitdiff.Prepared) { p.Info.Status = "T" }},
			{"link old mode", func(p *gitdiff.Prepared) { p.Info.OldMode = "120000" }},
			{"submodule new mode", func(p *gitdiff.Prepared) { p.Info.NewMode = "160000" }},
			{"addition with an old side", func(p *gitdiff.Prepared) { p.Info.OldMode = "000000" }},
			{"deletion with a new side", func(p *gitdiff.Prepared) { p.Info.NewMode = "000000" }},
			{"overflowing dimensions", func(p *gitdiff.Prepared) {
				asSummary(p)
				p.Info.Binary.New = &gitdiff.SideInfo{Format: "png", Width: 1 << 32, Height: 1 << 32}
			}},
			{"summary negative size", func(p *gitdiff.Prepared) {
				p.Info.Kind, p.Info.Reason, p.Info.Changes, p.Image = "summary", "x", 0, nil
				p.Info.Binary.New = &gitdiff.SideInfo{Size: &neg}
			}},
		}
		for _, tc := range tests {
			t.Run(tc.name, func(t *testing.T) {
				p := pairFile()
				tc.mutate(&p)
				index, err := Pack(s, func(visit func(gitdiff.Prepared) error) error { return visit(p) },
					func(int, string) error { t.Error("unexpected record"); return nil })
				if index != "" || err == nil {
					t.Fatal("accepted")
				}
			})
		}
	})
}
