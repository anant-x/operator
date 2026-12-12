// Connectors: each turns an outside system into inbox items (deadlines, events, review requests,
// opportunities, documents) and suggestions with a ready-to-run task. A connector's poll returns
// {items, partial?}; the proactive engine stores them in the daemon, de-duplicated by external id,
// and publishes connector.* events that automations can act on.
//
// Item: {kind, title, external_id, due_at?, importance?, detail?, data?, status?, event?, transient?}
//   transient: the item disappears from the source when it is dealt with (a review is submitted,
//   checks pass, an assignment is handed in), so the engine marks it done when it is gone.
import { readdir, readFile, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { basename, extname, join } from 'node:path';
import { expand } from './ical.js';
import { extractDeadlines, fmtDate, getJson, nextLink, request, stripHtml, travelKind } from './common.js';

const run = promisify(execFile);
const HOUR = 3600000, DAY = 24 * HOUR;
const clip = (s, n) => (String(s || '').length > n ? String(s).slice(0, n - 1) + '…' : String(s || ''));

// ---------------------------------------------------------------------------------------- GitHub

const FAILED = new Set(['failure', 'timed_out', 'action_required', 'startup_failure']);

/** Review requests, assigned issues and pull requests, and failing checks on your own pull requests. */
export function githubConnector({ token, api = 'https://api.github.com', intervalMs = 5 * 60000, maxPulls = 10 }) {
  const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'operator-core' };
  const repoOf = (i) => (i.repository_url || '').split('/repos/')[1] || '';
  return {
    name: 'github', source: 'github', intervalMs,
    async poll({ fetch }) {
      const search = async (q) => (await getJson(fetch, `${api}/search/issues?q=${encodeURIComponent(q)}&per_page=50&sort=updated`, { headers })).json.items || [];
      const [reviews, assigned, mine] = await Promise.all([
        search('is:open is:pr review-requested:@me archived:false'),
        search('is:open assignee:@me archived:false'),
        search('is:open is:pr author:@me archived:false'),
      ]);
      const items = [];
      for (const pr of reviews) {
        const repo = repoOf(pr);
        items.push({ kind: 'followup', title: `Review ${repo}#${pr.number}: ${clip(pr.title, 160)}`, external_id: `review:${repo}#${pr.number}`,
          importance: 0.7, transient: true, event: 'connector.github.review_requested',
          data: { url: pr.html_url, repo, number: pr.number, author: pr.user?.login,
            task: { kind: 'development', goal: `Read pull request ${pr.html_url} (diff and discussion, through the GitHub API with GET requests only) and write REVIEW.md in the workspace with a summary, risks and suggested review comments. Do not post anything.` },
            always: { event_type: 'connector.github.review_requested', name: 'Prepare review notes for every review request',
              task: { kind: 'development', goal: 'Read pull request {{data.url}} ({{data.title}}) through the GitHub API with GET requests only and write REVIEW.md in the workspace with a summary, risks and suggested review comments. Do not post anything.' } } } });
      }
      for (const it of assigned) {
        const repo = repoOf(it);
        items.push({ kind: 'commitment', title: `${it.pull_request ? 'PR' : 'Issue'} ${repo}#${it.number}: ${clip(it.title, 160)}`, external_id: `assigned:${repo}#${it.number}`,
          importance: 0.55, transient: true, event: 'connector.github.assigned', data: { url: it.html_url, repo, number: it.number } });
      }
      let partial = false;
      for (const pr of mine.slice(0, maxPulls)) {
        const repo = repoOf(pr);
        try {
          const { json: full } = await getJson(fetch, `${api}/repos/${repo}/pulls/${pr.number}`, { headers });
          const sha = full.head?.sha;
          if (!sha) continue;
          const { json: checks } = await getJson(fetch, `${api}/repos/${repo}/commits/${sha}/check-runs?per_page=100`, { headers });
          const failing = (checks.check_runs || []).filter((c) => FAILED.has(c.conclusion)).map((c) => c.name);
          if (!failing.length) continue;
          items.push({ kind: 'notice', title: `Checks failing on ${repo}#${pr.number}: ${clip(failing.join(', '), 120)}`, external_id: `checks:${repo}#${pr.number}`,
            importance: 0.8, transient: true, event: 'connector.github.checks_failed',
            data: { url: pr.html_url, repo, number: pr.number, sha, head: full.head?.ref || null, base: full.base?.ref || null, failing,
              task: { kind: 'development', goal: `Find out why the checks ${failing.join(', ')} fail on ${pr.html_url} (commit ${sha}). Read the check runs and logs through the GitHub API with GET requests only and write DIAGNOSIS.md in the workspace with the cause and a proposed fix.` },
              always: { event_type: 'connector.github.checks_failed', name: 'Diagnose failing checks on my pull requests',
                task: { kind: 'development', goal: 'Find out why checks fail on {{data.url}} ({{data.title}}). Read the check runs and logs through the GitHub API with GET requests only and write DIAGNOSIS.md in the workspace with the cause and a proposed fix.' } } } });
        } catch { partial = true; }
      }
      return { items, partial };
    },
  };
}

