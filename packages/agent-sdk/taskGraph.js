// Dependency graph for multi-agent projects. Pure and serializable (checkpoint/restore), no platform APIs.
// Node status: pending (waiting on deps) → ready → running → completed | failed | cancelled | blocked

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'blocked']);

export class TaskGraph {
  /**
   * @param {{ id?: string, title?: string, nodes: Array<{id:string, goal:string, dependsOn?:string[], role?:string, maxAttempts?:number, optional?:boolean}> }} spec
   */
  constructor(spec) {
    this.id = spec.id || `proj_${Date.now().toString(36)}`;
    this.title = spec.title || '';
    this.nodes = new Map();
    for (const n of spec.nodes || []) {
      if (this.nodes.has(n.id)) throw new Error(`Duplicate node id "${n.id}"`);
      this.nodes.set(n.id, {
        id: n.id, goal: String(n.goal || ''), role: n.role || 'general', dependsOn: [...(n.dependsOn || [])],
        maxAttempts: Math.max(1, n.maxAttempts ?? 2), optional: Boolean(n.optional),
        status: 'pending', attempts: 0, result: null, error: '', agentId: null, startedAt: null, finishedAt: null,
      });
    }
    this.validate();
    this.refresh();
  }

  validate() {
    for (const n of this.nodes.values()) {
      for (const d of n.dependsOn) if (!this.nodes.has(d)) throw new Error(`Node "${n.id}" depends on unknown "${d}"`);
      if (n.dependsOn.includes(n.id)) throw new Error(`Node "${n.id}" depends on itself`);
    }
    // cycle detection (DFS colouring)
    const colour = new Map();
    const visit = (id, path) => {
      colour.set(id, 1);
      for (const d of this.nodes.get(id).dependsOn) {
        if (colour.get(d) === 1) throw new Error(`Dependency cycle: ${[...path, id, d].join(' → ')}`);
        if (!colour.get(d)) visit(d, [...path, id]);
      }
      colour.set(id, 2);
    };
    for (const id of this.nodes.keys()) if (!colour.get(id)) visit(id, []);
  }

  /** Recompute pending/ready/blocked from dependency states. */
  refresh() {
    let changed = true;
    while (changed) {
      changed = false;
      for (const n of this.nodes.values()) {
        if (n.status !== 'pending' && n.status !== 'ready') continue;
        const deps = n.dependsOn.map((d) => this.nodes.get(d));
        const dead = deps.find((d) => ['failed', 'cancelled', 'blocked'].includes(d.status) && !d.optional);
        if (dead) { n.status = 'blocked'; n.error = `Blocked: "${dead.id}" ${dead.status}`; changed = true; continue; }
        const ok = deps.every((d) => d.status === 'completed' || (d.optional && TERMINAL.has(d.status)));
        const next = ok ? 'ready' : 'pending';
        if (next !== n.status) { n.status = next; changed = true; }
      }
    }
  }

  ready() {
    return [...this.nodes.values()].filter((n) => n.status === 'ready');
  }

  start(id, agentId = null) {
    const n = this._get(id);
    if (n.status !== 'ready') throw new Error(`Node "${id}" is ${n.status}, not ready`);
    n.status = 'running'; n.attempts++; n.agentId = agentId; n.startedAt = Date.now(); n.error = '';
    return n;
  }

  complete(id, result = '') {
    const n = this._get(id);
    if (n.status !== 'running') return n; // duplicate/late event: idempotent
    n.status = 'completed'; n.result = String(result); n.finishedAt = Date.now();
    this.refresh();
    return n;
  }

  /** Retries with a recovery hint until maxAttempts, then fails and blocks dependents. */
  fail(id, error = '') {
    const n = this._get(id);
    if (n.status !== 'running') return n;
    n.error = String(error).slice(0, 500);
    if (n.attempts < n.maxAttempts) { n.status = 'ready'; n.agentId = null; return n; }
    n.status = 'failed'; n.finishedAt = Date.now();
    this.refresh();
    return n;
  }

