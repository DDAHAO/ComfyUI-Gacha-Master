// Pending writes survive a page reload. SQLite and the server's operation
// receipts remain authoritative after a response is lost.
export class ReviewJournal {
  constructor(jobId) {
    this.prefix = jobId ? "gacha-review/" + encodeURIComponent(jobId) + "/" : null;
  }

  set(kind, id, value) {
    if (!this.prefix || !value.epoch) return;
    try {
      globalThis.localStorage?.setItem(this.prefix + kind + "/" + id,
        JSON.stringify({ ...value, storedAt: Date.now() }));
    } catch { /* The server still saves successfully in storage-restricted hosts. */ }
  }

  remove(kind, id) {
    if (!this.prefix) return;
    try { globalThis.localStorage?.removeItem(this.prefix + kind + "/" + id); } catch { /* unavailable */ }
  }

  entries(kind, epoch) {
    if (!this.prefix || !epoch) return [];
    const prefix = this.prefix + kind + "/";
    try {
      const storage = globalThis.localStorage;
      if (!storage) return [];
      const keys = Object.keys(storage).filter((key) => key.startsWith(prefix));
      const entries = [];
      for (const key of keys) {
        try {
          const item = JSON.parse(storage.getItem(key));
          if (item?.epoch === epoch) entries.push({ ...item, journalId: key.slice(prefix.length) });
        } catch { storage.removeItem(key); }
      }
      return entries.sort((a, b) => b.storedAt - a.storedAt);
    } catch {
      return [];
    }
  }
}
