#!/bin/bash
# Investigation on a macOS (Apple silicon) runner: the published 17.1.0 app's own updater against
# the real feed and the published 18.0.0 archive, and conditions that could break its ditto step.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
W=/tmp/opinv; rm -rf "$W"; mkdir -p "$W/Applications" "$W/pub/q"
sw_vers; uname -m; df -h /tmp | tail -1; /usr/bin/ditto 2>&1 | head -1 || true
base=https://github.com/anant-x/operator/releases/download
curl -fsSL --retry 3 -o "$W/pub/Operator-v17-mac-arm64.zip" "$base/v17.1.0/Operator-v17-mac-arm64.zip"
curl -fsSL --retry 3 -o "$W/pub/Operator-v18-mac-arm64.zip" "$base/v18.0.0/Operator-v18-mac-arm64.zip"
shasum -a 256 "$W"/pub/*.zip

echo "== ditto -x -k of each published archive: exit status, output size, time"
for z in "$W"/pub/*.zip; do
  d="$W/x-$(basename "$z" .zip)"; rm -rf "$d"; mkdir -p "$d"
  s=$(date +%s); /usr/bin/ditto -x -k "$z" "$d" >"$W/out.txt" 2>"$W/err.txt"; rc=$?; e=$(date +%s)
  echo "$(basename "$z"): exit $rc, stdout $(wc -c <"$W/out.txt") B, stderr $(wc -c <"$W/err.txt") B, $((e - s)) s"; head -c 600 "$W/err.txt"
  codesign --verify --deep --strict "$d/Operator.app" && echo "  codesign --verify --deep --strict: ok"
  xattr -lr "$d/Operator.app" | head -3
done
codesign -d -r- "$W/x-Operator-v17-mac-arm64/Operator.app" 2>/dev/null | sed -n 's/^designated => //p' | tee "$W/req.txt"
codesign --verify -R="$(cat "$W/req.txt")" "$W/x-Operator-v18-mac-arm64/Operator.app" && echo "18.0.0 satisfies 17.1's designated requirement"

echo "== the installed 17.1 (published bundle)"
/usr/bin/ditto -x -k "$W/pub/Operator-v17-mac-arm64.zip" "$W/Applications"
NODE="$W/Applications/Operator.app/Contents/Helpers/node"
"$NODE" --version
plutil -p "$W/Applications/Operator.app/Contents/Info.plist" | grep -E "CFBundleVersion|OperatorVersion"
cat "$W/Applications/Operator.app/Contents/Resources/update.json"

"$NODE" "$here/experiment.mjs" "$W" real
"$NODE" "$here/experiment.mjs" "$W" two-copies
"$NODE" "$here/experiment.mjs" "$W" two-extracts

echo "== a volume too small for the unpacked app"
hdiutil create -size 140m -fs APFS -volname OPTEST "$W/small.dmg" >/dev/null && hdiutil attach "$W/small.dmg" -mountpoint "$W/vol" -nobrowse >/dev/null && df -h "$W/vol" | tail -1
"$NODE" "$here/experiment.mjs" "$W" full-disk
hdiutil detach "$W/vol" -force >/dev/null || true

echo "== a quarantined archive (a test copy; set here, never removed from anything of the owner's)"
cp "$W/pub/Operator-v18-mac-arm64.zip" "$W/pub/q/"
xattr -w com.apple.quarantine "0081;$(printf %x "$(date +%s)");Safari;" "$W/pub/q/Operator-v18-mac-arm64.zip"; xattr -l "$W/pub/q/Operator-v18-mac-arm64.zip"
"$NODE" "$here/experiment.mjs" "$W" quarantine
xattr -l "$W/x-q/Operator.app" | head -2


echo "== translocation on this runner (test copies only; every process stopped here was started here)"
spctl --status || true
mkdir -p "$W/dl" && /usr/bin/ditto "$W/Applications/Operator.app" "$W/dl/Operator.app"
xattr -w com.apple.quarantine "0081;$(printf %x "$(date +%s)");Safari;" "$W/dl/Operator.app"
mine() { ps -axo pid=,args= | grep -E "(AppTranslocation|$W)/[^ ]*Operator.app/Contents/(MacOS|Helpers)" | grep -v grep; }
open "$W/dl/Operator.app"; sleep 20; echo "-- after opening the quarantined copy in dl/:"; mine
echo "-- translocation mounts:"; /sbin/mount | grep -i transloc || echo "(none)"
open "$W/Applications/Operator.app"; sleep 15; echo "-- after then opening the Applications copy (translocated copy still running):"; mine
echo "-- open -n of the Applications copy:"; open -n "$W/Applications/Operator.app"; sleep 15; mine
for p in $(mine | awk '{print $1}'); do kill "$p" 2>/dev/null; done; sleep 5
echo "-- moved with mv (not Finder) to dl2/, then opened:"; mkdir -p "$W/dl2" && mv "$W/dl/Operator.app" "$W/dl2/" && open "$W/dl2/Operator.app"; sleep 15; mine
for p in $(mine | awk '{print $1}'); do kill "$p" 2>/dev/null; done; sleep 3
xattr -l "$W/dl2/Operator.app" | head -2
echo "== end"
