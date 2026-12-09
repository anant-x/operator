// @ts-check
import { DOT_SCHEDULE, DOT_STATUS, TASK_STATUS } from '../../shared/types.js';

const SCHEDULE_MS = {
  [DOT_SCHEDULE.HOURLY]: 3600 * 1000,
  [DOT_SCHEDULE.DAILY]: 24 * 3600 * 1000,
  [DOT_SCHEDULE.WEEKLY]: 7 * 24 * 3600 * 1000,
  [DOT_SCHEDULE.MONTHLY]: 30 * 24 * 3600 * 1000,
};

const LEASE_MS = 10 * 60 * 1000;

/**
 * Manages persistent personal agents ("Dots") — their schedules, execution lifecycle,
 * isolated permissions, stale-working recovery, and recent deliverable briefings.
 */
export class DotManager {
  /**
   * @param {{
   *   store: any,
   *   startDotTask?: (dot: any, goal: string) => Promise<any>,
   *   notify?: (title: string, message: string) => void,
   *   onChange?: () => void
   * }} deps
   */
  constructor(deps) {
    this.d = deps;
    this.starting = new Set();
  }

  computeNextRun(schedule, fromMs = Date.now()) {
    const interval = SCHEDULE_MS[schedule];
    return interval ? fromMs + interval : null;
  }

  async listDots() {
    return this.d.store.getDots();
  }

  async addDot(spec) {
    const dot = await this.d.store.addDot(spec);
    const nextRunAt = dot.enabled ? this.computeNextRun(dot.schedule) : null;
    const updated = await this.d.store.updateDot(dot.id, { nextRunAt });
    this.d.onChange?.();
    return updated || dot;
  }

  async updateDot(id, patch) {
    if (patch.schedule) patch = { ...patch, nextRunAt: this.computeNextRun(patch.schedule) };
    const updated = await this.d.store.updateDot(id, patch);
    this.d.onChange?.();
    return updated;
  }

  async deleteDot(id) {
    await this.d.store.deleteDot(id);
    this.d.onChange?.();
  }

  async toggleDot(id, enabled) {
    const dots = await this.d.store.getDots();
    const dot = dots.find((x) => x.id === id);
    if (!dot) return null;
    const nextStatus = enabled ? DOT_STATUS.ACTIVE : DOT_STATUS.PAUSED;
    const nextRunAt = enabled ? this.computeNextRun(dot.schedule) : null;
    const updated = await this.d.store.updateDot(id, {
      enabled: Boolean(enabled),
      status: nextStatus,
      nextRunAt,
    });
    this.d.onChange?.();
    return updated;
  }

  async runDot(id) {
    if (this.starting.has(id)) return { alreadyRunning: true };
    this.starting.add(id);
    try { return await this._launch(id); }
    finally { this.starting.delete(id); }
  }

  async _launch(id) {
    const dots = await this.d.store.getDots();
    const dot = dots.find((x) => x.id === id);
    if (!dot) throw new Error('Dot not found.');
    if (dot.status === DOT_STATUS.WORKING || await this.d.isDotActive?.(id)) return { alreadyRunning: true };
    const runId = crypto.randomUUID();
    const now = Date.now();
    await this.d.store.updateDot(id, {
      status: DOT_STATUS.WORKING,
      lastRunAt: now, runId, leaseExpiresAt: now + LEASE_MS,
      nextRunAt: dot.enabled ? this.computeNextRun(dot.schedule, now) : null,
      lastError: '',
    });
    this.d.onChange?.();

    const goal = `[${dot.name}] ${dot.instructions}`;
    if (this.d.startDotTask) {
      try { return await this.d.startDotTask({ ...dot, runId }, goal); }
      catch (err) {
        await this.recordDotTerminalState(id, TASK_STATUS.FAILED, err.message, null, runId);
        throw err;
      }
    }
    return { ok: true, dotId: dot.id, goal };
  }

  /**
   * Handles all terminal task outcomes (COMPLETED, FAILED, STOPPED) so Dots never get stuck in WORKING.
   */
  async recordDotTerminalState(dotId, taskStatus, summary = '', deliverable = null, runId = null) {
    if (!dotId) return null;
    const dots = await this.d.store.getDots();
    const dot = dots.find((x) => x.id === dotId);
    if (!dot || (runId && dot.runId !== runId)) return null;

    const now = Date.now();
    const isCompleted = taskStatus === TASK_STATUS.COMPLETED;
    const isFailed = taskStatus === TASK_STATUS.FAILED;
    const isStopped = taskStatus === TASK_STATUS.STOPPED;

    let nextSummary = dot.lastSummary || '';
    if (isCompleted) nextSummary = String(summary || 'Completed scheduled work.').slice(0, 240);
    else if (isFailed) nextSummary = `Failed: ${String(summary || 'Unknown error').slice(0, 200)}`;
    else if (isStopped) nextSummary = 'Stopped by user.';

    const deliverables =
      isCompleted && deliverable
        ? [
            {
              id: `del_${now}`,
              title: deliverable.title || dot.name,
              summary: nextSummary,
              createdAt: now,
            },
            ...(dot.deliverables || []),
          ].slice(0, 15)
        : dot.deliverables || [];

    const updated = await this.d.store.updateDot(dotId, {
      status: dot.enabled ? DOT_STATUS.ACTIVE : DOT_STATUS.PAUSED,
      lastSummary: nextSummary, runId: null, leaseExpiresAt: null,
      lastError: isFailed ? String(summary || 'Failed').slice(0, 240) : '',
      nextRunAt: dot.enabled ? this.computeNextRun(dot.schedule, now) : null,
      deliverables,
    });

    if (isCompleted) {
      this.d.notify?.(`${dot.name} finished`, nextSummary.slice(0, 160));
    } else if (isFailed) {
      this.d.notify?.(`${dot.name} failed`, nextSummary.slice(0, 160));
    }
    this.d.onChange?.();
    return updated;
  }

  async recordDotCompletion(dotId, summary, deliverable = null) {
    return this.recordDotTerminalState(dotId, TASK_STATUS.COMPLETED, summary, deliverable);
  }

  async pollSchedules(now = Date.now()) {
    const dots = await this.d.store.getDots();
    for (const dot of dots) {
      // Recover abandoned WORKING Dots after timeout
      if (dot.status === DOT_STATUS.WORKING && now >= (dot.leaseExpiresAt || 0)) {
        if (this.starting.has(dot.id) || await this.d.isDotActive?.(dot.id)) {
          await this.d.store.updateDot(dot.id, { leaseExpiresAt: now + LEASE_MS });
        } else {
          await this.recordDotTerminalState(dot.id, TASK_STATUS.FAILED, 'Lease expired with no queued or active task.', null, dot.runId);
        }
        continue;
      }
      if (!dot.enabled || dot.schedule === DOT_SCHEDULE.MANUAL) continue;
      if (dot.status === DOT_STATUS.WORKING) continue;
      if (!dot.nextRunAt) await this.d.store.updateDot(dot.id, { nextRunAt: this.computeNextRun(dot.schedule, now) });
      else if (now >= dot.nextRunAt) {
        await this.runDot(dot.id).catch(() => {});
      }
    }
  }
}
