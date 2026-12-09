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
  let session, busy=false;
  return async ({page,frame},request)=>{
    if(request.kind==='stop' && page===panel && frame===panel.mainFrame()){session?.controller.abort();session=null;return;}
    if(page!==panel || frame!==panel.mainFrame() || frame.url()!==url) throw Error('Dedicated Operator panel only');

    if(busy) throw Error('Desktop busy');
    busy=true;
    try {
      if(request.kind==='status')return await invoke({action:'status'},new AbortController().signal);
      if(request.kind==='start'){
        session?.controller.abort();
        session={controller:new AbortController(),expires:Date.now()+600000,remaining:30};
        return;
      }
      const s=session;
      if(!s || Date.now()>s.expires) throw Error('Start a new Mac task');
      if((request.kind==='capture' && !s.pending || request.kind==='recheck' && s.pending) && s.remaining-->0){
        const data=await invoke({action:'capture'},s.controller.signal);
        if(session!==s) throw Error('Stopped');
        if(s.pid && s.pid!==data.pid) throw Error('Active app changed. Start another task.');
        s.focus=data.focus;s.image=data.image;s.pid=data.pid;s.pending=request.kind==='recheck'?null:Date.now();
        return {image:data.image,app:data.app,focus:data.focus,labels:data.labels};
      }
      if(request.kind==='review' && s.pending && Date.now()-s.pending<60000){
        s.pending=null;
        return await invoke({pid:s.pid,focus:s.focus,preview:s.image.split(',').pop(),step:checkedStep(request.step)},s.controller.signal);
      }
      throw Error('Frame expired or step limit reached. Review progress and restart.');
    } finally {busy=false;}
  };
}
export async function connectMac(panel,url,profile){
  const source=fileURLToPath(new URL('./Mac.swift',import.meta.url));
  const binary=join(profile,'OperatorMac');
  let compiled=false;
  const invoke=async(input,signal)=>{
    if(!compiled){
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
  const bridge=desktopBridge(panel,url,invoke);
  await panel.exposeBinding('operatorMac',bridge);
  const cancel=()=>bridge({page:panel,frame:panel.mainFrame()},{kind:'stop'}).catch(()=>{});
  panel.on('close',cancel);
  panel.on('framenavigated',frame=>{if(frame===panel.mainFrame()) cancel();});
}
