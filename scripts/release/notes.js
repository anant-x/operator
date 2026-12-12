#!/usr/bin/env node
// Release notes from the changes merged since the previous release.
//   node scripts/release/notes.js --version 14.0.3 --channel stable [--since v14.0.2] [--out notes.md]
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Pure. `commits` are first-parent commits [{sha, subject, body}], newest first. */
export function renderNotes({ version, channel, commits, since = null, repo = 'anant-x/operator' }) {
  const items = [];
  for (const c of commits) {
    const pr = /^Merge pull request #(\d+) from \S+/.exec(c.subject);
    if (pr) {
      const title = (c.body || '').split('\n').map((l) => l.trim()).find(Boolean) || c.subject;
      items.push(`- ${title} ([#${pr[1]}](https://github.com/${repo}/pull/${pr[1]}))`);
    } else if (!/^Merge (branch|remote-tracking)/.test(c.subject)) {
      items.push(`- ${c.subject} (${c.sha.slice(0, 7)})`);
    }
  }
  const head = channel === 'nightly'
    ? `Nightly build of Operator ${version}. It passed every test, and Operator installs it automatically for people on the Nightly channel.`
    : `Operator ${version}. Installed copies of Operator update to it automatically.`;
  const changes = items.length ? items.join('\n') : '- Maintenance and dependency updates.';
  const range = since ? `\n\n[All changes since ${since}](https://github.com/${repo}/compare/${since}...v${version})` : '';
  return `${head}\n\n### Changes\n${changes}${range}\n`;
}

export function readCommits(since, git = (a) => execFileSync('git', a, { encoding: 'utf8' })) {
  const log = (range) => git(['log', '--first-parent', '--format=%H%x1f%s%x1f%b%x1e', ...range]);
  let raw;
  // Without the previous tag (a first release, or a shallow checkout) the latest commits stand in.
  try { raw = log(since ? [`${since}..HEAD`] : ['-n', '30', 'HEAD']); } catch { raw = log(['-n', '30', 'HEAD']); }
  return raw.split('\x1e').map((r) => r.trim()).filter(Boolean).map((r) => {
    const [sha, subject, body] = r.split('\x1f');
    return { sha, subject, body: body || '' };
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
  const since = arg('since', null) || null;
  const text = renderNotes({ version: arg('version'), channel: arg('channel', 'stable'), commits: readCommits(since), since });
  if (arg('out')) writeFileSync(arg('out'), text); else process.stdout.write(text);
}
