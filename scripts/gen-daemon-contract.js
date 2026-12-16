#!/usr/bin/env node
// Generates the daemon protocol contract (packages/contracts/daemon.generated.js) from operatord's
// Rust source: every method, which role may call it, and each parameter's type and whether it is
// required — read from the handler code itself, so the JavaScript side cannot drift from it.
//
//   node scripts/gen-daemon-contract.js           write the contract
//   node scripts/gen-daemon-contract.js --check   exit 1 if the committed contract is stale
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = (p) => readFileSync(join(root, 'native/operatord/src', p), 'utf8');
export const OUT = join(root, 'packages/contracts/daemon.generated.js');

/** The text of the block that starts at the first `{` at or after `from`. */
function block(text, from) {
  const start = text.indexOf('{', from);
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  return text.slice(start);
}

const TYPE = { str: 'string', opt_str: 'string', i64_or: 'number', opt_i64: 'number', f64_or: 'number', opt_f64: 'number', bool_or: 'boolean', strs: 'strings', get: 'any', val: 'any', json_text: 'any' };

/** Parameters read through `p.` (or `P(&params).`) in a body. */
function paramsOf(body) {
  const out = {};
  const re = /(?:\bp|P\(&params\))\.(str|opt_str|i64_or|opt_i64|f64_or|opt_f64|bool_or|strs|get|val|json_text)\("(\w+)"[^)]*\)(\?)?/g;
  for (const m of body.matchAll(re)) {
    const [, fn, key, q] = m;
    if (key.startsWith('_')) continue; // set by the server itself, not part of the protocol
    const required = fn === 'str' && q === '?';
    const prev = out[key];
    out[key] = { type: prev && prev.type !== TYPE[fn] ? 'any' : TYPE[fn], required: Boolean(prev?.required || required) };
  }
  return out;
}

function fnBody(text, name) {
  const m = new RegExp(`\\n(?:pub )?(?:async )?fn ${name}\\s*[<(]`).exec(text);
  return m ? block(text, m.index) : null;
}

function merge(into, from) {
  for (const [k, v] of Object.entries(from)) {
    const prev = into[k];
    into[k] = prev ? { type: prev.type === v.type ? v.type : 'any', required: prev.required || v.required } : v;
  }
  return into;
}

