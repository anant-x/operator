import {mkdir,lstat,readdir,readFile,writeFile,copyFile,unlink,rename,realpath} from 'node:fs/promises';
import {join,dirname,basename} from 'node:path';
import {constants} from 'node:fs';
import {randomUUID,createHash} from 'node:crypto';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const reserved=/(^\.|[\u0000-\u001f\\:]|\.(?:pem|p12|key|kdbx|env|keychain|command|sh|app|pkg|exe|bat|ps1)$)/i;
const valid=name=>name && !reserved.test(name) && name.length<=200;
async function stat(path){
  try{return await lstat(path);}catch(e){if(e.code!=='ENOENT')throw e;return null;}
}
async function fileInfo(path){
  const info=await stat(path);
  if(!info)return null;
  if(!info.isFile()||info.nlink!==1||info.isSymbolicLink())throw Error('Only standalone regular files are supported.');
  if(info.size>16*1024*1024)throw Error('File exceeds 16 MiB workspace limit.');
  return info;
}
async function digest(path){
  return await fileInfo(path)?hash(await readFile(path)):null;
}
export class Workspace {
  constructor(root,history){this.root=root;this.history=history;}
  async init(){
    for(const dir of [this.root,this.history]){
      await mkdir(dir,{recursive:true,mode:0o700});
      if((await lstat(dir)).isSymbolicLink())throw Error('Workspace and snapshot folders cannot be links.');
    }
    this.root=await realpath(this.root);this.history=await realpath(this.history);
    if(this.history===this.root||this.history.startsWith(this.root+'/'))throw Error('History must live outside the workspace.');
  }
  async path(name){
    if(typeof name!=='string'||name.length>900||!name.split('/').every(valid))throw Error('Use a relative workspace path without hidden or restricted files.');
    const path=join(this.root,name);
    const dir=dirname(path);
    if(await realpath(dir)!==dir)throw Error('Linked directories are not supported.');
    await fileInfo(path);
    return path;
  }
  async list(query=''){
    const files=[];
    let visited=0;
    const visit=async (dir,prefix,depth)=>{
      if(depth>8)return;
      for(const entry of await readdir(dir,{withFileTypes:true})){
        if(++visited>3000)throw Error('Workspace too large for a single scan.');
        if(!valid(entry.name)||entry.isSymbolicLink())continue;
        const name=prefix+entry.name;
        if(entry.isDirectory()){await visit(join(dir,entry.name),name+'/',depth+1);continue;}
        if(!entry.isFile()||!name.toLowerCase().includes(query.toLowerCase()))continue;
        const info=await lstat(join(dir,entry.name));
        if(info.nlink===1)files.push({name,size:info.size,date:info.mtime.toISOString().slice(0,10)});
      }
    };
    await visit(this.root,'',0);
    return files.sort((a,b)=>a.name.localeCompare(b.name));
  }
  async read(name){
    const path=await this.path(name);
    const info=await fileInfo(path);
    if(!info||info.size>128*1024)throw Error('Choose a UTF-8 file up to 128 KiB.');
    const data=await readFile(path);
    if(data.includes(0))throw Error('Binary file. Select a text file.');
    return new TextDecoder('utf-8',{fatal:true}).decode(data);
  }
  async change(step,preview=false){
    const {op,path:name}=step;
    if(!['write','move','trash'].includes(op))throw Error('Unknown file operation');
    const src=await this.path(name);
    const before=await digest(src);
    if(!before&&op!=='write')throw Error('Source missing: '+name);
    const dest=op==='move'?await this.path(step.to):src;
    if(op==='move'&&await stat(dest))throw Error('Destination exists. No files changed.');
    if(op==='write'&&(typeof step.text!=='string'||Buffer.byteLength(step.text)>131072))throw Error('Expected text up to 128 KiB.');
    const after=op==='trash'?null:op==='write'?hash(step.text):before;
    const record={op,path:name,to:step.to,before,after};
    if(preview)return record;
    if(Object.hasOwn(step,'expected')&&before!==step.expected)throw Error('Source changed since preview.');
    const id=Date.now()+'-'+randomUUID();
    const folder=join(this.history,id);
    await mkdir(folder,{mode:0o700});
    const backup=join(folder,'before');
    if(before){
      await copyFile(src,backup,constants.COPYFILE_EXCL);
      if(await digest(backup)!==before)throw Error('Source changed during snapshot.');
    }
    await writeFile(join(folder,'operation.json'),JSON.stringify(record),{flag:'wx',mode:0o600});
    if(await digest(src)!==before)throw Error('Source changed during preview.');
    if(op==='write'){
      if(!before)await writeFile(src,step.text,{flag:'wx',mode:0o600});
      else{
        const temporary=join(dirname(src),'.operator-'+randomUUID());
        await writeFile(temporary,step.text,{flag:'wx',mode:0o600});
        await rename(temporary,src);
      }
    }else{
      if(op==='move'){
        await copyFile(src,dest,constants.COPYFILE_EXCL);
        if(await digest(dest)!==before)throw Error('Copy did not match source.');
      }
      if(await digest(src)!==before)throw Error('Source changed before removal. Check the copy.');
      await unlink(src);
    }
    if(await digest(dest)!==after||(op==='move'&&await stat(src)))throw Error('File verification failed. Check snapshots.');
    await writeFile(join(folder,'done'),'verified',{flag:'wx'});
    return {...record,id,verified:true};
  }
  async recent(){
    const records=[];
    for(const id of (await readdir(this.history)).sort().reverse()){
      if(!/^\d+-[a-f0-9-]{36}$/.test(id))continue;
      const dir=join(this.history,id);
      if(!(await stat(join(dir,'done')))||await stat(join(dir,'undone')))continue;
      records.push({...JSON.parse(await readFile(join(dir,'operation.json'),'utf8')),id});
      if(records.length>=30)break;
    }
    return records;
  }
  async undo(id){
    const r=(await this.recent()).find(row=>row.id===id);
    if(!r)throw Error('Snapshot unavailable.');
    const dir=join(this.history,id);
    const src=await this.path(r.path),dest=r.op==='move'?await this.path(r.to):src;
    if(await digest(dest)!==r.after||(r.op==='move'&&await stat(src)))throw Error('A file changed after this operation. Undo refused.');
    if(r.before){
      const backup=join(dir,'before');
      if(await digest(backup)!==r.before)throw Error('Snapshot verification failed.');
      if(r.op==='write'){
        const tmp=join(dirname(src),'.operator-'+randomUUID());
        await copyFile(backup,tmp,constants.COPYFILE_EXCL);
        await rename(tmp,src);
      }else await copyFile(backup,src,constants.COPYFILE_EXCL);
    }
    if(r.op==='move'||!r.before)await unlink(dest);
    if(await digest(src)!==r.before)throw Error('Restore verification failed.');
    await writeFile(join(dir,'undone'),'verified');
    return {restored:r.path,verified:true};
  }
}
export function datedMoves(rows){
  return rows.filter(row=>!/^\d{4}-\d{2}-\d{2}_/.test(basename(row.name))).map(row=>({
    op:'move',path:row.name,to:join(dirname(row.name),row.date+'_'+basename(row.name))
  }));
}
