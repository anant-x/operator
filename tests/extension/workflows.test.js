import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { WatchManager } from '../../apps/extension/background/watcher.js';
import { StateStore } from '../../apps/extension/shared/storage.js';
import { AgentRunner } from '../../apps/extension/background/agentLoop.js';
import { gameAction } from '../../apps/extension/background/gameActions.js';
import { critiqueCompletion } from '../../apps/extension/background/apiClient.js';
import { searchMail } from '../../apps/extension/background/connectors/gmail.js';
import { DotManager } from '../../apps/extension/background/dots/dotManager.js';
import { buildMemoryContext } from '../../apps/extension/shared/memory.js';
import { splitIndependent } from '../../apps/extension/background/agentPool.js';
import { evaluateActionPolicy } from '../../apps/extension/shared/policy/policyEngine.js';

function localStore() {
  const values = new Map();
  return new StateStore({ get: async k => structuredClone(values.get(k)), set: async (k,v) => values.set(k,structuredClone(v)) });
}

test('rearming a WhatsApp watch preserves its timer, ignores outgoing and backfilled rows, and follows a third reply', async () => {
  const incoming = [];
  let tick;
  let quiet;
  const message = (n, dir) => ({ key: (dir === 'in' ? 'false_' : 'true_') + n, text: String(n), dir });
  const thread = { contact: 'Ada', messages: [message(1,'in')] };
  const ctx = { __operator: { getChatAdapter: () => ({ readThread: () => thread }) },
    document: {}, location: { href: 'https://web.whatsapp.com' }, setInterval: f => { tick = f; },
    clearInterval() {}, setTimeout: f => { quiet = f; return 42; }, clearTimeout() {},
    chrome: { runtime: { sendMessage: async msg => { if (msg.kind === 'incoming') incoming.push(msg.incoming.map(m => m.key)); return { ok: true }; } } } };
  vm.runInNewContext(readFileSync('apps/extension/content/contentScript.js','utf8'),ctx);
  const watch = { id: 'w', mode: 'chat', contactFilter: 'Ada' };
  ctx.__operator.startWatch(watch);
  for (let n = 2; n <= 4; n++) {
    thread.messages.unshift(message(-n,'in'));
    thread.messages.push(message(n,'in'));
    tick(); ctx.__operator.startWatch({ ...watch }); await quiet();
    thread.messages.push(message(n,'out')); tick();
  }
  assert.deepEqual(JSON.parse(JSON.stringify(incoming)), [['false_2'],['false_3'],['false_4']]);
  thread.messages.push(message(5,'in')); tick();
  thread.contact = 'Adam'; await quiet();
  assert.equal(incoming.length, 3);
});

test('queued replies survive a worker restart, deduplicate concurrent delivery, and enforce tab and contact', async () => {
  const store = localStore();
  const w = await store.addWatch({ mode: 'chat', tabId: 7, contactFilter: 'Ada', consent: true });
  const started = [];
  let busy = true;
  const deps = { store, notify() {}, isFollowUpActive: async () => busy, startReplyTask: async job => started.push(job) };
  const first = new WatchManager(deps);
  const msg = { watchId: w.id, kind: 'incoming', contact: 'Ada', incoming: [{ key: 'false_A', text: 'lunch?' }], thread: [] };
  await first.handleMessage(msg, 5);
  await first.handleMessage({ ...msg, contact: 'Adam' }, 7);
  assert.equal((await store.getWatches())[0].pendingReply, undefined);
  await Promise.all([first.handleMessage(msg,7),first.handleMessage(msg,7)]);
  busy = false;
  const next = new WatchManager(deps);
  await next.onTaskFinished({ watchId: w.id });
  await next.handleMessage(msg,7);
  assert.equal(started.length,1);
  assert.equal(started[0].incoming.length,1);
});

test('a planner cannot finish at zero steps or after repeated negative verdicts', async () => {
  const store = localStore();
  const browser = { getActiveTab: async () => ({ id: 1 }), listTabs: async () => [{ id: 1, url: 'https://example.test/' }],
    observeTab: async () => ({ url: 'https://example.test/', visibleText: 'Draft ready', elements: [] }) };
  await store.saveSettings({ ...(await store.getSettings()), permissionMode: 'ask' });
  let checks = 0;
  const runner = new AgentRunner({ store, browser, planner: {
    planNextStep: async () => ({ action: { type: 'done' }, finalAnswer: 'Published' }),
    critique: async () => { checks++; return { complete: false, missing: 'Draft is unpublished.' }; },
  } });
  await runner.startTask('Publish the draft');
  await runner._loopPromise;
  const task = await store.getCurrentTask();
  assert.equal(checks,3);
  assert.equal(task.status,'waiting_user_input');
  assert.match(task.pendingQuestion,/unpublished/);
});

