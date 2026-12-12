// Autonomous software development: failing checks on the owner's pull requests, reviews they
// were asked for, assigned issues going stale (from the GitHub connector), and local
// repositories with commits that exist only on this machine.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { basename } from 'node:path';
import { clip, DAY, fingerprint } from '../common.js';

const run = promisify(execFile);

/** Commits on the current branch not on its upstream, and how old the oldest is. */
export async function unpushed(repo) {
  const git = (args) => run('git', ['-C', repo, ...args], { timeout: 10000 }).then((r) => r.stdout.trim());
  const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const upstream = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).catch(() => null);
  const range = upstream ? `${upstream}..HEAD` : 'HEAD';
  const log = await git(['log', '--format=%ct %s', range, '-n', '50']).catch(() => '');
  const commits = log ? log.split('\n').map((l) => ({ at: Number(l.slice(0, l.indexOf(' '))) * 1000, subject: l.slice(l.indexOf(' ') + 1) })) : [];
  return { branch, upstream, commits: upstream ? commits : [], noUpstream: !upstream && commits.length > 0 };
}

export default {
  name: 'development', area: 'development', intervalMs: 30 * 60000, monitorMs: 7 * DAY,

  async detect(ctx) {
    const now = ctx.now;
    const cfg = ctx.moduleConfig('development');
    const objective = await ctx.objectiveFor('development');
    const items = await ctx.items({ status: ['open'] });
    const out = [];
    for (const it of items.filter((i) => i.source === 'github')) {
      const ext = it.external_id || '';
      if (ext.startsWith('checks:')) {
        out.push({ fingerprint: fingerprint('development', 'checks', ext), kind: 'problem', title: it.title.replace(/^Checks failing on/, 'Fix failing checks on'),
          detail: clip(it.detail || '', 600), importance: 0.7, urgency: 0.6, item_id: it.id, objective_id: objective?.id, evidence: { item: it.id, url: it.data?.url || null, external_id: ext } });
      } else if (ext.startsWith('review:')) {
        out.push({ fingerprint: fingerprint('development', 'review', ext), kind: 'problem', title: it.title, detail: clip(it.detail || '', 600), importance: 0.55,
          due_at: it.created_at + 2 * DAY, item_id: it.id, objective_id: objective?.id, evidence: { item: it.id, url: it.data?.url || null } });
      } else if (ext.startsWith('assigned:') && now - it.created_at > (cfg.staleDays ?? 14) * DAY) {
        out.push({ fingerprint: fingerprint('development', 'stale', ext), kind: 'risk', title: `Assigned for ${Math.round((now - it.created_at) / DAY)} days: ${clip(it.title, 150)}`,
          importance: 0.5, urgency: 0.3, item_id: it.id, objective_id: objective?.id, evidence: { item: it.id, url: it.data?.url || null } });
      }
    }
    for (const repo of cfg.repos || []) {
      const u = await unpushed(repo).catch(() => null);
      if (!u) continue;
      const oldest = u.commits.at(-1);
      if (oldest && now - oldest.at > (cfg.unpushedDays ?? 2) * DAY) {
        out.push({ fingerprint: fingerprint('development', 'unpushed', repo, u.branch), kind: 'risk', title: `${u.commits.length} commits on ${basename(repo)}/${u.branch} exist only on this computer`,
          detail: u.commits.slice(0, 5).map((c) => `• ${c.subject}`).join('\n'), importance: 0.6, urgency: 0.4, objective_id: objective?.id,
          evidence: { repo, branch: u.branch, upstream: u.upstream, commits: u.commits.length, oldest: oldest.at } });
      }
    }
    return out;
  },

  async plan(pb) {
    const what = pb.fingerprint.split(':')[1];
    if (what === 'checks') {
      return [{ id: 'diagnose', title: 'Diagnose the failure and prepare a fix as a patch', category: 'prepare', confidence: 0.7, risk: 0.1, value_minutes: 30,
        steps: [{ ref: 'fix', kind: 'development', goal: 'Find why the checks fail on {{evidence.url}}. Read the check runs, logs and the diff through the GitHub API with GET requests only. Write DIAGNOSIS.md with the cause and FIX.patch with a proposed change. Do not push or comment.' }],
        verify: [{ type: 'tasks' }, { type: 'file', ref: 'fix', pattern: '^DIAGNOSIS\\.md$' }],
        skill: { id: 'development.diagnose_checks', name: 'Diagnose failing CI checks', prerequisites: ['a GitHub token with read access'],
          recovery: ['If logs are not available, reproduce the failing command from the workflow file.'] } }];
    }
    if (what === 'review') {
      return [{ id: 'review', title: 'Prepare a review with risks and suggested comments', category: 'prepare', confidence: 0.75, risk: 0.05, value_minutes: 30,
        steps: [{ ref: 'review', kind: 'development', goal: 'Read the pull request {{evidence.url}} (diff and discussion, GitHub API GET requests only) and write REVIEW.md with a summary, risks and suggested review comments. Do not post anything.' }],
        verify: [{ type: 'tasks' }, { type: 'file', ref: 'review', pattern: '^REVIEW\\.md$' }],
        skill: { id: 'development.review_pr', name: 'Prepare a pull request review' } }];
    }
    if (what === 'unpushed') {
      return [{ id: 'push', title: 'Push the branch to its remote (no force)', category: 'development.push', confidence: 0.8, risk: 0.3, value_minutes: 5,
        steps: [], local: { action: 'git_push', repo: pb.evidence?.repo, branch: pb.evidence?.branch },
        verify: [{ type: 'local' }, { type: 'gone' }],
        skill: { id: 'development.push_branch', name: 'Push local commits' } }];
    }
    return [{ id: 'unblock', title: 'Summarize the issue and propose a first step', category: 'prepare', confidence: 0.7, risk: 0.05, value_minutes: 20,
      steps: [{ ref: 'issue', kind: 'development', goal: 'Read {{evidence.url}} (GitHub API GET requests only) and write NEXT_STEPS.md: what is asked, what blocks it, and a concrete first step the owner can take in under an hour.' }],
      verify: [{ type: 'tasks' }, { type: 'file', ref: 'issue', pattern: '^NEXT_STEPS\\.md$' }],
      skill: { id: 'development.unblock_issue', name: 'Unblock a stale issue' } }];
  },

  local: {
    /** git push of the current branch to its upstream: never forced, never another branch. */
    async git_push(ctx, pb, spec) {
      const u = await unpushed(spec.repo);
      if (u.branch !== spec.branch) throw Error(`the repository is on ${u.branch} now, not ${spec.branch}`);
      if (!u.upstream) throw Error('the branch has no upstream to push to');
      const [remote, ...rest] = u.upstream.split('/');
      const r = await run('git', ['-C', spec.repo, 'push', remote, `HEAD:${rest.join('/')}`], { timeout: 120000 });
      return { ok: true, detail: clip((r.stderr || r.stdout).trim(), 500) };
    },
  },
};
