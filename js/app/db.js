// IndexedDB 저장소: 세션, 투구 기록, 투구 클립, 놓친 투구 표시, 전체 영상 조각, 기타 값(음성 파일 등)

const DB_NAME = 'abs-system';
const DB_VERSION = 1;
let dbPromise = null;

export function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('sessions', { keyPath: 'id' });
      db.createObjectStore('pitches', { keyPath: 'id' }).createIndex('sessionId', 'sessionId');
      db.createObjectStore('clips', { keyPath: 'pitchId' }).createIndex('sessionId', 'sessionId');
      db.createObjectStore('markers', { keyPath: 'id' }).createIndex('sessionId', 'sessionId');
      db.createObjectStore('video', { keyPath: ['sessionId', 'seq'] }).createIndex('sessionId', 'sessionId');
      db.createObjectStore('kv', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

const wrap = (req) => new Promise((res, rej) => {
  req.onsuccess = () => res(req.result);
  req.onerror = () => rej(req.error);
});

async function store(name, mode = 'readonly') {
  const db = await openDb();
  return db.transaction(name, mode).objectStore(name);
}

export async function put(name, value) {
  return wrap((await store(name, 'readwrite')).put(value));
}

export async function get(name, key) {
  return wrap((await store(name)).get(key));
}

export async function del(name, key) {
  return wrap((await store(name, 'readwrite')).delete(key));
}

export async function getAll(name) {
  return wrap((await store(name)).getAll());
}

export async function bySession(name, sessionId) {
  return wrap((await store(name)).index('sessionId').getAll(sessionId));
}

export async function countBySession(name, sessionId) {
  return wrap((await store(name)).index('sessionId').count(sessionId));
}

/** 세션과 딸린 데이터를 모두 지운다 */
export async function deleteSession(sessionId) {
  const db = await openDb();
  const names = ['pitches', 'clips', 'markers', 'video'];
  await new Promise((resolve, reject) => {
    const tx = db.transaction([...names, 'sessions'], 'readwrite');
    tx.objectStore('sessions').delete(sessionId);
    for (const n of names) {
      const req = tx.objectStore(n).index('sessionId').openKeyCursor(IDBKeyRange.only(sessionId));
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) return;
        tx.objectStore(n).delete(cur.primaryKey);
        cur.continue();
      };
    }
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

export async function kvGet(key) {
  return (await get('kv', key))?.value;
}

export async function kvSet(key, value) {
  return put('kv', { key, value });
}

export async function storageInfo() {
  const est = (await navigator.storage?.estimate?.()) ?? {};
  const persisted = (await navigator.storage?.persisted?.()) ?? false;
  return { usage: est.usage ?? 0, quota: est.quota ?? 0, persisted };
}

export async function requestPersist() {
  try {
    return (await navigator.storage?.persist?.()) ?? false;
  } catch {
    return false;
  }
}

export const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
