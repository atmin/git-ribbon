package gitdiff

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"image/gif"
	"image/jpeg"
	"image/png"
	"slices"
)

// maxImagePixels is the most pixels of one side, inclusive.
const maxImagePixels = 16_000_000

// Reasons that a side is not a safe image.
const (
	ReasonImageFormat = "the file is not a supported image"
	ReasonImageHeader = "the image header is invalid"
	ReasonImageSize   = "the image has more pixels than the limit"
)

// imageInfo is what the headers say. Frames counts the images of a GIF and is
// zero for other formats.
type imageInfo struct {
	Format        string
	Width, Height int
	Frames        int
}

// probeImage identifies PNG, JPEG, GIF and WebP by their bytes, never by a
// name. It reads headers only and leaves the pixels to the browser. The info
// is zero when the headers cannot be trusted.
func probeImage(data []byte) (imageInfo, string) {
	if len(data) > maxSourceBytes {
		return imageInfo{}, ReasonPreviewSize
	}
	var info imageInfo
	ok := true
	switch r := bytes.NewReader(data); {
	case bytes.HasPrefix(data, []byte("\x89PNG\r\n\x1a\n")):
		c, err := png.DecodeConfig(r)
		info, ok = imageInfo{Format: "png", Width: c.Width, Height: c.Height}, err == nil
	case bytes.HasPrefix(data, []byte("\xff\xd8\xff")):
		c, err := jpeg.DecodeConfig(r)
		info, ok = imageInfo{Format: "jpeg", Width: c.Width, Height: c.Height}, err == nil
	case bytes.HasPrefix(data, []byte("GIF87a")), bytes.HasPrefix(data, []byte("GIF89a")):
		info, ok = probeGIF(data)
	case len(data) >= 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP":
		info, ok = probeWebP(data)
	default:
		return imageInfo{}, ReasonImageFormat
	}
	if !ok || info.Width <= 0 || info.Height <= 0 {
		return imageInfo{}, ReasonImageHeader
	}
	if int64(info.Width)*int64(info.Height) > maxImagePixels {
		return info, ReasonImageSize
	}
	return info, ""
}

// Check validates what a report may claim about a side. With data it also
// requires that the bytes are an image that the claim describes exactly.
func (s SideInfo) Check(data []byte) error {
	switch {
	case s.Size != nil && (*s.Size < 0 || *s.Size > maxSafeSize), s.Frames < 0 || s.Frames > maxSafeSize:
		return errors.New("size out of range")
	case s.Format == "":
		if s.Width != 0 || s.Height != 0 || s.Frames != 0 {
			return errors.New("image fields without a format")
		}
	case (s.Format == "gif") != (s.Frames > 0) || !slices.Contains([]string{"png", "jpeg", "gif", "webp"}, s.Format):
		return fmt.Errorf("format %q with %d frames", s.Format, s.Frames)
	case s.Width <= 0 || s.Height <= 0 || s.Width > maxImagePixels/s.Height:
		return fmt.Errorf("%d x %d pixels", s.Width, s.Height)
	}
	if data == nil {
		return nil
	}
	if info, reason := probeImage(data); reason != "" || info != (imageInfo{s.Format, s.Width, s.Height, s.Frames}) ||
		s.Size == nil || *s.Size != int64(len(data)) {
		return errors.New("bytes differ from the description")
	}
	return nil
}

// rank orders failures. An unverified working size outranks any other reason and
// a specific reason outranks an unknown format.
func rank(reason string) int {
	switch reason {
	case "":
		return 0
	case ReasonImageFormat:
		return 1
	case ReasonWorkingSize:
		return 3
	}
	return 2
}

// probeSides checks every present side. If one cannot be previewed, it returns
// the most important reason (see rank) and its side, "old" or "new". It drops
// both bodies and keeps the sizes.
func probeSides(oldSide, newSide *binarySide) (infos [2]imageInfo, side, reason string) {
	for i, s := range []*binarySide{oldSide, newSide} {
		r := s.Reason
		if s.Present && r == "" {
			infos[i], r = probeImage(s.Data)
		}
		if rank(r) > rank(reason) {
			side, reason = []string{"old", "new"}[i], r
		}
	}
	if reason != "" {
		oldSide.Data, newSide.Data = nil, nil
	}
	return infos, side, reason
}

