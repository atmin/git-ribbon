// Package viewer holds the browser viewer of Git Ribbon as embedded assets.
//
// Importing the package needs neither a browser nor Git. A host serves the files of [Assets] unchanged.
//
// # Origin
//
// The line, word and Unified algorithms in viewer.js are copied from the memcore repository, file
// internal/wiki/static/diff.js at revision 2de07e89dc7f268bdf1ab0ad8f5d3348e408da0c. The shared text cases in
// test/diff-cases.json are copied from internal/wiki/js/diff-cases.json at the same revision. This copy grants no
// license or publishing rights beyond those of the source.
//
// # Source rules
//
// viewer.js has no imports and no DOM access in its algorithms. Its public functions are marked with "export " so that
// node --test can load the file as an ES module. A combined inline module drops that prefix and keeps the rest.
package viewer
