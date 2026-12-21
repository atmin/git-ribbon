// Package viewer holds the browser viewer of Git Ribbon as embedded assets.
//
// Importing the package needs neither a browser nor Git. A host serves the files of [Assets] unchanged.
//
// # Browser assets
//
// Serve these files together from one static directory under your origin.
// For a standalone comparison, link ribbon-theme.css, viewer.css and ribbon-reader.css in that order.
// Import mountComparison from ribbon-comparison.js.
// For an inspector, append ribbon-history.css and ribbon-inspector.css in that order.
// Import mountInspector from ribbon-inspector.js.
// Their relative imports also use viewer.js, ribbon-reader.js, ribbon-markdown.js and, for the inspector, ribbon-history.js.
// Keep ribbon-reader.js and ribbon-markdown.js available as implementation files.
// The [Assets] file system also supports the individual mounts described below.
//
// Give each new mount its own container with the available width and a bounded height.
// In a grid or flex layout, allow its container to shrink with min-width and min-height set to zero.
// The mount provides its own scroll area and sticky controls.
// Layout follows the available container width.
// The standalone comparison starts with its tree open above 700 CSS pixels by default.
//
// # Theme
//
// Link ribbon-theme.css on its own for a theme without JavaScript.
// Put gr-theme on a section or on the root of a page.
// Each new mount sets gr-theme on its own wrapper.
// Use gr-nav for navigation, gr-link for links, gr-action for controls and gr-search for a search input.
// Use gr-result for a result row and gr-notice for a message.
// Use gr-prose for a document, gr-list for lists, gr-table for tables and gr-code for inline code or a pre element.
// Set aria-pressed on a selected action or aria-current on a result.
// The theme follows the system color scheme and supports keyboard focus, forced colors and coarse pointers.
//
// Override the following custom properties on the themed element or a descendant.
// Each name has the --gr-theme- prefix.
//
//   - paper, ink, muted, bar, border, control-border, focus, selected-ink and selection set surface and control colors.
//   - added, removed, comment, json and markdown set accent colors.
//   - sans, mono, text-size, control-size, prose-size, line-height and prose-line-height set type.
//   - space, radius and target set spacing, rounding and the minimum control height.
//
// # Standalone comparison
//
// Call mountComparison(container, source, options = {}) with one immutable source.
//
//   - items is an ordered array of descriptors. Each needs a unique nonempty string id and a nonempty display path.
//     Optional previousPath, status and note are display strings.
//   - read(id, signal) returns a full raw or prepared text comparison, or a promise for one.
//     Full raw text supplies oldName, newName, oldText and newText. Full prepared text supplies oldName, newName, original and edits.
//   - An item reason makes a summary when the string contains text. The reader skips its body.
//     A read may return {reason} if a body is unavailable. Use empty strings for known empty text.
//   - Supply counts with additions and removals as nonnegative safe integers on an item or on the source.
//     Omit unknown counts. The reader counts validated edits as bodies load. Equal texts give zero on both sides.
//     Counting never triggers a read or a second diff. An unavailable body needs supplied counts.
//   - A source total takes precedence. Otherwise the reader adds the counts once every item has them.
//     It counts each ID once and omits totals outside the safe integer range. A single item needs only its own counts.
//     Set source.aggregate to false when the items overlap or represent alternatives.
//   - An optional notice is plain text. An empty items array shows an empty comparison and does not call read.
//
// Use the same ID for an item through a move.
// The reader uses previousPath (or path if omitted) for the old side and path for the new side.
// These paths guide syntax and Markdown detection. The body names label the panes.
// The lower-level mount uses its oldName and newName for both purposes.
// The host checks any IDs from its data source.
// The reader validates the data and renders labels as text.
// Invalid source descriptors throw at mount time. Invalid or rejected body reads show an error with retry.
// An explicit reason shows an unavailable state without retry.
//
// Options accept terms, prism, onItem, initialPosition and filesOpen.
// Terms use item and items for singular and plural names, with file and files as defaults.
// Pass prism for syntax coloring or omit it. Set filesOpen to override the initial tree state.
// onItem receives the active ID after a successful read or summary.
// It receives null when the active target clears, including on failure, empty results or disposal.
// It emits only transitions. An obsolete read cannot restore a target.
//
// The handle has ready, select(id), position(), retry() and dispose().
// ready, select and retry return promises that resolve without a value.
// The current operation resolves after the active item, empty state or error appears.
// A superseded operation settles without rendering. An unknown ID leaves the selection alone.
// position() returns null for an empty comparison or disposed mount.
// Otherwise it returns a serializable value with the active ID, view, rendered mode, and a line anchor or scroll offset.
// Treat the value as opaque. Pass it as initialPosition to a fresh mount of the same source.
// An unknown saved ID falls back to the first item.
// Dispose before replacing the source or removing the mount. Repeated disposal is safe.
//
// # History inspector
//
// Call mountInspector(container, model, options).
// Use the entries and paging flags described under History mounts below.
// Add a string key that identifies the data and baseline. Change it when the same selection needs a new comparison.
// Supply entries in display order. Repeated dates keep that order.
// Both endpoints of range must exist, in order. focus is null or an entry ID inside that range.
// Supply range: null for no selection, including an empty history.
// A comparison query is {key, range, focus}. It keeps the inclusive outer range during an inspection.
// Treat entry and item IDs as opaque strings.
//
// The required compare(query, signal) callback returns a comparison source or a promise for one.
// The host resolves the endpoints and chooses how to handle missing versions.
// A comparison source follows the same counting rules as a standalone comparison.
// The inspector never adds counts across entries to calculate a range total.
//
// Optional details(query, signal) supplies plain text while the entry list is open.
// The inspector shows it below the inspected or single entry, or after the list for a combined range.
// Optional actions is one host-owned element. The inspector moves it into the header once and detaches it on disposal.
// The host supplies the controls, handles their events and allows them to wrap on narrow screens.
// Optional highlights(query, itemID, signal) supplies matching entry IDs for the active item in the outer range.
// An empty array means zero matches. An unavailable answer leaves the marks clear.
// The inspector skips single selections. During inspection, it marks matches throughout the outer range.
// Leave model.highlights to the individual timeline mount.
// Data callbacks can return values or promises. Use their abort signals to cancel requests.
// Work for an obsolete selection or a disposed mount cannot update the display.
//
// When canLoadEarlier is true, onEarlier({key, before}, signal) supplies a promise for a page.
// before is the oldest loaded ID. Return {entries, hasEarlier, canLoadEarlier} for older entries in display order.
// The inspector coalesces requests for the same key and boundary and rejects duplicate IDs or a page that stalls.
// It applies a page to the current selection. A current Previous action can step into the new page.
// A key or boundary change cancels an older request. Retry is available for a current failure.
//
// Optional allowSelection(query) returns false to reject a user choice synchronously.
// A veto keeps the current selection and marks. onSelection(query) reports each accepted user choice once.
// update(model) changes the selection or data without emitting a selection event.
// Invalid models throw before replacing the current model. A null range clears the comparison.
// A layout, zoom or metadata change preserves the current comparison.
//
// Options also accept prism, onItem, initialPosition and terms.
// onItem reports ID transitions and clears the active target with null, as in a standalone comparison.
// Terms use entry and entries for versions, and item and items for documents.
// Defaults are commit, commits, file and files.
// The handle has ready, update(model), position() and dispose().
// ready and update return promises that resolve without a value after the current comparison, empty state or error appears.
// position() returns null after disposal. Otherwise it returns an opaque, serializable value.
// It saves the query, panel, widths, timeline visibility and positions for the inspection and combined range.
// Keep the same key, range and focus to restore an inspection. A key change clears saved reading positions.
// Returning from inspection restores the combined reading position.
// Dispose before removing the mount to cancel outstanding work and release its controls.
//
// See testdata/host for runnable examples of the theme, comparison and inspector.
//
// # Read-only host
//
// Serve viewer.js as an ES module and viewer.css as a stylesheet from [Assets].
// For example, a Go 1.24 host can register both under the same static prefix:
//
//	mux.Handle("GET /-/static/", http.StripPrefix("/-/static/", http.FileServerFS(viewer.Assets)))
//
// Link /-/static/viewer.css from the page. Serve the host's browser script
// under /-/static/ as an ES module. It imports ./viewer.js and mounts a
// comparison using just the names and raw texts:
//
//	import { mount } from "./viewer.js";
//	const comparison = mount(container, { oldName, newName, oldText, newText });
//
// Each comparison owns its view controls and handles Up and Down while its
// split view has focus. Pass { scroller: panel } as the third argument for a
// scrolling element. Omit scroller for page scrolling. In either case,
// stickyInset gives the number of pixels covered at the top of the viewport
// or a function that returns it. The viewer follows the container width.
//
// Split shows the old and new names by default. Pass { paneHeaders: false } to
// opt out. Syntax and the raw Unified filenames stay the same.
//
// For syntax colors, a host can pass its own Prism tokenizer in the options.
//
//	const comparison = mount(container, input, { prism });
//
// The viewer reads prism.languages and calls prism.tokenize(text, grammar).
// Supply grammar objects as own properties of languages. The supported keys
// are bash, go, python, rust, javascript, jsx, typescript, tsx, json, yaml,
// toml, markup, css, markdown, sql and diff. Each side uses its own filename
// extension.
// If the extension is unknown, the viewer checks the first 256 characters
// for a shell, Python or Node shebang.
//
// tokenize returns an array of strings and tokens. A token has a string type,
// content (a string or nested tokens) and an optional alias (a string or an
// array of strings). The token text must reproduce the source exactly.
// The viewer calls the tokenizer at most once per side per mount. Missing
// grammars, exceptions and mismatches leave that side without syntax colors.
// The viewer also guards against slow tokenization in JavaScript, TypeScript,
// JSX, TSX and Markdown. It skips a side with a run longer than 4,096 UTF-16
// units made up of letters, digits, underscores, dollar signs or non-ASCII
// characters.
//
// Split allows up to 1 MiB of UTF-8 text and 10,000 lines per side.
// Each side counts one line plus each LF. Larger inputs use Unified.
// Split and numbered Unified skip syntax coloring on both sides if either
// exceeds 256 KiB. Raw Unified and excerpts always skip syntax coloring.
// The viewer reads no global Prism and bundles no grammars.
//
// Call comparison.dispose() before replacing or removing the container.
// This releases the listeners and observers and removes the comparison.
// Raw Unified in mount prints a plain patch. It has no line anchors, folding or change navigation.
// The standalone comparison and inspector prepare raw bodies for numbered Unified.
// Numbered Unified has line numbers and uses the same changes and folds as Split.
//
// The viewer needs no Git repository, storage or clipboard access. The
// standalone example in testdata/host demonstrates both scroll containers
// with external scripts and styles under a same-origin policy.
//
// # History mounts
//
// Serve ribbon-history.js and ribbon-history.css from [Assets] when a page uses
// the timeline or commit list. Both mounts take a container, a model and
// optional callbacks and terms. Each container belongs to its mount.
//
//	import { mountTimeline, mountCommitList } from "./ribbon-history.js";
//	const timeline = mountTimeline(track, model, { onSelect });
//	const commits = mountCommitList(list, model, { onInspect, onVisible });
//
// Supply model.entries in display order, oldest first. Each entry has a unique
// opaque string id, a civil day in YYYY-MM-DD form, a label and a subject.
// Optionally supply committer as a display name and additions and removals as
// nonnegative line counts. An optional plain message gives the reason separately from the subject.
// The list expands long messages for the inspected or single entry.
// Supply model.range as ordered endpoint IDs { first, last } or null.
// Supply model.focus as an inspected ID inside the range or null.
// Set model.hasEarlier when the oldest visible bucket may be incomplete.
// Commit dots include the entry label in accessible names and hover details.
// Day and month circles show loaded totals. The blue arc shows the selected
// fraction. Hover or focus reveals exact counts.
//
// The optional model.highlights contains { ids, label }. Use entry IDs and a
// plain-text label. The timeline marks matches within the selected range and
// exposes the matching counts in group descriptions. Marks leave navigation
// unchanged. Omit highlights or supply an empty ID array to clear the bars.
//
// Optionally pass onEarlier and set model.canLoadEarlier when an earlier page
// is available. The timeline calls onEarlier when the reader approaches the
// loaded start or uses the earlier arrow there. The host loads the page,
// coalesces pending requests and prepends entries with update(model).
//
// onSelect receives an inclusive range. onInspect receives an ID.
// onVisible receives the IDs visible in the list's scroll area.
// Give the list a bounded container height to scroll independently.
//
// The host owns the model. Call update(model) on each mounted component to
// present a new selection, inspection or set of entries. Updates preserve the
// visible entry and keyboard focus when possible and emit no selection events.
// Call dispose() before removing each mount. Repeated disposal is safe.
//
// A host can mount the timeline alone. The host resolves comparison endpoints
// when it also mounts a diff with mount.
// The example in testdata/host shows the three mounts using local fixtures.
//
// # Origin
//
// The line, word and Unified algorithms in viewer.js are copied from the memcore repository, file
// internal/wiki/static/diff.js at revision 2de07e89dc7f268bdf1ab0ad8f5d3348e408da0c. The shared text cases in
// test/diff-cases.json are copied from internal/wiki/js/diff-cases.json at the same revision.
// The copies in Git Ribbon are licensed under the Apache License, Version 2.0.
//
// # Source rules
//
// viewer.js has no imports and no DOM access in its algorithms. Its public functions are marked with "export " so that
// node --test can load the file as an ES module. A report that inlines the viewer must include this source unchanged,
// exports included, and import nothing: it reads the viewer's functions from the module it builds around that text.
//
// # Prepared input
//
// Besides two raw texts, mount takes prepared edits, which a host such as a Git reader computes. The viewer shows
// them as given. It never compares the lines again, not even for Unified, so repeated lines keep the match that the
// host chose. Only the words inside paired changed lines are compared. The record is this JSON object. It must not
// also hold the raw keys oldText or newText: mixing them is a TypeError. Other keys are metadata that the viewer
// ignores. It reads these keys:
//
//	{
//	  "oldName": "a/path.txt",
//	  "newName": "b/path.txt",
//	  "original": "the whole old text, every line with its newline\n",
//	  "edits": [[keep, remove, "inserted text"], ...]
//	}
//
// oldName and newName are display strings. original is one JSON string holding the old side byte for byte, including
// CR characters and a last line that may lack its newline. An edit is a three-element array in source order, from the
// first change to the last:
//
//   - keep, a whole number of lines that stay, counted from the end of the previous edit (from the start for the
//     first edit);
//   - remove, a whole number of old lines that go, which follow those kept lines;
//   - inserted text, one JSON string of the lines that replace them, each with its newline, or "" for none.
//
// Lines after the last edit stay. The new side is the kept lines and the inserted text in that order, so no new text
// is stored twice. An edit that neither removes nor inserts is invalid, and so is a keep of 0 in any edit but the first,
// because adjacent changes form one edit. The counts may not pass the lines of original. Only the last line of a side
// may lack its newline. The viewer throws a TypeError for a wrong type or array length and a RangeError for any other
// violation, before it draws. An empty original with one insertion adds a file, and removing every line empties it.
// A line that differs only by its newline is a removal of the old line and an insertion of the new one. The Go code
// that writes the record must encode it with the keys above and the standard JSON string escapes.
//
// # Optional formatting
//
// For full prepared input within the Split limits, a host can supply a trusted formatter.
//
//	const comparison = mount(container, input, { formatter, rendered: true });
//
// The viewer starts in source mode unless rendered is true. Call setRendered(true)
// to request formatting or setRendered(false) to show source. The method returns
// the resulting mode as a boolean. The rendered property reports the same value.
// A formatting failure leaves both sides in source mode. The renderError property
// gives a short explanation, or the empty string when no error occurred.
//
// On first use, the viewer calls formatter(lines) once per side. The array
// contains every source line, including folded lines and original terminators.
// Return null to decline formatting or return one row per line.
//
// Each row has a block and a tokens array. Each token has kind, from and to.
// The half-open ranges partition the original line in UTF-16 units, in order.
// Keep surrogate pairs together. Use a final break token for LF or CRLF.
// The viewer accepts up to 512 tokens per row and 32,768 per side.
//
//   - Use paragraph, h1 through h6, list, task, done or quote for prose blocks.
//   - Use fence and code for fenced code blocks.
//   - Use header, separator and table for table rows. Include a cells array
//     with 2 to 12 entries. Each entry has from, to and align. The ranges
//     partition all tokens except break at token boundaries. Set align to
//     left, center or right.
//   - Use text, strong, em, code, link, image and destination for visible tokens.
//     Links and images show labels and destinations as inert text.
//   - Use syntax for hidden delimiters. Use marker for structural punctuation.
//     The viewer hides markers on headings and quotes.
//
// Word marks and line actions keep their source ranges. A View markup button
// reveals the source for edits that leave the same visible text. To handle
// this button in the host, pass onViewMarkup(index). The host then switches
// to source and navigates to that zero-based change.
//
// # Navigation and reading position
//
// The handle from mount supports navigation in both views of prepared input.
// For full prepared input, lineCounts returns { additions, removals } from the validated runs.
// It returns undefined for raw input and excerpts.
// Raw input supports navigation only in Split. The viewer handles Up and Down
// in Split by default. Pass { keys: false } to disable that handler.
// For arrow navigation in both views, install a key handler in the host
// and call goTo(index) from it.
//
// goTo(index) selects a change and scrolls to it. activate(index) selects it
// without scrolling. Both take a zero-based index and return false for an
// invalid index. active gives the current index, or -1 before selection.
// onActiveChange(index, count) reports jumps and changes of selection.
//
// For prepared input, pass { trackScroll: true } to follow changes while
// scrolling and keep the reading line across view switches. When comparisons
// share a page, supply ownsScroll() to each mount. Return true only for the
// comparison that should restore its position when the view or width changes.
// After adjusting the page scroll, call activate with the current index.
// This records the new position so a delayed scroll event keeps that selection.
//
// For prepared edits and excerpts, anchor() returns { side, line, offset }
// or null when it finds no visible source line. The side is "old" or "new".
// The line number starts at one. The offset measures pixels from the visible
// center to the line's center, positive downward. Capture the anchor before
// disposing of a comparison. After mounting the same file, restore(anchor)
// reveals the line and tries to put it back at that offset. It returns false
// if it cannot locate or position the line. The scroll limits still apply.
//
// # Folding unchanged lines
//
// Pass { fold: true } to fold unchanged lines in a full prepared comparison.
// Each fold leaves three lines beside each change. It hides at least three
// lines at either end of the file or at least 20 between changes.
// Raw input and excerpts ignore fold.
//
// To keep expansions across mounts, pass { fold: { expanded } } with a Set
// for each file. The viewer adds and removes keys as folds open and close.
// The ends use "start" and "end". Treat keys between changes as opaque.
// The handle's folds property lists { key, lines, expanded } for each fold.
// lines counts the lines that the fold can hide.
//
// lineAt(side, line) takes a one-based line number and returns the row or null.
// Hidden lines keep their numbers and source text but have no row.
// rangeText includes hidden lines. If a selection crosses hidden lines,
// onLineAction receives an empty array.
//
// reveal(side, first, last = first) takes an inclusive, one-based range.
// It opens every fold that overlaps the range, even if both ends are visible.
// It returns false for an invalid range or missing lines, including gaps
// in excerpts. Expansion rebuilds the rows once. Look them up again afterward.
//
// # Numbered excerpts
//
// A host can supply excerpts when either side exceeds the limits for full text.
// The viewer shows these excerpts in Unified and labels the reduced context.
//
//	{
//	  "oldName": "a/path.txt",
//	  "newName": "b/path.txt",
//	  "reason": "old side has 1.4 MiB (limit 1 MiB)",
//	  "excerpts": [
//	    {"oldStart": 97, "oldCount": 2, "newStart": 97, "newCount": 3,
//	     "original": "context\nold\n", "edits": [[1, 1, "new\nextra\n"]]},
//	    {"oldStart": 120, "oldCount": 1, "newStart": 121, "newCount": 0,
//	     "original": "last", "edits": [[0, 1, ""]]}
//	  ]
//	}
//
// Each excerpt uses the prepared input rules within its own original and edits.
// The starts are one-based line numbers. An empty side starts where the next line
// would appear. The counts give the actual rows on each side, without an extra
// row for a final LF. Each excerpt contains at least one edit. The record has
// at least one excerpt and has no raw texts or top-level original or edits.
//
// The first starts agree. Consecutive excerpts omit the same positive number of
// lines on each side. The viewer marks these gaps and any omitted prefix. It
// never assigns addresses to omitted lines. The host may lack the total length
// of the file. The last visible row need not end the file.
//
// For prepared edits and excerpts, rangeText(side, first, last) returns the
// exact text of an inclusive range, including its original line endings.
// It returns null for an invalid side, a missing line or a gap in the range.
// Raw comparisons have no range text.
//
// # Optional line actions
//
// For prepared input, set onLineAction(ranges) and lineActionLabel to add a
// keyboard and pointer action to the gutter. Each range gives side, first and
// last line numbers, and order in the comparison. Unified context can give
// two choices. An invalid selection gives an empty array. The host chooses
// a range and reads its text with rangeText. focusLine(side, line) returns
// focus to the action after the host closes its controls.
//
// setMarkers([{side, line, element}]) replaces the host's gutter markers.
// Each element stays with the same line across layout changes. The host owns
// the markers and their listeners.
//
// # Summaries
//
// The host shows a summary directly, without calling mount. A summary has no
// source text or change targets. The same metadata describes every file.
//
//	{
//	  "ordinal": 0, "kind": "summary", "status": "M",
//	  "oldName": "path.bin", "newName": "path.bin",
//	  "oldMode": "100644", "newMode": "100644",
//	  "counts": null, "changes": 0, "reason": "binary content"
//	}
//
// The ordinal is zero-based. The kind is "full", "excerpt" or "summary".
// A reason explains every excerpt or summary. Counts are null when unavailable,
// or an object with integer additions and removals, including known zeros.
// Only visible runs contribute to changes. Status and both modes remain available
// even when the file also has text changes.
package viewer
