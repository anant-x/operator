import test from 'node:test';
import assert from 'node:assert/strict';
import {today,inboxBrief} from '../../apps/extension/background/intelligence/desk.js';
import {selectGameAnswer} from '../../apps/extension/background/gameActions.js';
import {verifyMac} from '../../apps/extension/background/apiClient.js';
import {resumeContext} from '../../apps/extension/sidepanel/journal.js';
import {WatchManager} from '../../apps/extension/background/watcher.js';
import {StateStore} from '../../apps/extension/shared/storage.js';
test('unread summaries collapse threads and rank deadlines first',()=>{
 const rows=inboxBrief([{threadId:'a',time:4,subject:'hello'},{threadId:'b',time:3,subject:'Deadline tomorrow'},{threadId:'a',time:2,subject:'Invoice'}]);
 assert.deepEqual(rows.map(x=>x.title),['Deadline tomorrow','hello']);
});
test('daily priorities include overdue work, blocked replies and active follow-ups only',()=>{
 const date='2026-03-01';
 const data=today({assignments:[{title:'Exam',dueAt:date}],watches:[{contactFilter:'A',unconfirmedReply:{id:'1'}}],leads:[{name:'a',date,stage:'Paid'},{name:'b',date,stage:'Working'}]},Date.parse('2026-03-02T12:00Z'));
 assert.deepEqual(data.items.map(x=>x.title),['Check delivery to A','Exam','b']);
});
test('interrupted WhatsApp delivery stays visible without automatic retry',async()=>{
 const store=new StateStore();
 const watch=await store.addWatch({mode:'chat',contactFilter:'Ada'});
 let sent=0;
 const manager=new WatchManager({store,startReplyTask:()=>sent++});
 await manager.onTaskFinished({watchId:watch.id,autoReply:true,id:'t',status:'failed'});
 assert.equal((await store.getWatches())[0].unconfirmedReply.id,'t');
 assert.equal(sent,0);
});
test('game decisions skip normalized repeats and never type in a closed round',()=>{
 const task={gameBank:{category:'Fish',used:['TUNA']}};
 const obs={krillion:{category:'Fish',answerId:'x',accepting:true}};
 const d={action:{type:'type',operatorId:'x',text:' tuna '},gameAnswers:['ＴＵＮＡ','Cod','cod']};
 assert.equal(selectGameAnswer(task,obs,d).action.text,'Cod');
 assert.throws(()=>selectGameAnswer(task,obs,{...d,gameAnswers:[]}));
 obs.krillion.accepting=false;
 assert.throws(()=>selectGameAnswer(task,obs,d));
});
test('desktop resume preserves uncertainty and limits prior action metadata',()=>{
 const context=resumeContext({app:'Notes',events:Array(30).fill({action:'click'}),pending:'type'});
 assert.equal(context.uncertainInput,'type');assert.equal(context.priorInputs.length,12);
});
test('desktop auditor rejects string booleans and empty proof',async t=>{
 const old=globalThis.fetch;
 t.after(()=>{globalThis.fetch=old});
 const check=async verdict=>{
   globalThis.fetch=async()=>Response.json({choices:[{message:{content:JSON.stringify(verdict)}}]});
   return verifyMac({provider:'custom',apiBaseUrl:'https://fixture.invalid',apiModel:'fixture'},{goal:'save'},'data:image/jpeg;base64,YQ==');
 };
 assert.equal((await check({complete:'true',evidence:'pending'})).complete,false);
 await assert.rejects(check({complete:true,evidence:' '}));
});
import {wantsLocalChess,newMatch} from '../../apps/extension/background/chessMatch.js';
test('chat recognizes local chess difficulty without taking over an external site',()=>{
 for(const level of ['easy','medium','hard']){
   const goal='Play chess against a '+level+' bot';
   assert.equal(wantsLocalChess(goal),true);assert.equal(newMatch(goal).difficulty,level);
   assert.equal(wantsLocalChess(goal+' on lichess.org'),false);
 }
});
import {studioReceipt} from '../../apps/extension/background/intelligence/receipts.js';
test('Studio attachment alone cannot prove publication or requested privacy',()=>{
 const task={clipAttached:true,goal:'Upload privately'};
 const obs={url:'https://studio.youtube.com/',visibleText:'Upload received'};
 assert.equal(studioReceipt(task,obs).complete,false);
 obs.visibleText='Video saved https://youtu.be/abcdefghijk Visibility: Public';
 assert.equal(studioReceipt(task,obs).complete,false);
 obs.visibleText=obs.visibleText.replace('Public','Private');
 assert.equal(studioReceipt(task,obs).complete,true);
 obs.visibleText+=' Processing';
 assert.equal(studioReceipt(task,obs).complete,false);
});
