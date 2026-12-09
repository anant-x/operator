import {macStep} from '../background/apiClient.js';
import {defaultStore} from '../shared/storage.js';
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
start.onclick=async event=>{
  if(!event.isTrusted || run)return;
  const goal=get('prompt-input').value.trim();
  if(!window.operatorMac){status.textContent='Open Launch Operator.command and use its workspace tab.';return;}
  if(!goal){status.textContent='Write the Mac task in the chat box first.';return;}
  if(!confirm('Send main-display screenshots to your configured vision model for this task? Hide private windows. Switch to the target app within five seconds. Each input requires approval.'))return;
  run=new AbortController();
  const {signal}=run;
  start.disabled=true;stop.hidden=false;
  try {
    const settings=await defaultStore.getSettings();
    if(settings.emergencyStop || get('permission-mode-select').value==='restricted')throw Error('Mac input is disabled in this mode.');
    if(settings.provider==='backend' || (!settings.apiKey && settings.provider!=='custom'))throw Error('Configure a direct vision model in Settings first.');
    signal.throwIfAborted();
    await window.operatorMac({kind:'start'});
    const history=[];
    for(let i=5;i>0;i--){
      signal.throwIfAborted();
      status.textContent='Switch to your Mac app • '+i+'s';
      await sleep(1000);
    }
    for(let i=1;i<=30;i++){
      signal.throwIfAborted();
      status.textContent='Checking main display • '+i+'/30';
      const {app,image}=await window.operatorMac({kind:'capture'});
      signal.throwIfAborted();
      const step=await macStep(settings,{goal,app,previous:history.slice(-8)},image,signal);
      signal.throwIfAborted();
      if(['done','help'].includes(step.action)){
        if(!step.evidence?.trim())throw Error('No completion evidence. Check your app.');
        status.textContent=(step.action==='done'?'Model reports completion • ':'Needs your help • ')+step.evidence;
        return;
      }
      if(history.length>=2 && history.slice(-2).every(a=>JSON.stringify(a)===JSON.stringify(step)))throw Error('Repeated action stopped. Check your app.');
      status.textContent='Review action '+i+' in '+app;
      await window.operatorMac({kind:'review',step});
      history.push(step);
      await sleep(850);
    }
    status.textContent='Paused at 30 steps. Check progress before continuing.';
  }catch(error){if(!signal.aborted)status.textContent=error.message;}
  finally{
    await window.operatorMac({kind:'stop'}).catch(()=>{});
    run=null;start.disabled=false;stop.hidden=true;
  }
};

get('mac-check').onclick=async()=>{
  if(run)return;
  if(!window.operatorMac){status.textContent='Use the workspace tab opened by Launch Operator.command.';return;}
  status.textContent='Checking macOS permissions…';
  try {
    const {screen,input}=await window.operatorMac({kind:'status'});
    status.textContent='Screen recording '+(screen?'ready':'off')+' · Accessibility '+(input?'ready':'off');
  }catch(e){status.textContent=e.message;}
};
