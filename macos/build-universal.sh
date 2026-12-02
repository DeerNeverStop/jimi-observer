#!/bin/sh
set -eu
cd "$(dirname "$0")"
tmp=$(mktemp -d)
trap 'rm -f "$tmp/arm64" "$tmp/x86_64" "$tmp/JimiWidget"; rmdir "$tmp"' EXIT
for arch in arm64 x86_64; do
  xcrun swiftc -swift-version 5 -O -target "$arch-apple-macos14.0" Companion.swift -o "$tmp/$arch"
done
xcrun lipo -create "$tmp/arm64" "$tmp/x86_64" -output "$tmp/JimiWidget"
/usr/bin/codesign --force --sign - "$tmp/JimiWidget"
/usr/bin/codesign --verify --strict "$tmp/JimiWidget"
xcrun lipo -verify_arch arm64 x86_64 "$tmp/JimiWidget"
"$tmp/JimiWidget" --self-test
mkdir -p bin
install -m 755 "$tmp/JimiWidget" bin/JimiWidget