// GIFTable references the global palette at byte 13 and each image block.
// A row holds start, exclusive end, x, y, width, height, descriptor flags,
// delay in centiseconds, disposal, transparent index (-1 for none) and restart.
// At most 4096 rows of 11 integers of at most seven digits fit in 512 KiB.
type GIFTable struct {
	Width   int       `json:"width"`
	Height  int       `json:"height"`
	Palette int       `json:"palette"` // byte count
	Frames  [][11]int `json:"frames"`
}

func probeGIF(data []byte) (imageInfo, bool) {
	info, _, ok := walkGIF(data, false)
	return info, ok
}

func gifFrames(data []byte) *GIFTable {
	if len(data) > maxSourceBytes || !bytes.HasPrefix(data, []byte("GIF")) {
		return nil
	}
	_, table, _ := walkGIF(data, true)
	return table
}

// walkGIF checks the blocks without decoding pixels. Unsupported animation
// instructions disable the optional table but preserve the native preview.
func walkGIF(data []byte, index bool) (imageInfo, *GIFTable, bool) {
	c, err := gif.DecodeConfig(bytes.NewReader(data))
	if err != nil || c.Width == 0 || c.Height == 0 {
		return imageInfo{}, nil, false
	}
	info := imageInfo{Format: "gif", Width: c.Width, Height: c.Height}
	global := gifTable(data[10])
	var table *GIFTable
	if index && c.Width <= 4_000_000/c.Height && (global == 0 || int(data[11]) < global/3) {
		table = &GIFTable{Width: c.Width, Height: c.Height, Palette: global}
	}
	var control []byte
	pos := 13 + global
	for pos < len(data) {
		start := pos
		switch data[pos] {
		case 0x3b:
			if info.Frames < 2 || control != nil {
				table = nil
			}
			return info, table, info.Frames > 0
		case 0x21: // extension: a label and sub-blocks
			if pos+2 > len(data) {
				return imageInfo{}, nil, false
			}
			var ok bool
			if pos, ok = skipSubBlocks(data, pos+2); !ok {
				return imageInfo{}, nil, false
			}
			if table == nil {
				continue
			}
			switch data[start+1] {
			case 0xf9: // graphic control, consumed by the next graphic only
				block := data[start:pos]
				if control != nil || len(block) != 8 || block[2] != 4 || block[3]&0xf2 != 0 {
					// Reserved bits, disposal 4–7 and user input are unsupported.
					table = nil
				} else {
					control = block[3:7]
				}
			case 0xfe, 0xff: // comments and application data do not consume a control
			default: // plain text or unknown instructions
				table = nil
			}
		case 0x2c: // image descriptor, local color table, code size and sub-blocks
			if pos+10 > len(data) {
				return imageInfo{}, nil, false
			}
			d := data[pos+1:]
			x, y := int(binary.LittleEndian.Uint16(d)), int(binary.LittleEndian.Uint16(d[2:]))
			w, h := int(binary.LittleEndian.Uint16(d[4:])), int(binary.LittleEndian.Uint16(d[6:]))
			flags := d[8]
			local := gifTable(flags)
			code := pos + 10 + local
			var ok bool
			if pos, ok = skipSubBlocks(data, code+1); !ok || w == 0 || h == 0 || x+w > info.Width || y+h > info.Height {
				return imageInfo{}, nil, false
			}
			info.Frames++
			if table == nil {
				continue
			}
			delay, disposal, transparent := 0, 0, -1
			if control != nil {
				delay = int(binary.LittleEndian.Uint16(control[1:]))
				disposal = int(control[0] >> 2)
				if control[0]&1 != 0 {
					transparent = int(control[3])
				}
				control = nil
			}
			palette := global
			if local > 0 {
				palette = local
			}
			if info.Frames > 4096 || flags&0x18 != 0 || palette == 0 || transparent >= palette/3 ||
				data[code] < 2 || data[code] > 8 || data[code+1] == 0 {
				table = nil
				continue
			}
			restart := 0
			if transparent < 0 && disposal != 3 && w == info.Width && h == info.Height {
				restart = 1
			}
			table.Frames = append(table.Frames, [11]int{start, pos, x, y, w, h, int(flags), delay, disposal, transparent, restart})
		default:
			return imageInfo{}, nil, false
		}
	}
	return imageInfo{}, nil, false
}