  /** Cancel one node (and everything depending on it) or the whole project. Returns ids that were running. */
  cancel(id = null) {
    const running = [];
    const kill = (nid) => {
      const n = this.nodes.get(nid);
      if (!n || TERMINAL.has(n.status)) return;
      if (n.status === 'running') running.push(n.id);
      n.status = 'cancelled'; n.finishedAt = Date.now();
      for (const m of this.nodes.values()) if (m.dependsOn.includes(nid)) kill(m.id);
    };
    if (id) kill(id); else for (const nid of this.nodes.keys()) kill(nid);
    return running;
  }

  /** Context handed from finished upstream agents to a node (agent-to-agent handoff). */
  handoff(id, maxChars = 3000) {
    const n = this._get(id);
    return n.dependsOn
      .map((d) => this.nodes.get(d))
      .filter((d) => d.status === 'completed' && d.result)
      .map((d) => `[${d.role}: ${d.id}] ${d.result}`.slice(0, maxChars))
      .join('\n\n');
  }

  isDone() {
    return [...this.nodes.values()].every((n) => TERMINAL.has(n.status));
  }

  summary() {
    const counts = {};
    for (const n of this.nodes.values()) counts[n.status] = (counts[n.status] || 0) + 1;
    const last = [...this.nodes.values()].filter((n) => n.status === 'completed' && !this.dependents(n.id).length);
    const failed = [...this.nodes.values()].some((n) => n.status === 'failed' || n.status === 'blocked');
    const cancelled = [...this.nodes.values()].some((n) => n.status === 'cancelled');
    return {
      counts,
      done: this.isDone(),
      state: !this.isDone() ? 'running' : failed ? 'failed' : cancelled ? 'cancelled' : 'completed',
      deliverables: last.map((n) => ({ node: n.id, role: n.role, text: n.result })),
    };
  }

  dependents(id) {
    return [...this.nodes.values()].filter((n) => n.dependsOn.includes(id)).map((n) => n.id);
  }

  _get(id) {
    const n = this.nodes.get(id);
    if (!n) throw new Error(`Unknown node "${id}"`);
    return n;
  }

  checkpoint() {
    return { v: 1, id: this.id, title: this.title, nodes: [...this.nodes.values()] };
  }

  static restore(cp) {
    const g = new TaskGraph({ id: cp.id, title: cp.title, nodes: cp.nodes.map((n) => ({ id: n.id, goal: n.goal, dependsOn: n.dependsOn, role: n.role, maxAttempts: n.maxAttempts, optional: n.optional })) });
    for (const n of cp.nodes) Object.assign(g.nodes.get(n.id), n);
    // A node that was "running" when the process died has no live agent: make it ready again (counts as an attempt).
    for (const n of g.nodes.values()) if (n.status === 'running' && !n.agentId) n.status = 'ready';
    g.refresh();
    return g;
  }
}

/** Standard research → analysis → report → quality pipeline. */
export function researchPipeline(topic, { title = '' } = {}) {
  return {
    title: title || `Project: ${topic}`.slice(0, 80),
    nodes: [
      { id: 'research', role: 'researcher', goal: `Research "${topic}" using several reliable web sources. Collect verified facts, numbers and source URLs. Finish with a concise findings list that includes the source URL for every fact.` },
      { id: 'analysis', role: 'analyst', dependsOn: ['research'], goal: `Analyse the research findings about "${topic}": compare options, spot gaps or contradictions, and state clear conclusions with reasoning. Use only the findings provided plus quick web checks.` },
      { id: 'report', role: 'writer', dependsOn: ['analysis'], goal: `Write the final report on "${topic}": short summary, key findings, analysis, recommendation, and a sources list. Keep it clear and skimmable.` },
      { id: 'quality', role: 'reviewer', dependsOn: ['report'], goal: `Review the report on "${topic}" for accuracy, completeness and citations. Spot-check at least three claims against their sources. Return the corrected final report, and list what you changed.` },
    ],
  };
}
