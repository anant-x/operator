import {desktopTools} from './core/runner.js';
import {macPlatform} from './core/platform.js';
import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {stat} from 'node:fs/promises';
import {promisify} from 'node:util';

export function checkedStep(step){
  const pair=['x','y'];
  const fields=new Map([['click',pair],['double',pair],['move',pair],['scroll',[...pair,'lines']],['drag',[...pair,'toX','toY']],['type',['text']],['key',['key']]]).get(step?.action);
  if(!fields) throw Error('Unsupported desktop action');
  const clean={action:step.action};
  for(const key of fields){
    const value=step[key];
    if(key==='text'||key==='key'){
      if(typeof value!=='string'||!value.length||value.length>240||/[\p{Cc}\p{Cf}]/u.test(value))throw Error('Invalid desktop text');
    }else if(!Number.isInteger(value)||(key==='lines'?Math.abs(value)>12:value<0||value>999))throw Error('Invalid desktop location');
    clean[key]=value;
  }
  return clean;
}

export function desktopBridge(panel,url,invoke) {
  let session, busy=false, auxiliary, choices=[];
  return async ({page,frame},request)=>{
    if(request.kind==='stop' && page===panel && frame===panel.mainFrame()){session?.controller.abort();auxiliary?.abort();session=null;return;}
    if(page!==panel || frame!==panel.mainFrame() || frame.url()!==url) throw Error('Dedicated Operator panel only');

    if(busy) throw Error('Desktop busy');
    busy=true;
    try {
      if(['status','test','sources','inspect'].includes(request.kind)){
        if(session)throw Error('Finish the desktop task first.');
        auxiliary=new AbortController();
        const input={action:request.kind};
        if(request.kind==='inspect'){
          if(!Number.isInteger(request.id)||!Number.isInteger(request.pid))throw Error('Choose an available window.');
          Object.assign(input,{id:request.id,pid:request.pid});
        }
        const info=await invoke(input,auxiliary.signal);
        if(request.kind==='sources')choices=info.windows.map(w=>({pid:w.pid,name:w.app}));
        return info;
      }
      if(request.kind==='start'){
        session?.controller.abort();
        const limit=[15,30,60,120].includes(request.limit)?request.limit:30;
        const allowed=choices.filter(w=>Array.isArray(request.allowed)&&request.allowed.includes(w.pid));
        session={allowed,controller:new AbortController(),display:request.display||undefined,expires:Date.now()+Math.max(10,limit/3)*60000,remaining:limit};
        return;
      }
      const s=session;
      if(!s || Date.now()>s.expires) throw Error('Start a new Mac task');
      if((request.kind==='capture' && !s.pending || request.kind==='recheck' && s.pending) && s.remaining-->0){
        const data=await invoke({action:'capture',display:s.display},s.controller.signal);
        if(session!==s) throw Error('Stopped');
        if(s.pid && s.pid!==data.pid) throw Error('Active app changed. Start another task.');
        s.display=data.display;s.bounds=data.bounds;s.focus=data.focus;s.image=data.image;s.pid=data.pid;s.pending=request.kind==='recheck'?null:Date.now();
        return {image:data.image,app:data.app,focus:data.focus,labels:data.labels};
      }
      if(request.kind==='review' && s.pending && Date.now()-s.pending<60000){
        const expires=Math.min(s.pending+60000,s.expires);
        s.pending=null;
        const switching=request.step?.action==='switchApp';
        let step;
        if(switching){
          const target=s.allowed.find(w=>w.pid===request.step.destination);
          if(!target||target.pid===s.pid)throw Error('Choose an approved destination first.');
          step={action:'switchApp',destination:target.pid,name:target.name};
        }else step=checkedStep(request.step);
        const result=await invoke({pid:s.pid,display:s.display,bounds:s.bounds,expires,focus:s.focus,preview:s.image.split(',').pop(),step},s.controller.signal);
        if(switching && result.ok)s.pid=step.destination;
        return result;
      }
      throw Error('Frame expired or step limit reached. Review progress and restart.');
    } finally {busy=false;auxiliary=null;}
  };
}
// The Swift helper as a plain function, usable without the panel (operatord desktop agents).
export function macInvoker(profile){
  const source=fileURLToPath(new URL('./Mac.swift',import.meta.url));
  const binary=process.env.OPERATOR_BUNDLED_HELPER || join(profile,'OperatorMac');
  let compiled=false;
  return async(input,signal)=>{
    if(!compiled && !process.env.OPERATOR_BUNDLED_HELPER){
      const built=await stat(binary).catch(()=>null);
      if(!built || built.mtimeMs<(await stat(source)).mtimeMs)
        await promisify(execFile)('/usr/bin/swiftc',['-parse-as-library',source,'-o',binary],{signal,timeout:120000});
      compiled=true;
    }
    return new Promise((resolve,reject)=>{
      const child=execFile(binary,input.action==='status'?['--status']:[],{signal,timeout:90000,maxBuffer:12000000},(err,out)=>{
        if(err)return reject(err);
        try { const data=JSON.parse(out);data.error?reject(Error(data.error)):resolve(data); }
        catch {reject(Error('Mac helper returned no result'));}
      });
      child.stdin.on('error',()=>{});
      child.stdin.end(JSON.stringify(input)+'\n');
    });
  };
}

export async function connectMac(panel,url,profile){
  const invoke=macInvoker(profile);
  const bridge=desktopBridge(panel,url,invoke);
  await panel.exposeBinding('operatorMac',bridge);
  await panel.exposeBinding('operatorDesktop',desktopTools(panel,url,macPlatform(invoke)));
  const cancel=()=>bridge({page:panel,frame:panel.mainFrame()},{kind:'stop'}).catch(()=>{});
  panel.on('close',cancel);
  panel.on('framenavigated',frame=>{if(frame===panel.mainFrame()) cancel();});
  return invoke;
}
