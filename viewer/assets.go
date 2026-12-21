package viewer

import "embed"

// Assets holds the files that a host serves unchanged under its own origin.
//
//go:embed viewer.css viewer.js ribbon-history.css ribbon-history.js ribbon-theme.css ribbon-comparison.js ribbon-inspector.js ribbon-inspector.css ribbon-reader.js ribbon-reader.css ribbon-markdown.js
var Assets embed.FS
