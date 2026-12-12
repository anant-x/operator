#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
test -d node_modules/playwright-core
test -d node_modules/@anthropic-ai/sdk
command -v cargo >/dev/null || { echo "cargo is required to build operatord (https://rustup.rs)"; exit 1; }
mkdir -p artifacts
# Release builds pass these (scripts/release/version.js); local builds get sensible defaults.
version=${OPERATOR_VERSION:-$(node -p "require('./package.json').version")}
build=${OPERATOR_BUILD:-$( [ "$(git rev-parse --is-shallow-repository 2>/dev/null)" = false ] && git rev-list --count HEAD || echo 1)}
channel=${OPERATOR_CHANNEL:-stable}
feed=${OPERATOR_UPDATE_FEED:-https://raw.githubusercontent.com/anant-x/operator/updates/manifest.json}
public_key=${OPERATOR_UPDATE_PUBLIC_KEY:-}
short=${version%%-*}
major=${version%%.*}
[[ "$build" =~ ^[0-9]+$ ]] || { echo "OPERATOR_BUILD must be a number"; exit 1; }
stage=$(mktemp -d "/private/tmp/operator-build-XXXXXX")
app="$stage/Operator.app"
contents="$app/Contents"
mkdir -p "$contents/MacOS" "$contents/Helpers" "$contents/Resources"
# The app's import closure (desktop launcher + agent host) plus node_modules; checked by tests/unit/bundle.test.js.
node scripts/stage-bundle.js "$contents/Resources"
# Every part carries the same version: the app, its package, the extension and the core.
node -e '
const fs = require("fs"), [res, version, short, build, channel, feed, key] = process.argv.slice(1);
const edit = (f, fn) => { const j = JSON.parse(fs.readFileSync(f, "utf8")); fn(j); fs.writeFileSync(f, JSON.stringify(j, null, 2) + "\n"); };
edit(res + "/package.json", (p) => { p.version = version; p.build = Number(build); });
edit(res + "/apps/extension/manifest.json", (m) => { m.version = short; m.version_name = version; });
fs.writeFileSync(res + "/update.json", JSON.stringify({ product: "dev.anant-x.operator", channel, feed, public_key: key }, null, 2) + "\n");
' "$contents/Resources" "$version" "$short" "$build" "$channel" "$feed" "$public_key"
[ -n "$public_key" ] || echo "build-mac: no OPERATOR_UPDATE_PUBLIC_KEY; this build cannot verify or install updates"
# The persistent core: the launcher starts it on first run and it supervises the agent host.
OPERATOR_VERSION="$version" OPERATOR_BUILD="$build" cargo build --release --locked --manifest-path native/operatord/Cargo.toml
cp native/operatord/target/release/operatord "$contents/Helpers/operatord"
cat > "$contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>Operator</string>
<key>CFBundleIdentifier</key><string>dev.anant-x.operator</string>
<key>CFBundleName</key><string>Operator</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>$short</string>
<key>CFBundleVersion</key><string>$build</string>
<key>OperatorVersion</key><string>$version</string>
<key>OperatorChannel</key><string>$channel</string>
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
test "$("$contents/Helpers/operatord" build | node -p 'JSON.parse(require("fs").readFileSync(0)).build')" = "$build"
# One signing identity for every build keeps macOS permissions across updates (scripts/sign-mac.sh).
bash scripts/sign-mac.sh "$app"
archive="artifacts/Operator-v$major-mac-$(uname -m).zip"
rm -f "$archive"
ditto -c -k --keepParent "$app" "$archive"
node -e 'const fs=require("fs"),c=require("crypto");const [a,v,b,ch]=process.argv.slice(1);const d=fs.readFileSync(a);fs.writeFileSync("artifacts/build.json",JSON.stringify({version:v,build:Number(b),channel:ch,archive:a,size:d.length,sha256:c.createHash("sha256").update(d).digest("hex")},null,2)+"\n")' "$archive" "$version" "$build" "$channel"
echo "$app"
