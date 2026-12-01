import { idempotencyKey } from "./api.js";
import { ResultPager, RESULT_PAGE_SIZE } from "./collections/result_pager.js";

const POSITION_DELAY = 350;

function isConflict(error) {
  return error?.status === 409 || error?.code === "VERSION_CONFLICT";
}

function stamp(source) {
  return [source?.id, source?.result_revision, source?.selection_version, source?.review?.version,
    source?.summary?.available, source?.review?.new_count].join("/");
}

export class ReviewSessionClient {
  constructor({ api, jobId, selection, pagerFactory } = {}) {
    if (!api || !jobId) throw new Error("ReviewSessionClient requires api and jobId");
    this.api = api;
    this.jobId = jobId;
    this.selection = selection;
    this.pagerFactory = pagerFactory;
    this.scope = "pending";
    this.resultView = "all";
    this.currentIndex = 0;
    this.currentOutputId = null;
    this.viewState = "idle";
    this.save = { position: "idle", decision: "idle", at: null, message: "" };
    this.listeners = new Set();
    this.selectionFailures = new Set();
    this.unsubscribeSelection = selection?.subscribe((event) => this._onSelection(event));
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(type = "state", detail = {}) {
    for (const listener of this.listeners) {
      try { listener({ type, client: this, ...detail }); } catch (error) { console.error(error); }
    }
  }

  get busy() { return Boolean(this._decisionBusy || this._navBusy || this.viewState === "loading"); }
  get currentOutput() {
    const item = this.pager?.items[this.currentIndex];
    return item?.id === this.currentOutputId ? item : null;
  }
  get selectedCount() { return Number(this.group?.selected || 0); }
  get pendingSelectionCount() { return Number(this.selection?.pendingCount || 0); }
  get newCount() { return Number(this.source?.review?.new_count || 0); }
  get canDecide() {
    return this.viewState === "ready" && !this.busy && !this.conflict && !this._decisionRetry
      && !this._groupRefreshPending && !this.pendingSelectionCount && !this.selectionFailures.size;
  }
  get canRetain() { return this.canDecide && !this.source?.review?.deferred && this.selectedCount > 0; }
  get canSkip() { return this.canDecide && !this.source?.review?.deferred && this.group?.available > 0; }
  get canAcknowledge() {
    const review = this.source?.review;
    return this.canSkip && this.newCount > 0 && (review?.decision
      || (!this.selectedCount && review?.last_decision !== "SELECTED"));
  }
  get canBack() { return Boolean(this.session?.history?.length) && this.canDecide; }
  get canRetryDecision() { return Boolean(this._decisionRetry && !this.busy); }

  async open({ startSourceId = null, startOutputId = null, scope = null } = {}) {
    this.viewState = "loading";
    this.conflict = null;
    this.error = null;
    this.emit();
    try {
      let payload = await this.api.reviewSession(this.jobId);
      if (this._closed) return;
      if (!payload.session || scope || startSourceId) {
        const nextScope = scope || (startSourceId ? "all" : "pending");
        const atBookmark = payload.session?.scope === nextScope && startSourceId
          && payload.resume?.source?.id === startSourceId
          && (!startOutputId || payload.session.current?.output_id === startOutputId);
        if (!atBookmark) {
          payload = await this.api.openReviewSession(this.jobId, {
            scope: nextScope, restart: Boolean(payload.session),
            expected_version: payload.session?.version,
            start_source_id: startSourceId || undefined, start_output_id: startOutputId || undefined,
          });
        }
      }
      this._apply(payload);
      await this._follow(payload.resume);
    } catch (error) {
      this._fail(error);
    }
  }

  _apply(payload) {
    if (this._closed) return;
    this.session = payload.session;
    this.scope = this.session?.scope || this.scope;
    this.summary = payload.summary || this.summary;
    this.resume = payload.resume || payload.next;
    this.lookahead = payload.lookahead || null;
  }

  async reload() {
    if (this._closed || this._decisionBusy) return false;
    await this._settlePosition();
    this._decisionRetry = null;
    this.selectionFailures.clear();
    this.conflict = null;
    this.save = { position: "idle", decision: "idle", at: null, message: "" };
    this._dropWarm();
    this._previous = null;
    return this.open();
  }

  async chooseScope(scope) {
    if (this.busy || this._closed || this._decisionRetry || this.pendingSelectionCount) return false;
    this._decisionBusy = true;
    this.emit();
    let bookmark;
    try {
      bookmark = await this._settlePosition();
      if (this.conflict) return false;
      const payload = await this.api.openReviewSession(this.jobId, {
        scope, restart: Boolean(this.session), expected_version: this.session?.version,
      });
      this._apply(payload);
      this.selectionFailures.clear();
      this.conflict = null;
      this.error = null;
      this.save.position = "idle";
      return await this._follow(payload.resume);
    } catch (error) {
      this._restorePosition(bookmark);
      this._writeError(error, "scope");
      return false;
    } finally {
      this._decisionBusy = false;
      this.emit();
    }
  }

  requeue() { return this.chooseScope(this.scope); }

  _defaultView(source) {
    return this.scope === "new" && source.review?.new_count ? "new" : "all";
  }

  async _follow(resume, { advanced = false } = {}) {
    if (this._closed) return false;
    this.nextSource = resume?.source || null;
    if (!this.nextSource) {
      this._dropWarm();
      this.pager?.destroy();
      this.pager = null;
      this.viewState = "finished";
      this.emit();
      return true;
    }
    const current = this.session?.current;
    const bookmark = current?.source_id === this.nextSource.id ? current : null;
    const ok = await this._enter(this.nextSource, {
      view: bookmark?.result_view || this._defaultView(this.nextSource),
      offset: bookmark?.result_offset || 0,
      outputId: bookmark?.output_id || null,
      advanced,
    });
    if (ok) this.nextSource = null;
    return ok;
  }

  _dropWarm() {
    this._warm?.controller.abort();
    this._warm = null;
  }

  _prepareNext() {
    const source = this.lookahead;
    if (!source?.summary?.available || this._closed || this.viewState !== "ready") return;
    const view = this._defaultView(source);
    const key = stamp(source) + "/" + view;
    if (this._warm?.key === key) return;
    if (this._previous?.key === key) {
      this.emit("prefetch", { source, output: this._previous.bundle.page?.items[0] });
      return;
    }
    this._dropWarm();
    const controller = new AbortController();
    const warm = { key, controller };
    warm.promise = this.api.reviewSourceState(source.id, { view, limit: RESULT_PAGE_SIZE, signal: controller.signal })
      .then((bundle) => {
        if (this._warm !== warm || this._closed) return null;
        this.emit("prefetch", { source: bundle.source, output: bundle.page?.items?.[0] });
        return bundle;
      }).catch(() => null);
    this._warm = warm;
  }

  async _enter(source, { view, offset = 0, outputId = null, advanced = false, refresh = false } = {}) {
    this._groupRead?.abort();
    const controller = new AbortController();
    this._groupRead = controller;
    this.error = null;
    if (!refresh) {
      this.viewState = "loading";
      this.emit();
    }
    const key = stamp(source) + "/" + view;
    let nextPager = null;
    try {
      let bundle;
      if (!refresh && !offset && !outputId) {
        if (this._warm?.key === key) bundle = await this._warm.promise;
        if (!bundle && this._previous?.key === key) bundle = structuredClone(this._previous.bundle);
      }
      if (controller.signal.aborted || this._closed) return false;
      if (!bundle || stamp(bundle.source) !== stamp(source)) {
        bundle = await this.api.reviewSourceState(source.id, { view, offset, outputId, limit: RESULT_PAGE_SIZE, signal: controller.signal });
      }
      if (controller.signal.aborted || this._closed) return false;
      nextPager = this.pagerFactory?.(source.id, () => {}) || new ResultPager({
        api: this.api, sourceId: source.id, reviewView: view, pageSize: RESULT_PAGE_SIZE, maxPages: 2,
      });
      const restored = bundle.page ? nextPager.prime(structuredClone(bundle.page)) : await nextPager.restore({ offset, outputId });
      if (!restored) throw nextPager.error || new Error("本组结果页读取失败。");
      if (controller.signal.aborted || this._closed) {
        nextPager.destroy();
        return false;
      }
      if (this._bundle?.page?.offset === 0 && this.source?.id !== source.id) {
        this._previous = { key: this._bundleKey, bundle: this._bundle };
      }
      if (!refresh) this._dropWarm();
      this._bundle = bundle;
      this._bundleKey = stamp(bundle.source) + "/" + view;
      this.pager?.destroy();
      this.pager = nextPager;
      this.source = bundle.source || source;
      this.group = bundle;
      this.resultView = view;
      this.viewState = "ready";
      this._groupRefreshPending = false;
      const anchored = outputId ? nextPager.items.findIndex((item) => item.id === outputId) : -1;
      const ordinal = Number.isFinite(bundle.result_offset)
        ? bundle.result_offset - (nextPager.currentOffset || 0) : restored.outputIndex || 0;
      this._setCurrent(anchored >= 0 ? anchored : ordinal, { persist: false });
      this.emit("group");
      this._prepareNext();
      return true;
    } catch (error) {
      nextPager?.destroy();
      if (controller.signal.aborted || this._closed) return false;
      this.error = error;
      this.viewState = refresh ? "ready" : advanced ? "next_failed" : "error";
      this.emit();
      return false;
    } finally {
      if (this._groupRead === controller) this._groupRead = null;
    }
  }

  retryNext() { return this._follow(this.resume, { advanced: true }); }

  async setResultView(view) {
    if (this.busy || this.conflict || this._decisionRetry || !this.source || view === this.resultView) return;
    if (this.pendingSelectionCount) return;
    const anchor = view === "all" ? this.currentOutputId : null;
    if (await this._enter(this.source, { view, outputId: anchor })) this._queuePosition();
  }

  async sync() {
    if (this._closed || this._syncing || this.busy || this._decisionRetry || this.conflict
        || this.pendingSelectionCount || this._positionInFlight || !this.session) return;
    this._syncing = true;
    const version = this.session.version;
    const sourceId = this.source?.id;
    try {
      const payload = await this.api.reviewSession(this.jobId);
      if (this._closed || this.busy || this.session?.version !== version || sourceId !== this.source?.id
          || this._positionInFlight || this.pendingSelectionCount) return;
      this.summary = payload.summary;
      if (payload.session?.version !== version) {
        const error = new Error("筛选进度已在其他页面更新，请读取最新进度。");
        error.status = 409;
        this._writeError(error, "session");
        return;
      }
      this.lookahead = payload.lookahead;
      if (this.viewState === "finished") this.resume = payload.resume;
      const fresh = payload.resume?.source;
      if (this.viewState === "ready" && fresh?.id === sourceId && stamp(fresh) !== stamp(this.source)) {
        await this.refreshGroupState(fresh);
      }
      this._prepareNext();
      this.emit();
    } catch {
      // Polling will retry. The last authoritative state remains visible.
    } finally {
      this._syncing = false;
    }
  }

  async refreshGroupState(source = this.source) {
    if (!source || this.viewState !== "ready" || this._navBusy || this._decisionBusy || this.pendingSelectionCount) return;
    this._navBusy = true;
    const view = this.resultView;
    this.emit();
    try {
      const ok = await this._enter(source, {
        view, outputId: this.currentOutputId, offset: (this.pager?.currentOffset || 0) + this.currentIndex, refresh: true,
      });
      if (ok && this._pendingPosition?.sourceId === source.id &&
          this._pendingPosition.outputId !== this.currentOutputId) this._queuePosition();
    } finally {
      this._navBusy = false;
      this.emit();
    }
  }

  _onSelection(event) {
    if (this._closed || !this.source || !event) return;
    const sourceId = event.output?.source_id;
    if (sourceId && sourceId !== this.source.id) return;
    if (!sourceId && !this.pager?.items.some((item) => item.id === event.outputId)) return;
    if (event.state === "saved") {
      this.selectionFailures.delete(event.outputId);
      if (this.error?.code === "SELECTION_SAVE_FAILED" || !this.selectionFailures.size) this.error = null;
      const group = event.result?.group;
      if (group && group.source.id === this.source.id) {
        // Update the selection version without consuming results the user has
        // yet to see. A later result revision must refresh its result page.
        if (group.versions.selection_version >= this.group.versions.selection_version) {
          const sameResults = group.versions.result_revision === this.group.versions.result_revision
            && group.versions.review_version === this.group.versions.review_version;
          this.group = sameResults ? group : {
            ...this.group, selected: group.selected,
            versions: { ...this.group.versions, selection_version: group.versions.selection_version },
          };
          if (sameResults) this.source = group.source;
          if (sameResults && this.resultView !== "selected" && this._bundle?.page) {
            const item = this._bundle.page.items.find((item) => item.id === event.outputId);
            if (item) {
              item.selected = event.output.selected;
              item.selection_version = event.output.selection_version;
            }
            this._bundle = { ...this._bundle, ...group, page: this._bundle.page };
            this._bundleKey = stamp(group.source) + "/" + this.resultView;
          }
        }
        if (this.resultView === "selected" || this.group.versions.result_revision !== group.versions.result_revision
            || this.group.versions.review_version !== group.versions.review_version) {
          this._groupRefreshPending = true;
          this.refreshGroupState();
        }
      } else {
        this._groupRefreshPending = true;
        this.refreshGroupState();
      }
    } else if (event.state === "failed") {
      this.selectionFailures.add(event.outputId);
      this.error = event.error;
      if (event.conflict) this.refreshGroupState();
    }
    this.emit("selection", { event });
  }

  toggleCurrent() { return this.toggleOutput(this.currentOutputId); }

  toggleOutput(id) {
    if (this.viewState !== "ready" || this.busy || this.conflict || this._decisionRetry || this.source?.review?.deferred) return;
    const output = this.pager?.items.find((item) => item.id === id);
    if (output && !this.selection?.isPending(id)) return this.selection?.toggle(output, { reviewGroup: true });
  }

  _setCurrent(index, { persist = true } = {}) {
    this.currentIndex = Math.max(0, Math.min(index, (this.pager?.items.length || 0) - 1));
    this.currentOutputId = this.pager?.items[this.currentIndex]?.id || null;
    if (persist) this._queuePosition();
    this.emit();
  }

  selectOutput(id) {
    if (!this.pager || this.busy || this.viewState !== "ready" || this._decisionRetry) return;
    const index = this.pager.items.findIndex((item) => item.id === id);
    if (index !== -1) this._setCurrent(index);
  }

  moveResult(delta) {
    if (!this.pager || this.busy || this.viewState !== "ready" || this._decisionRetry) return;
    const index = this.currentIndex + delta;
    if (index >= 0 && index < this.pager.items.length) this._setCurrent(index);
    else if (delta > 0) return this.nextPage();
    else return this.prevPage();
  }

  firstPage() { if (this.pager?.hasPrev) return this._page((pager) => pager.goTo(0)); }
  nextPage() { if (this.pager?.hasNext) return this._page((pager) => pager.next()); }
  prevPage() { if (this.pager?.hasPrev) return this._page((pager) => pager.prev(), { last: true }); }
  retryPage() { return this._page((pager) => pager.retry(), { last: this._failedPageLast }); }

  async _page(load, { last = false } = {}) {
    if (!this.pager || this.busy || this.viewState !== "ready" || this._decisionRetry) return;
    const pager = this.pager;
    this._navBusy = true;
    this.emit();
    try {
      const page = await load(pager);
      if (this._closed || pager !== this.pager) return;
      if (!page || pager.error) {
        this.error = pager.error;
        this._failedPageLast = last;
        return;
      }
      this.error = null;
      this._setCurrent(last ? pager.items.length - 1 : 0);
    } finally {
      this._navBusy = false;
      this.emit();
      if (this._groupRefreshPending) this.refreshGroupState();
    }
  }

  _queuePosition() {
    this._pendingPosition = {
      sourceId: this.source.id, outputId: this.currentOutputId, view: this.resultView,
      offset: (this.pager?.currentOffset || 0) + this.currentIndex,
    };
    if (!this._positionTimer && !this.conflict && !this._decisionRetry) {
      this._positionTimer = setTimeout(() => this.flushPosition(), POSITION_DELAY);
    }
  }

  _cancelPositionTimer() {
    clearTimeout(this._positionTimer);
    this._positionTimer = null;
  }

  async _settlePosition() {
    this._cancelPositionTimer();
    if (this._positionInFlight) await this._positionInFlight;
    const position = this._pendingPosition;
    this._pendingPosition = null;
    return position;
  }

  _restorePosition(position) {
    if (position && !this._pendingPosition) this._pendingPosition = position;
  }

  async flushPosition() {
    this._cancelPositionTimer();
    if (this._positionInFlight) {
      await this._positionInFlight;
      if (this.save.position === "failed") return false;
    }
    if (this.conflict || this._decisionRetry || this._decisionBusy) return false;
    const position = this._pendingPosition;
    if (!position || !this.session) return true;
    this._pendingPosition = null;
    const current = this.session.current;
    if (current?.source_id === position.sourceId && current?.output_id === position.outputId
        && current?.result_view === position.view && current?.result_offset === position.offset) return true;
    this.save.position = "saving";
    this.emit("save");
    const request = this.api.saveReviewPosition(this.session.id, {
      expected_version: this.session.version, current_source_id: position.sourceId,
      current_output_id: position.outputId, result_offset: position.offset, result_view: position.view,
      scope: this.scope, lightweight: true,
    }).then((payload) => {
      this.session = payload.session;
      this.save.position = "saved";
      this.save.at = Date.now();
      return true;
    }).catch((error) => {
      this._restorePosition(position);
      this.save.position = isConflict(error) ? "conflict" : "failed";
      this.save.message = error?.message || String(error);
      if (isConflict(error)) this.conflict = { kind: "position", error };
      return false;
    }).finally(() => {
      this._positionInFlight = null;
      this.emit("save");
    });
    this._positionInFlight = request;
    return request;
  }

  async decide(action, reason = null) {
    if (this.busy || this._closed || this.viewState !== "ready" || !this.session || this.conflict
        || (this._decisionRetry && this._decisionRetry.body.decision !== action)) return false;
    this._decisionBusy = true;
    this.save.decision = "saving";
    this.error = null;
    this.emit();
    let position;
    try {
      await this.selection?.whenIdle();
      if (this.selectionFailures.size) {
        throw Object.assign(new Error("有候选勾选保存失败，请先在该图片上重试。"), { code: "SELECTION_SAVE_FAILED", status: 400 });
      }
      position = await this._settlePosition();
      if (this.conflict || this._closed) return false;
      if (!this._decisionRetry) {
        const versions = this.group.versions;
        const body = { source_id: this.source.id, decision: action, reason, expected_session_version: this.session.version };
        for (const name of ["result_revision", "selection_version", "plan_version", "review_version"]) {
          if (versions[name] !== undefined) body["expected_" + name] = versions[name];
        }
        this._decisionRetry = { body, key: idempotencyKey(), sessionId: this.session.id };
      }
      const { body, key, sessionId } = this._decisionRetry;
      let payload = await this.api.reviewDecision(sessionId, body, key);
      if (payload.idempotent) payload = await this.api.reviewSession(this.jobId);
      else this._rememberDecision(payload.decided_source);
      this._decisionRetry = null;
      this._apply(payload);
      this.save.decision = "saved";
      this.save.position = "saved";
      this.save.at = Date.now();
      await this._follow(this.resume, { advanced: true });
      return true;
    } catch (error) {
      this._restorePosition(position);
      if (isConflict(error) || (error?.status >= 400 && error.status < 500 && ![408, 429].includes(error.status))) {
        this._decisionRetry = null;
      }
      this._writeError(error, "decision");
      return false;
    } finally {
      this._decisionBusy = false;
      this.emit();
      if (this._groupRefreshPending && !this._decisionRetry) this.refreshGroupState();
    }
  }

  retryDecision() {
    if (this._decisionRetry) return this.decide(this._decisionRetry.body.decision);
  }

  _rememberDecision(source) {
    const bundle = this._bundle;
    if (!source || !bundle?.page || this.resultView !== "all"
        || bundle.versions.selection_version !== source.selection_version
        || bundle.versions.result_revision !== source.result_revision) return;
    if (!source.review.new_count) {
      for (const item of bundle.page.items) item.is_new = false;
    }
    this._bundle = {
      ...bundle, source, review: source.review, selected: source.summary.selected,
      versions: { ...bundle.versions, review_version: source.review.version },
    };
    this._bundleKey = stamp(source) + "/all";
  }

  async back() {
    if (!this.canBack || this._closed) return false;
    this._decisionBusy = true;
    this.error = null;
    this.emit();
    const position = await this._settlePosition();
    try {
      if (this.conflict) return false;
      const payload = await this.api.reviewBack(this.session.id, { expected_version: this.session.version });
      this._apply(payload);
      this.save.position = "saved";
      this.save.at = Date.now();
      return await this._follow(payload.resume);
    } catch (error) {
      this._restorePosition(position);
      this._writeError(error, "back");
      return false;
    } finally {
      this._decisionBusy = false;
      this.emit();
    }
  }

  _writeError(error, kind) {
    this.error = error;
    this.save.decision = isConflict(error) ? "conflict" : "failed";
    if (isConflict(error)) this.conflict = { kind, error };
    this.emit();
  }

  _fail(error) {
    this.viewState = "error";
    this._writeError(error, "session");
  }

  async close() {
    const inFlight = this.flushPosition();
    this._closed = true;
    this._cancelPositionTimer();
    this._groupRead?.abort();
    this._dropWarm();
    this.unsubscribeSelection?.();
    this.pager?.destroy();
    this.pager = null;
    this._bundle = null;
    this._previous = null;
    this.listeners.clear();
    return inFlight;
  }
}
