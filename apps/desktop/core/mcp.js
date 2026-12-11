import {spawn} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {isAbsolute} from 'node:path';

export async function servers(path){
  let json;
  try{json=JSON.parse(await readFile(path,'utf8'));}catch(e){if(e.code==='ENOENT')return {};throw e;}
  const config=json.mcpServers;
  if(!config||typeof config!=='object'||Array.isArray(config))throw Error('Expected mcpServers in local config.');
  for(const [name,c] of Object.entries(config)){
    if(!/^[\w.-]{1,64}$/.test(name)||!isAbsolute(c.command)||!Array.isArray(c.args||[])||!(c.args||[]).every(a=>typeof a==='string'))throw Error('Invalid local MCP entry.');
  }
  return config;
}

// One short-lived, explicitly configured local server per operation. No ambient API keys.
export async function mcp(config,call,signal){
  signal?.throwIfAborted();
  const child=spawn(config.command,config.args||[],{shell:false,stdio:['pipe','pipe','ignore'],env:{PATH:process.env.PATH,HOME:process.env.HOME}});
  let buffer='',id=0,waiting;
  const fail=error=>{waiting?.reject(error);waiting=null;};
  const cancel=()=>{fail(Error('MCP cancelled'));child.kill();};
  signal?.addEventListener('abort',cancel,{once:true});
  child.on('error',fail);child.stdin.on('error',fail);
  child.on('exit',()=>fail(Error('MCP server exited.')));
  child.stdout.setEncoding('utf8');
  child.stdout.on('data',chunk=>{
    buffer+=chunk;
    if(buffer.length>1048576){fail(Error('MCP response too large'));child.kill();return;}
    let n;
    while((n=buffer.indexOf('\n'))>=0){
      const line=buffer.slice(0,n);buffer=buffer.slice(n+1);
      if(!line.trim())continue;
      try{
        const obj=JSON.parse(line);
        if(obj.jsonrpc!=='2.0'||obj.method||!waiting||obj.id!==waiting.id)continue;
        if(obj.error)fail(Error('MCP request failed: '+String(obj.error.message).slice(0,240)));
        else {waiting.resolve(obj.result);waiting=null;}
      }catch{fail(Error('Invalid MCP response.'));}
    }
  });
  const send=msg=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n');
  async function request(method,params){
    const timeout=setTimeout(()=>fail(Error('MCP timeout. Check outcome before retrying.')),20000);
    try{return await new Promise((resolve,reject)=>{
      waiting={id:++id,resolve,reject};send({id,method,params});
    });}finally{clearTimeout(timeout);}
  }
  try{
    const init=await request('initialize',{protocolVersion:'2025-06-18',clientInfo:{name:'Operator',version:'12.0.0'},capabilities:{}});
    if(!['2025-06-18','2025-03-26','2024-11-05'].includes(init?.protocolVersion)||!init.capabilities?.tools)throw Error('Unsupported MCP server.');
    send({method:'notifications/initialized'});
    const tools=[];
    let cursor;
    do{
      const page=await request('tools/list',cursor?{cursor}:{});
      tools.push(...page.tools);cursor=page.nextCursor;
      if(tools.length>250||cursor&&!page.tools.length)throw Error('MCP catalogue limit reached.');
    }while(cursor);
    if(!call)return tools.map(({name,description,inputSchema})=>({name,description,inputSchema}));
    if(!tools.some(t=>t.name===call.tool))throw Error('Tool is unavailable.');
    const result=await request('tools/call',{name:call.tool,arguments:call.args||{}});
    if(result.isError)throw Error('MCP tool reported an error. Check the remote state.');
    return {reported:true,untrusted:result.content?.filter(c=>c.type==='text').map(c=>c.text).join('\n').slice(0,24000)||JSON.stringify(result.structuredContent||{}).slice(0,24000)};
  }finally{
    signal?.removeEventListener('abort',cancel);child.stdin.end();child.kill();
    setTimeout(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');},1500).unref();
  }
}
