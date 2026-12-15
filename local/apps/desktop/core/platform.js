import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
const exec=promisify(execFile);

// Fixed Apple events only. No application, script fragment or command comes from a document.
const recipes=new Map([
  ['finderSelection','tell application "Finder" to get name of every item of (get selection)'],
  ['mailUnread','tell application "Mail" to get unread count of inbox'],
  ['mailSent','tell application "Mail" to get count of messages of sent mailbox'],
  ['calendarNames','tell application "Calendar" to get name of every calendar'],
  ['noteNames','tell application "Notes" to get name of every note'],
  ['shortcuts','tell application "Shortcuts Events" to get name of every shortcut']
]);
export const recipeNames=[...recipes.keys()];
export const structuredOps=['apps','windows','controls','setField','press'];
export const commands=new Map([['date',['/bin/date','-u']],['disk',['/bin/df','-h','.']],['system',['/usr/bin/uname','-sm']]]);
export function macPlatform(invoke){
  return async function run(step,workspace,signal){
    const opts={signal,timeout:20000,maxBuffer:512000,cwd:workspace.root,env:{PATH:'/usr/bin:/bin'}};
    if(step.op==='command'){
      const cmd=commands.get(step.name);
      if(!cmd)throw Error('Unknown command. Choose date, disk or system.');
      return {text:(await exec(cmd[0],cmd.slice(1),opts)).stdout.trim(),verified:true};
    }
    if(step.op==='recipe'){
      const code=recipes.get(step.name);
      if(!code)throw Error('Choose a supported app recipe.');
      return {text:(await exec('/usr/bin/osascript',['-e',code],opts)).stdout.trim(),verified:true};
    }
    if(step.op==='shortcut'){
      if(!step.name||step.name.startsWith('-')||step.name.includes('/'))throw Error('Choose a named shortcut.');
      await exec('/usr/bin/shortcuts',['run',step.name],opts);
      return {issued:true,verified:false,detail:'Shortcut exited. Verify its effect separately.'};
    }
    if(step.op==='pdfText'){
      const path=await workspace.path(step.path);
      return invoke({action:'pdfText',path},signal);
    }
    if(step.op==='clipboardRead')return {text:(await exec('/usr/bin/pbpaste',[],opts)).stdout};
    if(step.op==='clipboardWrite'){
      return invoke({action:'clipboardWrite',text:step.text},signal);
    }
    if(structuredOps.includes(step.op))return invoke({...step,action:step.op==='apps'?'apps':'structured'},signal);
    throw Error('No platform implementation for this operation.');
  };
}
