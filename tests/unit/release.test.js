// The release pipeline's pieces: version and build numbers, release notes, the signed feed it
// publishes (checked the way an installed copy checks it), and the workflow's ordering rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planVersion, changedSince } from '../../scripts/release/version.js';
import { renderNotes, readCommits } from '../../scripts/release/notes.js';
import { checkSigning, publish, verifyFeed, PRODUCT } from '../../scripts/release/manifest.js';
import { generateKeys } from '../../apps/desktop/update/crypto.js';
import { fetchManifest, selectUpdate } from '../../apps/desktop/update/manifest.js';
import { downloadUpdate } from '../../apps/desktop/update/download.js';

test('versions: a package.json bump wins, otherwise the patch goes up; nightlies sit before the next stable', () => {
  const tags = ['v13.0.0', 'v14.0.0', 'v14.0.1', 'v14.0.2-nightly.400', 'junk'];
  assert.deepEqual(planVersion({ pkgVersion: '14.0.0', tags, build: 512, channel: 'stable' }),
    { version: '14.0.2', build: 512, channel: 'stable', tag: 'v14.0.2', prerelease: false, previous: '14.0.1' });
  assert.equal(planVersion({ pkgVersion: '15.0.0', tags, build: 513, channel: 'stable' }).version, '15.0.0');
  assert.equal(planVersion({ pkgVersion: '14.0.0', tags, build: 514, channel: 'nightly' }).version, '14.0.2-nightly.514');
  assert.equal(planVersion({ pkgVersion: '15.0.0', tags, build: 514, channel: 'nightly' }).tag, 'v15.0.0-nightly.514');
  assert.equal(planVersion({ pkgVersion: '1.0.0', tags: [], build: 1, channel: 'stable' }).version, '1.0.0');
  assert.throws(() => planVersion({ pkgVersion: '14.0.0', tags, build: 0, channel: 'stable' }), /positive integer/);
  assert.throws(() => planVersion({ pkgVersion: '14.0.0-rc.1', tags, build: 5, channel: 'stable' }), /not a release version/);
  assert.throws(() => planVersion({ pkgVersion: '14.0.0', tags, build: 5, channel: 'beta' }), /unknown channel/);
  assert.equal(changedSince(null), true);
  assert.equal(changedSince('v1', () => '0'), false);
  assert.equal(changedSince('v1', () => '3'), true);
});