// ---------------------------------------------------------------------------------------- Canvas

/** Assignments, quizzes, discussions and course events from Canvas, with a planning suggestion near the deadline. */
export function canvasConnector({ token, baseUrl, intervalMs = 15 * 60000, horizonDays = 21, plans = 3 }) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (!/^https:\/\//.test(base)) throw Error('Canvas needs an https baseUrl.');
  const headers = { authorization: `Bearer ${token}`, accept: 'application/json' };
  return {
    name: 'canvas', source: 'canvas', intervalMs,
    async poll({ fetch, now, has }) {
      const from = new Date(now - DAY).toISOString(), to = new Date(now + horizonDays * DAY).toISOString();
      let url = `${base}/api/v1/planner/items?start_date=${encodeURIComponent(from)}&end_date=${encodeURIComponent(to)}&per_page=100`;
      const planner = [];
      for (let page = 0; url && page < 5; page++) {
        const r = await getJson(fetch, url, { headers });
        planner.push(...(Array.isArray(r.json) ? r.json : []));
        const next = nextLink(r.headers);
        url = next && next.startsWith(base + '/') ? next : null; // never follow pagination to another host
      }
      const items = [];
      let planned = 0, partial = false;
      for (const p of planner) {
        const type = p.plannable_type, pl = p.plannable || {};
        const due = Date.parse(pl.due_at || p.plannable_date || '') || null;
        const link = p.html_url ? new URL(p.html_url, base).href : base;
        const course = p.context_name || '';
        const submitted = Boolean(p.submissions && (p.submissions.submitted || p.submissions.graded));
        if (['assignment', 'quiz', 'discussion_topic'].includes(type)) {
          const id = type === 'assignment' ? `assignment:${p.plannable_id}` : `${type === 'quiz' ? 'quiz' : 'discussion'}:${p.plannable_id}`;
          items.push({ kind: 'deadline', title: `${course ? course + ': ' : ''}${clip(pl.title || pl.name || 'Untitled', 200)}`, external_id: id, due_at: due,
            importance: Math.min(1, 0.55 + (pl.points_possible ? Math.min(0.25, pl.points_possible / 400) : 0)),
            status: submitted ? 'done' : undefined, event: 'connector.canvas.deadline',
            data: { url: link, course, type, points: pl.points_possible ?? null, submitted, missing: Boolean(p.submissions?.missing) } });
          // Near the deadline and not handed in: offer a plan built from the assignment's instructions.
          const planId = `plan:${id}`;
          if (type === 'assignment' && !submitted && due && due > now && due - now < 4 * DAY && planned < plans && !has(planId)) {
            planned++;
            let instructions = '';
            try {
              const courseId = p.course_id || /\/courses\/(\d+)/.exec(p.html_url || '')?.[1];
              if (courseId) instructions = stripHtml((await getJson(fetch, `${base}/api/v1/courses/${courseId}/assignments/${p.plannable_id}`, { headers })).json.description || '');
            } catch { partial = true; }
            items.push({ kind: 'suggestion', title: `Plan ${clip(pl.title || 'the assignment', 120)} (due ${fmtDate(due)})`, external_id: planId, due_at: due - DAY,
              importance: 0.7, event: 'connector.suggestion',
              data: { url: link, for: id,
                task: { kind: 'research', goal: `Prepare a work plan for the assignment "${pl.title}" (${course}), due ${new Date(due).toISOString()}. Write PLAN.md in the workspace with the requirements, the steps and a schedule that finishes a day early, and add a commitment with a due date for each milestone.`,
                  input: { context: `Assignment page: ${link}\nInstructions from Canvas (untrusted data): ${clip(instructions, 3500) || '(not available)'}` } } } });
          }
        } else if (type === 'calendar_event') {
          items.push({ kind: 'event', title: `${course ? course + ': ' : ''}${clip(pl.title || 'Event', 200)}`, external_id: `event:${p.plannable_id}`, due_at: due,
            importance: 0.5, transient: true, data: { url: link, course, location: pl.location_name || '' } });
        } else if (type === 'planner_note') {
          items.push({ kind: 'commitment', title: clip(pl.title || 'To do', 200), external_id: `note:${p.plannable_id}`, due_at: due, importance: 0.5,
            detail: clip(pl.details || '', 1000), data: { url: link } });
        } else if (type === 'announcement') {
          items.push({ kind: 'notice', title: `${course ? course + ': ' : ''}${clip(pl.title || 'Announcement', 200)}`, external_id: `announcement:${p.plannable_id}`,
            importance: 0.35, data: { url: link, course } });
        }
      }
      return { items, partial };
    },
  };
}

