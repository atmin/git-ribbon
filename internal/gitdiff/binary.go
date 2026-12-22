package gitdiff

import (
	"bytes"
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"strconv"
	"strings"
	"syscall"
)

// maxSourceBytes is the most bytes of one side that a preview may carry.
const maxSourceBytes = 5 << 20

// maxSafeSize keeps every size exact in a JavaScript number.
const maxSafeSize = 1<<53 - 1

// Reasons that a side has no bytes.
const (
	ReasonPreviewMode = "the file mode cannot be previewed"
	ReasonPreviewSize = "the file is larger than the preview limit"
	ReasonWorkingSize = "the working file is larger than the preview limit"
	ReasonUnverified  = "the working file does not match Git's content"
	ReasonUnavailable = "the file could not be read safely"
)

// binarySide is one version of a file. A present side that has no Data has a
// Reason. Size is -1 when it is unknown. With ReasonWorkingSize it is the
// unverified size of the working file; otherwise it is exact.
type binarySide struct {
	Present bool
	Size    int64
	Data    []byte
	Reason  string
}

// errUnsafe marks a working file that is not safe to read. errTooLarge marks
// one over the limit, found before any byte was read.
var (
	errUnsafe   = errors.New("unsafe working file")
	errTooLarge = errors.New("working file over the limit")
)

// binarySources reads both sides of f, each at most limit bytes. Sides that
// cannot be read are described by a Reason. Only cancellation and failures to
// start Git are errors. It never writes to the repository.
func binarySources(ctx context.Context, s Scope, f *File, limit int64) (oldSide, newSide binarySide, err error) {
	if oldSide, err = readSide(ctx, s, f.OldMode, f.OldID, "", f.OldPath, limit); err != nil {
		return binarySide{}, binarySide{}, err
	}
	workingID := ""
	if s.Form == Working {
		workingID = f.rightID
	}
	if newSide, err = readSide(ctx, s, f.NewMode, f.NewID, workingID, f.NewPath, limit); err != nil {
		return binarySide{}, binarySide{}, err
	}
	return oldSide, newSide, nil
}

// PrepareBinary turns a binary summary into an image preview when every present
// side is a safe image. Any other binary summary gains the sides' sizes and
// formats. Its reason names the failed side, except for an unknown format,
// which keeps ReasonBinary. All other files pass unchanged.
func PrepareBinary(ctx context.Context, s Scope, f *File, p Prepared) (Prepared, error) {
	if p.Info.Kind != "summary" || p.Info.Reason != ReasonBinary {
		return p, nil
	}
	oldSide, newSide, err := binarySources(ctx, s, f, maxSourceBytes)
	if err != nil {
		return Prepared{}, err
	}
	infos, side, reason := probeSides(&oldSide, &newSide)
	info := p.Info
	info.Counts = nil // Classify may have counted lines before it found binary content
	info.Binary = &BinaryInfo{Old: sideInfo(oldSide, infos[0]), New: sideInfo(newSide, infos[1])}
	switch reason {
	case "":
		info.Kind, info.Reason, info.Changes = "image", "", 1
		return Prepared{Info: info, Image: &ImageRecord{
			Ordinal: f.Ordinal, OldName: info.OldName, NewName: info.NewName, Old: oldSide.Data, New: newSide.Data,
		}}, nil
	case ReasonImageFormat:
	default:
		info.Reason = side + " side: " + reason
	}
	return Prepared{Info: info}, nil
}

// sideInfo describes a present side. Image fields stay only if they are valid,
// so a side over the pixel limit keeps just its size.
func sideInfo(b binarySide, img imageInfo) *SideInfo {
	if !b.Present {
		return nil
	}
	si := SideInfo{Format: img.Format, Width: img.Width, Height: img.Height, Frames: img.Frames}
	if b.Size >= 0 {
		size := b.Size // not &b.Size, which would keep the bytes of b alive
		si.Size = &size
	}
	if si.Check(nil) != nil {
		si = SideInfo{Size: si.Size}
	}
	return &si
}

func unreadable(reason string) (binarySide, error) {
	return binarySide{Present: true, Size: -1, Reason: reason}, nil
}

// failed keeps a failed auxiliary call local to its side. Only a context that
// has ended is an error.
func failed(ctx context.Context) (binarySide, error) {
	if err := ctx.Err(); err != nil {
		return binarySide{}, err
	}
	return unreadable(ReasonUnavailable)
}

func isZeroID(id string) bool { return id != "" && strings.Trim(id, "0") == "" }

// validID reports whether id is a full, nonzero object ID.
func validID(id string) bool {
	return (len(id) == 40 || len(id) == 64) && strings.Trim(id, "0123456789abcdef") == "" && !isZeroID(id)
}

// readSide reads one side. A raw ID of zero means the working file, which is
// trusted only when workingID, the hash that the patch gave it, matches.
func readSide(ctx context.Context, s Scope, mode, rawID, workingID string, path []byte, limit int64) (binarySide, error) {
	if err := ctx.Err(); err != nil {
		return binarySide{}, err
	}
	switch mode {
	case "000000":
		return binarySide{Size: -1}, nil
	case "100644", "100755":
	default:
		return unreadable(ReasonPreviewMode)
	}
	// A shorter ID can be an abbreviation that Git resolves.
	full := func(id string) bool { return validID(id) && len(id) == s.objectIDLength }
	if !isZeroID(rawID) {
		if !full(rawID) {
			return unreadable(ReasonUnavailable)
		}
		return readBlob(ctx, s.Runner, rawID, limit)
	}
	if !full(workingID) {
		return unreadable(ReasonUnavailable)
	}
	return readWorking(ctx, s, path, workingID, limit)
}

