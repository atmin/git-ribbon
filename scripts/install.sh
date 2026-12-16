#!/bin/sh
# The whole script is one { } group, so a cut-off download is a syntax error and runs nothing.
{
set -eu
tag=@tag@
fail() { echo "git-ribbon install: $*" >&2; exit 1; }
case ${HOME:-} in /*) ;; *) fail "HOME must be an absolute path" ;; esac
os=$(uname -s) arch=$(uname -m)
case $os-$arch in
Darwin-arm64) name=git-ribbon-darwin-arm64 want=@darwin-arm64@ ;;
Darwin-x86_64) name=git-ribbon-darwin-amd64 want=@darwin-amd64@ ;;
Linux-aarch64 | Linux-arm64) name=git-ribbon-linux-arm64 want=@linux-arm64@ ;;
Linux-x86_64) name=git-ribbon-linux-amd64 want=@linux-amd64@ ;;
*) fail "unsupported platform: $os $arch" ;;
esac
digest() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256
  else fail "sha256sum or shasum is required"
  fi
}
dest=$HOME/.local/bin
mkdir -p -- "$dest"
[ ! -d "$dest/git-ribbon" ] || fail "$dest/git-ribbon is a directory or a link to one. Move it before installing."
stage=$(mktemp "$dest/.git-ribbon.XXXXXX")
trap 'rm -f -- "$stage"' EXIT
trap 'exit 1' HUP INT TERM
curl -q -fsSL --proto '=https' -o "$stage" "https://github.com/atmin/git-ribbon/releases/download/$tag/$name" || fail "download failed"
sum=$(digest < "$stage") || fail "could not compute the checksum of $name"
got=${sum%% *}
[ -n "$got" ] && [ "$got" = "$want" ] || fail "checksum mismatch for $name"
chmod 755 "$stage"
mv -f -- "$stage" "$dest/git-ribbon"
echo "Installed git-ribbon $tag to $dest/git-ribbon"
case ":${PATH:-}:" in
  *":$dest:"*) ;;
  *) printf '%s\n' 'Add this line to your shell profile.' "export PATH=\"\$HOME/.local/bin:\$PATH\"" ;;
esac
}
