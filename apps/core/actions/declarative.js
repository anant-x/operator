// Generated connectors at run time: the daemon's registry holds specs (data), and this file is the
// only code that interprets them. Operations run with the connector's own credential
// (connector.<id> in the credential store), under the category the daemon derived from the HTTP
// method, and every operation that changes something is verified with the read operation the spec
// names. Testing runs read operations only: nothing is changed in the outside system to test a
// connector.
import { ApiError, fillPath, requestJson } from './http.js';

const ARGS = { type: 'object', properties: { path: { type: 'object' }, query: { type: 'object' }, body: { type: 'object' }, amount: { type: 'number', minimum: 0 }, currency: { type: 'string', maxLength: 3 },
  verify: { type: 'object' } }, required: [], additionalProperties: false };

/** {{input.path.id}} / {{result.json.id}} from a small context object. */
function template(s, ctx) {
  return String(s).replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, path) => {
    const v = path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), ctx);
    return v == null ? '' : String(v);
  });
}

async function call(spec, op, args, { credentials, fetch: fetchImpl }) {
  const url = new URL(spec.base_url + fillPath(op.path, args.path || {}));
  if (url.origin !== new URL(spec.base_url).origin) throw new ApiError('the operation left its base URL');
  for (const [k, v] of Object.entries(args.query || {})) url.searchParams.set(k, String(v));
  const headers = { 'user-agent': 'operator-core' };
  if (spec.auth?.type !== 'none') {
    const key = await credentials.secret(spec.credential);
    if (!key) throw new ApiError(`No key for ${spec.name}: store it in the credential store as "${spec.credential}".`, { status: 401 });
    if (spec.auth.type === 'bearer') headers.authorization = `Bearer ${key}`;
    else if (spec.auth.type === 'header') headers[spec.auth.header] = `${spec.auth.prefix || ''}${key}`;
    else if (spec.auth.type === 'query') url.searchParams.set(spec.auth.param, key);
  }
  const r = await requestJson(fetchImpl, url.href, { method: op.method, headers, body: op.method === 'GET' || op.method === 'HEAD' ? undefined : (args.body ?? {}), label: spec.name });
  return { status: r.status, json: r.json, text: r.json ? undefined : String(r.text || '').slice(0, 5000) };
}

function expectation(op, verifyOp, args, result) {
  const want = verifyOp.expect || op.expect || {};
  return (r) => {
    if (want.status && r.status !== want.status) return `answered ${r.status}, expected ${want.status}`;
    if (want.contains) {
      const needle = template(want.contains, { input: args, result: result || {} });
      const hay = JSON.stringify(r.json ?? r.text ?? '');
      if (needle && !hay.includes(needle)) return `the response does not contain "${needle}"`;
    }
    return null;
  };
}

export function declarativeActions(specs = [], deps) {
  const out = [];
  for (const c of specs) {
    const spec = c.spec || c;
    const host = new URL(spec.base_url).hostname;
    const byId = new Map(spec.operations.map((o) => [o.id, o]));
    for (const op of spec.operations) {
      const name = `connector.${spec.id}.${op.id}`;
      const describe = `${spec.name}: ${op.description || op.id} (${op.method} ${op.path})`;
      if (op.category === 'read') {
        out.push({ name, connector: spec.id, read: true, input: ARGS, description: describe, api: spec, run: (s, args) => call(s, op, args, deps) });
        continue;
      }
      const verifyOp = byId.get(op.verify_with);
      const check = async (args, result) => {
        const vargs = args.verify || { path: args.path, query: args.query };
        const r = await call(spec, verifyOp, vargs, deps);
        const why = expectation(op, verifyOp, args, result)(r);
        return { ok: !why, detail: why || `${verifyOp.id} confirms it`, evidence: { status: r.status, via: verifyOp.id } };
      };
      out.push({
        name, connector: spec.id, input: ARGS, description: `${describe}. Changes something; verified with ${verifyOp.id}.`, api: spec,
        authorize: (s, args) => ({ category: op.category, domain: host, summary: describe, ...(args.amount != null ? { amount: args.amount, currency: args.currency } : {}) }),
        run: (s, args) => call(s, op, args, deps),
        verify: (s, args, result) => check(args, result),
        async reconcile(s, args) {
          const v = await check(args, null).catch(() => null);
          return v?.ok ? { outcome: 'happened', evidence: v.detail } : { outcome: 'unknown', evidence: 'the read operation could not confirm either way' };
        },
      });
    }
  }
  return out;
}

/**
 * Tests a connector without changing anything: each read operation runs once with the example
 * values from its params; operations that change something are only checked to build a valid
 * request. Returns results for connector.record_test.
 */
export async function testConnector(c, deps) {
  const spec = c.spec || c;
  const results = [];
  for (const op of spec.operations) {
    const example = (group) => Object.fromEntries(Object.entries(op.params?.[group] || {}).map(([k, v]) => [k, v?.example ?? v?.default ?? '']).filter(([, v]) => v !== ''));
    const args = { path: example('path'), query: example('query') };
    if (op.category !== 'read') {
      try { fillPath(op.path, { ...Object.fromEntries((op.path.match(/\{(\w+)\}/g) || []).map((m) => [m.slice(1, -1), 'x'])) }); results.push({ operation: op.id, ok: true, detail: 'request builds (not run: it changes something)', dry_run: true }); }
      catch (e) { results.push({ operation: op.id, ok: false, detail: e.message }); }
      continue;
    }
    try {
      const r = await call(spec, op, args, deps);
      const why = op.expect ? expectation(op, op, args, null)(r) : null;
      results.push({ operation: op.id, ok: !why, status: r.status, detail: why || `answered ${r.status}` });
    } catch (e) {
      results.push({ operation: op.id, ok: false, status: e.status || 0, detail: e.message });
    }
  }
  return results;
}
