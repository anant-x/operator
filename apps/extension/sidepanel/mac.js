import {macStep,verifyMac} from '../background/apiClient.js';
import {defaultStore} from '../shared/storage.js';
import {listJobs,recordJob,forgetJob,resumeContext} from './journal.js';
const get=id=>document.getElementById(id);
const start=get('mac-start'),stop=get('mac-stop'),status=get('mac-status');
let run;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function cancel(){
  run?.abort();
  window.operatorMac?.({kind:'stop'}).catch(()=>{});
  status.textContent='Mac task stopped.';
}
stop.onclick=cancel;
window.addEventListener('keydown',event=>{if(run && event.key==='Escape')cancel()});
async function journal(){
  const list=get('mac-jobs');
  list.replaceChildren();
  for(const row of await listJobs()){
    const item=document.createElement('article');
    const title=document.createElement('strong');
    title.textContent=row.goal;
    const desc=document.createElement('p');
    desc.textContent=[row.phase,row.app,new Date(row.updated).toLocaleString(),row.events.length+' inputs',row.pending?'Check last '+row.pending+' before resuming':'',row.detail].filter(Boolean).join(' · ');
    item.append(title,desc);
    for(const label of row.phase==='Verified'?['Forget']:['Resume','Forget']){
      const button=document.createElement('button');
      button.className='btn btn-xs btn-secondary';button.textContent=label;
      button.onclick=async event=>{
        if(run||!event.isTrusted)return;
        if(label==='Forget'){await forgetJob(row.id);return journal();}
        get('mac-log').close();
        await execute(row.goal,row);
      };
      item.append(button);
    }
    list.append(item);
  }
  if(!list.children.length)list.textContent='No Mac tasks yet.';
}
get('mac-history').onclick=async()=>{await journal();get('mac-log').showModal();};
get('mac-close').onclick=()=>get('mac-log').close();
start.onclick=event=>{if(event.isTrusted)execute(get('prompt-input').value.trim());};
async function execute(goal,saved){
  if(run)return;
  if(!window.operatorMac){status.textContent='Open Launch Operator.command and use its workspace tab.';return;}
  if(!goal){status.textContent='Write the Mac task in the chat box first.';return;}
  if(!confirm((saved?'Resume '+goal+'? Check the last input before approving another. ':'')+'Send main-display screenshots, recognized text and focus details to your vision model? Goal and status stay in local history. Hide private windows. Switch to the target app within five seconds. Each input requires approval.'))return;
  run=new AbortController();
  const {signal}=run;
  const job=saved||{id:crypto.randomUUID(),goal,events:[]};
  const recovery=resumeContext(saved);
  start.disabled=true;stop.hidden=false;
  try {
    const settings=await defaultStore.getSettings();
    if(settings.emergencyStop || get('permission-mode-select').value==='restricted')throw Error('Mac input is disabled in this mode.');
    if(settings.provider==='backend' || (!settings.apiKey && settings.provider!=='custom'))throw Error('Configure a direct vision model in Settings first.');
    signal.throwIfAborted();
    await window.operatorMac({kind:'start'});
    await recordJob(job,'Started');
    const history=[];
    for(let i=5;i>0;i--){
      signal.throwIfAborted();
      status.textContent='Switch to your Mac app • '+i+'s';
      await sleep(1000);
    }
    for(let i=1;i<=29;i++){
      signal.throwIfAborted();
      status.textContent='Checking main display • '+i+'/30';
      const {app,image,focus,labels}=await window.operatorMac({kind:'capture'});
      job.app=app;
      signal.throwIfAborted();
      const step=await macStep(settings,{goal,app,focus,labels,recovery,previous:history.slice(-8)},image,signal);
      signal.throwIfAborted();
      if(step.action==='help')throw Error(step.evidence||'Needs your help.');
      if(step.action==='done'){
        status.textContent='Verifying with a fresh screenshot…';
        await sleep(500);
        signal.throwIfAborted();
        const fresh=await window.operatorMac({kind:'recheck'});
        signal.throwIfAborted();
        const verdict=await verifyMac(settings,{goal,app:fresh.app,focus:fresh.focus,labels:fresh.labels},fresh.image,signal);
        signal.throwIfAborted();
        if(!verdict.complete)throw Error('Unverified • '+verdict.evidence);
        job.pending=null;
        await recordJob(job,'Verified',verdict.evidence);
        status.textContent='Vision check passed • '+verdict.evidence;
        return;
      }
      if(history.length>=2 && history.slice(-2).every(a=>JSON.stringify(a)===JSON.stringify(step)))throw Error('Repeated action stopped. Check your app.');
      if(job.pending && !confirm('The previous '+job.pending+' may have been applied. Have you checked the result and confirmed it is safe to continue?'))throw Error('Previous action uncertain.');
      status.textContent='Review action '+i+' in '+app;
      job.pending=String(step.action).slice(0,24);
      await recordJob(job,'Awaiting review');
      signal.throwIfAborted();
      if((await defaultStore.getSettings()).emergencyStop)throw Error('Stopped in Settings.');
      signal.throwIfAborted();
      await window.operatorMac({kind:'review',step});
      job.events.push({action:job.pending,app,at:Date.now()});
      job.pending=null;
      await recordJob(job,'Input issued','Next screen check pending');
      history.push(step);
      await sleep(850);
    }
    throw Error('Observation budget reached. Check progress before resuming.');
  }catch(error){
    const reason=signal.aborted?'Stopped by user':error.message;
    status.textContent=reason;
    await recordJob(job,'Paused',reason.slice(0,500)).catch(()=>{status.textContent+=' • History unavailable';});
  }finally{
    await window.operatorMac({kind:'stop'}).catch(()=>{});
    run=null;start.disabled=false;stop.hidden=true;
  }
}
get('mac-check').onclick=async()=>{
  if(run)return;
  if(!window.operatorMac){status.textContent='Use the workspace tab opened by Launch Operator.command.';return;}
  status.textContent='Checking macOS permissions…';
  try {
    const {screen,input}=await window.operatorMac({kind:'status'});
    status.textContent='Screen recording '+(screen?'ready':'off')+' · Accessibility '+(input?'ready':'off');
  }catch(e){status.textContent=e.message;}
};
