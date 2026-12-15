import {spawnSync} from 'node:child_process';
import {mkdirSync,writeFileSync,readdirSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
const results=[];
for(const name of ['unit','extension','security','integration','e2e']){
  const dir='tests/'+name;
  const files=readdirSync(dir).filter(f=>f.endsWith('.test.js')).map(f=>dir+'/'+f);
  const start=performance.now();
  const run=spawnSync(process.execPath,['--test','--test-reporter=tap','--test-concurrency=2',...files],{encoding:'utf8',timeout:300000});
  const count=key=>Number(run.stdout?.match(new RegExp('^# '+key+' ([0-9]+)','m'))?.[1]||0);
  const row={suite:name,tests:count('tests'),passed:count('pass'),failed:count('fail'),skipped:count('skipped'),elapsedMs:Math.round(performance.now()-start)};
  results.push(row);
  if(run.status!==0||!row.tests||row.passed!==row.tests){
    console.error(run.error||run.stdout,run.stderr);process.exitCode=1;
  }
}
console.table(results);
mkdirSync('artifacts',{recursive:true});
writeFileSync('artifacts/verification.json',JSON.stringify({timestamp:new Date().toISOString(),node:process.version,platform:process.platform,arch:process.arch,results},null,2)+'\n');
