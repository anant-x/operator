#!/usr/bin/env bash
# Runs node --test with the spec reporter on the console and the results reporter writing
# artifacts/results/<job>/<name>.jsonl, which the acceptance gate (scripts/acceptance.mjs) reads.
#
#   bash scripts/ci-test.sh JOB NAME [node --test options] FILES...
set -euo pipefail
job="$1"; name="$2"; shift 2
dir="artifacts/results/$job"
mkdir -p "$dir"
exec node --test \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=./tests/helpers/results-reporter.mjs --test-reporter-destination="$dir/$name.jsonl" \
  "$@"