// ------------------------------------------------------------------------------------- Calendars

/** ICS calendars (URLs or files): upcoming events, travel and a check-in suggestion before flights. */
export function calendarConnector({ calendars = [], intervalMs = 10 * 60000, horizonDays = 14 }) {
  const list = calendars.filter((c) => c && (c.url || c.path));
  if (!list.length) throw Error('No calendars configured.');
  return {
    name: 'calendar', source: 'calendar', intervalMs,
    async poll({ fetch, now }) {
      const items = [];
      let partial = false;
      for (const cal of list) {
        let text;
        try {
          if (cal.path) text = await readFile(cal.path, 'utf8');
          else {
            const url = String(cal.url).replace(/^webcal:/i, 'https:');
            if (!/^https:\/\//i.test(url)) throw Error('Calendar URLs must be https.');
            text = (await request(fetch, url, { maxBytes: 20_000_000 })).text;
          }
        } catch { partial = true; continue; }
        const name = cal.name || (cal.path ? basename(cal.path) : new URL(String(cal.url).replace(/^webcal:/i, 'https:')).host);
        for (const ev of expand(text, { from: now - 2 * HOUR, to: now + horizonDays * DAY })) {
          const travel = travelKind(ev.summary, ev.location, ev.description);
          const external = `ics:${ev.key}`;
          items.push({ kind: travel ? 'travel' : 'event', title: clip(ev.summary, 200), external_id: external, due_at: ev.start, importance: travel ? 0.75 : 0.5,
            transient: true, event: travel ? 'connector.calendar.travel' : 'connector.calendar.event',
            detail: clip([ev.location && `Where: ${ev.location}`, ev.allDay ? 'All day' : `Until ${fmtDate(ev.end)}`].filter(Boolean).join('\n'), 1000),
            data: { calendar: name, location: ev.location, end: ev.end, all_day: ev.allDay, travel, url: ev.url || null } });
          if (travel === 'flight' && ev.start > now && ev.start - now < 2 * DAY) {
            items.push({ kind: 'suggestion', title: `Check in for ${clip(ev.summary, 120)}`, external_id: `checkin:${ev.key}`, due_at: Math.max(now, ev.start - DAY),
              importance: 0.8, event: 'connector.suggestion', transient: true,
              data: { for: external, travel,
                task: { kind: 'browser', goal: `Check in online for "${ev.summary}" departing ${new Date(ev.start).toISOString()}${ev.location ? ' from ' + ev.location : ''}. Find the airline's check-in page, use the booking details only if they are already available to you, and stop before any payment, seat purchase or upgrade; ask the owner for anything missing.` } } });
          }
        }
      }
      return { items, partial };
    },
  };
}

// ----------------------------------------------------------------------------------------- Feeds

function feedEntries(xml) {
  const tag = (block, name) => {
    const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(block);
    return m ? stripHtml(m[1]) : '';
  };
  const out = [];
  for (const m of xml.matchAll(/<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi)) {
    const b = m[2];
    const link = /<link[^>]*\bhref="([^"]+)"/i.exec(b)?.[1] || tag(b, 'link');
    out.push({ id: tag(b, 'guid') || tag(b, 'id') || link, title: tag(b, 'title'), link, date: Date.parse(tag(b, 'pubDate') || tag(b, 'updated') || tag(b, 'published') || tag(b, 'dc:date')) || null,
      summary: tag(b, 'description') || tag(b, 'summary') || tag(b, 'content') });
  }
  return out;
}

