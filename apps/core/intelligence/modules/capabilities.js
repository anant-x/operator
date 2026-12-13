// Capability acquisition: when the owner's work needs an application Operator has no action for,
// Operator builds the connector itself, and the owner decides whether it may be used.
//
//   wanted     an agent said it lacked a tool (request_capability), or the owner listed an app in
//              connectors.json → intelligence.capabilities.wanted [{app, purpose, docs}]
//   built      an API agent reads the official documentation and proposes a connector (data, not
//              code); the daemon decides what each operation may do from its HTTP method, keeps
//              its key separate from every other, and binds it to its host
//   tested     read operations only, in isolation, with the connector's own key once the owner
//              stored it; nothing in the outside system is changed to test it
//   enabled    by the owner only. That, not a passing test, resolves the problem; every operation
//              is then still authorized by the owner's policy each time it runs
import { clip, DAY, fingerprint } from '../common.js';

const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'c$1').slice(0, 40) || 'app';

export default {
  name: 'capabilities', area: 'maintenance', intervalMs: 30 * 60000, monitorMs: 30 * DAY,

  async detect(ctx) {
    const cfg = ctx.moduleConfig('capabilities');
    const known = new Map((await ctx.entities({ types: ['capability'], status: ['active', 'inactive'], limit: 100 })).map((e) => [e.key, e]));
    for (const w of (cfg.wanted || []).slice(0, 20)) {
      const key = slug(w.app);
      if (!w.app || known.has(key)) continue;
      const e = { type: 'capability', key, name: String(w.app).slice(0, 80), source: 'agent:capabilities',
        attrs: { status: 'wanted', purpose: clip(w.purpose || '', 300), docs_url: /^https:\/\//.test(String(w.docs || '')) ? String(w.docs).slice(0, 300) : null, requested_by: 'owner' } };
      await ctx.call('world.upsert', e).catch(() => {});
      known.set(key, e);
    }
    const out = [];
    for (const [key, e] of known) {
      if (e.attrs?.status !== 'wanted') continue;
      const c = await ctx.call('connector.get', { id: key }).catch(() => null);
      if (c?.status === 'enabled') { await ctx.call('world.upsert', { type: 'capability', key, name: e.name, source: 'agent:capabilities', attrs: { status: 'available' } }).catch(() => {}); continue; }
      if (c?.status === 'rejected') continue; // the owner said no
      out.push({ fingerprint: fingerprint('capabilities', 'build', key), kind: 'opportunity', title: `Give Operator a way to use ${e.name}`,
        detail: clip(`${e.attrs?.purpose || ''}${e.attrs?.requested_by === 'owner' ? ' (the owner asked for it)' : ' (an agent needed it)'}`, 400),
        importance: e.attrs?.requested_by === 'owner' ? 0.7 : 0.5, urgency: e.attrs?.requested_by === 'owner' ? 0.4 : 0.25,
        evidence: { id: key, app: e.name, purpose: e.attrs?.purpose || '', docs_url: e.attrs?.docs_url || null, connector: c ? { status: c.status, version: c.version } : null } });
    }
    return out;
  },

  async plan(pb, ctx) {
    if (!ctx?.actions) return [];
    const ev = pb.evidence || {};
    return [{ id: 'build_connector', title: `Build and test a connector for ${ev.app} (the owner enables it)`, category: 'prepare', confidence: 0.55, risk: 0.1, value_minutes: 120,
      steps: [{ ref: 'build', kind: 'api', goal: `Operator needs to use ${ev.app}: ${ev.purpose || 'see the problem'}. Find ${ev.app}'s official API documentation${ev.docs_url ? ` (start at ${ev.docs_url})` : ''} with GET requests only. Then describe the smallest set of operations that purpose needs as a connector with propose_connector, id "${ev.id}": read operations for what must be looked up, and for every operation that changes something a read operation that confirms it (verify_with). Give each parameter an example value from the documentation. Fix the spec until its tests pass, or until the only failure is the missing key. Never ask for, write down or handle any key. Finish with the connector's status and its test results.` }],
      verify: [{ type: 'tasks' }, { type: 'connector_tested', id: '{{evidence.id}}' }],
      // Built and tested is prepared; the owner enabling it is the resolution.
      resolves: [{ type: 'connector', id: '{{evidence.id}}' }], prepared_days: 30,
      skill: { id: 'capabilities.build_connector', name: 'Build a connector from an API\'s documentation', prerequisites: ['the app\'s official API documentation', 'an API agent'] },
      after: async (c, p) => { await c.call('world.upsert', { type: 'capability', key: p.evidence?.id, name: p.evidence?.app, source: 'agent:capabilities', attrs: { status: 'available' } }).catch(() => {}); } }];
  },
};
