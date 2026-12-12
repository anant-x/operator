#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
test -d node_modules/playwright-core
test -d node_modules/@anthropic-ai/sdk
command -v cargo >/dev/null || { echo "cargo is required to build operatord (https://rustup.rs)"; exit 1; }
mkdir -p artifacts
version=$(node -p "require('./package.json').version")
major=${version%%.*}
stage=$(mktemp -d "/private/tmp/operator-build-XXXXXX")
app="$stage/Operator.app"
contents="$app/Contents"
mkdir -p "$contents/MacOS" "$contents/Helpers" "$contents/Resources"
# The app's import closure (desktop launcher + agent host) plus node_modules; checked by tests/unit/bundle.test.js.
node scripts/stage-bundle.js "$contents/Resources"
# The persistent core: the launcher starts it on first run and it supervises the agent host.
cargo build --release --locked --manifest-path native/operatord/Cargo.toml
cp native/operatord/target/release/operatord "$contents/Helpers/operatord"
cat > "$contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>Operator</string>
<key>CFBundleIdentifier</key><string>dev.anant-x.operator</string>
<key>CFBundleName</key><string>Operator</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>$version</string>
<key>CFBundleVersion</key><string>$major</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>LSUIElement</key><true/>
<key>NSScreenCaptureUsageDescription</key><string>Capture your selected display or window for Operator tasks.</string>
<key>NSAppleEventsUsageDescription</key><string>Read app information or run the shortcut you approved for the computer task.</string>
</dict></plist>
PLIST
swiftc -parse-as-library apps/desktop/Mac.swift -o "$contents/Helpers/OperatorMac"
swiftc -parse-as-library apps/desktop/Launcher.swift -o "$contents/MacOS/Operator"
# The bundled core must load from inside the app (no reach back into the source tree).
node --input-type=module -e "await import('$contents/Resources/apps/core/launch.js'); await import('$contents/Resources/apps/core/host.js')"
"$contents/Helpers/operatord" --version
xattr -cr "$app"
codesign --force --sign - "$contents/Helpers/OperatorMac"
codesign --force --sign - "$contents/Helpers/operatord"
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app"
ditto -c -k --keepParent "$app" "artifacts/Operator-v$major-mac-$(uname -m).zip"
echo "$app"
