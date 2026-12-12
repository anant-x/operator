// Financial organization and expense intelligence, from the bank and card statements the owner
// exports (CSV files in the folders listed in connectors.json → intelligence.finance.statements)
// and from bills in the inbox: duplicate charges, subscriptions and their price rises,
// subscriptions worth reviewing, unusual charges and bills coming due. Savings are recorded only
// when they show up in the statements (a refund, a subscription that stopped charging).
//
// Where Gmail is connected, a duplicate charge gets a refund request sent to the merchant (the
// owner's policy sees the message first); the problem is resolved only when the refund appears on
// a statement, and that refund is the confirmed saving. Where the owner allows subscription
// changes, a price rise or a subscription worth reviewing is compared and then downgraded or
// cancelled in the owner's browser, after the owner approves that change; it is resolved when
// the next charge is lower or a full billing cycle passes without one. Paying is never automatic.
import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { clip, DAY, fingerprint, hash } from '../common.js';

const BILL = /\b(invoice|bill|payment due|amount due|statement balance|renewal notice|due date)\b/i;

/** RFC 4180-ish CSV: quoted fields, doubled quotes, commas and newlines inside quotes. */
export function parseCsv(text) {
  const rows = [];
  const head = text.slice(0, text.indexOf('\n') >>> 0 || 2000);
  const delim = head.split(';').length > head.split(',').length ? ';' : ',';
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; } else if (ch === '"') quoted = false; else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delim) { row.push(field); field = ''; } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((f) => f.trim())) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((f) => f.trim())) rows.push(row);
  return rows;
}

const money = (s) => {
  if (s == null) return null;
  let t = String(s).trim();
  if (!t) return null;
  const neg = /^\(.*\)$/.test(t) || /^-/.test(t) || /-$/.test(t);
  t = t.replace(/[()\s$€£¥]/g, '').replace(/-/g, '');
  if (/,\d{2}$/.test(t) && !/\.\d{2}$/.test(t)) t = t.replace(/\./g, '').replace(',', '.'); else t = t.replace(/,/g, '');
  const n = Number(t);
  return Number.isFinite(n) ? (neg ? -n : n) : null;
};

const SLASHED = /^(\d{1,2})[/.](\d{1,2})[/.](\d{2,4})$/;

/** A statement writes every date the same way: day-first if any first part cannot be a month. */
function dateOrder(values) {
  for (const v of values) {
    const m = SLASHED.exec(String(v || '').trim());
    if (m && +m[1] > 12) return 'dmy';
    if (m && +m[2] > 12) return 'mdy';
  }
  return 'mdy';
}

function parseDate(s, order = 'mdy') {
  const t = String(s || '').trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]);
  m = SLASHED.exec(t);
  if (m) {
    const y = +m[3] < 100 ? 2000 + +m[3] : +m[3];
    const [mo, d] = order === 'dmy' ? [+m[2], +m[1]] : [+m[1], +m[2]];
    return mo >= 1 && mo <= 12 && d >= 1 && d <= 31 ? Date.UTC(y, mo - 1, d) : null;
  }
  const p = Date.parse(t);
  return Number.isFinite(p) ? p : null;
}

