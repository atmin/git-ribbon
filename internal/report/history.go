package report

import (
	"embed"
	"fmt"

	"github.com/atmin/git-ribbon/viewer"
)

//go:embed history.html history.js history.css history-load.js
var historyFiles embed.FS

// HistoryAssets returns the exact assets a private history session serves.
func HistoryAssets() (map[string][]byte, error) {
	assets := map[string][]byte{
		"internal/report/prism.js":  []byte(prismJS),
		"internal/report/images.js": []byte(imagesJS),
		"internal/report/gif.js":    []byte(gifJS),
		"internal/report/page.js":   []byte(pageJS),
		"internal/report/page.css":  []byte(pageCSS),
	}
	page, err := historyFiles.ReadFile("history.html")
	if err != nil {
		return nil, fmt.Errorf("read history page: %w", err)
	}
	assets[""] = page
	for _, name := range []string{"history.js", "history.css", "history-load.js"} {
		data, err := historyFiles.ReadFile(name)
		if err != nil {
			return nil, fmt.Errorf("read history asset %s: %w", name, err)
		}
		assets["internal/report/"+name] = data
	}
	for _, name := range []string{"viewer.js", "viewer.css", "ribbon-history.js", "ribbon-history.css", "ribbon-theme.css", "ribbon-reader.js", "ribbon-reader.css", "ribbon-markdown.js", "ribbon-inspector.js", "ribbon-inspector.css"} {
		data, err := viewer.Assets.ReadFile(name)
		if err != nil {
			return nil, fmt.Errorf("read viewer asset %s: %w", name, err)
		}
		assets["viewer/"+name] = data
	}
	return assets, nil
}
