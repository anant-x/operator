// Runs in the content script's isolated world. Only Studio receives the task's rendered file.
(() => {
  if (location.origin !== 'https://studio.youtube.com' || globalThis.__operatorUploadReady) return;
  globalThis.__operatorUploadReady = true;
  let transfer;
  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (msg.type !== 'OPERATOR_UPLOAD_CHUNK' || sender.id !== chrome.runtime.id) return false;
    try {
      const input = document.querySelector('input[type="file"]');
      if (!input || input.disabled || input.files.length) throw new Error('Open an empty Studio upload dialog.');
      if (msg.offset === 0) transfer = { id: msg.id, input, length: 0, chunks: [] };
      if (transfer?.id !== msg.id || transfer.input !== input || transfer.length !== msg.offset) throw new Error('Upload dialog or file transfer changed.');
      const bytes = Uint8Array.from(atob(msg.data), c => c.charCodeAt(0));
      transfer.chunks.push(bytes);
      transfer.length += bytes.length;
      if (msg.final) {
        if (transfer.length !== msg.size) throw new Error('Incomplete file.');
        const data = new DataTransfer();
        data.items.add(new File(transfer.chunks, msg.name, { type: 'video/webm' }));
        transfer = null;
        input.files = data.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
      respond({ ok: true });
    } catch (error) { transfer = null; respond({ ok: false, error: error.message }); }
    return false;
  });
})();
