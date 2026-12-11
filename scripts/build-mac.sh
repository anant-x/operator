#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
test -d node_modules/playwright-core
test -d node_modules/@anthropic-ai/sdk
mkdir -p artifacts
stage=$(mktemp -d "/private/tmp/operator-build-XXXXXX")
app="$stage/Operator.app"
contents="$app/Contents"
mkdir -p "$contents/MacOS" "$contents/Helpers" "$contents/Resources/apps/desktop" "$contents/Resources/node_modules"
cp -X apps/desktop/{bridge,start}.js "$contents/Resources/apps/desktop/"
cp -RX apps/desktop/core apps/desktop/autopilot "$contents/Resources/apps/desktop/"
cp -RX apps/extension "$contents/Resources/apps/"
# playwright-core plus the Claude SDK and its dependencies (all of node_modules is runtime code).
cp -RX node_modules/. "$contents/Resources/node_modules/"
cp -X package.json "$contents/Resources/"
cat > "$contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>Operator</string>
<key>CFBundleIdentifier</key><string>dev.anant-x.operator</string>
<key>CFBundleName</key><string>Operator</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>12.0.0</string>
<key>CFBundleVersion</key><string>12</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>LSUIElement</key><true/>
<key>NSScreenCaptureUsageDescription</key><string>Capture your selected display or window for Operator tasks.</string>
<key>NSAppleEventsUsageDescription</key><string>Read app information or run the shortcut you approved for the computer task.</string>
</dict></plist>
PLIST
swiftc -parse-as-library apps/desktop/Mac.swift -o "$contents/Helpers/OperatorMac"
swiftc -parse-as-library apps/desktop/Launcher.swift -o "$contents/MacOS/Operator"
codesign --force --sign - "$contents/Helpers/OperatorMac"
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app"
major=$(node -p "require('./package.json').version.split('.')[0]")
ditto -c -k --keepParent "$app" "artifacts/Operator-v$major-mac-$(uname -m).zip"
echo "$app"
