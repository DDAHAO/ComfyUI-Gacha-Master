import { idempotencyKey } from "./api.js";
import { ReviewJournal } from "./review_journal.js";

// Keep one immutable request in flight per OUT and the latest user intent.
export class SelectionController {
  constructor({ api, jobId, onChange, onConflict, notify } = {}) {
    this.api = api;
    this.onChange = onChange;
    this.onConflict = onConflict;
    this.notify = notify;
    this.pending = new Map();
    this.failed = new Map();
    this.attemptedRecovery = new Set();
    this.listeners = new Set();
    this.journal = new ReviewJournal(jobId);
    this.destroyed = false;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event) {
    try { this.onChange?.(event); } catch (error) { console.error(error); }
    for (const listener of this.listeners) {
      try { listener(event); } catch (error) { console.error(error); }
    }
  }

  isPending(outputId) { return this.pending.has(outputId); }
  get pendingCount() { return this.pending.size; }
  pendingIds() { return [...this.pending.keys()]; }

  requestsFor(sourceId) {
    return [...this.pending.values()].filter((entry) => !sourceId || entry.sourceId === sourceId);
  }

  whenIdle(sourceId) {
    return Promise.allSettled(this.requestsFor(sourceId).map((entry) => entry.promise).filter(Boolean));
  }

  pendingTarget(outputId) { return this.pending.get(outputId)?.target ?? null; }

  optimisticDelta(sourceId) {
    return this.requestsFor(sourceId)
      .reduce((count, entry) => count + Number(entry.target) - Number(entry.confirmed), 0);
  }

  toggle(output, options) {
    if (!output) return null;
    return this.set(output, !(this.pendingTarget(output.id) ?? output.selected), options);
  }

  _apply(entry, selected, version = entry.version) {
    for (const output of entry.items) {
      if (version != null && Number(output.selection_version || 0) > version) continue;
      output.selected = selected;
      if (version !== undefined && version !== null) output.selection_version = version;
    }
  }

  _remember(entry) {
    this.journal.set("selection", entry.journalId, {
      epoch: entry.epoch, outputId: entry.output.id, target: entry.target,
      request: entry.request, sourceId: entry.sourceId, options: entry.options, version: entry.version,
    });
  }

  set(output, target, options = {}) {
    if (!output || this.destroyed) return null;
    if (output.health && output.health !== "VERIFIED") {
      this.notify?.("异常输出不能入选；请保留其证据身份。", "warn");
      return null;
    }
    const next = Boolean(target);
    const existing = this.pending.get(output.id);
    if (existing) {
      existing.items.add(output);
      existing.target = next;
      this._apply(existing, next);
      this._remember(existing);
      this.emit({ output, outputId: output.id, state: "saving", target: next });
      return existing.promise;
    }
    const prior = this.failed.get(output.id);
    if (prior?.request) {
      prior.items.add(output);
      prior.target = next;
      return this._start(prior);
    }
    if (Boolean(output.selected) === next) return null;
    return this._start({
      output, items: new Set([output]), confirmed: Boolean(output.selected), target: next,
      version: Number(output.selection_version || 0), options, sourceId: options.sourceId || output.source_id,
      epoch: this.storageEpoch, journalId: idempotencyKey(),
    });
  }

  _start(entry) {
    const { output } = entry;
    this.failed.delete(output.id);
    this.pending.set(output.id, entry);
    this._apply(entry, entry.target);
    this.emit({ output, outputId: output.id, state: "saving", target: entry.target });
    entry.promise = this._save(entry);
    return entry.promise;
  }

  async _save(entry) {
    const { output } = entry;
    try {
      let result;
      while (true) {
        entry.request ||= { selected: entry.target, version: entry.version, key: idempotencyKey() };
        this._remember(entry);
        const { selected, version, key } = entry.request;
        result = await this.api.selection(output.id, selected, version,
          { ...entry.options, key, storageEpoch: entry.epoch });
        entry.confirmed = Boolean(result.selected);
        entry.version = result.version ?? entry.version;
        entry.request = null;
        if (this.destroyed) {
          if (entry.target === entry.confirmed) this.journal.remove("selection", entry.journalId);
          else this._remember(entry);
          return null;
        }
        this._apply(entry, entry.target);
        if (entry.target === entry.confirmed) break;
        this.emit({ output, outputId: output.id, state: "saving", result, target: entry.target });
      }
      this.pending.delete(output.id);
      this.journal.remove("selection", entry.journalId);
      this.emit({ output, outputId: output.id, state: "saved", result, target: entry.confirmed });
      return result;
    } catch (error) {
      if (this.destroyed) return null;
      this.pending.delete(output.id);
      this._apply(entry, entry.confirmed);
      const conflict = error?.status === 409 || error?.code === "VERSION_CONFLICT";
      const retryable = !conflict && (!error?.status || error.status >= 500 || [408, 429].includes(error.status));
      if (retryable) {
        this.failed.set(output.id, entry);
        this._remember(entry);
      } else {
        this.journal.remove("selection", entry.journalId);
      }
      this.emit({ output, outputId: output.id, state: "failed", error, conflict, retryable, target: entry.target });
      this.notify?.(conflict ? "入选状态已在其他页面变化，请读取最新状态。"
        : "入选状态保存失败：" + (error?.message || error), conflict ? "warn" : "error",
      { id: "selection-" + output.id });
      if (conflict) this.onConflict?.({ output, error });
      return null;
    }
  }

  retry(outputId) {
    const entry = this.failed.get(outputId);
    if (entry && !this.destroyed) return this._start(entry);
    return null;
  }

  resume(items) {
    if (this.destroyed) return;
    const byId = new Map(items.map((item) => [item.id, item]));
    for (const [id, entry] of this.pending) {
      const item = byId.get(id);
      if (item && !entry.items.has(item)) {
        entry.items.add(item);
        this._apply(entry, entry.target);
      }
    }
    if (!this.storageEpoch) return;
    for (const record of this.journal.entries("selection", this.storageEpoch)) {
      const output = byId.get(record.outputId);
      if (!output || output.health !== "VERIFIED" || this.pending.has(output.id)
          || this.attemptedRecovery.has(record.journalId)) continue;
      this.attemptedRecovery.add(record.journalId);
      if (!record.request && (output.selected === record.target || Number(output.selection_version || 0) !== record.version)) {
        this.journal.remove("selection", record.journalId);
        continue;
      }
      this._start({ ...record, output, items: new Set([output]), confirmed: Boolean(output.selected),
        version: Number(output.selection_version || 0) });
    }
  }

  destroy() {
    this.destroyed = true;
    this.pending.clear();
    this.failed.clear();
    this.listeners.clear();
  }
}
