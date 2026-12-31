// Game state lives in localStorage; the larger transit data in IndexedDB.
const KEY = 'jetlag-companion-2';

export function loadState(defaults) {
  try { return { ...defaults, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') }; } catch { return { ...defaults }; }
}
export function saveState(state) {
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* private mode or full: play on unsaved */ }
}

function withStore(mode, run) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(KEY, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('kv', mode);
      const req = run(tx.objectStore('kv'));
      tx.oncomplete = () => { open.result.close(); resolve(req.result); };
      tx.onerror = tx.onabort = () => { open.result.close(); reject(tx.error); };
    };
  });
}
export const loadTransit = () => withStore('readonly', (s) => s.get('transit')).catch(() => null);
export const saveTransit = (data) => withStore('readwrite', (s) => s.put(data, 'transit')).catch(() => {});

// Places for Matching and Measuring questions, kept for the current play area only.
// Raise this when places are saved differently, so that they load again.
const NEAR_VERSION = 6;
const nearKey = (area, key) => `near ${NEAR_VERSION} ${area} ${key}`;
export const loadNear = (area, key) => withStore('readonly', (s) => s.get(nearKey(area, key))).catch(() => null);
export const saveNear = (area, key, data) => withStore('readwrite', (s) => {
  const old = s.getAllKeys(IDBKeyRange.bound('near ', 'near!'));
  old.onsuccess = () => { for (const k of old.result) if (!k.startsWith(nearKey(area, ''))) s.delete(k); };
  return s.put(data, nearKey(area, key));
}).catch(() => {});

// Prepared map files, still zipped, for the regions in use.
export const loadFile = (region, part) => withStore('readonly', (s) => s.get(`file ${region} ${part}`)).catch(() => null);
export const saveFile = (region, part, data) => withStore('readwrite', (s) => s.put(data, `file ${region} ${part}`)).catch(() => {});
/** Removes the files of all other regions. */
export const keepFiles = (regions) => withStore('readwrite', (s) => {
  const old = s.getAllKeys(IDBKeyRange.bound('file ', 'file!'));
  old.onsuccess = () => { for (const k of old.result) if (!regions.some((r) => k.startsWith(`file ${r} `))) s.delete(k); };
  return old;
}).catch(() => {});
