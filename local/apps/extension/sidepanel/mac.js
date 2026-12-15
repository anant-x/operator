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
  if(!confirm((saved?'Resume '+goal+'? Check the last input before approving another. ':'')+'Send selected-display screenshots, recognized text and focus details to your vision model? Goal and status stay in local history. Hide private windows. Switch to the target app within five seconds. Each input requires approval.'))return;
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
    const limit=Number(get('mac-limit').value);
    const destinations=[...get('handoff-list').querySelectorAll('input:checked')].map(el=>({pid:Number(el.value),name:el.dataset.app}));
    get('handoff-list').replaceChildren();
    await window.operatorMac({kind:'start',limit,allowed:destinations.map(w=>w.pid),display:Number(get('display-list').value)||undefined});
    await recordJob(job,'Started');
    const history=[];
    let priorImage=null,unchanged=0;
    for(let i=5;i>0;i--){
      signal.throwIfAborted();
      status.textContent='Switch to your Mac app • '+i+'s';
      await sleep(1000);
    }
    for(let i=1;i<limit;i++){
      signal.throwIfAborted();
      status.textContent='Checking display • '+i+'/'+limit;
      const {app,image,focus,labels}=await window.operatorMac({kind:'capture'});
      job.app=app;
      signal.throwIfAborted();
      const same=Boolean(priorImage && priorImage===image);
      unchanged=same?unchanged+1:0;
      if(unchanged>=2)throw Error('Screen unchanged after two inputs. Inspect the application before continuing.');
      const step=await macStep(settings,{goal,app,focus,labels,destinations,recovery,previous:history.slice(-8),unchanged:same},same?null:image,signal);
      priorImage=image;
      if(same && !['done','help'].includes(step.action) && JSON.stringify(step)===JSON.stringify(history.at(-1)))throw Error('No visible change. Repeating this input could duplicate an action.');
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

const tools=get('screen-tools');
let selection=0;
function clearPreview(){
  endWatch();
  selection++;
  get('window-preview').hidden=true;
  get('window-preview').removeAttribute('src');
  get('window-text').textContent='';
}
get('mac-tools').onclick=()=>{if(!run)tools.showModal();};
get('screen-close').onclick=()=>tools.close();
tools.onclose=()=>{
  clearPreview();
  get('window-list').replaceChildren(new Option('List windows first',''));
  get('screen-result').textContent='';
  if(!run)window.operatorMac?.({kind:'stop'}).catch(()=>{});
};
get('window-list').onchange=clearPreview;
async function inspect(kind){
  const note=get('screen-result');
  if(!window.operatorMac){note.textContent='Open the dedicated Operator Mac launcher first.';return;}
  if((await defaultStore.getSettings()).emergencyStop){note.textContent='Unlock Operator before capture.';return;}
  clearPreview();
  const token=selection;
  const request={kind};
  if(kind==='inspect'){
    const item=get('window-list').selectedOptions[0];
    if(!item?.value){note.textContent='Select a window first.';return;}
    request.id=Number(item.value); request.pid=Number(item.dataset.pid);
  }
  note.textContent='Checking locally…';
  try{
    const result=await window.operatorMac(request);
    if(token!==selection||!tools.open)return;
    if(kind==='sources'){
      const list=get('window-list');
      list.replaceChildren(new Option('Choose a window',''));
      for(const w of result.windows){
        const option=new Option([w.app,w.title].filter(Boolean).join(' · '),String(w.id));
        option.dataset.pid=String(w.pid);list.add(option);
      }
      const targets=get('handoff-list');
      targets.replaceChildren();
      for(const [pid,app] of new Map(result.windows.map(w=>[w.pid,w.app]))){
        const label=document.createElement('label'),check=document.createElement('input');
        check.type='checkbox';check.value=String(pid);check.dataset.app=app;
        label.append(check,document.createTextNode(' '+app+' '));targets.append(label);
      }
      const displays=get('display-list');
      displays.replaceChildren(new Option('Main display',''));
      result.displays.forEach((d,i)=>displays.add(new Option('Display '+(i+1)+' · '+d.width+' × '+d.height,String(d.id))));
      note.textContent=result.windows.length+' windows • '+result.displays.length+' displays';
    }else if(kind==='inspect'){
      get('window-preview').src=result.image;
      get('window-preview').hidden=false;
      get('window-text').textContent=result.labels.map(l=>l.label).join('\n');
      note.textContent='Local only • '+result.app+' • '+result.labels.length+' labels';
    }else note.textContent='Capture and OCR passed • '+result.width+' × '+result.height+' • Input '+(result.input?'available':'needs Accessibility');
  }catch(e){if(token===selection)note.textContent=e.message;}
}
get('screen-list').onclick=()=>inspect('sources');
get('screen-test').onclick=()=>inspect('test');
get('window-read').onclick=()=>inspect('inspect');
chrome.storage.onChanged.addListener((changes,area)=>{
  if(area==='local' && changes.operator_emergency_v10?.newValue){
    if(run)cancel();
    if(tools.open)tools.close();
  }
});

let timer=null,watchGeneration=0;
function endWatch(){
  watchGeneration++;
  clearTimeout(timer);timer=null;
  get('window-watch').textContent='Watch locally';
}
get('window-watch').onclick=async()=>{
  const note=get('watch-note');
  if(timer!==null){endWatch();note.textContent='Stopped.';return;}
  const item=get('window-list').selectedOptions[0];
  const phrase=get('watch-phrase').value.trim().toLowerCase();
  if(!item?.value||!phrase){note.textContent='Choose a window and enter a phrase.';return;}
  clearPreview();
  const tag=watchGeneration,expires=Date.now()+600000;
  const request={kind:'inspect',id:Number(item.value),pid:Number(item.dataset.pid)};
  let scans=0;
  get('window-watch').textContent='Stop watch';
  const scan=async()=>{
    if(tag!==watchGeneration||!tools.open)return;
    if(Date.now()>=expires){endWatch();note.textContent='Watch expired.';return;}
    timer=-1;
    try{
      if((await defaultStore.getSettings()).emergencyStop)throw Error('Operator paused.');
      if(tag!==watchGeneration)return;
      const frame=await window.operatorMac(request);
      if(tag!==watchGeneration)return;
      scans++;
      if(frame.labels.map(x=>x.label).join(' ').toLowerCase().includes(phrase)){
        endWatch();
        note.textContent='Matched on scan '+scans+' · '+new Date().toLocaleTimeString();
        await chrome.notifications.create({type:'basic',title:'Operator • Window watch',message:'Your selected text appeared.',iconUrl:chrome.runtime.getURL('icons/icon128.png')}).catch(()=>{});
        return;
      }
      note.textContent='Watching locally · '+scans+' checks';
      timer=setTimeout(scan,10000);
    }catch(error){if(tag===watchGeneration){endWatch();note.textContent=error.message;}}
  };
  await scan();
};
