const el = id => document.getElementById(id);
const video = document.querySelector('video');
const canvas = document.createElement('canvas');
let stream, owner;
function stop() {
  owner = null;
  stream?.getTracks().forEach(t => t.stop());
  video.srcObject = stream = null;
  el('tasks').disabled = false;
  el('share').disabled = !el('tasks').value;
  el('stop').disabled = true;
  el('status').textContent = 'Sharing stopped.';
}
function refresh(state) {
  const running = (state?.parallelState?.agents || []).filter(a => ['running','paused','waiting_user_input','waiting_approval','monitoring'].includes(a.status));
  if (owner && !running.some(a => a.taskId === owner)) stop();
  if (owner) return;
  const previous = el('tasks').value;
  el('tasks').replaceChildren(...running.map(a => new Option(a.goal, a.taskId)));
  if (running.some(a => a.taskId === previous)) el('tasks').value = previous;
  el('share').disabled = !el('tasks').value;
  if (!running.length) el('status').textContent = 'Start a task in Operator chat to share with it.';
}
el('share').onclick = async () => {
  const taskId = el('tasks').value;
  try {
    if((await chrome.storage.local.get('operator_emergency_v10')).operator_emergency_v10)throw Error('Unlock Operator before sharing.');
    stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    if((await chrome.storage.local.get('operator_emergency_v10')).operator_emergency_v10){stop();return;}
    video.srcObject = stream;
    await video.play();
    owner = taskId;
    stream.getVideoTracks()[0].onended = stop;
    el('tasks').disabled = el('share').disabled = true;
    el('stop').disabled = false;
    el('status').textContent = 'Sharing with the selected task.';
  } catch (e) { stop(); el('status').textContent = e.message; }
};
el('stop').onclick = stop;
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.tab) return false;
  if (msg.type === 'OPERATOR_STATE_UPDATED') refresh(msg.state);
  if (msg.type !== 'OPERATOR_SCREEN_FRAME' || !owner || msg.taskId !== owner || !video.videoWidth || !stream?.active) return false;
  canvas.width = Math.min(1280, video.videoWidth);
  canvas.height = Math.round(canvas.width * video.videoHeight / video.videoWidth);
  canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
  respond({ frame: canvas.toDataURL('image/jpeg', 0.7) });
  return false;
});
refresh((await chrome.runtime.sendMessage({ type: 'OPERATOR_GET_STATE' })).state);
chrome.storage.onChanged.addListener((changes,area)=>{
  if(area==='local'&&changes.operator_emergency_v10?.newValue)stop();
});
