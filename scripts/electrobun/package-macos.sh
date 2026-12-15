#!/bin/bash
set -euo pipefail

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
app="$work/Tapo Admin.app"
archive="artifacts/macos-arm64-TapoAdmin.zip"
zstd -dc artifacts/stable-macos-arm64-TapoAdmin.app.tar.zst | tar -xf - -C "$work"

# Electrobun finalizes version.json after postBuild. Sign the finished copy
# without changing the updater archive or replacing Bun's JIT entitlements.
if [[ -z "${ELECTROBUN_DEVELOPER_ID:-}" ]]; then
  plutil -replace NSMicrophoneUsageDescription -string \
    "Tapo Admin uses your microphone for two-way audio talkback to Tapo cameras." \
    "$app/Contents/Info.plist"
  codesign --force --sign - "$app"
fi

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
