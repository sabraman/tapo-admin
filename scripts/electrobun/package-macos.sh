#!/bin/bash
set -euo pipefail

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
app="$work/Tapo Admin.app"
archive="artifacts/macos-arm64-TapoAdmin.zip"
prefix=artifacts/stable-macos-arm64
zstd -dc "$prefix-TapoAdmin.app.tar.zst" > "$work/update.tar"
sha=$(plutil -extract tarSha256 raw "$prefix-checksum.json")
echo "$sha  $work/update.tar" | shasum -a 256 -c -
tar -xf "$work/update.tar" -C "$work"

# Verify the exact app delivered by the updater. Never repair it just for the ZIP.
codesign --verify --deep --strict --verbose "$app"
"$app/Contents/MacOS/bun" -e 'console.log(Bun.version)'
ditto -c -k --sequesterRsrc --keepParent "$app" "$work/release.zip"
ditto -x -k "$work/release.zip" "$work/check"
unpacked="$work/check/Tapo Admin.app"
codesign --verify --deep --strict --verbose "$unpacked"
for file in MacOS/launcher MacOS/bun MacOS/bspatch MacOS/zig-zstd Resources/app/bin/ffmpeg; do
  if [[ ! -x "$unpacked/Contents/$file" ]]; then
    echo "Missing or non-executable: $file" >&2
    exit 1
  fi
done
mv "$work/release.zip" "$archive"
