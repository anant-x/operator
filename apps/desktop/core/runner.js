import {randomUUID} from 'node:crypto';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {Workspace,datedMoves} from './files.js';
import {commands,recipeNames,structuredOps} from './platform.js';
import {mcp,servers} from './mcp.js';

const fields={
  list:['query'],read:['path'],pdfText:['path'],write:['path','text','from'],move:['path','to'],trash:['path'],
  renameByDate:['query'],csv:['from'],command:['name'],recipe:['name'],shortcut:['name'],
  apps:[],windows:['app'],controls:['app','window'],press:['app','window','label','role'],
  setField:['app','window','label','role','text','from'],clipboardRead:[],clipboardWrite:['text','from'],
  mcpList:['server'],mcpCall:['server','tool','args'],assertContains:['from','text']
};
const mutations=new Set(['move','write','trash']);
const automatic=new Set(['list','read','pdfText','command','apps','windows','controls','csv','assertContains']);
const dynamic=new Set(['csv','assertContains','write','setField','clipboardWrite']);
const repeatable=new Set(['list','read','pdfText','apps','windows','controls','recipe','command']);
export function policy(step,tainted=false){
  if(automatic.has(step.op))return 'read';
  if(tainted||step.from!=null||['trash','press','shortcut','clipboardRead','clipboardWrite','mcpCall','mcpList'].includes(step.op))return 'confirm';
  if(step.op==='setField'&&['TextEdit','Notes'].includes(step.app)&&step.role==='AXTextArea')return 'app';
  if(step.op==='write'&&!step.expected)return 'workspace';
  return 'confirm';
}
export function cleanPlan(plan){
  if(!Array.isArray(plan)||!plan.length||plan.length>80)throw Error('Choose 1–80 steps.');
  const seen=new Set();
  return plan.map((s,i)=>{
    if(!s||typeof s.op!=='string'||!Object.hasOwn(fields,s.op))throw Error('Unknown operation at step '+(i+1));
    const out={op:s.op};
    for(const key of Object.keys(s)){
      if(key==='op')continue;
      if(!fields[s.op].includes(key))throw Error('Unexpected argument '+key);
      if(key==='from'){
        if(!dynamic.has(s.op)||!Number.isInteger(s.from)||s.from<1||s.from>i)throw Error('Use a prior step number.');
      }else if(key==='args'){
        if(!s.args||Array.isArray(s.args)||typeof s.args!=='object'||JSON.stringify(s.args).length>16000)throw Error('Invalid MCP arguments.');
      }else if(typeof s[key]!=='string'||s[key].length>(key==='text'?131072:500))throw Error('Invalid '+key);
      out[key]=s[key];
    }
    if(s.op==='command'&&!commands.has(s.name))throw Error('Unsupported command.');
    if(s.op==='recipe'&&!recipeNames.includes(s.name))throw Error('Unsupported recipe.');
    if(['setField','press'].includes(s.op)&&/^(Terminal|iTerm2?|Script Editor|Keychain Access|Passwords|System Settings)$/i.test(s.app||''))throw Error('Use a supported editor or the command allowlist.');
    if(s.op==='setField'&&/password|passcode|credential|verification code|token|secret/i.test(s.label||''))throw Error('Complete secure fields yourself.');
    if(s.from!=null&&s.text!=null&&s.op!=='assertContains')throw Error('Use text or a prior result, not both.');
    if(['csv','assertContains'].includes(s.op)&&s.from==null)throw Error('Choose an earlier step.');
    const signature=JSON.stringify([s.op,...fields[s.op].map(k=>s[k])]);
    if(!repeatable.has(s.op)&&seen.has(signature))throw Error('Repeated operation blocked. Inspect the last result.');
    seen.add(signature);
    return out;
  });
}
export function toCSV(text){
  const rows=text.trim().split(/\r?\n/).map(line=>line.trim().split(/\t|\s{2,}|\s*\|\s*/));
  if(!rows.length||rows[0].length<2||rows.some(row=>row.length!==rows[0].length))throw Error('Expected a rectangular text table separated by tabs, pipes or multiple spaces.');
  return rows.map(row=>row.map(cell=>'"'+(/^[=+@-]/.test(cell)?"'":'')+cell.replaceAll('"','""')+'"').join(',')).join('\r\n')+'\r\n';
}
export class DesktopRunner {
  constructor({workspace,platform,config,connect=mcp}){
    this.files=workspace;this.platform=platform;this.config=config;this.connect=connect;
  }
  async preview(raw){
    this.plan=null;
    await this.files.init();
    let steps=cleanPlan(raw);
    if(steps.some(s=>s.op==='renameByDate')){
      if(steps.length!==1)throw Error('Date rename must be a standalone plan.');
      steps=cleanPlan(datedMoves(await this.files.list(steps[0].query)));
    }
    const touched=new Set();
    for(const s of steps){
      if(mutations.has(s.op)){
        for(const path of [s.path,s.to].filter(Boolean)){
          if(touched.has(path.toLowerCase()))throw Error('Conflicting file operations. Split the plan.');
          touched.add(path.toLowerCase());
        }
        const record=await this.files.change({...s,text:s.from?'':s.text},true);
        s.expected=record.before;
      }
      if(['read','pdfText'].includes(s.op))await this.files.path(s.path);
    }
    this.plan={id:randomUUID(),steps,grants:new Set(),outputs:[],expires:Date.now()+900000};
    return {id:this.plan.id,steps:steps.map(({expected,...s})=>({...s,existing:Boolean(expected),policy:policy({...s,expected})}))};
  }
  async next(id,approval,signal){
    const plan=this.plan;
    if(!plan||plan.id!==id||plan.expires<Date.now())throw Error('Preview the plan again.');
    const index=plan.outputs.length;
    const s={...plan.steps[index]};
    if(!s.op)throw Error('Plan is finished.');
    const input=s.from?plan.outputs[s.from-1]?.text:null;
    if(s.from&&typeof input!=='string')throw Error('Previous result has no plain text.');
    if(s.from&&['write','setField','clipboardWrite'].includes(s.op))s.text=input;
    const tier=policy(s,plan.untrusted);
    const grant=tier==='app'&&plan.grants.has(s.app);
    if(!grant&&['app','confirm'].includes(tier)){
      if(!plan.ticket||approval!==plan.ticket){
        plan.ticket=randomUUID();
        return {review:{ticket:plan.ticket,tier,step:s,untrusted:!!plan.untrusted}};
      }
      plan.ticket=null;
      if(tier==='app')plan.grants.add(s.app);
    }
    signal?.throwIfAborted();
    let result;
    try{
      if(mutations.has(s.op))result=await this.files.change(s);
      else if(s.op==='read')result={text:await this.files.read(s.path)};
      else if(s.op==='list')result={files:await this.files.list(s.query)};
      else if(s.op==='assertContains'){
        if(!s.text||!input.includes(s.text))throw Error('Expected text not found.');
        result={verified:true};
      }else if(s.op==='csv')result={text:toCSV(input)};
      else if(['mcpList','mcpCall'].includes(s.op)){
        const config=await servers(this.config);
        if(!Object.hasOwn(config,s.server))throw Error('Unknown local server.');
        result=await this.connect(config[s.server],s.op==='mcpCall'?s:null,signal);
      }else{
        for(let attempt=1;attempt<=2;attempt++){
          try{result=await this.platform(s,this.files,signal);break;}
          catch(err){
            if(attempt===2||!['controls','windows','apps'].includes(s.op)||signal?.aborted)throw err;
            await new Promise(resolve=>setTimeout(resolve,300));
          }
        }
      }
      signal?.throwIfAborted();
    }catch(e){this.plan=null;throw e;}
    if(!mutations.has(s.op)&&!['assertContains','csv','command'].includes(s.op))plan.untrusted=true;
    plan.outputs.push(result);
    const done=plan.outputs.length===plan.steps.length;
    if(done)this.plan=null;
    return {done,index:index+1,result,untrusted:!!plan.untrusted};
  }
}
export function desktopTools(panel,url,platform,home=homedir()){
  const base=join(home,'.operator');
  const files=new Workspace(join(home,'Operator Workspace'),join(base,'snapshots'));
  const config=join(base,'mcp.json');
  const runner=new DesktopRunner({workspace:files,platform,config});
  let active;
  function cancel(){active?.abort();runner.plan=null;}
  panel.on('close',cancel);
  panel.on('framenavigated',frame=>{if(frame===panel.mainFrame())cancel();});
  return async ({page,frame},request)=>{
    if(page!==panel||frame!==panel.mainFrame()||frame.url()!==url)throw Error('Dedicated workspace only.');
    if(request.kind==='cancel'){cancel();return;}
    if(active)throw Error('Wait for the previous step.');
    active=new AbortController();
    try{
      if(request.kind==='preview')return await runner.preview(request.steps);
      if(request.kind==='next')return await runner.next(request.id,request.approval,active.signal);
      await files.init();
      if(request.kind==='info'){
        const names=await servers(config).then(Object.keys).catch(()=>[]);
        return {root:files.root,history:await files.recent(),servers:names};
      }
      if(request.kind==='undo'){runner.plan=null;return await files.undo(request.id);}
      throw Error('Unknown request.');
    }finally{active=null;}
  };
}
