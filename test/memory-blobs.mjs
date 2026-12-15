/**
 * In-memory stand-in for the blob methods this app calls.
 *
 * Built from @netlify/blobs 11.1.13 (package-lock.json):
 * - get: a missing key returns null; type "json" returns the parsed value
 *   (dist/main.js get(), the 404 branch and the type === "json" branch)
 * - setJSON: stores JSON.stringify(data) (dist/main.js setJSON())
 * - list: resolves to { blobs: [{ key }], directories } for a prefix
 *   (dist/main.js list() / getListIterator())
 *
 * The product's cache decision and model call stay in the real handlers.
 */

const stores = new Map();

function bucket(name) {
  if (!stores.has(name)) stores.set(name, new Map());
  return stores.get(name);
}

export function resetStores() {
  stores.clear();
}

export function getStore(options) {
  const name = typeof options === 'string' ? options : options?.name;
  if (!name) throw new Error('Blob store name is required.');
  const data = bucket(name);

  return {
    async get(key, getOptions) {
      if (!data.has(key)) return null;
      const raw = data.get(key);
      if (getOptions?.type === 'json') return JSON.parse(raw);
      return raw;
    },

    async setJSON(key, value) {
      data.set(key, JSON.stringify(value));
      return { etag: 'memory', modified: true };
    },

    async list(listOptions = {}) {
      const prefix = listOptions.prefix || '';
      const blobs = [];
      for (const key of data.keys()) {
        if (key.startsWith(prefix)) blobs.push({ key });
      }
      return { blobs, directories: [] };
    },
  };
}