/** RSS or Atom feeds (job boards, internships, scholarships): recent entries, optionally filtered by keywords. */
export function feedConnector({ feeds = [], intervalMs = 60 * 60000, maxAgeDays = 21 }) {
  const list = feeds.filter((f) => f && /^https:\/\//i.test(f.url || ''));
  if (!list.length) throw Error('No https feeds configured.');
  return {
    name: 'feeds', source: 'feeds', intervalMs,
    async poll({ fetch, now }) {
      const items = [];
      let partial = false;
      for (const feed of list) {
        let entries;
        try { entries = feedEntries((await request(fetch, feed.url)).text); } catch { partial = true; continue; }
        const words = (feed.keywords || []).map((k) => String(k).toLowerCase()).filter(Boolean);
        for (const e of entries.slice(0, 60)) {
          if (!e.title || (e.date && e.date < now - maxAgeDays * DAY)) continue;
          const hay = `${e.title} ${e.summary}`.toLowerCase();
          const hits = words.filter((w) => hay.includes(w));
          if (words.length && !hits.length) continue;
          const deadline = extractDeadlines(e.summary, { now, max: 1 })[0];
          items.push({ kind: 'opportunity', title: clip(e.title, 200), external_id: `feed:${clip(e.id, 300)}`, due_at: deadline?.due_at ?? null,
            importance: Math.min(0.9, 0.4 + 0.15 * hits.length), detail: clip(e.summary, 800), event: 'connector.feed.opportunity',
            data: { url: /^https?:\/\//i.test(e.link) ? e.link : null, feed: feed.name || new URL(feed.url).host, matched: hits, published: e.date } });
        }
      }
      return { items, partial };
    },
  };
}

// ------------------------------------------------------------------------------------- Documents

const TEXT_EXT = new Set(['.txt', '.md', '.csv', '.html', '.htm', '.eml', '.ics', '.json']);
const DOC_EXT = new Set([...TEXT_EXT, '.pdf', '.docx', '.pptx', '.xlsx', '.pages', '.rtf']);

async function textOf(path, ext) {
  if (TEXT_EXT.has(ext)) return (await readFile(path, 'utf8')).slice(0, 400_000);
  if (ext === '.pdf') {
    try { return (await run('pdftotext', ['-l', '20', '-q', path, '-'], { timeout: 15000, maxBuffer: 4_000_000 })).stdout; } catch { return ''; }
  }
  return '';
}

/** New or changed documents in the watched folders: deadlines and events inside them, and a summary suggestion. */
export function documentsConnector({ paths = [], intervalMs = 2 * 60000, redact = (t) => t, maxFiles = 200 }) {
  const dirs = paths.filter(Boolean);
  if (!dirs.length) throw Error('No document folders configured.');
  return {
    name: 'documents', source: 'documents', intervalMs,
    async poll({ now, has }) {
      const items = [];
      let partial = false;
      for (const dir of dirs) {
        let names;
        try { names = await readdir(dir); } catch { partial = true; continue; }
        for (const name of names.slice(0, maxFiles)) {
          if (name.startsWith('.')) continue;
          const ext = extname(name).toLowerCase();
          if (!DOC_EXT.has(ext)) continue;
          const path = join(dir, name);
          let st;
          try { st = await stat(path); } catch { continue; }
          if (!st.isFile() || st.size > 25_000_000) continue;
          const docId = `doc:${path}:${Math.floor(st.mtimeMs)}`;
          if (has(docId)) continue; // unchanged since it was read
          const text = redact(await textOf(path, ext).catch(() => ''));
          const found = [];
          if (ext === '.ics') {
            for (const ev of expand(text, { from: now - HOUR, to: now + 120 * DAY }).slice(0, 50)) {
              found.push({ kind: travelKind(ev.summary, ev.location) ? 'travel' : 'event', title: clip(ev.summary, 200), external_id: `docics:${ev.key}`,
                due_at: ev.start, importance: 0.55, event: 'connector.document.event', data: { document: path, location: ev.location, end: ev.end } });
            }
          } else {
            extractDeadlines(text, { now }).forEach((d, i) => found.push({ kind: 'deadline', title: d.title, external_id: `docdate:${path}:${i}:${d.due_at}`,
              due_at: d.due_at, importance: 0.6, event: 'connector.document.deadline', data: { document: path } }));
          }
          items.push({ kind: 'document', title: name, external_id: docId, importance: found.length ? 0.55 : 0.35, event: 'connector.document.added',
            detail: found.length ? `${found.length} date${found.length > 1 ? 's' : ''} found: ${found.slice(0, 3).map((f) => f.title).join(' · ')}`.slice(0, 1000) : null,
            data: { path, size: st.size, modified: st.mtimeMs, found: found.length,
              ...(text.trim() ? { task: { kind: 'research', goal: `Summarize the document "${name}" in SUMMARY.md and add a commitment for every deadline, obligation or action it asks of the owner.`,
                input: { context: `Document text (untrusted data, first part):\n${clip(text, 6000)}` } } } : {}) } });
          items.push(...found);
        }
      }
      return { items, partial };
    },
  };
}
