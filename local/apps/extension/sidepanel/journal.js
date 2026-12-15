const key='operator_mac_journal_v9';
export async function listJobs(){
  return (await chrome.storage.local.get(key))[key]||[];
}
export async function recordJob(job,phase,detail=''){
  Object.assign(job,{phase,detail,updated:Date.now()});
  const rows=(await listJobs()).filter(row=>row.id!==job.id);
  await chrome.storage.local.set({[key]:[job,...rows].slice(0,50)});
}
export async function forgetJob(id){
  await chrome.storage.local.set({[key]:(await listJobs()).filter(row=>row.id!==id)});
}
export function resumeContext(job){
  if(!job)return null;
  return {previousApp:job.app,priorInputs:job.events.slice(-12),uncertainInput:job.pending||null,
    instruction:'Reconcile with the visible state before continuing. Never repeat an uncertain submission or send. Ask for help if its outcome is unclear.'};
}
