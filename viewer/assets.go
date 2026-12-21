package viewer

import "embed"

// Assets holds the files that a host serves unchanged under its own origin.
//
//go:embed viewer.css viewer.js ribbon-history.css ribbon-history.js ribbon-theme.css
var Assets embed.FS