test('release notes list merged pull requests by title and other commits by subject', () => {
  const notes = renderNotes({
    version: '14.0.2', channel: 'stable', since: 'v14.0.1',
    commits: [
      { sha: 'a'.repeat(40), subject: 'Merge pull request #7 from anant-x/claude/updates', body: 'Automatic in-app updates\n\nlong text' },
      { sha: 'b'.repeat(40), subject: 'autopilot: announce a finished run only after its state is saved', body: '' },
      { sha: 'c'.repeat(40), subject: "Merge branch 'main' into x", body: '' },
    ],
  });
  assert.match(notes, /- Automatic in-app updates \(\[#7\]\(https:\/\/github\.com\/anant-x\/operator\/pull\/7\)\)/);
  assert.match(notes, /- autopilot: announce a finished run only after its state is saved \(bbbbbbb\)/);
  assert.doesNotMatch(notes, /Merge branch/);
  assert.match(notes, /compare\/v14\.0\.1\.\.\.v14\.0\.2/);
  assert.match(renderNotes({ version: '1.0.0-nightly.3', channel: 'nightly', commits: [] }), /Nightly build[\s\S]*Maintenance/);
  const fake = (args) => { assert.deepEqual(args.slice(0, 2), ['log', '--first-parent']); return `${'d'.repeat(40)}\x1fsubject one\x1fbody\x1e\n${'e'.repeat(40)}\x1fsubject two\x1f\x1e`; };
  assert.deepEqual(readCommits('v1', fake).map((c) => c.subject), ['subject one', 'subject two']);
});

test('the published feed is what an installed copy accepts: signature, sequence, asset, archive', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'opu-feed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keys = generateKeys();
  const archive = join(dir, 'Operator-v14-mac-arm64.zip');
  writeFileSync(archive, Buffer.from('pretend this is Operator.app'));
  const feed = join(dir, 'feed');
  const base = { dir: feed, archive, platform: 'mac-arm64', privateKey: keys.private, publicKey: keys.public, url: 'https://example.invalid/Operator-v14-mac-arm64.zip' };
  publish({ ...base, version: '14.0.1', build: 500, channel: 'stable', tag: 'v14.0.1', notes: 'first', runId: 9 });
  for (let b = 501; b <= 515; b++) publish({ ...base, version: `14.0.2-nightly.${b}`, build: b, channel: 'nightly', tag: `v14.0.2-nightly.${b}` });
  const m = verifyFeed(feed, keys.public);
  assert.equal(m.product, PRODUCT);
  assert.equal(m.sequence, 16);
  assert.equal(m.releases.filter((r) => r.channel === 'nightly').length, 10, 'nightlies are pruned to ten');
  assert.equal(m.releases.find((r) => r.channel === 'stable').ci.passed, true);
  assert.equal(JSON.parse(readFileSync(join(feed, 'history.json'), 'utf8')).length, 16, 'every publish is in the history');

  // An installed copy fetches it, picks a build and verifies the archive against it.
  const files = { '/m.json': readFileSync(join(feed, 'manifest.json')), '/m.json.sig': readFileSync(join(feed, 'manifest.json.sig')), '/a.zip': readFileSync(archive) };
  const fetchImpl = async (u) => {
    const body = files[new URL(u).pathname] ?? files['/a.zip'];
    return { ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => body, body: new Blob([body]).stream() };
  };
  const { manifest } = await fetchManifest({ url: 'https://feed.invalid/m.json', publicKey: keys.public, product: PRODUCT, fetchImpl });
  const stable = selectUpdate(manifest, { channel: 'stable', build: 400, platform: 'mac-arm64' });
  assert.equal(stable.version, '14.0.1');
  const nightly = selectUpdate(manifest, { channel: 'nightly', build: 400, platform: 'mac-arm64' });
  assert.equal(nightly.build, 515);
  const got = await downloadUpdate({ asset: nightly.asset, build: nightly.build, platform: 'mac-arm64', dest: join(dir, 'dl.zip'), publicKey: keys.public, fetchImpl });
  assert.equal(readFileSync(got.file, 'utf8'), 'pretend this is Operator.app');

  // A mismatched public key would strand every installed copy: refused before anything is written.
  assert.throws(() => publish({ ...base, publicKey: generateKeys().public, version: '14.0.3', build: 600, channel: 'stable', tag: 'v14.0.3' }), /does not belong/);
  assert.throws(() => publish({ ...base, privateKey: '', version: '14.0.3', build: 600, channel: 'stable', tag: 'v14.0.3' }), /not set/);
  assert.equal(verifyFeed(feed, keys.public).sequence, 16);
  assert.throws(() => verifyFeed(feed, generateKeys().public), /not signed/);
});

test('the release workflow publishes only after the full test suite passes', () => {
  const wf = readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8');
  const blocks = Object.fromEntries(wf.split(/\n(?=  [a-z]+:\n)/).slice(1).map((b) => [b.trim().split(':')[0], b]));
  const job = (name) => blocks[name];
  assert.match(job('verify'), /uses: \.\/\.github\/workflows\/verify\.yml/);
  assert.match(job('package'), /needs: \[plan, verify\]/);
  assert.match(job('mac'), /needs: \[plan, verify\]/);
  assert.match(job('publish'), /needs: \[plan, package, mac\]/);
  // The exact published macOS archive is downloaded and checked on a Mac before the feed offers it (18.0.1).
  assert.match(job('published'), /needs: \[plan, publish\]\n {4}runs-on: macos-latest/);
  assert.match(job('published'), /check-published-mac\.mjs[\s\S]*--release-url[\s\S]*--sha256[\s\S]*--build/);
  assert.match(job('feed'), /needs: \[plan, publish, published\]/);
  assert.doesNotMatch(wf, /OPERATOR_UPDATE_PRIVATE_KEY:\s*\$\{\{ vars\./, 'the private key is a secret, never a variable');
  assert.match(job('plan'), /name: Check release signing[\s\S]*manifest\.js check/, 'signing is checked before anything is built');
  const verify = readFileSync(new URL('../../.github/workflows/verify.yml', import.meta.url), 'utf8');
  assert.match(verify, /workflow_call:/);
  // The full suite: every file `npm test` runs, with results recorded for the acceptance gate.
  const suite = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).scripts.test.replace(/^node --test /, '');
  assert.ok(verify.includes(`bash scripts/ci-test.sh linux suite ${suite}`), 'verify runs every file npm test runs');
  assert.match(verify, /update-install\.test\.js/);
  // The acceptance gate runs after every job, even failed ones, and fails the run (so the release) when a criterion is unmet.
  assert.match(verify, /\n {2}acceptance:\n {4}needs: \[browser, app-linux, native\]\n {4}if: always\(\)/);
  assert.match(verify, /node scripts\/acceptance\.mjs --results artifacts\/results/);
});

test('release signing is checked before a build: missing, foreign and malformed keys are refused', () => {
  const a = generateKeys(), b = generateKeys();
  assert.match(checkSigning({ privateKey: a.private, publicKey: a.public }).key_id, /\S/);
  assert.equal(checkSigning({ privateKey: `${a.private}\n`, publicKey: ` ${a.public}\n` }).key_id, checkSigning({ privateKey: a.private, publicKey: a.public }).key_id, 'stray whitespace in a secret is harmless');
  assert.throws(() => checkSigning({ privateKey: '', publicKey: a.public }), /OPERATOR_UPDATE_PRIVATE_KEY is not set/);
  assert.throws(() => checkSigning({ privateKey: a.private, publicKey: undefined }), /OPERATOR_UPDATE_PUBLIC_KEY is not set/);
  assert.throws(() => checkSigning({ privateKey: a.private, publicKey: b.public }), /does not belong/);
  assert.throws(() => checkSigning({ privateKey: 'not-a-key', publicKey: a.public }), /not an Ed25519 key|does not belong/);
});