// gifTable is the size of the color table that a packed byte announces.
func gifTable(packed byte) int {
	if packed&0x80 == 0 {
		return 0
	}
	return 3 << (packed&7 + 1)
}

// skipSubBlocks returns the position after the zero-length block that ends the
// run of sub-blocks at pos.
func skipSubBlocks(data []byte, pos int) (int, bool) {
	for pos < len(data) {
		n := int(data[pos])
		pos += 1 + n
		if n == 0 {
			return pos, pos <= len(data)
		}
	}
	return pos, false
}

// probeWebP reads the RIFF container and the size fields of the first image.
// In an animation every frame must fit the canvas and match its own bitstream.
func probeWebP(data []byte) (imageInfo, bool) {
	end := uint64(binary.LittleEndian.Uint32(data[4:])) + 8
	if end < 12 || end > uint64(len(data)) {
		return imageInfo{}, false
	}
	info := imageInfo{Format: "webp"}
	var first, animated, image, seenAnim bool
	frames := 0
	ok := riffChunks(data[12:end], func(id string, p []byte) bool {
		if !first {
			first = true
			switch id {
			case "VP8X":
				if len(p) < 10 {
					return false
				}
				animated = p[0]&2 != 0
				info.Width, info.Height = u24(p[4:])+1, u24(p[7:])+1
				return true
			case "VP8 ", "VP8L":
				var ok bool
				info.Width, info.Height, ok = webpSize(id, p)
				image = true
				return ok
			}
			return false
		}
		switch id {
		case "VP8X":
			return false
		case "ANIM": // one, before the frames, and only in an animation
			ok := animated && !seenAnim && frames == 0 && len(p) == 6
			seenAnim = true
			return ok
		case "ANMF":
			frames++
			return seenAnim && webpFrame(p, info.Width, info.Height)
		case "VP8 ", "VP8L":
			if animated || image { // the frames hold the bitstreams of an animation
				return false
			}
			image = true
			w, h, ok := webpSize(id, p)
			return ok && w == info.Width && h == info.Height
		}
		return true
	})
	return info, ok && (image || frames > 0)
}

// webpFrame checks one ANMF chunk: its rectangle against the canvas and its
// bitstream against its rectangle.
func webpFrame(p []byte, canvasW, canvasH int) bool {
	if len(p) < 16 {
		return false
	}
	x, y, w, h := 2*u24(p), 2*u24(p[3:]), u24(p[6:])+1, u24(p[9:])+1
	if x+w > canvasW || y+h > canvasH {
		return false
	}
	found := false
	ok := riffChunks(p[16:], func(id string, q []byte) bool {
		if id != "VP8 " && id != "VP8L" {
			return true
		}
		fw, fh, ok := webpSize(id, q)
		valid := !found && ok && fw == w && fh == h
		found = true
		return valid
	})
	return ok && found
}

// webpSize reads the size from a VP8 key frame or a VP8L header.
func webpSize(id string, p []byte) (w, h int, ok bool) {
	switch {
	case id == "VP8 " && len(p) >= 10 && p[0]&1 == 0 && p[3] == 0x9d && p[4] == 0x01 && p[5] == 0x2a:
		return int(binary.LittleEndian.Uint16(p[6:]) & 0x3fff), int(binary.LittleEndian.Uint16(p[8:]) & 0x3fff), true
	case id == "VP8L" && len(p) >= 5 && p[0] == 0x2f && p[4]>>5 == 0:
		bits := binary.LittleEndian.Uint32(p[1:])
		return int(bits&0x3fff) + 1, int(bits>>14&0x3fff) + 1, true
	}
	return 0, 0, false
}

func u24(b []byte) int { return int(b[0]) | int(b[1])<<8 | int(b[2])<<16 }

// riffChunks calls fn for each chunk of b, which must hold whole chunks with
// their padding. It reports false when a chunk does not fit or fn does.
func riffChunks(b []byte, fn func(id string, payload []byte) bool) bool {
	for len(b) > 0 {
		if len(b) < 8 {
			return false
		}
		n := uint64(binary.LittleEndian.Uint32(b[4:]))
		if n+n&1 > uint64(len(b)-8) || n&1 == 1 && b[8+n] != 0 || !fn(string(b[:4]), b[8:8+n]) {
			return false
		}
		b = b[8+n+n&1:]
	}
	return true
}