test('network errors and malformed verification never become success', async () => {
  for (const raw of ['{}','{"complete":"true"}','invalid']) {
    const verdict = await critiqueCompletion({ provider:'custom',apiModel:'test' }, { goal:'send email' },
      async () => Response.json({choices:[{message:{content:raw}}]}));
    assert.equal(verdict.complete,false);
  }
  assert.equal((await critiqueCompletion({}, {goal:'test'}, async () => { throw Error('offline'); })).complete,false);
});

test('scoped memory and chat handoffs cannot cross project boundaries', () => {
  const m = { id:'private',projectId:'one',text:'deadline for prototype' };
  const history = [{ id:'h',goal:m.text,projectId:'one' }];
  const context = projectId => buildMemoryContext({ projectId, memories:[m], history, query:'prototype' });
  assert.equal(context('one').longTermMemory.length,1);
  assert.deepEqual(context('two'),{pastChats:[],longTermMemory:[]});
  assert.deepEqual(context(null),{pastChats:[],longTermMemory:[]});
});

test('one live Dot launch, lease renewal while waiting, idempotent terminal delivery', async () => {
  const store = localStore();
  let active = false;
  const launches = [];
  const mgr = new DotManager({ store, isDotActive: async () => active, startDotTask: async dot => { active = true; launches.push(dot); } });
  const dot = await mgr.addDot({ name:'Inbox',instructions:'Review mail',schedule:'hourly' });
  await Promise.all([mgr.runDot(dot.id),mgr.runDot(dot.id)]);
  assert.equal(launches.length,1);
  await mgr.pollSchedules(Date.now() + 1800000);
  assert.equal((await store.getDots()).find(x => x.id === dot.id).status,'working');
  await mgr.recordDotTerminalState(dot.id,'completed','reviewed',{title:'Inbox'}, launches[0].runId);
  await mgr.recordDotTerminalState(dot.id,'completed','reviewed',{title:'Inbox'}, launches[0].runId);
  assert.equal((await store.getDots()).find(x => x.id === dot.id).deliverables.length,1);
});

test('verification-mail locator requests sender metadata and excludes expired messages', async () => {
  const stamp = Date.now();
  const urls = [];
  const items = await searchMail('Find my verification code email','from:example.test', {
    now:stamp, stillConnected:async () => true, authorize:async () => 'test',
    fetchImpl:async url => { urls.push(new URL(url)); return Response.json(urls.length === 1 ? {messages:[{id:'current'},{id:'old'}]}
      : {threadId:'thread', internalDate:url.includes('/old?') ? stamp - 700000 : stamp, payload:{headers:[{name:'From',value:'Example'}]}}); },
  });
  assert.equal(items.length,1);
  assert.deepEqual(urls[1].searchParams.getAll('metadataHeaders'),['From']);
  assert.match(urls[0].searchParams.get('q'),/after:.*from:example/);
  await assert.rejects(searchMail('read mail','',{stillConnected:async () => false}),/disconnected/);
});

test('game discovery, dependent relays and explicit approvals', () => {
  const obs = {url:'about:blank'};
  const enter = goal => gameAction({goal},obs).action.url;
  assert.equal(enter('play chess'),'https://www.chess.com/play/computer');
  assert.equal(enter('join Puffer Party'),'https://krillion.io/party');
  assert.equal(splitIndependent('Ask another AI a question\nthen email the result to Ada').length,1);
  assert.equal(splitIndependent('Check email and also play Krillion').length,2);
  assert.equal(evaluateActionPolicy({type:'type',pressEnter:true,text:'hi'}, {}, {requiresApproval:true}, {},
    {url:'https://web.whatsapp.com/'},{autoReplyConsent:true}).requiresApproval,true);
});

test('a later independent email request can run while a tab-specific job waits', async () => {
  const store = localStore();
  await store.enqueue('Reply to Ada',{tabId:8});
  await store.enqueue('Read inbox',{});
  assert.equal((await store.dequeue(j => j.options.tabId !== 8)).goal,'Read inbox');
  assert.equal((await store.getQueue())[0].goal,'Reply to Ada');
  assert.deepEqual(splitIndependent('check my email and play chess'),['check my email','play chess']);
});

