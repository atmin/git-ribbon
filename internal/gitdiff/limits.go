package gitdiff

// Limits on what is kept from one file while its patch is streamed. They are the
// thresholds of the memcore viewer. A side counts one line plus each LF, so a last
// line without a newline adds only its text. A side fits when it reaches either
// number, inclusive.
const (
	// MaxSideBytes is the most UTF-8 bytes of one side.
	MaxSideBytes = 262144
	// MaxSideLines is the most lines of one side.
	MaxSideLines = 10000
	// MaxLineBytes is the longest line text, without its newline. A longer line
	// cannot fit on a side, so the reader stops keeping text when it meets one.
	MaxLineBytes = MaxSideBytes
)

// Reasons that ParseHunks gives when it keeps nothing.
const (
	ReasonLineTooLong   = "a line is longer than the limit"
	ReasonTooManyRows   = "the patch has more lines than the limit"
	ReasonTooManyBytes  = "the patch has more bytes than the limit"
	ReasonHunkTooLarge  = "a hunk declares more lines than the limit"
	maxPosition         = 1<<31 - 1
	maxLineWithEnding   = MaxLineBytes + 2 // the sign, the text and the LF
	hunkReadBufferBytes = 64 << 10
)
