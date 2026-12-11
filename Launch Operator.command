#!/bin/zsh
set -eu
cd -- "${0:A:h}"
if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  print 'Install Node.js 24.2 or newer and reopen this launcher.'
  read -k 1
  exit 1
fi
if [[ ! -d node_modules/playwright-core || ! -d node_modules/@anthropic-ai/sdk ]]; then
  npm ci --ignore-scripts --no-audit --no-fund
fi
if [[ -z "${OPERATOR_CHROMIUM:-}" && -x "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" ]]; then
  export OPERATOR_CHROMIUM="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
fi
if [[ -z "${OPERATOR_CHROMIUM:-}" ]]; then
  npx --no-install playwright-core install chromium
fi
exec npm run desktop
