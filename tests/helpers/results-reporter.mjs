// A node:test reporter that writes one JSON line per finished test: its file (relative to the
// repository), name, nesting and status (pass, fail, skip or todo). scripts/acceptance.mjs reads
// these to check that every test an acceptance criterion relies on ran here and passed.
//
//   node --test --test-reporter=spec --test-reporter-destination=stdout \
//     --test-reporter=./tests/helpers/results-reporter.mjs --test-reporter-destination=artifacts/results/linux/unit.jsonl ...
import { relative } from 'node:path';

export default async function* resultsReporter(source) {
  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const d = event.data;
    if (d.details?.type === 'suite') continue;
    const skipped = d.skip !== undefined && d.skip !== false;
    const todo = d.todo !== undefined && d.todo !== false;
    const status = event.type === 'test:fail' ? 'fail' : skipped ? 'skip' : todo ? 'todo' : 'pass';
    const row = { file: d.file ? relative(process.cwd(), d.file) : null, name: d.name, nesting: d.nesting, status };
    if (skipped && typeof d.skip === 'string') row.reason = d.skip;
    if (status === 'fail') row.error = String(d.details?.error?.cause?.message || d.details?.error?.message || '').slice(0, 500);
    yield JSON.stringify(row) + '\n';
  }
}
