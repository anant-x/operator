// @ts-check
import { DEFAULT_PROFILE, DEFAULT_SETTINGS, DOT_SCHEDULE, DOT_STATUS, MEMORY_TYPES, TASK_STATUS } from './types.js';
import { inferMemoryType } from './memory.js';

const STORAGE_KEYS = {
  CURRENT_TASK: 'operator_current_task',
  TASK_HISTORY: 'operator_task_history',
  USER_PROFILE: 'operator_user_profile',
  SETTINGS: 'operator_settings',
  MEMORIES: 'operator_memories',
  WATCHES: 'operator_watches',
  PROMPTS: 'operator_saved_prompts',
  QUEUE: 'operator_queue',
  DOTS: 'operator_dots',
  AUDIT_LOG: 'operator_audit_log',
  CANVAS_DATA: 'operator_canvas_data',
};

const MAX_HISTORY_ITEMS = 300;
const MAX_MEMORIES = 400;
const MAX_ARCHIVED_MESSAGES = 120;
const MAX_AUDIT_LOG = 200;

function uid(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

const DEFAULT_STARTER_DOTS = [
  {
    id: 'dot_career',
    name: 'Career Dot',
    icon: 'briefcase',
    color: '#007AFF',
    instructions: 'Find AI and software internships matching my skills, track deadlines, and summarize top opportunities.',
    schedule: DOT_SCHEDULE.WEEKLY,
    permissions: 'read_only',
    status: DOT_STATUS.ACTIVE,
    enabled: true,
    createdAt: 0,
    lastRunAt: null,
    nextRunAt: null,
    lastSummary: 'Ready to search for AI & software opportunities.',
    deliverables: [],
  },
  {
    id: 'dot_dev',
    name: 'Operator Dev Dot',
    icon: 'cpu',
    color: '#5856D6',
    instructions: 'Review open engineering tasks, track GitHub/release updates, and surface architectural improvements.',
    schedule: DOT_SCHEDULE.DAILY,
    permissions: 'read_only',
    status: DOT_STATUS.ACTIVE,
    enabled: true,
    createdAt: 0,
    lastRunAt: null,
    nextRunAt: null,
    lastSummary: 'Tracking Operator release milestones.',
    deliverables: [],
  },
  {
    id: 'dot_ai_intel',
    name: 'AI Intelligence Dot',
    icon: 'sparkles',
    color: '#34C759',
    instructions: 'Monitor major AI model releases, research papers, and developer tooling updates.',
    schedule: DOT_SCHEDULE.DAILY,
    permissions: 'read_only',
    status: DOT_STATUS.MONITORING,
    enabled: true,
    createdAt: 0,
    lastRunAt: null,
    nextRunAt: null,
    lastSummary: 'Monitoring new AI releases.',
    deliverables: [],
  },
];

function createStorageBackend() {
  if (typeof globalThis.chrome !== 'undefined' && globalThis.chrome?.storage?.local) {
    return {
      async get(key) {
        const res = await globalThis.chrome.storage.local.get(key);
        return res[key];
      },
      async set(key, value) {
        await globalThis.chrome.storage.local.set({ [key]: value });
      },
      async remove(key) {
        await globalThis.chrome.storage.local.remove(key);
      },
    };
  }

  const memoryStore = new Map();
  return {
    async get(key) {
      return memoryStore.get(key);
    },
    async set(key, value) {
      memoryStore.set(key, structuredClone(value));
    },
  };
}

export class StateStore {
  constructor(backend = createStorageBackend()) {
    this.backend = backend;
    this._locks = new Map();
    // Concurrent agents share these keys: serialize every read-modify-write so no agent clobbers another.
    const LOCKED = {
      archiveTask: 'history', deleteChat: 'history', clearTaskHistory: 'history',
      addMemory: 'mem', updateMemory: 'mem', deleteMemory: 'mem', clearMemories: 'mem',
      appendAuditLog: 'audit', clearAuditLog: 'audit',
      addWatch: 'watch', updateWatch: 'watch', removeWatch: 'watch',
      addDot: 'dot', updateDot: 'dot', deleteDot: 'dot',
      addPrompt: 'prompt', deletePrompt: 'prompt',
      enqueue: 'queue', dequeue: 'queue', clearQueue: 'queue', removeQueued: 'queue', reorderQueue: 'queue',
    };
    for (const [name, key] of Object.entries(LOCKED)) {
      const orig = this[name];
      if (typeof orig === 'function') this[name] = (...args) => this._withLock(key, () => orig.apply(this, args));
    }
  }

  /** Serialize read-modify-write operations on the same logical key. */
  async _withLock(key, fn) {
    const prev = this._locks.get(key) || Promise.resolve();
    const next = prev.then(() => fn());
    this._locks.set(key, next.catch(() => {}));
    return next;
  }

  async getCurrentTask() {
    const task = await this.backend.get(STORAGE_KEYS.CURRENT_TASK);
    return task || null;
  }

  async saveCurrentTask(task) {
    await this.backend.set(STORAGE_KEYS.CURRENT_TASK, task);
    return task;
  }

  async getTaskHistory() {
    const history = await this.backend.get(STORAGE_KEYS.TASK_HISTORY);
    return Array.isArray(history) ? history : [];
  }

  async archiveTask(task) {
    if (!task || !task.id) return;
    const history = await this.getTaskHistory();
    const filtered = history.filter((item) => item.id !== task.id);
    const summaryRecord = {
      id: task.id,
      goal: task.goal,
      status: task.status,
      dotId: task.dotId || null, projectId: task.projectId || null, watchId: task.watchId || null,
      // Which interface started it (a task from the Operator app is found again by its core task id).
      origin: task.origin || 'extension', coreTaskId: task.coreTaskId || null, model: task.model || null, failure: task.failure || null,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt || Date.now(),
      activity:(task.stepHistory||[]).slice(-40).map(step=>({step:step.stepNumber,type:step.action?.type,verified:step.verified===true})),
      stepCount: task.totalSteps || (Array.isArray(task.stepHistory) ? task.stepHistory.length : 0),
      finalAnswer: task.finalAnswer || '',
      extractedData: task.extractedData || null,
      evidence: Array.isArray(task.evidence) ? task.evidence.slice(-20) : [],
      error: task.error || '',
      plan: task.plan || [],
      factsLearned: (task.factsLearned || []).slice(-30),
      memorySummary: String(task.memorySummary || '').slice(-1500),
      continuedFrom: task.continuedFrom || null,
      usage: task.usage || null,
      messages: (task.messages || [])
        .slice(-MAX_ARCHIVED_MESSAGES)
        .map((m) => ({ ...m, text: String(m.text || '').slice(0, 4000) })),
    };
    const updated = [summaryRecord, ...filtered].slice(0, MAX_HISTORY_ITEMS);
    await this.backend.set(STORAGE_KEYS.TASK_HISTORY, updated);
  }

  async getChat(id) {
    const history = await this.getTaskHistory();
    return history.find((h) => h.id === id) || null;
  }

  async deleteChat(id) {
    const history = await this.getTaskHistory();
    await this.backend.set(
      STORAGE_KEYS.TASK_HISTORY,
      history.filter((h) => h.id !== id)
    );
  }

  // ---- Structured Long-Term Memory ----
  async getMemories() {
    const m = await this.backend.get(STORAGE_KEYS.MEMORIES);
    return Array.isArray(m) ? m : [];
  }

  async addMemory(text, source = 'user', options = {}) {
    const clean = String(text || '').trim().slice(0, 600);
    if (!clean) return null;
    const memories = await this.getMemories();
    const dup = memories.find((m) => m.text.toLowerCase() === clean.toLowerCase() && ['dotId','projectId','watchId'].every(k => (m[k] || null) === (options[k] || null)));
    if (dup) {
      const updated = memories.map((m) =>
        m.id === dup.id
          ? {
              ...m,
              lastUsedAt: Date.now(),
              confidence: Math.min(1, Math.max(m.confidence ?? 0.85, Number(options.confidence ?? 0.9))),
            }
          : m
      );
      await this.backend.set(STORAGE_KEYS.MEMORIES, updated);
      return updated.find((m) => m.id === dup.id) || dup;
    }
    const now = Date.now();
    const type = Object.values(MEMORY_TYPES).includes(options.type) ? options.type : inferMemoryType(clean);
    const record = {
      id: uid('mem'),
      text: clean,
      type,
      source,
      confidence: typeof options.confidence === 'number' ? Math.max(0, Math.min(1, options.confidence)) : source === 'user' ? 1 : 0.8,
      createdAt: now,
      lastUsedAt: now,
      expiresAt: options.expiresAt || null,
      status: 'active',
      dotId: options.dotId || null, projectId: options.projectId || null, watchId: options.watchId || null,
      sourceTaskId: options.sourceTaskId || null,
      courseId: options.courseId || null,
    };
    await this.backend.set(STORAGE_KEYS.MEMORIES, [record, ...memories].slice(0, MAX_MEMORIES));
    return record;
  }

  async updateMemory(id, patch = {}) {
    const memories = await this.getMemories();
    const next = memories.map((m) => {
      if (m.id !== id) return m;
      return {
        ...m,
        ...(patch.embedding?.text === m.text ? { embedding: patch.embedding } : {}),
        ...(patch.text !== undefined ? { text: String(patch.text).trim().slice(0, 600) } : {}),
        ...(patch.type && Object.values(MEMORY_TYPES).includes(patch.type) ? { type: patch.type } : {}),
        ...(typeof patch.confidence === 'number' ? { confidence: Math.max(0, Math.min(1, patch.confidence)) } : {}),
        ...(patch.status ? { status: patch.status } : {}),
        lastUsedAt: Date.now(),
      };
    });
    await this.backend.set(STORAGE_KEYS.MEMORIES, next);
    return next.find((m) => m.id === id) || null;
  }

  async deleteMemory(id) {
    const memories = await this.getMemories();
    await this.backend.set(
      STORAGE_KEYS.MEMORIES,
      memories.filter((m) => m.id !== id)
    );
  }

  async clearMemories() {
    await this.backend.set(STORAGE_KEYS.MEMORIES, []);
  }

  // ---- Dots Engine ----
  async getDots() {
    const dots = await this.backend.get(STORAGE_KEYS.DOTS);
    if (!Array.isArray(dots)) {
      const seeded = DEFAULT_STARTER_DOTS.map((d) => ({ ...d, createdAt: Date.now() }));
      await this.backend.set(STORAGE_KEYS.DOTS, seeded);
      return seeded;
    }
    return dots;
  }

  async saveDots(list) {
    await this.backend.set(STORAGE_KEYS.DOTS, list);
    return list;
  }

  async addDot(dot) {
    const list = await this.getDots();
    const now = Date.now();
    const record = {
      id: uid('dot'),
      name: String(dot.name || 'Custom Dot').trim().slice(0, 60),
      icon: String(dot.icon || 'sparkles'),
      color: String(dot.color || '#007AFF'),
      instructions: String(dot.instructions || '').trim().slice(0, 2000),
      schedule: Object.values(DOT_SCHEDULE).includes(dot.schedule) ? dot.schedule : DOT_SCHEDULE.DAILY,
      permissions: dot.permissions === 'standard' ? 'standard' : 'read_only',
      status: dot.enabled === false ? DOT_STATUS.PAUSED : DOT_STATUS.ACTIVE,
      enabled: dot.enabled !== false,
      createdAt: now,
      lastRunAt: null,
      nextRunAt: null,
      lastSummary: 'Configured and ready.',
      deliverables: [],
    };
    await this.saveDots([record, ...list].slice(0, 30));
    return record;
  }

  async updateDot(id, patch = {}) {
    const list = await this.getDots();
    const next = list.map((d) => (d.id === id ? { ...d, ...patch } : d));
    await this.saveDots(next);
    return next.find((d) => d.id === id) || null;
  }

  async deleteDot(id) {
    const list = await this.getDots();
    await this.saveDots(list.filter((d) => d.id !== id));
  }

  // ---- Action Audit Trail ----
  async getAuditLog() {
    const log = await this.backend.get(STORAGE_KEYS.AUDIT_LOG);
    return Array.isArray(log) ? log : [];
  }

  async appendAuditLog(entry) {
    const log = await this.getAuditLog();
    const record = {
      id: uid('audit'),
      timestamp: Date.now(),
      taskId: entry.taskId || null,
      dotId: entry.dotId || null,
      actionType: entry.actionType || '',
      domain: entry.domain || '',
      riskLevel: entry.riskLevel || 'low',
      policyRule: entry.policyRule || '',
      decision: entry.decision || 'allowed', // allowed | approved | rejected | blocked
      reason: String(entry.reason || '').slice(0, 240),
    };
    const next = [record, ...log].slice(0, MAX_AUDIT_LOG);
    await this.backend.set(STORAGE_KEYS.AUDIT_LOG, next);
    return record;
  }

  async clearAuditLog() {
    await this.backend.set(STORAGE_KEYS.AUDIT_LOG, []);
  }

  // ---- PolyU Canvas / University Mode ----
  async getCanvasData() {
    const data = await this.backend.get(STORAGE_KEYS.CANVAS_DATA);
    return data || { syncedAt: null, courses: [], assignments: [], announcements: [], files: [], assignmentStatuses: {} };
  }

  async saveCanvasData(data) {
    const prev = await this.getCanvasData();
    const merged = {
      ...prev,
      ...data,
      assignmentStatuses: { ...(prev.assignmentStatuses || {}), ...(data.assignmentStatuses || {}) },
    };
    await this.backend.set(STORAGE_KEYS.CANVAS_DATA, merged);
    return merged;
  }

  async updateAssignmentStatus(assignmentId, status) {
    const data = await this.getCanvasData();
    const assignmentStatuses = { ...(data.assignmentStatuses || {}), [assignmentId]: status };
    const assignments = (data.assignments || []).map((a) => (a.id === assignmentId ? { ...a, status } : a));
    return this.saveCanvasData({ ...data, assignmentStatuses, assignments });
  }

  // ---- Live watches ----
  async getWatches() {
    const w = await this.backend.get(STORAGE_KEYS.WATCHES);
    return Array.isArray(w) ? w : [];
  }

  async saveWatches(list) {
    await this.backend.set(STORAGE_KEYS.WATCHES, list);
    return list;
  }

  async addWatch(watch) {
    const list = await this.getWatches();
    const record = {
      id: uid('watch'),
      label: String(watch.label || watch.pattern || 'Watch').slice(0, 80),
      tabId: watch.tabId ?? null,
      urlPattern: String(watch.urlPattern || ''),
      mode: ['change', 'chat'].includes(watch.mode) ? watch.mode : 'text',
      contactFilter: String(watch.contactFilter || '').slice(0, 80),
      consent: Boolean(watch.consent),
      consentAt: Number(watch.consentAt) || null,
      replyInstructions: String(watch.replyInstructions || '').slice(0, 2000),
      quietSec: Math.max(2, Number(watch.quietSec) || 4),
      cooldownSec: Math.max(0, Number(watch.cooldownSec ?? 10)),
      maxRepliesPer10Min: Math.max(1, Number(watch.maxRepliesPer10Min) || 8),
      pattern: String(watch.pattern || ''),
      selector: String(watch.selector || ''),
      intervalSec: Math.max(2, Number(watch.intervalSec) || 5),
      onTriggerGoal: String(watch.onTriggerGoal || ''),
      stopAfterTrigger: watch.stopAfterTrigger !== false,
      autoReload: Boolean(watch.autoReload),
      lastHash: '',
      enabled: true,
      createdAt: Date.now(),
      lastCheckedAt: null,
      lastTriggerAt: null,
      triggerCount: 0,
      lastMessage: '',
    };
    await this.saveWatches([record, ...list].slice(0, 50));
    return record;
  }

  async updateWatch(id, patch) {
    const list = await this.getWatches();
    const next = list.map((w) => (w.id === id ? { ...w, ...patch } : w));
    await this.saveWatches(next);
    return next.find((w) => w.id === id) || null;
  }

  async removeWatch(id) {
    const list = await this.getWatches();
    await this.saveWatches(list.filter((w) => w.id !== id));
  }

  // ---- Saved prompts ----
  async getPrompts() {
    const p = await this.backend.get(STORAGE_KEYS.PROMPTS);
    return Array.isArray(p) ? p : [];
  }

  async addPrompt(name, goal) {
    const g = String(goal || '').trim();
    if (!g) return null;
    const list = await this.getPrompts();
    const record = { id: uid('prompt'), name: String(name || g).trim().slice(0, 60), goal: g.slice(0, 4000) };
    await this.backend.set(STORAGE_KEYS.PROMPTS, [record, ...list].slice(0, 60));
    return record;
  }

  async deletePrompt(id) {
    const list = await this.getPrompts();
    await this.backend.set(
      STORAGE_KEYS.PROMPTS,
      list.filter((p) => p.id !== id)
    );
  }

  // ---- Task queue ----
  async getQueue() {
    const q = await this.backend.get(STORAGE_KEYS.QUEUE);
    return Array.isArray(q) ? q : [];
  }

  async enqueue(goal, options = {}) {
    const q = await this.getQueue();
    const item = { id: uid('q'), goal: String(goal).trim(), options };
    await this.backend.set(STORAGE_KEYS.QUEUE, [...q, item].slice(0, 25));
    return item;
  }

  async dequeue(eligible = () => true) {
    const q = await this.getQueue();
    const index = q.findIndex(eligible);
    if (index < 0) return null;
    const [item] = q.splice(index, 1);
    await this.backend.set(STORAGE_KEYS.QUEUE, q);
    return item;
  }

  async removeQueued(id) {
    const q = await this.getQueue();
    await this.backend.set(STORAGE_KEYS.QUEUE, q.filter((i) => i.id !== id));
  }

  async reorderQueue(id) {
    const q = await this.getQueue();
    const item = q.find((i) => i.id === id);
    if (!item) return;
    await this.backend.set(STORAGE_KEYS.QUEUE, [item, ...q.filter((i) => i.id !== id)]);
  }

  // ---- Concurrent agents (one record per running agent) ----
  async getAgentIndex() {
    const idx = await this.backend.get('operator_agent_index');
    return Array.isArray(idx) ? idx : [];
  }
  async saveAgentIndex(idx) {
    await this.backend.set('operator_agent_index', idx);
  }
  async getAgentTask(id) {
    return (await this.backend.get(`operator_agent_${id}`)) || null;
  }
  async saveAgentTask(id, task) {
    await this.backend.set(`operator_agent_${id}`, task);
  }
  async removeAgentTask(id) {
    if (this.backend.remove) await this.backend.remove(`operator_agent_${id}`);
    else await this.backend.set(`operator_agent_${id}`, null);
  }

  async clearQueue() {
    await this.backend.set(STORAGE_KEYS.QUEUE, []);
  }

  async clearTaskHistory() {
    await this.backend.set(STORAGE_KEYS.TASK_HISTORY, []);
  }

  async getUserProfile() {
    const profile = await this.backend.get(STORAGE_KEYS.USER_PROFILE);
    const merged = { ...DEFAULT_PROFILE, ...(profile || {}) };
    merged.customFields = Array.isArray(merged.customFields) ? merged.customFields : [];
    return merged;
  }

  async saveUserProfile(profile) {
    const merged = { ...DEFAULT_PROFILE, ...(profile || {}) };
    merged.customFields = (Array.isArray(merged.customFields) ? merged.customFields : [])
      .map((f) => ({ label: String(f?.label || '').trim().slice(0, 60), value: String(f?.value || '').trim().slice(0, 500) }))
      .filter((f) => f.label && f.value);
    await this.backend.set(STORAGE_KEYS.USER_PROFILE, merged);
    return merged;
  }

  async getSettings() {
    const settings = await this.backend.get(STORAGE_KEYS.SETTINGS);
    const merged = { ...DEFAULT_SETTINGS, ...(settings || {}) };
    // v13: the owner asked Operator to stop asking. Move the old default (ask) and the old 600 ms step delay once.
    if (settings && !settings.autonomyMigrated) {
      if (!settings.permissionMode || settings.permissionMode === 'ask') merged.permissionMode = DEFAULT_SETTINGS.permissionMode;
      if (settings.stepDelayMs === 600) merged.stepDelayMs = DEFAULT_SETTINGS.stepDelayMs;
      merged.autonomyMigrated = true;
      await this.backend.set(STORAGE_KEYS.SETTINGS, merged);
    }

    if (merged.provider === 'gemini') {
      let changed = false;
      if (merged.reasoningModel === 'gemini-2.5-pro') {
        merged.reasoningModel = 'gemini-2.5-flash';
        changed = true;
      }
      if (merged.fastModel === 'gemini-2.5-flash-lite') {
        merged.fastModel = 'gemini-2.5-flash';
        changed = true;
      }
      if (changed) {
        await this.backend.set(STORAGE_KEYS.SETTINGS, merged);
      }
    }

    if(await this.backend.get("operator_emergency_v10"))return {...merged, emergencyStop:true};
    return merged;
  }

  async saveSettings(settings) {
    const merged = { ...DEFAULT_SETTINGS, ...(settings || {}), autonomyMigrated: true };
    await this.backend.set(STORAGE_KEYS.SETTINGS, merged);
    return merged;
  }

  async exportAll() {
    const settings = await this.getSettings();
    const { apiKey, backendToken, ...safeSettings } = settings;
    return {
      app: 'operator',
      version: 3,
      exportedAt: new Date().toISOString(),
      profile: await this.getUserProfile(),
      memories: await this.getMemories(),
      dots: await this.getDots(),
      watches: await this.getWatches(),
      prompts: await this.getPrompts(),
      chats: await this.getTaskHistory(),
      settings: safeSettings,
    };
  }

  async importAll(data) {
    if (!data || typeof data !== 'object') throw new Error('Invalid backup file.');
    if (data.profile) await this.saveUserProfile(data.profile);
    if (Array.isArray(data.memories)) {
      const existing = await this.getMemories();
      const seen = new Set(existing.map((m) => m.text.toLowerCase()));
      const merged = [...existing, ...data.memories.filter((m) => m?.text && !seen.has(String(m.text).toLowerCase()))];
      await this.backend.set(STORAGE_KEYS.MEMORIES, merged.slice(0, MAX_MEMORIES));
    }
    if (Array.isArray(data.dots)) {
      const existing = await this.getDots();
      const ids = new Set(existing.map((d) => d.id));
      await this.saveDots([...existing, ...data.dots.filter((d) => d?.id && !ids.has(d.id))].slice(0, 30));
    }
    if (Array.isArray(data.prompts)) {
      const existing = await this.getPrompts();
      const seen = new Set(existing.map((p) => p.goal));
      await this.backend.set(STORAGE_KEYS.PROMPTS, [...existing, ...data.prompts.filter((p) => p?.goal && !seen.has(p.goal))].slice(0, 60));
    }
    if (Array.isArray(data.watches)) {
      const existing = await this.getWatches();
      const ids = new Set(existing.map((w) => w.id));
      await this.saveWatches([...existing, ...data.watches.filter((w) => w?.id && !ids.has(w.id))].slice(0, 50));
    }
    if (data.settings && typeof data.settings === 'object') {
      const current = await this.getSettings();
      const { apiKey: _k, backendToken: _t, ...safeImported } = data.settings;
      await this.saveSettings({ ...current, ...safeImported });
    }
    if (Array.isArray(data.chats)) {
      const existing = await this.getTaskHistory();
      const ids = new Set(existing.map((c) => c.id));
      await this.backend.set(STORAGE_KEYS.TASK_HISTORY, [...existing, ...data.chats.filter((c) => c?.id && !ids.has(c.id))].slice(0, MAX_HISTORY_ITEMS));
    }
    return true;
  }

  async getFullState() {
    const [currentTask, taskHistory, userProfile, settings, memories, watches, prompts, queue, dots, auditLog, canvasData] = await Promise.all([
      this.getCurrentTask(),
      this.getTaskHistory(),
      this.getUserProfile(),
      this.getSettings(),
      this.getMemories(),
      this.getWatches(),
      this.getPrompts(),
      this.getQueue(),
      this.getDots(),
      this.getAuditLog(),
      this.getCanvasData(),
    ]);
    return {
      currentTask: currentTask || {
        id: null,
        goal: '',
        status: TASK_STATUS.IDLE,
        plan: [],
        stepHistory: [],
        logs: [],
        messages: [],
        evidence: [],
        pendingApproval: null,
        pendingQuestion: null,
        extractedData: null,
        finalAnswer: '',
      },
      taskHistory: taskHistory.map(({ messages, ...rest }) => ({ ...rest, messageCount: (messages || []).length })),
      userProfile,
      settings,
      memories: memories.map(({ embedding, ...record }) => record),
      watches,
      prompts,
      queue,
      dots,
      auditLog: auditLog.slice(0, 50),
      canvasData,
    };
  }
}

export const defaultStore = new StateStore();