/** Merchant names without card numbers, dates and reference codes: "SPOTIFY P1A2B3 STOCKHOLM" → "spotify stockholm". */
export const merchantOf = (s) => String(s || '').toLowerCase().replace(/\b(pos|purchase|debit|card|visa|mastercard|recurring|payment|ach|online|www|com)\b/g, ' ')
  .replace(/[*#]/g, ' ').replace(/\b[a-z]*\d[a-z\d]*\b/g, ' ').replace(/[^a-z& ]+/g, ' ').replace(/\s+/g, ' ').trim().split(' ').slice(0, 3).join(' ');

/** Transactions from one statement: charges are positive amounts, refunds and income negative. */
export function parseStatement(text, file = '') {
  const rows = parseCsv(text);
  if (rows.length < 2) return [];
  const header = rows[0].map((h) => h.toLowerCase().trim());
  const col = (...names) => header.findIndex((h) => names.some((n) => h === n || h.includes(n)));
  const di = col('date', 'posted', 'transaction date'), ni = col('description', 'merchant', 'payee', 'name', 'details', 'narrative', 'memo');
  const ai = col('amount', 'value'), dbi = col('debit', 'withdrawal', 'money out', 'paid out'), cri = col('credit', 'deposit', 'money in', 'paid in');
  if (di < 0 || ni < 0 || (ai < 0 && dbi < 0)) return [];
  const order = dateOrder(rows.slice(1).map((r) => r[di]));
  const raw = rows.slice(1).map((r) => {
    let amount;
    if (dbi >= 0) {
      const d = money(r[dbi]), c = money(r[cri]);
      amount = d ? Math.abs(d) : c ? -Math.abs(c) : null;
    } else amount = money(r[ai]);
    return { date: parseDate(r[di], order), description: String(r[ni] || '').trim(), amount, line: r.join(',') };
  }).filter((t) => t.date && t.amount != null && t.description);
  // Bank exports show spending as negative numbers, card exports as positive ones.
  if (ai >= 0 && dbi < 0) {
    const negatives = raw.filter((t) => t.amount < 0).length;
    if (negatives > raw.length / 2) for (const t of raw) t.amount = -t.amount;
  }
  return raw.map((t) => ({ ...t, merchant: merchantOf(t.description), id: hash(t.line), file }));
}

export async function loadStatements(paths = []) {
  const files = [];
  for (const p of paths) {
    const s = await stat(p).catch(() => null);
    if (!s) continue;
    if (s.isDirectory()) for (const f of await readdir(p).catch(() => [])) { if (extname(f).toLowerCase() === '.csv') files.push(join(p, f)); }
    else files.push(p);
  }
  const seen = new Set(), out = [];
  for (const f of files.slice(0, 200)) {
    const s = await stat(f).catch(() => null);
    if (!s || s.size > 5_000_000) continue;
    for (const t of parseStatement(await readFile(f, 'utf8').catch(() => ''), f)) if (!seen.has(t.id)) { seen.add(t.id); out.push(t); }
  }
  return out.sort((a, b) => a.date - b.date);
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const usd = (n) => `$${n.toFixed(2)}`;
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const dupKey = (merchant, amount, date) => `dup:${merchant}:${amount.toFixed(2)}:${day(date)}`;
const CYCLE_DAYS = { weekly: 7, monthly: 31, yearly: 366 };

/**
 * Evidence from the statements that a solution worked: the refund of a duplicate charge, or a
 * subscription's next charge lower than before (or none for a full cycle, on statements recent
 * enough to show it). A refund found here is recorded as a confirmed saving, once.
 */
export async function transactionCheck(ctx, { problem, plan = {} }, spec = {}) {
  const ev = problem.evidence || {};
  const txs = await loadStatements(ctx.moduleConfig('finance').statements || []);
  if (spec.kind === 'refund') {
    const r = txs.find((t) => t.amount < 0 && t.merchant === ev.merchant && Math.abs(-t.amount - ev.amount) < 0.005 && t.date >= (ev.dates?.[1] ?? 0));
    if (!r) return { ok: false, detail: 'no refund on the statements yet', pending: true };
    await ctx.saving(dupKey(ev.merchant, ev.amount, ev.dates[0]), { module: 'finance', money: ev.amount, confirmed: true, problem_id: problem.id, data: { merchant: ev.merchant, refund_date: r.date } });
    return { ok: true, detail: `refund of ${usd(-r.amount)} from ${ev.merchant} on ${day(r.date)}`, recorded: true };
  }
  if (spec.kind === 'lower') {
    const since = plan.executed_at || plan.started_at || 0;
    const before = Number(ev.to ?? ev.amount) || 0;
    const next = txs.find((t) => t.amount > 0 && t.merchant === ev.merchant && t.date > since);
    if (next) {
      if (next.amount >= before - 0.005) return { ok: false, detail: `still charged ${usd(next.amount)} on ${day(next.date)}` };
      await ctx.saving(`lower:${ev.merchant}:${day(next.date)}`, { module: 'finance', money: Math.round((before - next.amount) * 100) / 100, confirmed: true, problem_id: problem.id, data: { merchant: ev.merchant, from: before, to: next.amount } });
      return { ok: true, detail: `${ev.merchant} now charges ${usd(next.amount)} instead of ${usd(before)}`, recorded: true };
    }
    const cycle = (CYCLE_DAYS[ev.cadence] || 31) + 5;
    const newest = txs.at(-1)?.date || 0;
    // A cycle without a charge counts only on statements that reach past when it was due.
    if (newest - since > cycle * DAY) return { ok: true, detail: `no ${ev.merchant} charge for a full billing cycle: it stopped` };
    return { ok: false, detail: newest - since > 0 ? 'waiting for the next billing date' : 'waiting for a newer statement', pending: true };
  }
  return { ok: false, detail: `unknown transaction check ${spec.kind}` };
}

/** Subscriptions: a merchant charging a similar amount at a steady monthly or yearly interval. */
export function findSubscriptions(txs) {
  const by = new Map();
  for (const t of txs.filter((x) => x.amount > 0 && x.merchant)) (by.get(t.merchant) || by.set(t.merchant, []).get(t.merchant)).push(t);
  const subs = [];
  for (const [merchant, list] of by) {
    if (list.length < 3) continue;
    const gaps = list.slice(1).map((t, i) => (t.date - list[i].date) / DAY);
    const gap = median(gaps);
    const cadence = gap >= 25 && gap <= 35 ? 'monthly' : gap >= 6 && gap <= 8 ? 'weekly' : gap >= 350 && gap <= 380 ? 'yearly' : null;
    if (!cadence) continue;
    const amounts = list.map((t) => t.amount);
    const typical = median(amounts.slice(0, -1));
    if (Math.max(...amounts.slice(0, -1)) / Math.min(...amounts.slice(0, -1)) > 1.25) continue;
    const last = list.at(-1);
    subs.push({ merchant, cadence, gapDays: gap, amount: last.amount, previous: typical, last_charge: last.date, charges: list.length,
      yearly: last.amount * (cadence === 'monthly' ? 12 : cadence === 'weekly' ? 52 : 1) });
  }
  return subs;
}

export default {
  name: 'finance', area: 'finance', intervalMs: 6 * 60 * 60000, monitorMs: 45 * DAY,

  async detect(ctx) {
    const now = ctx.now;
    const cfg = ctx.moduleConfig('finance');
    const objective = await ctx.objectiveFor('finance');
    const txs = await loadStatements(cfg.statements || []);
    const out = [];
    const charges = txs.filter((t) => t.amount > 0);
    const refunds = txs.filter((t) => t.amount < 0);
    // Duplicate charges: same merchant and amount within three days, not refunded since.
    for (let i = 0; i < charges.length; i++) {
      for (let j = i + 1; j < charges.length && charges[j].date - charges[i].date <= 3 * DAY; j++) {
        const [a, b] = [charges[i], charges[j]];
        if (a.merchant !== b.merchant || Math.abs(a.amount - b.amount) > 0.005 || a.amount < (cfg.duplicateMin ?? 2)) continue;
        const key = dupKey(a.merchant, a.amount, a.date);
        const refund = refunds.find((r) => r.merchant === a.merchant && Math.abs(-r.amount - a.amount) < 0.005 && r.date >= b.date);
        if (refund) { await ctx.saving(key, { module: 'finance', money: a.amount, confirmed: true, data: { merchant: a.merchant, refund_date: refund.date } }); continue; }
        if (now - b.date > 90 * DAY) continue;
        out.push({ fingerprint: fingerprint('finance', key), kind: 'problem', title: `Possible duplicate charge: ${a.merchant} ${usd(a.amount)} twice`,
          detail: `${new Date(a.date).toDateString()} and ${new Date(b.date).toDateString()}: "${clip(a.description, 80)}"`, importance: Math.min(0.9, 0.5 + a.amount / 400),
          urgency: 0.5, objective_id: objective?.id, evidence: { merchant: a.merchant, amount: a.amount, dates: [a.date, b.date], descriptions: [a.description, b.description], files: [a.file] } });
      }
    }
    // Subscriptions: kept in the world model; price rises and ones worth a review become problems.
    const known = new Map((await ctx.entities({ types: ['subscription'], status: ['active', 'inactive'], limit: 200 })).map((e) => [e.key, e]));
    for (const s of findSubscriptions(txs)) {
      const e = known.get(s.merchant);
      const stopped = now - s.last_charge > s.gapDays * 1.6 * DAY;
      await ctx.call('world.upsert', { type: 'subscription', key: s.merchant, name: s.merchant, source: 'agent:finance', status: stopped ? 'inactive' : 'active',
        importance: Math.min(1, 0.3 + s.yearly / 1000), attrs: { amount: s.amount, cadence: s.cadence, last_charge: new Date(s.last_charge).toISOString(), charges: s.charges, yearly: Math.round(s.yearly * 100) / 100 } }).catch(() => {});
      if (stopped) {
        // It stopped after Operator flagged it for review: a saving that really happened.
        // A year of it is a projection: estimated, not confirmed.
        if (e?.attrs?.reviewed_at || e?.attrs?.changed_at) await ctx.saving(`stopped:${s.merchant}`, { module: 'finance', money: Math.round(s.yearly * 100) / 100, data: { merchant: s.merchant, annualized: true } });
        continue;
      }
      if (s.amount > s.previous * 1.05 && s.amount - s.previous >= 0.5) {
        out.push({ fingerprint: fingerprint('finance', 'price', s.merchant, s.amount.toFixed(2)), kind: 'problem', title: `${s.merchant} went up from ${usd(s.previous)} to ${usd(s.amount)}`,
          detail: `${s.cadence} subscription, ${s.charges} charges; ${usd((s.amount - s.previous) * (s.yearly / s.amount))} more a year.`, importance: 0.6, urgency: 0.4,
          objective_id: objective?.id, evidence: { merchant: s.merchant, from: s.previous, to: s.amount, cadence: s.cadence, yearly: s.yearly } });
      } else if (!e?.attrs?.keep && !(Date.parse(e?.attrs?.reviewed_at || '') > now - 90 * DAY) && s.yearly >= (cfg.reviewAbove ?? 60)) {
        out.push({ fingerprint: fingerprint('finance', 'review', s.merchant), kind: 'opportunity', title: `Review the ${s.merchant} subscription (${usd(s.yearly)} a year)`,
          detail: `${usd(s.amount)} ${s.cadence}, ${s.charges} charges so far.`, importance: Math.min(0.7, 0.35 + s.yearly / 800), urgency: 0.2,
          objective_id: objective?.id, evidence: { merchant: s.merchant, amount: s.amount, cadence: s.cadence, yearly: s.yearly } });
      }
    }
    // A large charge from a merchant never seen before, in the last two weeks.
    const firstSeen = new Map();
    for (const t of charges) if (!firstSeen.has(t.merchant)) firstSeen.set(t.merchant, t);
    for (const t of firstSeen.values()) {
      if (t.amount >= (cfg.alertAbove ?? 200) && now - t.date < 14 * DAY) {
        out.push({ fingerprint: fingerprint('finance', 'unusual', t.id), kind: 'risk', title: `New large charge: ${t.merchant} ${usd(t.amount)}`,
          detail: `${new Date(t.date).toDateString()}: "${clip(t.description, 100)}" — first charge from this merchant.`, importance: 0.65, urgency: 0.6,
          objective_id: objective?.id, evidence: { merchant: t.merchant, amount: t.amount, date: t.date, description: t.description } });
      }
    }
    // Bills in the inbox coming due.
    for (const it of await ctx.items({ kinds: ['notice', 'message', 'document', 'followup', 'commitment'], status: ['open'] })) {
      if (!BILL.test(`${it.title} ${it.detail || ''}`) || !it.due_at || it.due_at < now || it.due_at > now + 10 * DAY) continue;
      out.push({ fingerprint: fingerprint('finance', 'bill', it.id), kind: 'problem', title: `Bill due: ${clip(it.title, 160)}`, detail: clip(it.detail || '', 500),
        importance: 0.7, due_at: it.due_at, item_id: it.id, objective_id: objective?.id, evidence: { item: it.id, url: it.data?.url || null } });
    }
    return out;
  },

  checks: { transaction: transactionCheck },

  async plan(pb, ctx) {
    const what = pb.fingerprint.split(':')[1];
    const cfg = ctx?.moduleConfig('finance') || {};
    const ev = pb.evidence || {};
    const refund = [{ type: 'transaction', kind: 'refund' }];
    if (what === 'dup') {
      const send = ['gmail.send', 'gmail.search'].every((n) => ctx?.actions?.usable(n)) ? [{
        id: 'request_refund', title: `Ask ${ev.merchant} for a refund of the duplicate charge`, category: 'finance.refund_request', gated: true, confidence: 0.7, risk: 0.15,
        value_minutes: 25, money: ev.amount,
        steps: [{ ref: 'refund', kind: 'communication', goal: 'The owner was charged twice by {{evidence.merchant}} ({{detail}}), {{evidence.amount}} each time. Find the merchant\'s customer-support email address: first in the owner\'s mail (app_action gmail.search, for example receipts from {{evidence.merchant}}), otherwise on the merchant\'s official website. Send one short, polite request to refund the duplicate charge, with both dates and the amount, using app_action gmail.send {to, subject, body}. Never include card numbers. If no support address can be found with confidence, send nothing and say what you found.' }],
        verify: [{ type: 'tasks' }, { type: 'action', action: 'gmail.send' }],
        // Asking is done work; the money back on a statement is the resolution.
        resolves: refund, settle_hours: (cfg.refundWaitDays ?? 30) * 24,
        skill: { id: 'finance.request_refund', name: 'Ask a merchant to refund a duplicate charge', prerequisites: ['Gmail connected', 'both transactions from the statement'] } }] : [];
      return [...send, { id: 'dispute', title: 'Draft a refund request with the transaction details', category: 'prepare', confidence: 0.75, risk: 0.05, value_minutes: 20, money: ev.amount,
        steps: [{ ref: 'draft', kind: 'communication', goal: 'The owner may have been charged twice by {{evidence.merchant}} ({{detail}}). Draft a short refund request to the merchant (and a fallback dispute note for the bank) with both transactions. Save DRAFT.md. Do not send anything.' }],
        verify: [{ type: 'tasks' }, { type: 'file', ref: 'draft', pattern: '^DRAFT\\.md$' }],
        resolves: refund, prepared_days: cfg.refundWaitDays ?? 30,
        skill: { id: 'finance.duplicate_refund', name: 'Request a refund for a duplicate charge', prerequisites: ['both transactions from the statement'] } }];
    }
    if (what === 'price' || what === 'review') {
      const cycle = CYCLE_DAYS[ev.cadence] || 31;
      // Changing a subscription happens in the owner's signed-in browser, only where they allow it; the owner approves each change.
      const change = cfg.allowSubscriptionChanges ? [{
        id: 'downgrade', title: `Downgrade or cancel ${ev.merchant}, as the comparison recommends`, category: 'finance.subscription_change', confidence: 0.6, risk: 0.3, value_minutes: 30,
        // An estimate until the statements show it: a year of the rise, or half a year's cost for a downgrade or cancellation.
        money: Math.round((what === 'price' ? (ev.to - ev.from) * (ev.yearly / ev.to) : ev.yearly / 2) * 100) / 100, sequential: true,
        steps: [{ ref: 'compare', kind: 'research', goal: 'The owner pays {{evidence.merchant}} {{evidence.amount}}{{evidence.to}} ({{evidence.cadence}}). Research its current plans and cheaper alternatives. Write SUBSCRIPTION.md ending with exactly one recommendation: keep, downgrade to a named plan, or cancel.' },
          { ref: 'change', kind: 'browser', goal: 'In the owner\'s signed-in browser, open the {{evidence.merchant}} account settings and carry out the recommendation from the previous step: downgrade to the named plan, or cancel. If it says keep, change nothing. Stop before anything that charges money, asks for a password or offers a paid upgrade. Finish with the confirmation the site shows.' }],
        verify: [{ type: 'tasks' }],
        resolves: [{ type: 'transaction', kind: 'lower' }], settle_hours: (cycle + 7) * 24,
        skill: { id: 'finance.subscription_change', name: 'Downgrade or cancel a subscription', prerequisites: ['a signed-in browser', 'the owner\'s approval of the change'] },
        after: async (c, p) => { await c.call('world.upsert', { type: 'subscription', key: p.evidence?.merchant, name: p.evidence?.merchant, source: 'agent:finance', attrs: { changed_at: new Date(c.now).toISOString() } }).catch(() => {}); } }] : [];
      return [...change, { id: 'compare_plans', title: 'Compare plans and alternatives, and how to downgrade or cancel', category: 'prepare', confidence: 0.75, risk: 0.05, value_minutes: 25,
        steps: [{ ref: 'compare', kind: 'research', goal: 'The owner pays {{evidence.merchant}} {{evidence.amount}}{{evidence.to}} ({{evidence.cadence}}). Research its current plans, cheaper alternatives and exactly how to downgrade or cancel. Write SUBSCRIPTION.md ending with a recommendation. Do not change or cancel anything.' }],
        verify: [{ type: 'tasks' }, { type: 'file', ref: 'compare', pattern: '^SUBSCRIPTION\\.md$' }],
        // A comparison prepares a decision; it is resolved when the next charge shows it was acted on.
        resolves: [{ type: 'transaction', kind: 'lower' }], prepared_days: cycle + 7,
        skill: { id: 'finance.subscription_review', name: 'Review a subscription' },
        staged: async (c, p) => { await c.call('world.upsert', { type: 'subscription', key: p.evidence?.merchant, name: p.evidence?.merchant, source: 'agent:finance', attrs: { reviewed_at: new Date(c.now).toISOString() } }).catch(() => {}); } }];
    }
    if (what === 'unusual') {
      return [{ id: 'explain_charge', title: 'Find out what the charge is and how to dispute it if it is wrong', category: 'prepare', confidence: 0.7, risk: 0.05, value_minutes: 15,
        steps: [{ ref: 'look', kind: 'research', goal: 'Find out what the merchant "{{evidence.description}}" ({{evidence.merchant}}) is and why it might charge {{evidence.amount}}. Write CHARGE.md with what it likely is and, if it looks wrong, how to dispute it with the bank.' }],
        verify: [{ type: 'tasks' }, { type: 'file', ref: 'look', pattern: '^CHARGE\\.md$' }],
        skill: { id: 'finance.explain_charge', name: 'Explain an unfamiliar charge' } }];
    }
    return [{ id: 'bill_ready', title: 'Gather what is needed to pay, and a reminder before the due date', category: 'prepare', confidence: 0.75, risk: 0.05, value_minutes: 10,
      steps: [{ ref: 'bill', kind: 'research', goal: 'Gather what the owner needs to pay "{{title}}" ({{detail}}): amount, payee, due date ({{due}}) and how to pay. Write PAYMENT.md and add a commitment for paying it two days before it is due. Do not pay anything.' }],
      verify: [{ type: 'tasks' }, { type: 'file', ref: 'bill', pattern: '^PAYMENT\\.md$' }, { type: 'commitments', min: 1 }],
      skill: { id: 'finance.bill_ready', name: 'Get a bill ready to pay' } }];
  },
};
