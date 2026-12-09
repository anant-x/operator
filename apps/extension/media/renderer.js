import { getAsset, saveAsset } from './library.js';

function waitFor(video, event) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      video.removeEventListener(event, ready);
      video.removeEventListener('error', fail);
    };
    const ready = () => { cleanup(); resolve(); };
    const fail = () => { cleanup(); reject(new Error('Could not decode the selected video.')); };
    const timer = setTimeout(fail, 15000);
    video.addEventListener(event, ready);
    video.addEventListener('error', fail);
  });
}

async function render({ sourceId, start, end, taskId }) {
  const source = await getAsset(sourceId);
  if (!source) throw new Error('The attached video is missing.');
  const url = URL.createObjectURL(source.blob);
  const video = document.createElement('video');
  video.muted = true;
  let stream, recorder, timer, watchdog;
  try {
    const loaded = waitFor(video, 'loadeddata');
    video.src = url;
    await loaded;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end - start > 120 || end > video.duration + 0.05) {
      throw new Error('Choose a range inside the source video, up to 120 seconds per clip.');
    }
    if (start > 0) {
      const seek = waitFor(video, 'seeked');
      video.currentTime = start;
      await seek;
    }
    stream = video.captureStream();
    if (!stream.getVideoTracks().length) throw new Error('No video track found.');
    const mimeType = ['video/webm;codecs=vp8,opus','video/webm'].find(t => MediaRecorder.isTypeSupported(t));
    recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 1800000 });
    const chunks = [];
    const result = new Promise((resolve, reject) => {
      recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
      recorder.onerror = () => reject(new Error('Video encoding failed.'));
      recorder.onstop = () => resolve(new Blob(chunks, { type: 'video/webm' }));
      watchdog = setTimeout(() => reject(new Error('Clip playback stalled.')), (end - start + 20) * 1000);
    });
    const stop = () => { if (recorder.state === 'recording') recorder.stop(); video.pause(); };
    video.onended = stop;
    recorder.start(500);
    video.play().catch(stop);
    timer = setInterval(() => { if (video.currentTime >= end) stop(); }, 40);
    const blob = await result;
    if (!blob.size || video.currentTime < end - 0.2) throw new Error('The requested interval did not finish rendering.');
    return saveAsset(blob, source.name.replace(/\.[^.]*$/, '') + '-' + start + '-' + end + '.webm', { taskId, duration: end - start });
  } finally {
    clearInterval(timer); clearTimeout(watchdog);
    if (recorder?.state === 'recording') recorder.stop();
    stream?.getTracks().forEach(t => t.stop());
    video.pause(); video.removeAttribute('src'); video.load();
    URL.revokeObjectURL(url);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg.type !== 'OPERATOR_RENDER_CLIP' || sender.id !== chrome.runtime.id || sender.tab) return false;
  render(msg).then(asset => respond({ ok: true, asset }), e => respond({ ok: false, error: e.message }));
  return true;
});
