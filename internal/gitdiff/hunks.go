package gitdiff

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
)

const noNewlineMarker = `\ No newline at end of file`

// Row is one line of a hunk. Text has no line end, and keeps a CR.
type Row struct {
	// Kind is ' ' for context, '-' for a removal and '+' for an insertion.
	Kind byte
	Text []byte
	// NoEOL marks a line that Git reported without its final newline. It is
	// set on every side the row belongs to: both for context.
	NoEOL bool
}

// Run is one uninterrupted stretch of changed rows. Removals and insertions
// that touch are one run, whatever their order.
type Run struct {
	Row               int // index in Hunk.Rows of the first changed row
	Removed, Inserted int
}

// Hunk is one "@@" section. The ranges are exactly as Git declared them. An
// omitted length is 1. With a count of 0 the start is the line before the
// empty range, so it can be 0.
type Hunk struct {
	OldStart, OldCount int
	NewStart, NewCount int
	Rows               []Row
	Runs               []Run
}

// OldFirst is the number of the first old line the hunk covers, or of the line
// after the empty range when OldCount is 0.
func (h Hunk) OldFirst() int { return first(h.OldStart, h.OldCount) }

// NewFirst is OldFirst for the new side.
func (h Hunk) NewFirst() int { return first(h.NewStart, h.NewCount) }

func first(start, count int) int {
	if count == 0 {
		return start + 1
	}
	return start
}

// Hunks is the result of ParseHunks. When Unsupported is not empty the patch
// exceeded a limit, nothing was kept and List is empty. The rest of such a patch
// was drained, not validated, so it may be malformed. Callers must present only
// a summary then, with no source text and no line locations.
type Hunks struct {
	List        []Hunk
	Unsupported string
}

type unsupported string

func (u unsupported) Error() string { return string(u) }

// ParseHunks reads the lines after a patch header, as in Section.Body. It
// checks the declared counts, that the hunks keep their order and agree on the
// unchanged lines between them, and that every newline marker follows the last
// row of a side. It retains at most MaxSideBytes and MaxSideLines per side and
// reads a line at most MaxLineBytes long. Past a limit it drains the rest
// without keeping it and returns an Unsupported result and no error, so the
// caller can fall back to a summary. The drained rest is not validated. A side
// that a newline marker ended stays ended in every later hunk.
// Malformed or truncated input is an error wrapping ErrMismatch or ErrTruncated.
func ParseHunks(r io.Reader) (*Hunks, error) {
	br := bufio.NewReaderSize(r, hunkReadBufferBytes)
	p := &hunkParser{br: br}
	err := p.run()
	var u unsupported
	if errors.As(err, &u) {
		if _, err := io.Copy(io.Discard, br); err != nil {
			return nil, err
		}
		return &Hunks{Unsupported: string(u)}, nil
	}
	if err != nil {
		return nil, err
	}
	return &Hunks{List: p.list}, nil
}

type side struct {
	rows, text, noEOL int
	ended             bool
}

func (s *side) add(n int) { s.rows++; s.text += n }
func (s *side) over(name string) error {
	switch {
	case s.rows+1-s.noEOL > MaxSideLines: // one line plus each LF, as sideLines counts
		return unsupported("the " + name + " side of the patch exceeds 10,000 lines")
	case s.text+s.rows-s.noEOL > MaxSideBytes:
		return unsupported("the " + name + " side of the patch exceeds 1 MiB")
	}
	return nil
}

type hunkParser struct {
	br   *bufio.Reader
	buf  []byte
	list []Hunk
	cur  *Hunk

	oldLeft, newLeft int
	oldEnd, newEnd   int // first line after the previous hunk
	oldSide, newSide side
}

func (p *hunkParser) run() error {
	p.oldEnd, p.newEnd = 1, 1
	for {
		line, err := p.readLine()
		if err == io.EOF {
			if err := p.oldSide.over("old"); err != nil {
				return err
			}
			if err := p.newSide.over("new"); err != nil {
				return err
			}
			return p.finish()
		}
		if err != nil {
			return err
		}
		if len(line) > 0 && line[0] == '\\' {
			if err := p.marker(line); err != nil {
				return err
			}
			continue
		}
		if err := p.oldSide.over("old"); err != nil {
			return err
		}
		if err := p.newSide.over("new"); err != nil {
			return err
		}
		switch {
		case p.oldLeft == 0 && p.newLeft == 0:
			if err := p.finish(); err != nil {
				return err
			}
			if err := p.header(string(line)); err != nil {
				return err
			}
		case len(line) >= 2 && line[0] == '@' && line[1] == '@':
			return fmt.Errorf("%w: hunk ends before its declared lines", ErrTruncated)
		default:
			if err := p.row(line); err != nil {
				return err
			}
		}
	}
}

// readLine returns the next line without its LF. It is valid until the next
// call. A line with no LF at the end of the stream is truncated.
func (p *hunkParser) readLine() ([]byte, error) {
	p.buf = p.buf[:0]
	for {
		chunk, err := p.br.ReadSlice('\n')
		p.buf = append(p.buf, chunk...)
		if len(p.buf) > maxLineWithEnding {
			return nil, unsupported(ReasonLineTooLong)
		}
		switch err {
		case nil:
			return p.buf[:len(p.buf)-1], nil
		case bufio.ErrBufferFull:
		case io.EOF:
			if len(p.buf) == 0 {
				return nil, io.EOF
			}
			return nil, fmt.Errorf("%w: patch ends inside a line", ErrTruncated)
		default:
			return nil, err
		}
	}
}

