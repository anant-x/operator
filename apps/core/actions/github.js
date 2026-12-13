// GitHub actions: read pull requests, CI results and failure logs; give a development agent an
// isolated working copy of a repository; push its fix and open a pull request; comment. Pushes go
// to Operator's own branches, or to the head branch of a pull request the owner authored, and are
// never forced; the token is handed to git by the harness through its environment, never on a
// command line, in a remote URL or to the model.
import { execFile } from 'node:child_process';
import { mkdir, rm, stat } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { ApiError, requestJson } from './http.js';

const S = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
// owner/name as GitHub allows them: no "." or ".." segments that would climb out of /repos/.
const REPO = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9-]*/(?!\\.\\.?$)[\\w.-]+$', maxLength: 140 };
const BRANCH = { type: 'string', pattern: '^(?!-)(?!.*\\.\\.)[\\w./-]{1,120}$' };
const FAILED = new Set(['failure', 'timed_out', 'action_required', 'startup_failure', 'cancelled']);

export class GitHub {
  constructor({ credentials, fetch: fetchImpl, home, api = 'https://api.github.com', gitBase = 'https://github.com', pushToOwnPullRequests = true,
    branchPrefix = 'operator/', exec = promisify(execFile), commitName = 'Operator' }) {
    Object.assign(this, { credentials, fetch: fetchImpl, home, api: api.replace(/\/+$/, ''), gitBase: gitBase.replace(/\/+$/, ''), pushToOwnPullRequests, branchPrefix, exec, commitName });
    this.login = null;
  }

  async req(method, path, body, { raw = false } = {}) {
    const token = await this.credentials.github();
    const r = await requestJson(this.fetch, `${this.api}${path}`, { method, body, raw, label: 'GitHub',
      headers: { authorization: `Bearer ${token}`, accept: raw ? 'text/plain' : 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'operator-core' } });
    return raw ? r.text : r.json;
  }

  async me() {
    if (!this.login) { const u = await this.req('GET', '/user'); this.login = { login: u.login, id: u.id }; }
    return this.login;
  }

  async pull(repo, number) {
    const p = await this.req('GET', `/repos/${repo}/pulls/${number}`);
    const me = await this.me();
    return { number: p.number, url: p.html_url, state: p.state, merged: Boolean(p.merged), draft: Boolean(p.draft), title: p.title,
      author: p.user?.login, mine: p.user?.login === me.login, head: { ref: p.head?.ref, sha: p.head?.sha, repo: p.head?.repo?.full_name },
      base: { ref: p.base?.ref, repo: p.base?.repo?.full_name } };
  }

  async sha(repo, ref) {
    if (/^[0-9a-f]{40}$/.test(ref)) return ref;
    const c = await this.req('GET', `/repos/${repo}/commits/${encodeURIComponent(ref)}`);
    return c.sha;
  }

  /** CI for a commit: every check run and commit status, summed up. */
  async ci(repo, ref) {
    const sha = await this.sha(repo, ref);
    const [checks, status] = await Promise.all([
      this.req('GET', `/repos/${repo}/commits/${sha}/check-runs?per_page=100`),
      this.req('GET', `/repos/${repo}/commits/${sha}/status`).catch(() => ({ statuses: [] })),
    ]);
    const runs = (checks.check_runs || []).map((c) => ({ id: c.id, name: c.name, status: c.status, conclusion: c.conclusion, url: c.html_url }));
    for (const s of status.statuses || []) runs.push({ id: null, name: s.context, status: s.state === 'pending' ? 'in_progress' : 'completed', conclusion: s.state === 'success' ? 'success' : s.state === 'pending' ? null : 'failure', url: s.target_url });
    let state = 'none';
    if (runs.length) state = runs.some((r) => r.status !== 'completed') ? 'pending' : runs.some((r) => FAILED.has(r.conclusion)) ? 'failure' : 'success';
    return { sha, state, runs };
  }

