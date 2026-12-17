/** A private browser-local archive. The host remains authoritative for every restore. */
let opened;
async function database() {
  if (!opened)
    opened = new Promise((resolve, reject) => {
      const request = indexedDB.open('scriptmcp-library-snapshots', 1);
      request.onupgradeneeded = () =>
        request.result.createObjectStore('snapshots', { autoIncrement: true, keyPath: 'id' });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch((error) => {
      opened = null;
      throw error;
    });
  return opened;
}
async function transaction(mode, work) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('snapshots', mode),
      table = tx.objectStore('snapshots');
    let result;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error || Error('Could not save the snapshot.'));
    work(table, (v) => {
      result = v;
    });
  });
}
export const listSnapshots = () =>
  transaction('readonly', (store, done) => {
    const result = [];
    const request = store.openCursor(null, 'prev');
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return done(result);
      const { id, created, count } = cursor.value;
      result.push({ id, created, count });
      cursor.continue();
    };
  });
export const createSnapshot = (backup) =>
  transaction('readwrite', (store, done) => {
    const add = store.add({
      created: Date.now(),
      count: backup.scripts.length,
      json: JSON.stringify(backup),
    });
    add.onsuccess = () => {
      const keys = store.getAllKeys();
      keys.onsuccess = () => {
        for (const id of keys.result.slice(0, -8)) store.delete(id);
        done(add.result);
      };
    };
  });
export const getSnapshot = (id) =>
  transaction('readonly', (store, done) => {
    const request = store.get(id);
    request.onsuccess = () => done(request.result?.json);
  });
export const removeSnapshot = (id) => transaction('readwrite', (store) => store.delete(id));