// readBlob asks for the size first and reads at most that many bytes.
func readBlob(ctx context.Context, r Runner, id string, limit int64) (binarySide, error) {
	out, err := r.Output(ctx, nil, "cat-file", "-s", id)
	if err != nil {
		return failed(ctx)
	}
	text := strings.TrimSuffix(string(out), "\n")
	size, err := strconv.ParseInt(text, 10, 64)
	if err != nil || size < 0 || size > maxSafeSize || strconv.FormatInt(size, 10) != text {
		return unreadable(ReasonUnavailable)
	}
	if size > limit {
		return binarySide{Present: true, Size: size, Reason: ReasonPreviewSize}, nil
	}
	child, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := r.Command(child, "cat-file", "blob", id)
	pipe, err := cmd.StdoutPipe()
	if err == nil {
		err = cmd.Start()
	}
	if err != nil {
		return failed(ctx)
	}
	data, rerr := io.ReadAll(io.LimitReader(pipe, size+1))
	if rerr != nil || int64(len(data)) > size {
		cancel()
	}
	if werr := cmd.Wait(); rerr != nil || werr != nil || int64(len(data)) != size {
		return failed(ctx)
	}
	return binarySide{Present: true, Size: size, Data: data}, nil
}

// readWorking reads a working file and keeps it only if it hashes to id.
func readWorking(ctx context.Context, s Scope, path []byte, id string, limit int64) (binarySide, error) {
	data, size, err := readRegular(s.Root, string(path), limit)
	switch {
	case errors.Is(err, errTooLarge):
		return binarySide{Present: true, Size: size, Reason: ReasonWorkingSize}, nil
	case err != nil:
		return unreadable(ReasonUnavailable)
	}
	out, err := s.Runner.Output(ctx, bytes.NewReader(data), "hash-object", "--stdin", "--no-filters")
	if err != nil {
		return failed(ctx)
	}
	if strings.TrimSpace(string(out)) != id {
		return unreadable(ReasonUnverified)
	}
	return binarySide{Present: true, Size: size, Data: data}, nil
}

// readRegular reads the regular file at the relative path under dir. Each
// component must be a real directory, or a regular file at the end. The opened
// file and the whole chain must be the same before and after the read.
func readRegular(dir, rel string, limit int64) ([]byte, int64, error) {
	parts := strings.Split(rel, "/")
	for _, p := range parts {
		if p == "" || p == "." || p == ".." {
			return nil, 0, errUnsafe
		}
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, 0, err
	}
	defer root.Close()
	chain, err := lstatChain(root, parts)
	if err != nil {
		return nil, 0, err
	}
	f, err := root.OpenFile(rel, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, 0, err
	}
	defer f.Close()
	before, err := f.Stat()
	if err != nil {
		return nil, 0, err
	}
	if !before.Mode().IsRegular() || !os.SameFile(before, chain[len(chain)-1]) {
		return nil, 0, errUnsafe
	}
	size := before.Size()
	if size < 0 || size > maxSafeSize {
		return nil, 0, errUnsafe
	}
	if size > limit {
		if err := stable(root, parts, chain, f, before); err != nil {
			return nil, 0, err
		}
		return nil, size, errTooLarge
	}
	data, err := io.ReadAll(io.LimitReader(f, size+1))
	if err != nil {
		return nil, 0, err
	}
	if err := stable(root, parts, chain, f, before); err != nil || int64(len(data)) != size {
		return nil, 0, errUnsafe
	}
	return data, size, nil
}

// stable checks that the open file still has the identity, mode, size and time
// it had before, and that every path component is the one that was checked.
func stable(root *os.Root, parts []string, chain []fs.FileInfo, f *os.File, before fs.FileInfo) error {
	after, err := f.Stat()
	if err != nil {
		return err
	}
	if !os.SameFile(before, after) || after.Mode() != before.Mode() ||
		after.Size() != before.Size() || !after.ModTime().Equal(before.ModTime()) {
		return errUnsafe
	}
	again, err := lstatChain(root, parts)
	if err != nil {
		return err
	}
	for i := range chain {
		if !os.SameFile(chain[i], again[i]) {
			return errUnsafe
		}
	}
	return nil
}

// lstatChain returns Lstat for each prefix of parts. Links and other types are
// refused, so a path inside the root cannot be redirected within it either.
func lstatChain(root *os.Root, parts []string) ([]fs.FileInfo, error) {
	infos := make([]fs.FileInfo, len(parts))
	for i := range parts {
		fi, err := root.Lstat(strings.Join(parts[:i+1], "/"))
		if err != nil {
			return nil, err
		}
		if last := i == len(parts)-1; last && !fi.Mode().IsRegular() || !last && !fi.IsDir() {
			return nil, errUnsafe
		}
		infos[i] = fi
	}
	return infos, nil
}
