// Dispatch cloud jobs only on the device the owner selected. Check local durable task/queue records before acknowledging a retry.
export class DeviceWorker {
  constructor(sync, pool, store) { this.sync = sync; this.pool = pool; this.store = store; this.pending = null; }
  poll() {
    this.pending ??= this._poll().finally(() => { this.pending = null; });
    return this.pending;
  }
  async _poll() {
    const config = await this.sync.config();
    if (!config?.acceptJobs || !config.token || (await this.store.getSettings()).emergencyStop) return;
    await this.pool.recover();
    const { data, status } = await this.sync._req(config,'POST','/jobs/claim',{});
    if (status !== 200 || !data?.job) return;
    const job = data.job;
    const taskId = 'remote_' + job.id;
    const tasks = [...this.pool.agents.values()].map(a => a.store.task);
    const queued = await this.store.getQueue();
    const exists = tasks.some(t => t?.id === taskId) || queued.some(q => q.options?.remoteTaskId === taskId) || await this.store.getChat(taskId);
    let acknowledgement = { status:'dispatched',taskId };
    if (!exists) {
      if (job.attempts > 1) {
        acknowledgement = { status:'blocked',detail:'This device has no checkpoint for the previous dispatch. Review before starting again.' };
      } else {
        await this.pool.start(job.goal,{ remoteTaskId:taskId, dotPermissions:'read_only', recurring:false, useActiveTab:false });
      }
    }
    await this.sync._req(config,'POST','/jobs/' + encodeURIComponent(job.id) + '/ack',acknowledgement);
  }
}
