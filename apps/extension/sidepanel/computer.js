import {computerPlan} from '../background/apiClient.js';
import {defaultStore} from '../shared/storage.js';
const $=key=>document.getElementById('computer-'+key);
const dialog=document.getElementById('computer');
const output=(tag,text)=>{const e=document.createElement(tag);e.textContent=text;return e;};
const status=text=>{$('status').textContent=text;};
const api=(kind,args={})=>window.operatorDesktop({kind,...args});
const examples={
  'List workspace files':[{op:'list'}],
  'Prefix files with date':[{op:'renameByDate'}],
  'PDF table to CSV':[{op:'pdfText',path:'table.pdf'},{op:'csv',from:1},{op:'write',path:'table.csv',from:2}],
  'Running applications':[{op:'apps'}],
  'Finder selection':[{op:'recipe',name:'finderSelection'}],
  'Mail unread count':[{op:'recipe',name:'mailUnread'}],
  'Calendars':[{op:'recipe',name:'calendarNames'}],
  'Notes titles':[{op:'recipe',name:'noteNames'}],
  'List Shortcuts':[{op:'recipe',name:'shortcuts'}],
  'Inspect TextEdit':[{op:'windows',app:'TextEdit'}],
  'Disk usage':[{op:'command',name:'disk'}]
};
const skillsKey='operator_computer_skills';
let plan,approval,running=false,controller,epoch=0;
function lock(on){
  running=on;
  for(const id of ['preview','goal','json','example','plan'])$(id).disabled=on;
  $('run').disabled=on||!plan;
}
function reset(){
  epoch++;controller?.abort();plan=null;approval=null;
  $('review').hidden=true;$('save').disabled=true;
  $('steps').replaceChildren();$('results').replaceChildren();$('detail').textContent='';lock(false);
}
function stop(){
  reset();
  if(window.operatorDesktop)api('cancel').catch(()=>{});
  status('Stopped. Review any operation already issued before restarting.');
}
async function permitted(){
  const settings=await defaultStore.getSettings();
  if(settings.emergencyStop)throw Error('Unlock Operator first.');
  return settings;
}
function handle(action){
  return async event=>{
    if(!event.isTrusted)return;
    try{await action(event);}catch(error){plan=null;lock(false);$('review').hidden=true;status(error.message);}
  };
}
function load(steps){
  if(running)return;
  reset();$('json').value=JSON.stringify(steps,null,2);$('editor').open=true;
  status('Review the arguments, then preview.');
}
async function refresh(){
  if(!window.operatorDesktop){status('Open Operator.app or the source desktop launcher to use Computer.');return;}
  const info=await api('info');
  $('root').textContent=info.root+' · Add files here before using a recipe.';
  for(const name of info.servers)examples['MCP · '+name]=[{op:'mcpList',server:name}];
  $('example').replaceChildren(new Option('Local recipes…',''),...Object.keys(examples).map(k=>new Option(k,k)));
  $('undo').replaceChildren();
  for(const row of info.history){
    const b=output('button','Undo '+row.op+' · '+row.path);
    b.className='btn btn-secondary';
    b.onclick=handle(async()=>{
      if(running||!confirm('Restore the previous state of '+row.path+'?'))return;
      if((await permitted()).permissionMode==='restricted')throw Error('Read-only mode.');
      reset();await api('undo',{id:row.id});status('Restored and verified '+row.path);await refresh();
    });
    $('undo').append(b);
  }
  const saved=(await chrome.storage.local.get(skillsKey))[skillsKey]||[];
  $('skills').replaceChildren();
  for(const skill of saved){
    const row=output('div','');const select=output('button',skill.name),remove=output('button','Forget');
    select.className=remove.className='btn btn-secondary';
    select.onclick=()=>load(skill.steps);
    remove.onclick=handle(async()=>{if(!running){await chrome.storage.local.set({[skillsKey]:saved.filter(s=>s.id!==skill.id)});await refresh();}});
    row.append(select,remove);$('skills').append(row);
  }
}
$('open').onclick=handle(async()=>{
  if(!dialog.open)dialog.showModal();
  $('goal').value=document.getElementById('prompt-input').value;
  status('Choose a local recipe or enter a goal.');await refresh();
});
$('close').onclick=()=>dialog.close();
dialog.onclose=()=>{stop();$('goal').value='';$('json').value='[{"op":"list"}]';$('detail').textContent='';};
$('stop').onclick=$('deny').onclick=stop;
$('example').onchange=()=>{if($('example').value)load(examples[$('example').value]);};
$('goal').oninput=$('json').oninput=()=>{reset();status('Preview the edited steps before running.');};
$('plan').onclick=handle(async()=>{
  if(!window.operatorDesktop)throw Error('Use the desktop launcher.');
  const goal=$('goal').value.trim();if(!goal)throw Error('Enter a goal first.');
  reset();lock(true);controller=new AbortController();const tag=epoch;
  const steps=await computerPlan(await permitted(),goal,controller.signal);
  if(tag!==epoch)return;
  lock(false);load(steps);await preview();
});
async function preview(){
  if(!window.operatorDesktop)throw Error('Use the desktop launcher.');
  reset();lock(true);const tag=epoch;
  const settings=await permitted();
  if(tag!==epoch)return;
  const p=await api('preview',{steps:JSON.parse($('json').value)});
  if(tag!==epoch)return;
  if(settings.permissionMode==='restricted'&&p.steps.some(s=>s.policy!=='read'))throw Error('Read-only mode blocks this plan.');
  plan=p;lock(false);
  for(const {op,policy,existing,...args} of p.steps){
    const li=output('li',op+' · '+policy+(existing?' · existing file':''));
    li.append(output('pre',JSON.stringify(args,null,2)));$('steps').append(li);
  }
  status('Dry run • '+p.steps.length+' steps. No actions executed. External results can require extra review.');
}
$('preview').onclick=handle(preview);
async function run(){
  if(!plan)return;
  const tag=epoch;lock(true);$('review').hidden=true;
  while(epoch===tag){
    const settings=await permitted();
    if(settings.permissionMode==='restricted'&&plan.steps.some(s=>s.policy!=='read'))throw Error('Read-only mode.');
    if(tag!==epoch)return;
    const r=await api('next',{id:plan.id,approval});approval=null;
    if(tag!==epoch)return;
    if(r.review){
      approval=r.review.ticket;
      $('detail').textContent=(r.review.untrusted?'Untrusted content was read. Check the target and data.\n':'')+JSON.stringify(r.review.step,null,2);
      $('allow').textContent=r.review.tier==='app'?'Allow text areas in this app for this plan':'Allow once';
      $('review').hidden=false;status('Waiting for your decision.');return;
    }
    const item=$('steps').children[r.index-1];item.dataset.done='true';
    const data=output('details','');data.open=true;
    data.append(output('summary','Step '+r.index+' · '+(r.result.verified?'Verified':'Result')),output('pre',JSON.stringify(r.result,null,2).slice(0,30000)));
    $('results').append(data);
    if(r.done){
      plan=null;lock(false);
      $('save').disabled=false;
      status('Plan finished. Check reported external effects before relying on them.');
      await refresh();return;
    }
  }
}
$('run').onclick=handle(run);
$('allow').onclick=handle(async()=>{if(approval&&!$('review').hidden)await run();});
$('save').onclick=handle(async()=>{
  const name=prompt('Skill name. Do not save private data or credentials.');if(!name?.trim())return;
  const list=(await chrome.storage.local.get(skillsKey))[skillsKey]||[];
  await chrome.storage.local.set({[skillsKey]:[{id:crypto.randomUUID(),name:name.trim().slice(0,80),steps:JSON.parse($('json').value)},...list].slice(0,40)});
  await refresh();
});
chrome.storage.onChanged.addListener((changes,area)=>{if(area==='local'&&changes.operator_emergency_v10?.newValue&&dialog.open)stop();});
