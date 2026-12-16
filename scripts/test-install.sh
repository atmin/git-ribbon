#!/bin/sh
set -eu

die() { echo "FAIL: $*" >&2; exit 1; }
[ -f scripts/render.sh ] || die "Missing scripts/render.sh. Run this from the repository root."

tmp=$(mktemp -d "${TMPDIR:-/tmp}/ribbon-test.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
trap 'exit 1' HUP INT TERM
SH=$(command -v sh)
ORIG=$PATH
export ORIG
fx=$tmp/fx
bin=$tmp/fake
home=$tmp/home
dir=$home/.local/bin
mkdir "$fx" "$bin"

if command -v sha256sum >/dev/null 2>&1; then sha() { sha256sum; }; else sha() { shasum -a 256; }; fi

for t in darwin-arm64 darwin-amd64 linux-arm64 linux-amd64; do
  printf '#!/bin/sh\necho ribbon-%s\n' "$t" > "$fx/git-ribbon-$t"
  printf '%s  git-ribbon-%s\n' "$(sha < "$fx/git-ribbon-$t" | cut -d ' ' -f 1)" "$t"
done > "$fx/SHA256SUMS"

sh scripts/render.sh v1.2.3 "$fx" > "$fx/install.sh" || die "render failed"
grep -q '@' "$fx/install.sh" && die "placeholder left in the installer"
for t in v1.2 1.2.3 v1.2.3-rc1 v01.2.3 'v1.2.3;id' ' v1.2.3' "$(printf 'v1.2.3\nx')" ''; do
  sh scripts/render.sh "$t" "$fx" > /dev/null 2>&1 && die "render accepted tag '$t'"
done
for edit in 1s/^.// 1d; do
  sed "$edit" "$fx/SHA256SUMS" > "$tmp/sums"
  sh scripts/render.sh v1.2.3 "$tmp/sums" > /dev/null 2>&1 && die "render accepted manifest edit $edit"
done

cat > "$bin/uname" <<'EOF'
#!/bin/sh
case $1 in -s) echo "$FAKE_OS" ;; -m) echo "$FAKE_ARCH" ;; esac
EOF
cat > "$bin/curl" <<'EOF'
#!/bin/sh
PATH=$ORIG
[ "$1" = -q ] || exit 90
while [ $# -gt 1 ]; do
  [ "$1" = -o ] && out=$2
  shift
done
name=${1##*/}
[ "$1" = "https://github.com/atmin/git-ribbon/releases/download/v1.2.3/$name" ] || exit 91
case $MODE in
fail) exit 22 ;;
partial) printf part > "$out"; exit 18 ;;
corrupt) echo corrupt > "$out" ;;
*) cp "$FX/$name" "$out" ;;
esac
EOF
chmod +x "$bin/uname" "$bin/curl"

wrap() {
  cat > "$1" <<EOF
#!/bin/sh
PATH=\$ORIG
exec "$2" "\$@"
EOF
  chmod +x "$1"
}

mktools() {
  mkdir "$tmp/$1"
  cp "$bin/uname" "$bin/curl" "$tmp/$1/"
  for c in mkdir mktemp chmod mv rm; do wrap "$tmp/$1/$c" "$(command -v "$c")"; done
}

run() { # OS CPU MODE PATH SCRIPT
  FAKE_OS=$1 FAKE_ARCH=$2 MODE=$3 FX=$fx HOME=$home PATH=$4 "$SH" < "$5" > "$tmp/out" 2>&1
}

seed() { rm -rf "$home"; mkdir -p "$dir"; printf old > "$dir/git-ribbon"; }

check() {
  [ "$("$dir/git-ribbon")" = "ribbon-$1" ] && [ "$(ls -A "$dir")" = git-ribbon ] || die "$1: wrong or untidy install"
}

good() { # OS CPU TARGET TOOLS
  rm -rf "$home"
  run "$1" "$2" ok "$4" "$fx/install.sh" || die "$3: $(cat "$tmp/out")"
  check "$3"
  grep -qF 'export PATH=' "$tmp/out" || die "$3: no PATH advice"
  printf old > "$dir/git-ribbon"
  run "$1" "$2" ok "$4:$dir" "$fx/install.sh" || die "$3: upgrade failed: $(cat "$tmp/out")"
  check "$3"
  if grep -q PATH "$tmp/out"; then die "$3: PATH advice although the directory is on PATH"; fi
}

bad() { # LABEL OS CPU MODE TOOLS [SCRIPT]
  seed
  run "$2" "$3" "$4" "$5" "${6:-$fx/install.sh}" && die "$1: install succeeded"
  [ "$(cat "$dir/git-ribbon")" = old ] && [ "$(ls -A "$dir")" = git-ribbon ] || die "$1: changed the install"
}

tp=
for s in sha256sum shasum; do
  command -v "$s" >/dev/null 2>&1 || continue
  mktools "$s"
  wrap "$tmp/$s/$s" "$(command -v "$s")"
  tp=$tmp/$s
  good Darwin arm64 darwin-arm64 "$tp"
  good Darwin x86_64 darwin-amd64 "$tp"
  good Linux aarch64 linux-arm64 "$tp"
  good Linux x86_64 linux-amd64 "$tp"
done
[ -n "$tp" ] || die "sha256sum or shasum is required to run this test"

mktools broken
printf '#!/bin/sh\nexit 1\n' > "$tmp/broken/sha256sum"
chmod +x "$tmp/broken/sha256sum"
mktools none
sed '$d' "$fx/install.sh" > "$tmp/cut.sh"

bad "corrupt download" Linux x86_64 corrupt "$tp"
bad "failed download" Linux x86_64 fail "$tp"
bad "interrupted download" Linux x86_64 partial "$tp"
bad "unsupported OS" FreeBSD amd64 ok "$tp"
bad "unsupported CPU" Linux riscv64 ok "$tp"
bad "empty digest" Linux x86_64 ok "$tmp/broken"
bad "no checksum tool" Linux x86_64 ok "$tmp/none"
bad "truncated installer" Linux x86_64 ok "$tp" "$tmp/cut.sh"

for kind in dir link; do
  rm -rf "$home"; mkdir -p "$dir" "$home/target"
  if [ "$kind" = dir ]; then d=$dir/git-ribbon; mkdir "$d"; else d=$home/target; ln -s "$d" "$dir/git-ribbon"; fi
  : > "$d/keep"
  run Linux x86_64 ok "$tp" "$fx/install.sh" && die "$kind: install succeeded"
  grep -q directory "$tmp/out" || die "$kind: unhelpful error: $(cat "$tmp/out")"
  [ "$(ls -A "$d")" = keep ] && [ "$(ls -A "$dir")" = git-ribbon ] || die "$kind: changed the destination"
done

echo "install tests passed"
