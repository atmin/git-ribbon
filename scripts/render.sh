#!/bin/sh
set -eu
[ $# -eq 2 ] || { echo "usage: render.sh TAG DIR_OR_SHA256SUMS" >&2; exit 2; }
tag=$1 sums=$2
dir=$(cd -- "$(dirname -- "$0")" && pwd)
[ ! -d "$sums" ] || sums=$sums/SHA256SUMS
case $tag in *[!0-9.v]*) tag= ;; esac
printf '%s\n' "$tag" | grep -Eq '^v(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){2}$' || { echo "render: not a stable vX.Y.Z tag: $1" >&2; exit 1; }
set -- -e "s/@tag@/$tag/"
for t in darwin-arm64 darwin-amd64 linux-arm64 linux-amd64; do
  h=$(awk -v n="git-ribbon-$t" '$2 == n { print $1 }' < "$sums")
  case $h in *[!0-9a-f]*) h= ;; esac
  [ ${#h} -eq 64 ] || { echo "render: no valid SHA-256 for $t" >&2; exit 1; }
  set -- "$@" -e "s/@$t@/$h/"
done
sed "$@" "$dir/install.sh"
