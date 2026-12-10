import {DesktopRunner} from '../apps/desktop/core/runner.js';
import {macPlatform} from '../apps/desktop/core/platform.js';
import {Workspace} from '../apps/desktop/core/files.js';
import {execFileSync} from 'node:child_process';
import {mkdtemp,writeFile,readFile,utimes,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';

const base=await mkdtemp(join(tmpdir(),'operator-eval-'));
const root=join(base,'workspace'),binary=join(base,'helper');
const workspace=new Workspace(root,join(base,'snapshots'));
const platform=macPlatform(async req=>{
  const result=JSON.parse(execFileSync(binary,[],{input:JSON.stringify(req)+'\n',encoding:'utf8'}));
  if(result.error)throw Error(result.error);
  return result;
});
const runner=new DesktopRunner({workspace,platform});
const results=[];
async function evaluate(name,run){
  const start=Date.now();
  try{await run();results.push({name,passed:true,elapsedMs:Date.now()-start});}
  catch(error){results.push({name,passed:false,reason:error.message});process.exitCode=1;}
}
async function execute(steps){
  const {id}=await runner.preview(steps);
  const outputs=[];
  for(let i=0;i<10;i++){
    let reply=await runner.next(id);
    if(reply.review)reply=await runner.next(id,reply.review.ticket);
    outputs.push(reply.result);
    if(reply.done)return outputs;
  }
  throw Error('Too many operations');
}
try{
  await workspace.init();
  execFileSync('swiftc',['-parse-as-library','apps/desktop/Mac.swift','-o',binary]);
  await evaluate('Prefix three documents by modification date',async()=>{
    for(const n of ['a','b','c']){
      const path=join(root,n+'.txt');await writeFile(path,n);await utimes(path,1704067200,1704067200);
    }
    await execute([{op:'renameByDate'}]);
    for(const n of ['a','b','c'])assert.equal(await workspace.read('2024-01-01_'+n+'.txt'),n);
  });
  await evaluate('Extract an actual text PDF into a spreadsheet-readable CSV',async()=>{
    execFileSync('swift',['tests/native/table.swift',join(root,'table.pdf')]);
    await execute([{op:'pdfText',path:'table.pdf'},{op:'csv',from:1},{op:'write',path:'table.csv',from:2}]);
    assert.equal(await workspace.read('table.csv'),'"Name","Score"\r\n"Ada","92"\r\n"Kai","87"\r\n');
  });
  await evaluate('Restore a trashed document from a verified snapshot',async()=>{
    await writeFile(join(root,'letter.txt'),'original');
    const [result]=await execute([{op:'trash',path:'letter.txt'}]);
    await workspace.undo(result.id);
    assert.equal(await readFile(join(root,'letter.txt'),'utf8'),'original');
  });
  await evaluate('Run allowlisted system information command',async()=>{
    const [result]=await execute([{op:'command',name:'system'}]);
    assert.match(result.text,/Darwin/);
  });
  console.log(JSON.stringify({mode:'Real local operations with fixed plans, generated input and scripted approvals',results},null,2));
}finally{await rm(base,{recursive:true,force:true});}
