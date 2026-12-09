// A planner's final answer cannot serve as its own upload receipt.
export function studioReceipt(task,obs){
  if(!task.clipAttached || !/\b(upload|publish|post)\b/i.test(task.goal))return null;
  const text=String(obs.visibleText||'');
  const studio=/^https:\/\/studio\.youtube\.com\//.test(obs.url);
  const link=text.match(/https:\/\/(?:youtu\.be\/|(?:www\.)?youtube\.com\/(?:watch\?v=|shorts\/))[\w-]{11}(?![\w-])/i)?.[0];
  const pending=/\b(uploading|processing|checks running|failed|draft|not published|not saved)\b/i.test(text);
  const saved=/\b(video published|video saved|upload complete|video scheduled)\b/i.test(text);
  const visibility=task.goal.match(/\b(private(?:ly)?|public(?:ly)?|unlisted)\b/i)?.[0].toLowerCase().replace(/ly$/,'');
  const visible=text.match(/\bvisibility\s*[:\-]?\s*(private|public|unlisted)\b/i)?.[1]?.toLowerCase();
  if(!studio||!link||pending||!saved||visibility&&visibility!==visible)
    return {complete:false,missing:'Check the existing Studio upload for a final confirmation, video link and requested visibility. Do not upload the file again.'};
  return {complete:true,link,visibility:visible};
}
