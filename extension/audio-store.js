const DATABASE = 'english-companion-local-audio';

async function useRecord(mode, action) {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open(DATABASE, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('recordings');
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('recordings', mode);
      const request = action(tx.objectStore('recordings'));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error || request.error);
    });
  } finally {
    db.close();
  }
}

export function saveRecording(episodeId, segmentId, blob) {
  if (!(blob instanceof Blob) || !blob.size) throw new Error('Không nhận được âm thanh từ micro.');
  return useRecord('readwrite', store => store.put(blob, [episodeId, segmentId]));
}

export function loadRecording(episodeId, segmentId) {
  return useRecord('readonly', store => store.get([episodeId, segmentId]));
}