// finish checks the hunk in progress, if any, and moves it to the list.
func (p *hunkParser) finish() error {
	h := p.cur
	if h == nil {
		return nil
	}
	if p.oldLeft != 0 || p.newLeft != 0 {
		return fmt.Errorf("%w: hunk at old line %d ends before its declared lines", ErrTruncated, h.OldStart)
	}
	if len(h.Runs) == 0 {
		return fmt.Errorf("%w: hunk at old line %d changes nothing", ErrMismatch, h.OldStart)
	}
	p.list = append(p.list, *h)
	p.cur = nil
	return nil
}

func (p *hunkParser) header(line string) error {
	rest, ok := strings.CutPrefix(line, "@@ -")
	oldSpec, rest, ok2 := strings.Cut(rest, " +")
	newSpec, tail, ok3 := strings.Cut(rest, " @@")
	if !ok || !ok2 || !ok3 || tail != "" && tail[0] != ' ' {
		return fmt.Errorf("%w: hunk header %.60q", ErrMismatch, line)
	}
	oldStart, oldCount, err := parseRange(oldSpec)
	if err != nil {
		return fmt.Errorf("%w: hunk header %.60q", err, line)
	}
	newStart, newCount, err := parseRange(newSpec)
	if err != nil {
		return fmt.Errorf("%w: hunk header %.60q", err, line)
	}
	if oldCount > MaxSideLines {
		return unsupported("the old side of a hunk exceeds 10,000 lines")
	}
	if newCount > MaxSideLines {
		return unsupported("the new side of a hunk exceeds 10,000 lines")
	}
	// Each number is at most maxPosition, so these sums cannot overflow an int64
	// and, once checked, cannot overflow an int on any platform.
	if int64(oldStart)+int64(oldCount) >= maxPosition || int64(newStart)+int64(newCount) >= maxPosition {
		return fmt.Errorf("%w: range past the largest line number in %.60q", ErrMismatch, line)
	}
	h := &Hunk{OldStart: oldStart, OldCount: oldCount, NewStart: newStart, NewCount: newCount}
	// Positions are monotone, and the lines between two hunks are unchanged, so
	// both sides skip the same number of them.
	oldGap, newGap := h.OldFirst()-p.oldEnd, h.NewFirst()-p.newEnd
	if oldGap < 0 || newGap < 0 || oldGap != newGap {
		return fmt.Errorf("%w: hunk %.60q is out of place", ErrMismatch, line)
	}
	p.oldEnd, p.newEnd = h.OldFirst()+oldCount, h.NewFirst()+newCount
	p.oldLeft, p.newLeft = oldCount, newCount
	p.cur = h
	return nil
}

// parseRange reads "start" or "start,count".
func parseRange(spec string) (start, count int, err error) {
	s, c, has := strings.Cut(spec, ",")
	count = 1
	if start, err = parseNumber(s); err != nil {
		return 0, 0, err
	}
	if has {
		if count, err = parseNumber(c); err != nil {
			return 0, 0, err
		}
	}
	if start == 0 && count != 0 {
		return 0, 0, fmt.Errorf("%w: range %q", ErrMismatch, spec)
	}
	return start, count, nil
}

func parseNumber(s string) (int, error) {
	if s == "" || len(s) > 10 || strings.Trim(s, "0123456789") != "" {
		return 0, fmt.Errorf("%w: number %q", ErrMismatch, s)
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n > maxPosition {
		return 0, fmt.Errorf("%w: number %q", ErrMismatch, s)
	}
	return int(n), nil
}

func (p *hunkParser) row(line []byte) error {
	if p.cur == nil || len(line) == 0 {
		return fmt.Errorf("%w: unexpected line %.40q", ErrMismatch, line)
	}
	kind := line[0]
	inOld, inNew := kind != '+', kind != '-'
	if kind != ' ' && kind != '-' && kind != '+' {
		return fmt.Errorf("%w: unexpected line %.40q", ErrMismatch, line)
	}
	if inOld && (p.oldLeft == 0 || p.oldSide.ended) || inNew && (p.newLeft == 0 || p.newSide.ended) {
		return fmt.Errorf("%w: more lines than the hunk at old line %d declares", ErrMismatch, p.cur.OldStart)
	}
	text := append([]byte(nil), line[1:]...)
	h := p.cur
	if kind != ' ' {
		if n := len(h.Rows); n == 0 || h.Rows[n-1].Kind == ' ' {
			h.Runs = append(h.Runs, Run{Row: n})
		}
		run := &h.Runs[len(h.Runs)-1]
		if kind == '-' {
			run.Removed++
		} else {
			run.Inserted++
		}
	}
	h.Rows = append(h.Rows, Row{Kind: kind, Text: text})
	if inOld {
		p.oldLeft--
		p.oldSide.add(len(text))
	}
	if inNew {
		p.newLeft--
		p.newSide.add(len(text))
	}
	return nil
}

// marker applies a "\ No newline at end of file" line to the row before it.
func (p *hunkParser) marker(line []byte) error {
	h := p.cur
	if h == nil || len(h.Rows) == 0 || string(line) != noNewlineMarker {
		return fmt.Errorf("%w: unexpected line %.40q", ErrMismatch, line)
	}
	last := &h.Rows[len(h.Rows)-1]
	if last.NoEOL {
		return fmt.Errorf("%w: two newline markers for one line", ErrMismatch)
	}
	last.NoEOL = true
	if last.Kind != '+' {
		p.oldSide.noEOL++
		p.oldSide.ended = true
	}
	if last.Kind != '-' {
		p.newSide.noEOL++
		p.newSide.ended = true
	}
	return nil
}
