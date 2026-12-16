#!/bin/bash
# The Node runtime Operator.app runs on: an official nodejs.org build of a pinned version, checked
# against the SHA-256 pinned here (not one downloaded with it), so the app needs no Node on the Mac.
#   bash scripts/fetch-node.sh <node output path> [license output path] [arm64|x64]
# Downloads are cached in ${OPERATOR_CACHE:-~/.cache/operator}/node.
set -euo pipefail
version=24.24.0
out=$1
license=${2:-}
arch=${3:-$(uname -m)}
case "$arch" in
  arm64|aarch64) arch=arm64; sha=a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14 ;;
  x86_64|x64) arch=x64; sha=584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272 ;;
  *) echo "fetch-node: no pinned Node build for $arch" >&2; exit 1 ;;
esac
name="node-v$version-darwin-$arch"
cache="${OPERATOR_CACHE:-$HOME/.cache/operator}/node"
mkdir -p "$cache"
tgz="$cache/$name.tar.gz"
sum() { if command -v shasum >/dev/null; then shasum -a 256 "$1"; else sha256sum "$1"; fi | cut -d' ' -f1; }
if [ ! -f "$tgz" ] || [ "$(sum "$tgz")" != "$sha" ]; then
  curl -fsSL --retry 4 --retry-delay 3 "https://nodejs.org/dist/v$version/$name.tar.gz" -o "$tgz.part"
  if [ "$(sum "$tgz.part")" != "$sha" ]; then
    rm -f "$tgz.part"
    echo "fetch-node: $name.tar.gz does not match its pinned SHA-256; refusing to bundle it" >&2
    exit 1
  fi
  mv -f "$tgz.part" "$tgz"
fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tar -xzf "$tgz" -C "$work" "$name/bin/node" "$name/LICENSE"
mkdir -p "$(dirname "$out")"
cp "$work/$name/bin/node" "$out"
chmod 755 "$out"
if [ -n "$license" ]; then mkdir -p "$(dirname "$license")"; cp "$work/$name/LICENSE" "$license"; fi
echo "fetch-node: Node $version ($arch) -> $out"
