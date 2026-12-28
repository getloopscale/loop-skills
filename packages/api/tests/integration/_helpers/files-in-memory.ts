import { type ArchiveStorage } from '../../../src/server/archives/archive-storage.js';

const files = new Map<string, Buffer>();

/** Keeps the files in this process, for the suites that are not about the bucket. */
export const filesInMemory: ArchiveStorage = {
  put: (key, bytes) => { files.set(key, bytes); return Promise.resolve(); },
  get: (key) => {
    const bytes = files.get(key);
    return bytes === undefined ? Promise.reject(new Error(`no file ${key}`)) : Promise.resolve(bytes);
  },
  remove: (keys) => { for (const key of keys) files.delete(key); return Promise.resolve(); },
  signedUrl: (key) => Promise.resolve(`memory:${key}`),
};
