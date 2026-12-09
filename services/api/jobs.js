import { randomUUID } from 'node:crypto';

// A job belongs to one paired device. Losing its local checkpoint must never silently replay the job elsewhere.
export function registerJobs({ route, db, HttpError }) {
  db.exec(`CREATE TABLE IF NOT EXISTS device_jobs (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, device_id TEXT NOT NULL, goal TEXT NOT NULL,
    status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, lease_until INTEGER NOT NULL DEFAULT 0,
    task_id TEXT, detail TEXT, created_at INTEGER NOT NULL
  ); CREATE INDEX IF NOT EXISTS jobs_by_device ON device_jobs(device_id,status,lease_until);`);
  route('GET','/devices',({ auth }) => [200,{ devices: db.prepare(
    'SELECT id,name FROM devices WHERE user_id=? AND revoked_at IS NULL ORDER BY created_at').all(auth.userId), currentDevice:auth.deviceId, userId:auth.userId }]);
  route('POST','/jobs',({ auth, body }) => {
    const goal = typeof body.goal === 'string' ? body.goal.trim() : '';
    if (!goal || goal.length > 2000) throw new HttpError(400,'Enter a goal of up to 2000 characters.');
    if (!db.prepare('SELECT 1 FROM devices WHERE user_id=? AND id=? AND revoked_at IS NULL').get(auth.userId,body.deviceId || '')) throw new HttpError(404,'Device not found');
    const id = randomUUID();
    db.prepare("INSERT INTO device_jobs(id,user_id,device_id,goal,status,created_at) VALUES (?,?,?,?,'queued',?)")
      .run(id,auth.userId,body.deviceId,goal,Date.now());
    return [201,{ id,status:'queued' }];
  });
  route('GET','/jobs',({ auth }) => [200,{ jobs: db.prepare(
    'SELECT id,device_id,goal,status,task_id,detail,created_at FROM device_jobs WHERE user_id=? ORDER BY created_at DESC LIMIT 100').all(auth.userId) }]);
  route('POST','/jobs/claim',({ auth }) => {
    const now = Date.now();
    const job = db.prepare(`UPDATE device_jobs SET status='dispatching',attempts=attempts+1,lease_until=?
      WHERE id=(SELECT id FROM device_jobs WHERE device_id=? AND user_id=?
      AND (status='queued' OR (status='dispatching' AND lease_until<?)) ORDER BY created_at LIMIT 1)
      RETURNING id,goal,attempts`).get(now+90000,auth.deviceId,auth.userId,now);
    return [200,{job:job || null}];
  });
  route('POST','/jobs/:id/ack',({ auth,params,body }) => {
    if (!['dispatched','blocked'].includes(body.status)) throw new HttpError(400,'Invalid acknowledgement');
    const job = db.prepare('SELECT * FROM device_jobs WHERE id=? AND device_id=? AND user_id=?').get(params.id,auth.deviceId,auth.userId);
    if (!job) throw new HttpError(404,'Job not found');
    if (job.status === 'dispatching') db.prepare('UPDATE device_jobs SET status=?,task_id=?,detail=? WHERE id=?').run(body.status,body.taskId || null,String(body.detail || '').slice(0,400),job.id);
    return [200,{ok:true}];
  });
}
