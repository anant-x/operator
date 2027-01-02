#!/bin/bash
# Runs the mock-portal demo on a Mac with the installed Operator.app's core and Node, in Google
# Chrome with a throwaway profile. With DEMO_VIDEO=file.mp4 it records both windows' pages itself
# (needs ffmpeg); otherwise record the screen with Cmd+Shift+5 while it runs.
set -euo pipefail
cd "$(dirname "$0")/../.."
app=/Applications/Operator.app/Contents/Helpers
chrome="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
for f in "$app/operatord" "$app/node" "$chrome"; do [ -x "$f" ] || { echo "Missing: $f"; exit 1; }; done
[ -d node_modules/playwright-core ] || npm ci --ignore-scripts --no-audit --no-fund
echo "Operator branch commit $(git rev-parse --short HEAD), started $(date)"
case " $* " in *" --try "*) COUNTDOWN=0 ;; *) if [ -z "${DEMO_VIDEO:-}" ]; then
echo "Start the recording now: Cmd+Shift+5, Record Entire Screen, Record."
for i in $(seq "${COUNTDOWN:-15}" -1 1); do printf '\rDemo starts in %2d s ' "$i"; sleep 1; done; echo
fi ;; esac
OPERATOR_DAEMON_BIN="$app/operatord" OPERATOR_CHROMIUM="$chrome" DEMO_SIZE="${DEMO_SIZE:-1440x860}" "$app/node" scripts/demo/portal.mjs "$@"
[ -n "${DEMO_VIDEO:-}${COUNTDOWN:-}" ] || echo "Finished. Stop the recording with the button in the menu bar."
