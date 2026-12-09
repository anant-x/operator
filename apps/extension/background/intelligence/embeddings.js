import { memoryInScope } from '../../shared/memory.js';

export function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || !a.length || a.length !== b.length) return 0;
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]; aa += a[i] ** 2; bb += b[i] ** 2;
  }
  return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
}

// Optional local Ollama embeddings. Legacy records are indexed incrementally as their scope is used.
export async function semanticScores({ memories, query, scope, model, store, fetchImpl = fetch }) {
  if (!model) return {};
  const records = memories.filter(m => m.text && memoryInScope(m, scope) && (!m.status || m.status === 'active') &&
    (!m.expiresAt || m.expiresAt > Date.now()));
  if (!records.length) return {};
  const valid = m => m.embedding?.model === model && m.embedding.text === m.text;
  const missing = records.filter(m => !valid(m)).slice(0, 12);
  const res = await fetchImpl('http://127.0.0.1:11434/api/embed', { method:'POST', redirect:'error', signal:AbortSignal.timeout(3500),
    headers:{'content-type':'application/json'}, body:JSON.stringify({ model,input:[query,...missing.map(m => m.text)] }) });
  if (!res.ok) return {};
  const { embeddings } = await res.json();
  if (!Array.isArray(embeddings) || embeddings.length !== missing.length + 1) return {};
  const byId = new Map(records.filter(valid).map(m => [m.id,m.embedding.vector]));
  for (const [i,m] of missing.entries()) {
    const vector = embeddings[i+1];
    if (!Array.isArray(vector) || !vector.length || vector.length > 8192 || !vector.every(Number.isFinite)) continue;
    await store.updateMemory(m.id,{ embedding:{ model,text:m.text,vector } });
    byId.set(m.id,vector);
  }
  return Object.fromEntries([...byId].map(([id,v]) => [id,cosine(embeddings[0],v)]));
}
