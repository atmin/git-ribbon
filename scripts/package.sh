#!/bin/sh
set -eu
[ $# -eq 2 ] || { echo "usage: sh scripts/package.sh TAG OUT_DIR (from the repository root)" >&2; exit 2; }
tag=$1 out=$2
dir=$(cd -- "$(dirname -- "$0")" && pwd)
sums() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
mkdir -- "$out"
for t in darwin-arm64 darwin-amd64 linux-arm64 linux-amd64; do
  GOOS=${t%-*} GOARCH=${t#*-} CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o "$out/git-ribbon-$t" ./cmd/git-ribbon
done
(cd -- "$out" && sums git-ribbon-* > SHA256SUMS)
sh "$dir/render.sh" "$tag" "$out" > "$out/install.sh"
