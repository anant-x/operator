export function inboxBrief(rows){
  const threads=new Map();
  for(const row of [...rows].sort((a,b)=>b.time-a.time)){
    if(!row.threadId||threads.has(row.threadId))continue;
    const title=row.subject||'(no subject)';
    const tag=/\b(deadline|due|action required|urgent|interview|overdue|expires?|rescheduled)\b/i.test(title)?0:
      /\b(receipt|invoice|payment|refund|bill)\b/i.test(title)?1:2;
    threads.set(row.threadId,{...row,tag,title});
  }
  return [...threads.values()].sort((a,b)=>a.tag-b.tag||b.time-a.time);
}
export function today({tasks=[],history=[],assignments=[],watches=[],leads=[]},now=Date.now()){
  const items=[];
  for(const t of tasks.filter(Boolean)){
    if(['waiting_user_input','paused','waiting_approval','failed'].includes(t.status))
      items.push({rank:1,title:t.goal,detail:t.pendingQuestion||t.error||t.currentPhaseDetail||t.status});
  }
  for(const w of watches){
    if(w.unconfirmedReply)items.push({rank:0,title:'Check delivery to '+w.contactFilter,detail:'Inspect the conversation before sending again.',watchId:w.id,taskId:w.unconfirmedReply.id});
    if(w.pendingReply?.incoming?.length)items.push({rank:2,title:w.contactFilter,detail:w.pendingReply.incoming.length+' incoming messages queued'});
  }
  for(const a of assignments){
    const due=Date.parse(a.dueAt);
    if(!Number.isFinite(due)||due<now-7*86400000||due>now+7*86400000||['submitted','done','completed'].includes(a.status))continue;
    items.push({rank:due<now?1:3,due,title:a.title||a.name,detail:(due<now?'Past due • ':'Due • ')+new Date(due).toLocaleString()});
  }
  for(const l of leads){
    const due=Date.parse(l.date+'T00:00:00');
    if(due<=now&&!['Paid','Closed'].includes(l.stage))items.push({rank:2,title:l.name,detail:'Follow up • '+l.stage+' • '+l.date});
  }
  const midnight=new Date(now).setHours(0,0,0,0);
  const recent=history.filter(t=>t.finishedAt>=midnight);
  return {items:items.sort((a,b)=>a.rank-b.rank||(a.due||0)-(b.due||0)),finished:recent.filter(t=>t.status==='completed').length,
    failed:recent.filter(t=>t.status==='failed').length,cost:recent.reduce((n,t)=>n+(Number(t.usage?.estimatedCostUsd)||0),0)};
}
