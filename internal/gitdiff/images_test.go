package gitdiff

import (
	"bytes"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func cat(parts ...[]byte) []byte { return bytes.Join(parts, nil) }
func le16(n int) []byte          { return binary.LittleEndian.AppendUint16(nil, uint16(n)) }
func le24(n int) []byte          { return []byte{byte(n), byte(n >> 8), byte(n >> 16)} }
func le32(n int) []byte          { return binary.LittleEndian.AppendUint32(nil, uint32(n)) }
func be32(n int) []byte          { return binary.BigEndian.AppendUint32(nil, uint32(n)) }

// pngHeader is a signature and an IHDR that declares the size. Nothing follows.
func pngHeader(w, h int) []byte {
	ihdr := cat(be32(w), be32(h), []byte{8, 2, 0, 0, 0})
	crc := crc32.ChecksumIEEE(cat([]byte("IHDR"), ihdr))
	return cat([]byte("\x89PNG\r\n\x1a\n"), be32(13), []byte("IHDR"), ihdr, be32(int(crc)))
}

// RIFF chunks are padded to an even length, which the size field leaves out.
func chunk(id string, payload []byte) []byte {
	b := cat([]byte(id), le32(len(payload)), payload)
	if len(payload)%2 == 1 {
		b = append(b, 0)
	}
	return b
}

func riff(chunks ...[]byte) []byte {
	body := cat(append([][]byte{[]byte("WEBP")}, chunks...)...)
	return cat([]byte("RIFF"), le32(len(body)), body)
}

// vp8 is a key frame tag, the start code and the 14-bit sizes.
func vp8(w, h int) []byte {
	return chunk("VP8 ", cat([]byte{0x10, 0, 0, 0x9d, 0x01, 0x2a}, le16(w), le16(h)))
}

// vp8l is the signature byte and 14 bits for each size minus one.
func vp8l(w, h int) []byte {
	return chunk("VP8L", cat([]byte{0x2f}, le32((w-1)|(h-1)<<14)))
}

func vp8x(flags byte, w, h int) []byte {
	return chunk("VP8X", cat([]byte{flags, 0, 0, 0}, le24(w-1), le24(h-1)))
}

func anmf(x, y, w, h int, sub ...[]byte) []byte {
	return chunk("ANMF", cat(le24(x/2), le24(y/2), le24(w-1), le24(h-1), le24(100), []byte{0}, cat(sub...)))
}

// dirty sets the last byte, the padding of an odd chunk, to a nonzero value.
func dirty(b []byte) []byte {
	b = bytes.Clone(b)
	b[len(b)-1] = 1
	return b
}

var anim = chunk("ANIM", make([]byte, 6))

type rect struct{ x, y, w, h int }

// gifBytes is a GIF89a with a two-color table and one tiny image block per
// rectangle, each after a graphic control extension.
func gifBytes(w, h int, frames ...rect) []byte {
	b := cat([]byte("GIF89a"), le16(w), le16(h), []byte{0x80, 0, 0}, make([]byte, 6))
	for _, f := range frames {
		b = cat(b, []byte{0x21, 0xf9, 4, 0, 10, 0, 0, 0}, []byte{0x2c}, le16(f.x), le16(f.y), le16(f.w), le16(f.h), []byte{0}, []byte{2, 1, 0x44, 0})
	}
	return append(b, 0x3b)
}

func encoded(t *testing.T, enc func(*bytes.Buffer) error) []byte {
	t.Helper()
	var b bytes.Buffer
	if err := enc(&b); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func TestGIFFrames(t *testing.T) {
	// Each image has a 10-byte descriptor, a code size and one sub-block.
	full := gifBytes(3, 2, rect{0, 0, 3, 2})
	head, first, end := full[:19], full[27:41], []byte{0x3b}
	patch := gifBytes(3, 2, rect{1, 0, 1, 2})[27:41]
	control := func(flags, delay, transparent byte) []byte {
		return []byte{0x21, 0xf9, 4, flags, delay, 0, transparent, 0}
	}
	comment := []byte{0x21, 0xfe, 2, 0x2c, 0x3b, 0}
	local := cat(patch[:9], []byte{0xc0, 255, 0, 0, 0, 0, 255}, patch[10:])
	data := cat(head, control(4, 5, 0), first, control(9, 5, 1), comment, local, patch, control(12, 12, 0), first, end)
	want := &GIFTable{Width: 3, Height: 2, Palette: 6, Frames: [][11]int{
		{27, 41, 0, 0, 3, 2, 0, 5, 1, -1, 1},
		{55, 75, 1, 0, 1, 2, 0xc0, 5, 2, 1, 0},
		{75, 89, 1, 0, 1, 2, 0, 0, 0, -1, 0},
		{97, 111, 0, 0, 3, 2, 0, 12, 3, -1, 0},
	}}
	if got := gifFrames(data); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v, want %+v", got, want)
	}
	for i, block := range [][]byte{first, local, patch, first} {
		f := want.Frames[i]
		if !bytes.Equal(data[f[0]:f[1]], block) {
			t.Errorf("frame %d: unexpected bytes", i)
		}
	}
	for i := range len(data) {
		if gifFrames(data[:i]) != nil {
			t.Fatalf("accepted truncation at byte %d", i)
		}
	}
	noGlobal := cat(head[:10], []byte{0, 0, 0})
	if got := gifFrames(cat(noGlobal, local, local, end)); got == nil || got.Palette != 0 {
		t.Fatal("local palettes without a global palette")
	}
	opaque := cat(head, first, control(8, 2, 0), first, control(1, 5, 0), first, end)
	if got := gifFrames(opaque); got == nil || got.Frames[0][10] != 1 || got.Frames[1][10] != 1 || got.Frames[2][10] != 0 {
		t.Fatal("restart requires an opaque replacement with disposal 0, 1 or 2")
	}
	for name, data := range map[string][]byte{
		"still":                 full,
		"missing palette":       cat(noGlobal, first, first, end),
		"bad transparent index": cat(head, first, control(1, 5, 2), patch, end),
		"reserved disposal":     cat(head, first, control(16, 5, 0), patch, end),
		"requires input":        cat(head, first, control(2, 5, 0), patch, end),
		"duplicate control":     cat(head, first, control(0, 1, 0), control(0, 2, 0), patch, end),
		"short control":         cat(head, first, []byte{0x21, 0xf9, 1, 3, 0}, patch, end),
		"orphan control":        cat(head, first, patch, control(0, 2, 0), end),
		"plain text":            cat(head, first, control(0, 5, 0), []byte{0x21, 1, 12}, make([]byte, 13), patch, end),
		"bad code size":         cat(head, first, patch[:10], []byte{9}, patch[11:], end),
		"too many pixels":       cat(gifBytes(2001, 2000)[:19], first, patch, end),
		"too many frames":       cat(head, bytes.Repeat(first, 4097), end),
	} {
		t.Run(name, func(t *testing.T) {
			if _, reason := probeImage(data); reason != "" || gifFrames(data) != nil {
				t.Fatalf("expected native playback only, reason %q", reason)
			}
		})
	}
	if got := gifFrames(cat(gifBytes(2000, 2000)[:19], bytes.Repeat(first, 4096), end)); got == nil || len(got.Frames) != 4096 {
		t.Fatal("the pixel and frame limits are inclusive")
	}
	for _, name := range []string{"review.gif", "comments.gif"} {
		data, err := os.ReadFile(filepath.Join("..", "..", "docs", name))
		if err != nil {
			t.Fatal(err)
		}
		got := gifFrames(data)
		if got == nil || len(got.Frames) < 2 {
			t.Fatalf("missing frames in %s", name)
		}
		for i, f := range got.Frames {
			if data[f[0]] != 0x2c || data[f[1]-1] != 0 || f[7] != 5 {
				t.Errorf("%s frame %d: %v", name, i, f)
			}
		}
	}
}

func TestImageProbe(t *testing.T) {
	pal := color.Palette{color.Black, color.White}
	frame := func() *image.Paletted { return image.NewPaletted(image.Rect(0, 0, 4, 3), pal) }
	animated := &gif.GIF{Image: []*image.Paletted{frame(), frame(), frame()}, Delay: []int{5, 5, 5}}
	still := func(f string, w, h int) imageInfo { return imageInfo{Format: f, Width: w, Height: h} }
	pad := func(b []byte, n int) []byte { return append(b, make([]byte, n-len(b))...) }
	huge := still("webp", 1<<24, 1<<24)

	tests := []struct {
		name   string
		data   []byte
		want   imageInfo
		reason string
	}{
		{"png", encoded(t, func(b *bytes.Buffer) error { return png.Encode(b, image.NewRGBA(image.Rect(0, 0, 3, 2))) }), still("png", 3, 2), ""},
		{"jpeg named .png", encoded(t, func(b *bytes.Buffer) error { return jpeg.Encode(b, image.NewRGBA(image.Rect(0, 0, 5, 4)), nil) }), still("jpeg", 5, 4), ""},
		{"gif named .txt", encoded(t, func(b *bytes.Buffer) error { return gif.Encode(b, frame(), nil) }), imageInfo{"gif", 4, 3, 1}, ""},
		{"animated gif", encoded(t, func(b *bytes.Buffer) error { return gif.EncodeAll(b, animated) }), imageInfo{"gif", 4, 3, 3}, ""},
		{"webp lossy", riff(vp8(7, 5)), still("webp", 7, 5), ""},
		{"webp lossless with padding", riff(vp8l(9, 6)), still("webp", 9, 6), ""},
		{"webp extended still", riff(vp8x(0x10, 9, 6), chunk("EXIF", []byte("abc")), vp8l(9, 6)), still("webp", 9, 6), ""},
		{"webp animated", riff(vp8x(0x02, 8, 6), anim, anmf(0, 0, 8, 6, vp8l(8, 6)), anmf(2, 2, 4, 2, chunk("ALPH", []byte{0, 0}), vp8(4, 2))), still("webp", 8, 6), ""},

		{"svg", []byte(`<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>`), imageInfo{}, ReasonImageFormat},
		{"plain binary", []byte("\x00\x01\x02binary"), imageInfo{}, ReasonImageFormat},
		{"empty", nil, imageInfo{}, ReasonImageFormat},
		{"png cut inside the header", pngHeader(3, 2)[:20], imageInfo{}, ReasonImageHeader},
		{"jpeg without a frame header", []byte("\xff\xd8\xff\xe0\x00\x02"), imageInfo{}, ReasonImageHeader},
		{"riff longer than the data", riff(vp8(7, 5))[:25], imageInfo{}, ReasonImageHeader},
		{"chunk longer than the riff", cat([]byte("RIFF"), le32(14), []byte("WEBP"), []byte("VP8 "), le32(99), []byte{0, 0}), imageInfo{}, ReasonImageHeader},
		{"missing last padding byte", func() []byte { b := riff(vp8l(9, 6)); b = b[:len(b)-1]; copy(b[4:], le32(len(b)-8)); return b }(), imageInfo{}, ReasonImageHeader},
		{"riff without an image", riff(chunk("EXIF", []byte("ab"))), imageInfo{}, ReasonImageHeader},
		{"lossy start code", riff(chunk("VP8 ", cat([]byte{0x10, 0, 0, 1, 2, 3}, le16(7), le16(5)))), imageInfo{}, ReasonImageHeader},
		{"lossy inter frame", riff(chunk("VP8 ", cat([]byte{0x11, 0, 0, 0x9d, 0x01, 0x2a}, le16(7), le16(5)))), imageInfo{}, ReasonImageHeader},
		{"lossless signature", riff(chunk("VP8L", cat([]byte{0x2e}, le32(0)))), imageInfo{}, ReasonImageHeader},
		{"canvas differs from the image", riff(vp8x(0, 9, 7), vp8l(9, 6)), imageInfo{}, ReasonImageHeader},
		{"animated truncated in a frame", riff(vp8x(0x02, 8, 6), anim, anmf(0, 0, 8, 6, vp8l(8, 6)))[:60], imageInfo{}, ReasonImageHeader},
		{"animated chunk cut with a fixed length", func() []byte {
			b := riff(vp8x(0x02, 8, 6), anim, anmf(0, 0, 8, 6, vp8l(8, 6)))[:60]
			copy(b[4:], le32(len(b)-8))
			return b
		}(), imageInfo{}, ReasonImageHeader},
		{"animated without frames", riff(vp8x(0x02, 8, 6), anim), imageInfo{}, ReasonImageHeader},
		{"frame outside the canvas", riff(vp8x(0x02, 8, 6), anim, anmf(2, 0, 8, 6, vp8l(8, 6))), imageInfo{}, ReasonImageHeader},
		{"frame odd offset overflows", riff(vp8x(0x02, 8, 6), anim, anmf(0, 2, 8, 6, vp8l(8, 6))), imageInfo{}, ReasonImageHeader},
		{"frame bitstream differs", riff(vp8x(0x02, 8, 6), anim, anmf(0, 0, 8, 6, vp8l(8, 5))), imageInfo{}, ReasonImageHeader},
		{"frame without a bitstream", riff(vp8x(0x02, 8, 6), anim, anmf(0, 0, 8, 6, chunk("ALPH", []byte{0, 0}))), imageInfo{}, ReasonImageHeader},
		{"frame in a still file", riff(vp8x(0, 8, 6), anmf(0, 0, 8, 6, vp8l(8, 6))), imageInfo{}, ReasonImageHeader},
		{"animated without ANIM", riff(vp8x(0x02, 8, 6), anmf(0, 0, 8, 6, vp8l(8, 6))), imageInfo{}, ReasonImageHeader},
		{"short ANIM", riff(vp8x(0x02, 8, 6), chunk("ANIM", make([]byte, 4)), anmf(0, 0, 8, 6, vp8l(8, 6))), imageInfo{}, ReasonImageHeader},
		{"long ANIM", riff(vp8x(0x02, 8, 6), chunk("ANIM", make([]byte, 8)), anmf(0, 0, 8, 6, vp8l(8, 6))), imageInfo{}, ReasonImageHeader},
		{"ANIM after a frame", riff(vp8x(0x02, 8, 6), anmf(0, 0, 8, 6, vp8l(8, 6)), anim), imageInfo{}, ReasonImageHeader},
		{"second ANIM", riff(vp8x(0x02, 8, 6), anim, anim, anmf(0, 0, 8, 6, vp8l(8, 6))), imageInfo{}, ReasonImageHeader},
		{"ANIM in a still file", riff(vp8x(0, 8, 6), anim, vp8l(8, 6)), imageInfo{}, ReasonImageHeader},
		{"second VP8X", riff(vp8x(0, 9, 6), vp8x(0, 9, 6), vp8l(9, 6)), imageInfo{}, ReasonImageHeader},
		{"two simple bitstreams", riff(vp8l(9, 6), vp8l(9, 6)), imageInfo{}, ReasonImageHeader},
		{"two extended bitstreams", riff(vp8x(0, 9, 6), vp8l(9, 6), vp8(9, 6)), imageInfo{}, ReasonImageHeader},
		{"two frame bitstreams", riff(vp8x(0x02, 8, 6), anim, anmf(0, 0, 8, 6, vp8l(8, 6), vp8l(8, 6))), imageInfo{}, ReasonImageHeader},
		{"padding byte set", dirty(riff(vp8l(9, 6))), imageInfo{}, ReasonImageHeader},
		{"frame padding byte set", riff(vp8x(0x02, 8, 6), anim, anmf(0, 0, 8, 6, dirty(vp8l(8, 6)))), imageInfo{}, ReasonImageHeader},
		{"gif cut inside the header", gifBytes(4, 3, rect{0, 0, 4, 3})[:9], imageInfo{}, ReasonImageHeader},
		{"gif without a trailer", gifBytes(4, 3, rect{0, 0, 4, 3})[:len(gifBytes(4, 3, rect{0, 0, 4, 3}))-1], imageInfo{}, ReasonImageHeader},
		{"gif truncated animation", gifBytes(4, 3, rect{0, 0, 4, 3}, rect{0, 0, 4, 3})[:50], imageInfo{}, ReasonImageHeader},
		{"gif without images", gifBytes(4, 3), imageInfo{}, ReasonImageHeader},
		{"gif frame outside the canvas", gifBytes(4, 3, rect{1, 0, 4, 3}), imageInfo{}, ReasonImageHeader},
		{"gif empty frame", gifBytes(4, 3, rect{0, 0, 0, 3}), imageInfo{}, ReasonImageHeader},
		{"gif unknown block", append(gifBytes(4, 3, rect{0, 0, 4, 3})[:19], 0x99), imageInfo{}, ReasonImageHeader},
		{"gif empty canvas", gifBytes(0, 3, rect{0, 0, 0, 3}), imageInfo{}, ReasonImageHeader},

		{"png 4000 x 4000", pngHeader(4000, 4000), still("png", 4000, 4000), ""},
		{"png 4000 x 4001", pngHeader(4000, 4001), still("png", 4000, 4001), ReasonImageSize},
		{"png 16000000 x 1", pngHeader(16_000_000, 1), still("png", 16_000_000, 1), ""},
		{"png 1 x 16000001", pngHeader(1, 16_000_001), still("png", 1, 16_000_001), ReasonImageSize},
		{"png huge declared size", pngHeader(100_000, 100_000), still("png", 100_000, 100_000), ReasonImageSize},
		{"gif 4000 x 4000", gifBytes(4000, 4000, rect{0, 0, 1, 1}), imageInfo{"gif", 4000, 4000, 1}, ""},
		{"gif 65535 x 65535", gifBytes(65535, 65535, rect{0, 0, 1, 1}), imageInfo{"gif", 65535, 65535, 1}, ReasonImageSize},
		{"webp 4000 x 4000", riff(vp8x(0, 4000, 4000), vp8l(4000, 4000)), still("webp", 4000, 4000), ""},
		{"webp 4000 x 4001", riff(vp8x(0, 4000, 4001), vp8l(4000, 4001)), still("webp", 4000, 4001), ReasonImageSize},
		{"webp huge canvas", riff(vp8x(0x02, 1<<24, 1<<24), anim, anmf(0, 0, 8, 6, vp8l(8, 6))), huge, ReasonImageSize},
		{"webp frame passes a small canvas", riff(vp8x(0x02, 8, 6), anim, anmf(0, 0, 1<<24, 1<<24, vp8l(8, 6))), imageInfo{}, ReasonImageHeader},
		{"file of 5 MiB", pad(pngHeader(3, 2), 5<<20), still("png", 3, 2), ""},
		{"file of 5 MiB and a byte", pad(pngHeader(3, 2), 5<<20+1), imageInfo{}, ReasonPreviewSize},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, reason := probeImage(tc.data)
			if reason != tc.reason || !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("got %+v, %q\nwant %+v, %q", got, reason, tc.want, tc.reason)
			}
		})
	}

	t.Run("README recordings", func(t *testing.T) {
		for _, name := range []string{"review.gif", "comments.gif"} {
			data, err := os.ReadFile(filepath.Join("..", "..", "docs", name))
			if err != nil {
				t.Fatal(err)
			}
			if info, ok := probeGIF(data); !ok || info.Frames < 2 {
				t.Errorf("%s: got %+v, %v", name, info, ok)
			}
		}
	})

	t.Run("pairs", func(t *testing.T) {
		good := func(data []byte) binarySide { return binarySide{Present: true, Size: int64(len(data)), Data: data} }
		pngData, webpData := pngHeader(3, 2), riff(vp8(7, 5))
		bad := []byte("plain")
		tests := []struct {
			name       string
			old, new   binarySide
			infos      [2]imageInfo
			side       string
			reason     string
			keepBodies bool
		}{
			{"mixed formats", good(pngData), good(webpData), [2]imageInfo{still("png", 3, 2), still("webp", 7, 5)}, "", "", true},
			{"addition", absentSide, good(pngData), [2]imageInfo{{}, still("png", 3, 2)}, "", "", true},
			{"deletion", good(pngData), absentSide, [2]imageInfo{still("png", 3, 2), {}}, "", "", true},
			{"one side fails", good(pngData), good(bad), [2]imageInfo{still("png", 3, 2), {}}, "new", ReasonImageFormat, false},
			{"specific failure beats an unknown format", good(bad), good(pngHeader(4001, 4000)), [2]imageInfo{{}, still("png", 4001, 4000)}, "new", ReasonImageSize, false},
			{"working size beats an unknown format", good(bad), binarySide{Present: true, Size: 9 << 20, Reason: ReasonWorkingSize}, [2]imageInfo{}, "new", ReasonWorkingSize, false},
			{"working size beats other failures", binarySide{Present: true, Size: -1, Reason: ReasonUnavailable}, binarySide{Present: true, Size: 9 << 20, Reason: ReasonWorkingSize}, [2]imageInfo{}, "new", ReasonWorkingSize, false},
			{"one side unread", binarySide{Present: true, Size: 9 << 20, Reason: ReasonPreviewSize}, good(pngData), [2]imageInfo{{}, still("png", 3, 2)}, "old", ReasonPreviewSize, false},
		}
		for _, tc := range tests {
			t.Run(tc.name, func(t *testing.T) {
				o, n := tc.old, tc.new
				infos, side, reason := probeSides(&o, &n)
				if reason != tc.reason || infos != tc.infos || side != tc.side {
					t.Fatalf("got %+v, %q, %q", infos, side, reason)
				}
				if kept := o.Data != nil || n.Data != nil; kept != tc.keepBodies {
					t.Fatalf("bodies kept: %v", kept)
				}
				if o.Size != tc.old.Size || n.Size != tc.new.Size {
					t.Fatalf("sizes %d and %d", o.Size, n.Size)
				}
			})
		}
	})
}
