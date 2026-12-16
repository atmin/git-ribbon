package viewer

import "embed"

// Assets holds the files that a host serves unchanged under its own origin.
//
//go:embed viewer.css viewer.js
var Assets embed.FS
