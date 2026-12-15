let database;
function openLibrary() {
  if (!database) database = new Promise((resolve, reject) => {
    const request = indexedDB.open('operator-media', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('assets', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { database = null; reject(request.error); };
  });
  return database;
}

export async function saveAsset(blob, name, metadata = {}) {
  const db = await openLibrary();
  const id = crypto.randomUUID();
  await new Promise((resolve, reject) => {
    const tx = db.transaction('assets', 'readwrite');
    tx.objectStore('assets').put({ id, blob, name, ...metadata });
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
  return { id, name, size: blob.size, ...metadata };
}

export async function getAsset(id) {
  const db = await openLibrary();
  return new Promise((resolve, reject) => {
    const req = db.transaction('assets').objectStore('assets').get(id);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
