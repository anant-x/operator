import { getAsset } from '../media/library.js';

let creating;
export async function makeClip(task, action) {
  if (!task.media?.id) return { ok: false, error: 'Attach a source video to this task.' };
  const path = 'media/renderer.html';
  const contexts = await chrome.runtime.getContexts({ documentUrls: [chrome.runtime.getURL(path)] });
  if (!contexts.length) {
    creating ??= chrome.offscreen.createDocument({ url: path, reasons: ['USER_MEDIA','BLOBS'],
      justification: 'Trim the video selected for this task and save the rendered clip.' }).finally(() => { creating = null; });
    await creating;
  }
  return chrome.runtime.sendMessage({ type: 'OPERATOR_RENDER_CLIP', sourceId: task.media.id, start: action.start, end: action.end, taskId: task.id });
}

export async function attachClip(tabId, task, send) {
  const asset = task.clip?.id && await getAsset(task.clip.id);
  if (!asset || asset.taskId !== task.id) return { ok: false, error: 'Render this task’s clip before uploading.' };
  const id = crypto.randomUUID();
  const bytes = asset.blob;
  for (let offset = 0; offset < bytes.size; offset += 192 * 1024) {
    const tab = await chrome.tabs.get(tabId);
    if (new URL(tab.url).origin !== 'https://studio.youtube.com') return { ok: false, error: 'Open YouTube Studio’s upload dialog.' };
    const chunk = new Uint8Array(await bytes.slice(offset, offset + 192 * 1024).arrayBuffer());
    let binary = '';
    for (const byte of chunk) binary += String.fromCharCode(byte);
    const reply = await send(tabId, { type: 'OPERATOR_UPLOAD_CHUNK', id, name: asset.name, offset,
      size: bytes.size, data: btoa(binary), final: offset + chunk.length === bytes.size });
    if (!reply?.ok) return reply || { ok: false, error: 'Upload dialog unavailable.' };
  }
  return { ok: true, message: 'Attached ' + asset.name + ' to Studio. Verify upload processing and the requested visibility on the page.' };
}