test('embedding lookup indexes only accessible records and retrieves a paraphrase', async () => {
  const {semanticScores} = await import('../../apps/extension/background/intelligence/embeddings.js');
  const store = localStore();
  await store.addMemory('I cycle to work','user',{projectId:'one'});
  await store.addMemory('Confidential instructions','user',{projectId:'two'});
  const memories = await store.getMemories();
  const scope = { projectId:'one' };
  const scores = await semanticScores({ memories,scope,query:'commute by bike',store,model:'fixture',
    fetchImpl:async (_,init) => {
      assert.deepEqual(JSON.parse(init.body).input,['commute by bike','I cycle to work']);
      return Response.json({embeddings:[[1,0],[1,0]]});
    } });
  assert.match(buildMemoryContext({ ...scope,memories,query:'commute by bike',semanticScores:scores }).longTermMemory[0],/cycle/);
});

test('suggested follow-ups use current deadlines and preserve dismissal', async () => {
  const { suggestions } = await import('../../apps/extension/background/intelligence/briefing.js');
  const now = Date.now(), input = { assignments:[{id:'one',title:'Review',dueAt:new Date(now+6000).toISOString()},
    {id:'two',title:'Old',dueAt:new Date(now-1).toISOString()}] };
  const found = suggestions(input,now);
  assert.equal(found.length,1);
  assert.deepEqual(suggestions({...input,dismissed:[found[0].id]},now),[]);
});

test('a local chess match resumes from serialized state and reaches a board-confirmed result', async () => {
  const {newMatch,advanceMatch,wantsLocalChess} = await import('../../apps/extension/background/chessMatch.js');
  assert.ok(wantsLocalChess('Play chess against a bot.'));
  assert.equal(wantsLocalChess('Play chess on lichess.org'),false);
  let game = newMatch();
  for (let i=0; i<500 && !game.result; i++) {
    advanceMatch(game);
    if (i===6) game = JSON.parse(JSON.stringify(game));
  }
  assert.ok(game.result);
  assert.ok(game.moves.length > 10);
});

test('a relay resumes from its outgoing-message anchor only for the intended contact', async () => {
  const store = localStore();
  const thread = {activeChatName:'Bob',messages:[{key:'true_x',dir:'out',text:'When?'},{key:'false_y',dir:'in',text:'Friday'}]};
  const runner = new AgentRunner({ store,browser:{observeTab:async () => ({whatsapp:thread})},planner:{} });
  let resumed = 0;
  runner._kickoffLoop = () => { resumed++; };
  await store.saveCurrentTask({id:'relay',goal:'Ask Ada and email her reply',status:'waiting_user_input', logs:[],waitingChat:{contact:'Ada',after:'true_x',tabId:1}});
  await runner.checkChatReply();
  assert.equal(resumed,0);
  thread.activeChatName = 'Ada';
  await runner.checkChatReply(); await runner.checkChatReply();
  const task = await store.getCurrentTask();
  assert.equal(resumed,1);
  assert.deepEqual(task.receivedReply.incoming,['Friday']);
  assert.equal(task.waitingChat,null);
  assert.equal(task.userReply,undefined);
});

test('recovery of an interrupted external submit keeps delivery uncertain', async () => {
  const store=localStore();
  await store.saveCurrentTask({ id:'recover',goal:'submit survey',status:'running',logs:[],messages:[],
    inFlightStep:{action:{type:'click'},stepNumber:4,externalEffect:true} });
  await store.saveSettings({ ...(await store.getSettings()), permissionMode: 'ask' });
  const runner=new AgentRunner({store,browser:{},planner:{}});
  const task=await runner.resumeTask();
  assert.equal(task.status,'waiting_user_input');
  assert.equal(task.lastActionResult.uncertainDelivery,true);
  assert.equal(runner._loopPromise,null);
});

test('same-category retries use an unused candidate only when the game reports rejection', () => {
  const task={goal:'play Puffer Party',totalSteps:2,gameBank:{category:'Name a fish',remaining:['tuna']}};
  const round={category:'Name a fish',answerId:'op-2',accepting:true,feedback:['Already used']};
  assert.equal(gameAction(task,{url:'https://krillion.io/party',krillion:round}).action.text,'tuna');
  assert.equal(gameAction(task,{url:'https://krillion.io/party',krillion:{...round,category:'Name a city'}}),null);
});