  /** The failing checks of a commit with their summaries and the end of their logs. */
  async failures(repo, ref, { tail = 4000 } = {}) {
    const { sha, runs } = await this.ci(repo, ref);
    const out = [];
    for (const r of runs.filter((x) => FAILED.has(x.conclusion)).slice(0, 5)) {
      let summary = '', log = '';
      if (r.id) {
        const c = await this.req('GET', `/repos/${repo}/check-runs/${r.id}`).catch(() => null);
        summary = [c?.output?.title, c?.output?.summary, c?.output?.text].filter(Boolean).join('\n').slice(0, 2000);
        // For GitHub Actions the check run id is the job id; its log is plain text.
        log = await this.req('GET', `/repos/${repo}/actions/jobs/${r.id}/logs`, undefined, { raw: true }).catch(() => '');
      }
      out.push({ name: r.name, conclusion: r.conclusion, url: r.url, summary, log_tail: String(log).slice(-tail) });
    }
    return { sha, failing: out };
  }

  // -------------------------------------------------------------------------------- git

  remote(repo) { return `${this.gitBase}/${repo}.git`; }

  async git(args, { cwd, auth = false, timeout = 300000 } = {}) {
    const env = { PATH: process.env.PATH, HOME: this.home, GIT_TERMINAL_PROMPT: '0', LANG: 'C' };
    if (auth && /^https:/.test(this.gitBase)) {
      const token = await this.credentials.github();
      Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader',
        GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` });
    }
    try {
      const r = await this.exec('git', args, { cwd, env, timeout, maxBuffer: 16 * 1024 * 1024 });
      return String(r.stdout).trim();
    } catch (e) {
      const msg = String(e.stderr || e.message).replace(/basic [A-Za-z0-9+/=]+/g, 'basic [redacted]').trim().slice(-800);
      throw new ApiError(`git ${args[0]} failed: ${msg}`, { uncertain: args[0] === 'push' && /timed out|Connection|reset/i.test(msg) });
    }
  }

  /** An isolated working copy of `repo` at `base`, on local branch `branch`, inside `dir`. */
  async workingCopy(repo, { dir, base, branch }) {
    if (await stat(join(dir, '.git')).catch(() => null)) {
      await this.git(['fetch', '--quiet', 'origin'], { cwd: dir, auth: true });
    } else {
      await rm(dir, { recursive: true, force: true });
      await mkdir(dir, { recursive: true });
      await this.git(['clone', '--quiet', '--filter=blob:none', '--no-checkout', this.remote(repo), dir], { auth: true });
    }
    const start = /^[0-9a-f]{40}$/.test(base) ? base : `origin/${base}`;
    await this.git(['checkout', '--quiet', '-B', branch, start], { cwd: dir });
    const me = await this.me().catch(() => null);
    await this.git(['config', 'user.name', this.commitName], { cwd: dir });
    await this.git(['config', 'user.email', me ? `${me.id}+${me.login}@users.noreply.github.com` : 'operator@users.noreply.github.com'], { cwd: dir });
    return { dir, branch, base_sha: await this.git(['rev-parse', 'HEAD'], { cwd: dir }) };
  }

  async commitAll(dir, message) {
    await this.git(['add', '--all'], { cwd: dir });
    const changed = await this.git(['status', '--porcelain'], { cwd: dir });
    if (changed) await this.git(['commit', '--quiet', '-m', message], { cwd: dir });
    return this.git(['rev-parse', 'HEAD'], { cwd: dir });
  }

  async remoteBranch(repo, branch) {
    const r = await this.req('GET', `/repos/${repo}/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`).catch((e) => { if (e.status === 404) return null; throw e; });
    return r?.object?.sha || null;
  }

  async openPullFor(repo, branch) {
    const [owner] = repo.split('/');
    const list = await this.req('GET', `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`);
    return list[0] || null;
  }

  /** Whether Operator may push to `branch`: its own branches, or the head of an open pull request the owner wrote. */
  async pushTarget(repo, branch) {
    if (branch.startsWith(this.branchPrefix)) return { ok: true, why: 'an Operator branch' };
    if (!this.pushToOwnPullRequests) return { ok: false, why: `only ${this.branchPrefix}* branches (pushToOwnPullRequests is off)` };
    const pr = await this.openPullFor(repo, branch);
    if (!pr) return { ok: false, why: `${branch} is not Operator's and is not the head of an open pull request` };
    const me = await this.me();
    if (pr.user?.login !== me.login) return { ok: false, why: `pull request #${pr.number} was written by ${pr.user?.login}, not the owner` };
    return { ok: true, why: `the owner's pull request #${pr.number}`, pr: pr.number };
  }
}

/** A path inside the task workspace (refuses anything outside it). */
function inside(workspace, p) {
  if (!workspace) throw new ApiError('this action needs a task workspace');
  const full = resolve(workspace, String(p || 'repo'));
  const rel = relative(workspace, full);
  if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw new ApiError('the working copy must be a folder inside the task workspace');
  return full;
}

export function githubActions() {
  return [
    { name: 'github.pull', connector: 'github', read: true, input: S({ repo: REPO, number: { type: 'integer', minimum: 1 } }),
      description: 'A pull request: state, author, whether the owner wrote it, head and base branches and commits.',
      run: (gh, i) => gh.pull(i.repo, i.number) },
    { name: 'github.ci_status', connector: 'github', read: true, input: S({ repo: REPO, ref: { type: 'string', maxLength: 200 } }),
      description: 'CI for a commit, branch or tag: overall state (success, failure, pending, none) and every check.',
      run: (gh, i) => gh.ci(i.repo, i.ref) },
    { name: 'github.failed_logs', connector: 'github', read: true, input: S({ repo: REPO, ref: { type: 'string', maxLength: 200 } }),
      description: 'The failing checks of a commit or branch, with their summaries and the end of their logs: what to read to diagnose a failure.',
      run: (gh, i) => gh.failures(i.repo, i.ref) },
    {
      name: 'github.working_copy', connector: 'github', read: true,
      input: S({ repo: REPO, base: { type: 'string', maxLength: 200 }, branch: BRANCH, dir: { type: 'string', maxLength: 60, pattern: '^[\\w.-]+$' } }, ['repo', 'base', 'branch']),
      description: 'Clones the repository into a folder of your workspace (default "repo") at `base` (a branch or commit) on a local branch, for you to edit and test with run_command. Nothing leaves the computer until github.push_branch.',
      run: (gh, i, _r, env) => gh.workingCopy(i.repo, { dir: inside(env?.workspace, i.dir || 'repo'), base: i.base, branch: i.branch }),
    },
    {
      name: 'github.push_branch', connector: 'github',
      input: S({ repo: REPO, branch: BRANCH, message: { type: 'string', maxLength: 2000 }, dir: { type: 'string', maxLength: 60, pattern: '^[\\w.-]+$' } }, ['repo', 'branch', 'message']),
      description: 'Commits everything changed in your working copy and pushes it to `branch` (never forced). Allowed for Operator\'s own operator/* branches and the head branch of a pull request the owner wrote. Verified by reading the branch back from GitHub.',
      async authorize(gh, i) {
        const t = await gh.pushTarget(i.repo, i.branch);
        if (!t.ok) throw new ApiError(`Operator does not push to ${i.branch}: ${t.why}`);
        return { category: 'code.push', domain: 'github.com', summary: `Push a fix to ${i.repo} ${i.branch} (${t.why}): ${i.message.split('\n')[0]}` };
      },
      key: (i) => ({ repo: i.repo, branch: i.branch, message: i.message }),
      async run(gh, i, _r, env) {
        const dir = inside(env?.workspace, i.dir || 'repo');
        const sha = await gh.commitAll(dir, i.message);
        await gh.git(['push', '--quiet', 'origin', `HEAD:refs/heads/${i.branch}`], { cwd: dir, auth: true });
        return { repo: i.repo, branch: i.branch, sha };
      },
      async verify(gh, i, r) {
        const remote = await gh.remoteBranch(i.repo, i.branch);
        return { ok: Boolean(r?.sha) && remote === r.sha, detail: remote === r?.sha ? `${i.branch} is at ${r.sha.slice(0, 12)} on GitHub` : `GitHub has ${i.branch} at ${remote || 'nothing'}, not ${r?.sha}`,
          evidence: { branch: i.branch, sha: remote } };
      },
      async reconcile(gh, i, _r) {
        const remote = await gh.remoteBranch(i.repo, i.branch);
        return remote ? { outcome: 'happened', result: { repo: i.repo, branch: i.branch, sha: remote }, evidence: `branch at ${remote}` } : { outcome: 'not_happened', evidence: 'no such branch on GitHub' };
      },
    },
    {
      name: 'github.create_pull_request', connector: 'github',
      input: S({ repo: REPO, head: BRANCH, base: BRANCH, title: { type: 'string', maxLength: 250 }, body: { type: 'string', maxLength: 20000 }, draft: { type: 'boolean' } }, ['repo', 'head', 'base', 'title', 'body']),
      description: 'Opens a pull request from an Operator branch you pushed. Verified by reading it back (open, at the pushed commit).',
      async authorize(gh, i) {
        if (!i.head.startsWith(gh.branchPrefix)) throw new ApiError(`pull requests come from Operator's own ${gh.branchPrefix}* branches`);
        return { category: 'code.pr', domain: 'github.com', summary: `Open a pull request on ${i.repo}: ${i.title} (${i.head} → ${i.base})` };
      },
      key: (i) => ({ repo: i.repo, head: i.head, base: i.base }),
      async run(gh, i) {
        const existing = await gh.openPullFor(i.repo, i.head);
        const p = existing || await gh.req('POST', `/repos/${i.repo}/pulls`, { title: i.title, head: i.head, base: i.base, body: `${i.body}\n\n_Opened by Operator._`, draft: Boolean(i.draft) });
        return { repo: i.repo, number: p.number, url: p.html_url, head_sha: p.head?.sha };
      },
      async verify(gh, i, r) {
        const p = await gh.pull(i.repo, r.number);
        const head = await gh.remoteBranch(i.repo, i.head);
        const ok = p.state === 'open' && p.head.ref === i.head && p.head.sha === head;
        return { ok, detail: ok ? `pull request #${p.number} is open at ${p.head.sha.slice(0, 12)}` : `pull request #${r.number} is ${p.state} at ${p.head.sha}`, evidence: { number: p.number, url: p.url, head_sha: p.head.sha } };
      },
      async reconcile(gh, i) {
        const p = await gh.openPullFor(i.repo, i.head);
        return p ? { outcome: 'happened', result: { repo: i.repo, number: p.number, url: p.html_url, head_sha: p.head?.sha }, evidence: `#${p.number}` } : { outcome: 'not_happened', evidence: 'no open pull request from that branch' };
      },
    },
    {
      name: 'github.comment', connector: 'github',
      input: S({ repo: REPO, number: { type: 'integer', minimum: 1 }, body: { type: 'string', maxLength: 10000 } }),
      description: 'Comments on an issue or pull request. Verified by reading the comment back.',
      authorize: (gh, i) => ({ category: 'send', domain: 'github.com', summary: `Comment on ${i.repo}#${i.number}: ${i.body.slice(0, 160)}` }),
      async run(gh, i) {
        const c = await gh.req('POST', `/repos/${i.repo}/issues/${i.number}/comments`, { body: i.body });
        return { id: c.id, url: c.html_url };
      },
      async verify(gh, i, r) {
        const c = await gh.req('GET', `/repos/${i.repo}/issues/comments/${r.id}`);
        return { ok: c.body === i.body, detail: `comment ${r.id} is on ${i.repo}#${i.number}`, evidence: { url: c.html_url } };
      },
      async reconcile(gh, i) {
        const me = await gh.me();
        const list = await gh.req('GET', `/repos/${i.repo}/issues/${i.number}/comments?per_page=100`);
        const c = list.find((x) => x.user?.login === me.login && x.body === i.body);
        return c ? { outcome: 'happened', result: { id: c.id, url: c.html_url } } : { outcome: 'not_happened' };
      },
    },
  ];
}