const PASS = String.raw`(?:p|P\(&p\)|P\(&params\)|params(?:\.clone\(\))?)`;
/** Parameters a body reads, following calls that hand the same parameters to a helper. */
function paramsDeep(text, file, body, seen = new Set()) {
  const out = paramsOf(body.replace(/P\(&p\)/g, 'p'));
  const follow = (t, f, name) => {
    const key = `${f}:${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    const b = fnBody(t, name);
    if (b) merge(out, paramsDeep(t, f, b, seen));
  };
  for (const c of body.matchAll(new RegExp(String.raw`\b(\w+)::(\w+)\((?:tx|c),\s*${PASS}[,)]`, 'g'))) {
    try { follow(src(`store/${c[1]}.rs`), c[1], c[2]); } catch { /* not a store module */ }
  }
  for (const c of body.matchAll(new RegExp(String.raw`(?<![:\w])(\w+)\((?:tx,\s*|c,\s*|state,\s*(?:source,\s*)?)?${PASS}[,)]`, 'g'))) follow(text, file, c[1]);
  // write!(state, source, params, module::f) / read!(state, params, module::f) inside a block
  for (const c of body.matchAll(/\b(?:write|read)!\([^)]*?\b(\w+)::(\w+)\)/g)) {
    try { follow(src(`store/${c[1]}.rs`), c[1], c[2]); } catch { /* not a store module */ }
  }
  return out;
}

export function generate() {
  const server = src('server.rs');
  const dispatch = block(server, server.indexOf('match method {', server.indexOf('pub async fn dispatch(')));
  const methods = {};
  // "a" | "b" => handler,
  const arm = /\n\s*((?:"[a-z_.]+"\s*\|?\s*)+)=>\s*/g;
  let m;
  while ((m = arm.exec(dispatch))) {
    const names = [...m[1].matchAll(/"([a-z_.]+)"/g)].map((x) => x[1]);
    const rest = dispatch.slice(arm.lastIndex);
    let params = {};
    const macro = /^(?:write|read)!\([^)]*?\b(\w+)::(\w+)\)/.exec(rest);
    const local = /^(\w+)\(state/.exec(rest);
    const readOnly = /^state\.read\(/.test(rest);
    if (macro) { const t = src(`store/${macro[1]}.rs`); params = paramsDeep(t, macro[1], fnBody(t, macro[2]) || ''); }
    else if (local) params = paramsDeep(server, 'server', fnBody(server, local[1]) || '');
    else if (rest.startsWith('{')) params = paramsDeep(server, 'server', block(rest, 0));
    else if (!readOnly && !rest.startsWith('Ok(') && !rest.startsWith('Err(')) continue;
    for (const n of names) methods[n] = { owner: false, params };
  }
  // event.subscribe / event.unsubscribe are handled on the connection, before dispatch.
  const conn = server.slice(server.indexOf('"event.subscribe" =>'), server.indexOf('"event.unsubscribe" =>'));
  methods['event.subscribe'] = { owner: false, params: { ...paramsOf(conn.replace(/P\(&params\)/g, 'p')), since: { type: 'number', required: false } } };
  methods['event.unsubscribe'] = { owner: false, params: { subscription_id: { type: 'string', required: true } } };
  // Methods dispatch_as answers itself, because they need the caller's role.
  for (const m of server.matchAll(/if method == "([a-z_.]+)" \{\s*return (?:(\w+)\(state|Ok\()/g)) {
    methods[m[1]] = { owner: false, params: m[2] ? paramsDeep(server, 'server', fnBody(server, m[2]) || '') : {} };
  }
  // Endpoint registration and answers, handled on the endpoint's own connection: "endpoint.x" by endpoint_x.
  const arms = /\n\s*((?:"endpoint\.[a-z_]+"\s*\|?\s*)+)=>/.exec(server);
  for (const n of arms ? [...arms[1].matchAll(/"(endpoint\.[a-z_]+)"/g)].map((x) => x[1]) : []) {
    methods[n] = { owner: false, params: paramsDeep(server, 'server', fnBody(server, n.replace('.', '_')) || '') };
  }

  // The owning app's registration, handled on its connection (the registration lives as long as it).
  if (server.includes('"app.register" if device.is_none()')) methods['app.register'] = { owner: false, params: paramsDeep(server, 'server', fnBody(server, 'app_info') || '') };

  const owner = [];
  for (const special of server.matchAll(/role != Role::Owner && method == "([a-z_.]+)"\s*\{\s*return Err/g)) owner.push(special[1]);
  const ownerArray = /pub const OWNER_ONLY: (?:\[&str; \d+\]|&\[&str\]) = &?(\[[^\]]*\])/.exec(server)[1];
  for (const n of JSON.parse(ownerArray.replace(/,\s*\]/, ']'))) if (methods[n]) methods[n].owner = true;
  for (const n of owner) if (methods[n]) methods[n].owner = true;

  const constList = (file, name) => JSON.parse(/\[[^\]]*\]/.exec(src(file).slice(src(file).indexOf(`pub const ${name}`)).split('=')[1])[0].replace(/,\s*\]/, ']'));
  const sorted = Object.fromEntries(Object.keys(methods).sort().map((k) => [k, { owner: methods[k].owner, params: Object.fromEntries(Object.keys(methods[k].params).sort().map((p) => [p, methods[k].params[p]])) }]));
  return {
    reserved_event_prefixes: constList('store/events.rs', 'RESERVED'),
    memory_types: constList('store/memory.rs', 'TYPES'),
    item_kinds: constList('store/items.rs', 'KINDS'),
    methods: sorted,
  };
}

export function render(contract) {
  return `// GENERATED by scripts/gen-daemon-contract.js from native/operatord/src — do not edit.\n` +
    `// Every daemon method, whether it needs the owner's credentials, and its parameters.\n` +
    `export const DAEMON_CONTRACT = ${JSON.stringify(contract, null, 1)};\n`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const text = render(generate());
  if (process.argv.includes('--check')) {
    const current = readFileSync(OUT, 'utf8');
    if (current !== text) { console.error('packages/contracts/daemon.generated.js is stale: run node scripts/gen-daemon-contract.js'); process.exit(1); }
    console.log('daemon contract is up to date');
  } else {
    writeFileSync(OUT, text);
    const c = generate();
    console.log(`wrote ${Object.keys(c.methods).length} methods (${Object.values(c.methods).filter((x) => x.owner).length} owner-only)`);
  }
}
