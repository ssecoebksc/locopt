const DB_NAME = 'LocoTrackDB';
const DB_VERSION = 4;
const STORES = {
  RECORDS: 'records',
  SETTINGS: 'settings'
};

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('sync', (event) => {
  if (event.tag === 'sync-records') {
    event.waitUntil(syncRecords());
  }
});

async function syncRecords() {
  const db = await openDB();
  const serverUrl = await getSetting(db, 'serverUrl');
  if (!serverUrl) return;

  const records = await getPendingRecords(db);
  for (const record of records) {
    try {
      await pushRecord(record, serverUrl, db);
    } catch (e) {
      console.error('Background sync failed for record', record.id, e);
    }
  }
}

function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

function getSetting(db, key) {
  return new Promise((resolve) => {
    const transaction = db.transaction(STORES.SETTINGS, 'readonly');
    const store = transaction.objectStore(STORES.SETTINGS);
    const request = store.get(key);
    request.onsuccess = () => resolve(request.result?.value);
    request.onerror = () => resolve(null);
  });
}

function getPendingRecords(db) {
  return new Promise((resolve) => {
    const transaction = db.transaction(STORES.RECORDS, 'readonly');
    const store = transaction.objectStore(STORES.RECORDS);
    const request = store.getAll();
    request.onsuccess = () => {
      const records = request.result || [];
      resolve(records.filter(r => r.syncStatus !== 'synced'));
    };
    request.onerror = () => resolve([]);
  });
}

async function pushRecord(record, baseUrl, db) {
  if (record.syncStatus === 'synced' || record.syncStatus === 'uploading') return;
  
  baseUrl = cleanUrl(baseUrl);
  
  // Update status to uploading
  record.syncStatus = 'uploading';
  record.uploadProgress = 0;
  await saveRecord(db, record);

  let imageUrl = record.image;
  if (record.image && record.image.startsWith('data:image')) {
    imageUrl = await uploadInChunks(record, baseUrl, db);
    if (!imageUrl) {
      record.syncStatus = 'failed';
      await saveRecord(db, record);
      return;
    }
  }

  const response = await fetch(`${baseUrl}/api/records`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...record, image: imageUrl })
  });

  if (response.ok) {
    record.syncStatus = 'synced';
    record.uploadProgress = 100;
    record.image = imageUrl;
    await saveRecord(db, record);
  } else {
    record.syncStatus = 'failed';
    await saveRecord(db, record);
  }
}

async function uploadInChunks(record, baseUrl, db) {
  const CHUNK_SIZE = 500 * 1024;
  const base64Data = record.image;
  const recordId = record.id;
  
  const binaryString = atob(base64Data.split(',')[1]);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) bytes[i] = binaryString.charCodeAt(i);
  
  const totalChunks = Math.ceil(bytes.length / CHUNK_SIZE);
  
  for (let i = 0; i < totalChunks; i++) {
    const start = i * CHUNK_SIZE;
    const chunk = bytes.slice(start, Math.min(start + CHUNK_SIZE, bytes.length));
    let binary = '';
    for (let j = 0; j < chunk.byteLength; j++) binary += String.fromCharCode(chunk[j]);
    
    const res = await fetch(`${baseUrl}/api/upload/chunk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recordId, chunkIndex: i, totalChunks, data: btoa(binary) })
    });
    
    if (!res.ok) return null;

    // Update progress
    record.uploadProgress = Math.round(((i + 1) / (totalChunks + 1)) * 100);
    await saveRecord(db, record);
  }

  const assembleRes = await fetch(`${baseUrl}/api/upload/assemble`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recordId })
  });

  if (assembleRes.ok) {
    const data = await assembleRes.json();
    return data.imageUrl;
  }
  return null;
}

function saveRecord(db, record) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORES.RECORDS, 'readwrite');
    const store = transaction.objectStore(STORES.RECORDS);
    const request = store.put(record);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

function cleanUrl(url) {
  let clean = url.trim();
  if (clean.includes('.ts.net')) {
    if (clean.startsWith('http://')) clean = clean.replace('http://', 'https://');
    else if (!clean.startsWith('https://')) clean = `https://${clean}`;
  } else if (!clean.startsWith('http')) clean = `http://${clean}`;
  if (clean.endsWith('/')) clean = clean.slice(0, -1);
  return clean;
}
