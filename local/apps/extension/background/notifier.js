// @ts-check
import { TASK_STATUS } from '../shared/types.js';

/**
 * Determines whether a notification should be emitted for the current task state
 * and deduplicates repeated emissions for the same task+status+stepKey.
 */
export class TaskNotifier {
  constructor(options = {}) {
    this.notificationsApi =
      options.notificationsApi ??
      (typeof globalThis.chrome !== 'undefined' ? globalThis.chrome?.notifications : null);
    this.iconUrl = options.iconUrl || 'icons/icon128.png';
    this.lastKeys = new Map();
  }

  maybeNotify(state) {
    const task = state?.currentTask;
    const settings = state?.settings;
    if (!task || !task.id || settings?.notificationsEnabled === false) {
      return { fired: false };
    }

    const status = task.status;
    let title = '';
    let message = '';
    let priority = 1;

    if (status === TASK_STATUS.WAITING_APPROVAL && task.pendingApproval) {
      title = 'Operator: Approval Required';
      message = task.pendingApproval.reason || 'Confirm before executing a sensitive action.';
      priority = 2;
    } else if (status === TASK_STATUS.WAITING_USER_INPUT) {
      title = 'Operator: Input Needed';
      message = task.pendingQuestion || 'Operator is waiting for your reply.';
      priority = 2;
    } else if (status === TASK_STATUS.MONITORING && task.lastMonitorTriggered) {
      title = 'Operator: Monitor Alert!';
      message = (task.finalAnswer || task.goal || 'Condition matched.').slice(0, 180);
      priority = 2;
    } else if (status === TASK_STATUS.COMPLETED) {
      title = task.recurring ? 'Operator: Monitor Triggered!' : 'Operator: Task Completed';
      message = (task.finalAnswer || task.goal || 'Finished.').slice(0, 180);
      priority = task.recurring ? 2 : 1;
    } else if (status === TASK_STATUS.FAILED) {
      title = 'Operator: Task Failed';
      message = (task.error || 'An error interrupted the task.').slice(0, 180);
      priority = 2;
    } else if (status === TASK_STATUS.STOPPED && task.currentPhaseDetail === 'Blocked domain') {
      title = 'Operator: Blocked Domain';
      message = `Stopped on blocked domain: ${task.activeUrl || ''}`.slice(0, 180);
      priority = 2;
    } else {
      return { fired: false };
    }

    const dedupKey = `${task.id}:${status}:${task.monitorRunCount || 0}:${task.stepHistory?.length || 0}:${message.slice(0, 40)}`;
    if (this.lastKeys.get(task.id) === dedupKey) {
      return { fired: false };
    }
    this.lastKeys.set(task.id, dedupKey);
    if (this.lastKeys.size > 50) this.lastKeys.delete(this.lastKeys.keys().next().value);

    if (this.notificationsApi?.create) {
      this.notificationsApi.create(`operator_${task.id}_${status}_${task.monitorRunCount || 0}`, {
        type: 'basic',
        iconUrl: this.iconUrl,
        title,
        message,
        priority,
      });
    }

    return { fired: true, title, message };
  }
}
