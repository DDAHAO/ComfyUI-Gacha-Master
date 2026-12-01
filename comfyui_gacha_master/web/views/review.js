// Continuous source-group review workspace.
//
// One modal handles the whole queue: preview several results of the current
// source, keep any number of them, then "保留并下一张" / "跳过并下一张" advances
// in place.  Progress is server-authoritative (ReviewSessionClient); this view
// only renders state and forwards user intent.

import {
  badge, button, clear, count, errorBox, fmtTime, h, isTopModal, modal,
} from "../dom.js";
import { createImageCompare } from "../components/image_compare.js";
import { thumbnailLoader } from "../components/lazy_image.js";
import { ReviewSessionClient } from "../review_session.js";
import { createReviewFilters, REVIEW_FILTERS, reviewLabel } from "../review_filters.js";

function outputLabel(output) {
  return `DRAW-${String(output.draw_no ?? 0).padStart(6, "0")} / OUT-${String(output.out_no ?? 0).padStart(4, "0")}`;
}

export function openReviewWorkspace(ctx, job, {
  startSourceId = null, startOutputId = null, selection = null, scope = null, onClose, onAppend, onExport,
} = {}) {
  let closed = false;
  let compare = null;
  let mode = "side";
  let thumbRefs = [];
  let lastThumbSignature = "";
  let completionSignature = "";
  let stageSignature = "";
  let sourceUrl = "";
  let resultUrl = "";
  let lastPreviewSource = null;
  let pendingRender = false;
  let prefetchTimer = null;
  let warmedGroup = null;
  let detailDialog = null;
  const warmedImages = new Map();
  const unsubscribers = [];

  const client = new ReviewSessionClient({
    api: ctx.api,
    jobId: job.id,
    selection,
  });

  const dialog = modal({
    title: `连续筛选 · ${job.display_name || job.display_id}`,
    wide: true,
    initialFocus: () => resultImg,
    onClose: () => cleanup(),
  });

  // ------------------------------------------------------------- header
  const srcBadge = h("span", { class: "gm-badge muted gm-mono" }, "SRC-—");
  const reviewTag = h("span");
  const sourceTitle = h("strong", { class: "gm-ellipsis" });
  const progressLine = h("span", { class: "gm-help" });
  const groupLine = h("span", { class: "gm-help" });
  const saveLine = h("span", { class: "gm-save-state", role: "status", "aria-live": "polite" });
  const liveLine = h("div", { class: "gm-sr-only", role: "status", "aria-live": "polite" });
  const filters = createReviewFilters("连续筛选范围", (target) => {
    if (target !== client.scope || client.viewState === "finished") client.chooseScope(target);
  });
  const head = h("div", { class: "gm-review-head" },
    h("div", { class: "gm-review-title" },
      srcBadge,
      sourceTitle,
      reviewTag,
    ),
    h("div", { class: "gm-review-counts" }, progressLine, groupLine, saveLine),
    liveLine,
  );

  // -------------------------------------------------------------- stage
  const sourceImg = h("img", { class: "gm-compare-image", alt: "原图", draggable: false });
  const sourceError = h("div", { class: "gm-image-error", hidden: true });
  const resultImg = h("img", {
    class: "gm-compare-image", alt: "生成结果", draggable: false, tabindex: "0",
    "aria-label": "生成结果；方向键切换，空格切换入选",
  });
  const resultError = h("div", { class: "gm-image-error", hidden: true });
  const originalSource = button("原图原尺寸", () => openOriginal("source"), { kind: "muted" });
  const originalResult = button("结果原尺寸", () => openOriginal("result"), { kind: "muted" });
  const selectButton = button("入选（Space）", () => toggleCurrent(), { kind: "primary" });
  const sideGrid = h("div", { class: "gm-compare-grid" },
    h("div", { class: "gm-compare-pane" },
      h("div", { class: "gm-compare-title" }, "原图"),
      h("div", { class: "gm-compare-frame" }, sourceImg, sourceError),
    ),
    h("div", { class: "gm-compare-pane result" },
      h("div", { class: "gm-compare-title" }, "当前结果"),
      h("div", { class: "gm-compare-frame" }, resultImg, resultError),
    ),
  );
  const sliderHost = h("div", { class: "gm-compare-slider", hidden: true });
  const sliderNotice = h("div", { class: "gm-compare-slider-notice", hidden: true });
  const sideButton = h("button", {
    class: "gm-compare-mode-btn active", type: "button", "aria-pressed": "true",
    onclick: () => setMode("side"),
  }, "并排对照");
  const sliderButton = h("button", {
    class: "gm-compare-mode-btn", type: "button", "aria-pressed": "false",
    onclick: () => setMode("slider"),
  }, "滑动对比");
  const modeBar = h("div", { class: "gm-compare-modes", role: "group", "aria-label": "比较模式" }, sideButton, sliderButton);
  const viewportHint = h("span", { class: "gm-help" });
  const resultMeta = h("div", { class: "gm-compare-meta gm-review-meta" });
  const noResults = h("p", { class: "gm-help", hidden: true });
  const resultViews = Object.fromEntries(Object.entries({ new: "只看新增", all: "全部结果", selected: "已勾选结果" }).map(
    ([view, label]) => [view, button(label, () => client.setResultView(view), { kind: "muted" })],
  ));
  const resultViewBar = h("div", { class: "gm-inline-actions gm-review-output-views", role: "group", "aria-label": "本组结果范围" },
    ...Object.values(resultViews));
  const stage = h("div", { class: "gm-review-stage" },
    h("div", { class: "gm-review-modebar" }, modeBar, viewportHint),
    h("div", { class: "gm-review-result-toolbar" }, resultViewBar,
      h("div", { class: "gm-inline-actions" }, originalSource, originalResult, selectButton)),
    resultMeta, noResults, sideGrid, sliderHost, sliderNotice,
  );

  // -------------------------------------------------------------- pager
  const firstBtn = button("首页", () => client.firstPage(), { kind: "muted" });
  const prevBtn = button("← 上一页", () => client.prevPage(), { kind: "muted" });
  const pageLabel = h("span", { class: "gm-pager-position" });
  const nextBtn = button("下一页 →", () => client.nextPage(), { kind: "muted" });
  const retryBtn = button("重试本页", () => client.retryPage(), { kind: "warn", hidden: true });
  const pageLoading = h("span", { class: "gm-help", role: "status", hidden: true }, "读取中…");
  const pagerBar = h("div", { class: "gm-result-toolbar gm-review-pager" },
    firstBtn, prevBtn, pageLabel, nextBtn, retryBtn, pageLoading);

  const thumbsLabel = h("div", { class: "gm-review-thumbs-label gm-help" });
  const thumbsGrid = h("div", { class: "gm-thumb-grid gm-review-thumbs" });
  const errorArea = h("div", { class: "gm-review-error" });

  const contentHost = h("div", { class: "gm-review-content" },
    head, stage, pagerBar, thumbsLabel, thumbsGrid, errorArea,
  );
  const failureHost = h("div", { class: "gm-review-failure", hidden: true });
  const completionHost = h("div", { class: "gm-review-completion", hidden: true });
  dialog.body.append(filters.element, contentHost, failureHost, completionHost);

  // ------------------------------------------------------------- footer
  const backBtn = button("← 上一张原图", () => client.back(), { kind: "muted" });
  const exitBtn = button("退出筛选", () => dialog.close("exit"), { kind: "muted" });
  const skipBtn = button("跳过并下一张", () => decide("SKIPPED"), { kind: "muted" });
  const retainBtn = button("保留并下一张", () => decide("SELECTED"), { kind: "primary" });
  const keepBtn = button("维持原选择并继续", () => decide("ACK_NEW"), { kind: "muted" });
  const nextGroupBtn = button("下一张原图", () => decide("NEXT"), { kind: "muted" });
  const retryDecisionBtn = button("重试保存决定", () => client.retryDecision(), { kind: "warn" });
  const skipReason = h("input", { class: "gm-input", maxlength: 500, placeholder: "跳过原因（可选）", "aria-label": "跳过原因" });
  const skipWithReason = button("跳过并记录原因", () => decide("SKIPPED", skipReason.value.trim() || null), { kind: "muted" });
  const deferBtn = button("本任务暂不处理", () => decide("DEFER"), { kind: "muted" });
  const restoreBtn = button("恢复到筛选范围", () => decide("RESTORE"), { kind: "muted" });
  const appendBtn = button("追加抽卡", () => { more.open = false; onAppend?.(client.source); }, { kind: "muted" });
  const more = h("details", { class: "gm-review-more" }, h("summary", null, "更多"),
    h("div", { class: "gm-review-more-menu" }, skipReason, skipWithReason, deferBtn, restoreBtn, appendBtn));
  const retryNextBtn = button("重试加载下一组", () => client.retryNext(), { kind: "primary" });
  const reloadBtn = button("读取最新进度", () => client.reload(), { kind: "warn" });
  const retryPositionBtn = button("重试保存进度", () => {
    client.flushPosition().then(() => render());
  }, { kind: "warn" });
  const footerLeft = h("div", { class: "gm-inline-actions" }, backBtn, exitBtn);
  const footerRight = h("div", { class: "gm-inline-actions" },
    reloadBtn, retryPositionBtn, retryDecisionBtn, retryNextBtn, more, nextGroupBtn, keepBtn, skipBtn, retainBtn);
  dialog.footer.append(footerLeft, footerRight);

  // ------------------------------------------------------------- events
  unsubscribers.push(client.subscribe((event) => {
    if (closed) return;
    if (event.type === "prefetch") {
      warmedGroup = event;
      schedulePreviews();
    }
    if (!pendingRender) {
      pendingRender = true;
      queueMicrotask(() => { pendingRender = false; render(); });
    }
  }));

  function decide(kind, reason) {
    if (closed) return;
    more.open = false;
    client.decide(kind, reason);
  }

  function toggleCurrent() {
    const output = client.currentOutput;
    if (!output) return;
    client.toggleCurrent();
  }

  function previewUrl(owner, item) {
    if (!item) return "";
    const width = Math.min(1320, window.innerWidth || 1024);
    const paneWidth = mode === "slider" ? width : width > 760 ? width / 2 : width;
    const requested = Math.max(paneWidth, Math.min(window.innerHeight * .6, 620)) * Math.min(2, window.devicePixelRatio || 1);
    const edge = requested <= 640 ? 640 : requested <= 960 ? 960 : 1280;
    return ctx.api.imageUrl(`/${owner}/${item.id}/preview?edge=${edge}&v=${(item.sha256 || "").slice(0,16)}`);
  }

  function setPreview(img, errorBox, url, label, outputId, force = false) {
    img.alt = label;
    if (!force && img.dataset.previewUrl === url) return;
    img.dataset.previewUrl = url;
    img.hidden = true;
    errorBox.hidden = true;
    if (!url) {
      img.removeAttribute("src");
      return;
    }
    const request = force ? `${url}&retry=${Date.now()}` : url;
    img.src = request;
    img.decode().then(() => {
      if (closed || img.getAttribute("src") !== request) return;
      img.hidden = false;
      if (outputId) liveLine.textContent = `已显示 ${label}`;
    }).catch(() => {
      if (closed || img.getAttribute("src") !== request) return;
      errorBox.hidden = false;
      errorBox.replaceChildren(
        h("p", null, "预览加载失败。"),
        button("重试读取", () => setPreview(img, errorBox, url, label, outputId, true), { kind: "muted" }),
      );
    });
  }

  function openOriginal(side) {
    const item = side === "result" ? client.currentOutput : client.source;
    if (!item || detailDialog) return;
    releasePreviews();
    const label = side === "result" ? outputLabel(item) : item.original_name;
    const defaultPath = side === "result" ? `/outputs/${item.id}/image` : `/sources/${item.id}/image`;
    const img = h("img", { class: "gm-review-original", alt: label, draggable: false });
    const hint = h("p", { class: "gm-help", role: "status" }, "正在读取原尺寸…");
    detailDialog = modal({ title: `原尺寸检查 · ${label}`, wide: true, onClose: () => {
      img.removeAttribute("src");
      detailDialog = null;
    } });
    detailDialog.body.append(hint, h("div", {
      class: "gm-review-original-scroll", tabindex: "0", role: "region", "aria-label": "按原尺寸滚动查看图片",
    }, img));
    detailDialog.footer.append(button("返回预览", () => detailDialog?.close("back"), { kind: "primary" }));
    img.src = ctx.api.imageUrl(item.image_url || defaultPath);
    img.decode().then(() => {
      hint.textContent = `原尺寸 ${img.naturalWidth} × ${img.naturalHeight} · 滚动查看细节`;
    }).catch(() => { hint.textContent = "原尺寸图片加载失败，请返回预览后重试。"; });
  }

  function schedulePreviews() {
    if (closed || detailDialog || prefetchTimer || client.viewState !== "ready" || !client.pager) return;
    prefetchTimer = setTimeout(async () => {
      prefetchTimer = null;
      if (closed || detailDialog || client.viewState !== "ready") return;
      const pager = client.pager;
      const outputId = client.currentOutputId;
      if (!pager) return;
      const upcoming = [];
      const next = pager.items[client.currentIndex + 1];
      const prev = pager.items[client.currentIndex - 1];
      if (next) upcoming.push(previewUrl("outputs", next));
      if (client.currentIndex >= pager.items.length - 3 && pager.hasNext) {
        const page = await pager.prefetchNext?.();
        if (closed || detailDialog || pager !== client.pager || outputId !== client.currentOutputId) return;
        if (page?.items[0]) upcoming.push(previewUrl("outputs", page.items[0]));
      }
      if (warmedGroup?.source?.id === client.lookahead?.id && warmedGroup?.output) {
        upcoming.push(previewUrl("outputs", warmedGroup.output));
        if (mode === "side") upcoming.push(previewUrl("sources", warmedGroup.source));
      }
      if (prev) upcoming.push(previewUrl("outputs", prev));
      const keep = [...new Set(upcoming)].slice(0, mode === "side" ? 3 : 2);
      for (const [url, img] of warmedImages) {
        if (keep.includes(url)) continue;
        img.removeAttribute("src");
        warmedImages.delete(url);
      }
      for (const url of keep) {
        if (warmedImages.has(url)) continue;
        const img = new Image();
        img.decoding = "async";
        img.fetchPriority = "low";
        img.src = url;
        img.decode().catch(() => {});
        warmedImages.set(url, img);
      }
    }, 12);
  }

  function releasePreviews() {
    for (const img of warmedImages.values()) img.removeAttribute("src");
    warmedImages.clear();
  }

  sourceImg.addEventListener("contextmenu", (event) => event.preventDefault());
  resultImg.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    if (!compare?.isDragging()) toggleCurrent();
  });

  window.addEventListener("resize", render);
  unsubscribers.push(() => window.removeEventListener("resize", render));

  // ------------------------------------------------------------- render
  function render() {
    if (closed) return;
    renderHeader();
    const finished = client.viewState === "finished";
    contentHost.hidden = finished;
    completionHost.hidden = !finished;
    dialog.footer.hidden = finished;
    if (finished) {
      if (thumbRefs.length) releaseThumbs();
      releasePreviews();
      setPreview(sourceImg, sourceError, "", "原图");
      setPreview(resultImg, resultError, "", "生成结果");
      compare?.destroy();
      compare = null;
      renderCompletion();
      return;
    }
    const nextFailed = client.viewState === "next_failed";
    const loadFailed = client.viewState === "error" && !client.source;
    failureHost.hidden = !(nextFailed || loadFailed);
    contentHost.hidden = nextFailed || loadFailed;
    dialog.footer.hidden = nextFailed || loadFailed;
    if (nextFailed) {
      renderNextFailure();
      return;
    }
    if (loadFailed) {
      renderLoadFailure();
      return;
    }
    failureHost.hidden = true;
    renderStage();
    renderPager();
    renderThumbs();
    renderFooter();
    renderErrors();
    if (!dialog.dialog.contains(document.activeElement) && client.viewState === "ready") {
      resultImg.focus({ preventScroll: true });
    }
  }

  function renderHeader() {
    const source = client.source;
    filters.update(client.summary, client.scope, client.busy || client.pendingSelectionCount > 0 || client.canRetryDecision);
    srcBadge.textContent = source ? `SRC-${String(source.source_order).padStart(4,"0")}` : "SRC-—";
    sourceTitle.textContent = source?.original_name || "正在读取筛选进度…";
    sourceTitle.title = source?.original_name || "";
    if (source) {
      const { label, kind } = reviewLabel(source);
      if (label !== reviewTag.textContent) reviewTag.replaceChildren(badge(label, kind));
    }
    if (source?.id !== lastPreviewSource) {
      lastPreviewSource = source?.id;
      skipReason.value = "";
    }
    const label = REVIEW_FILTERS[client.scope][0];
    progressLine.textContent = `本轮范围 · ${label}`;
    const group = client.group;
    const bits = [];
    if (group) bits.push(`可用 ${count(group.available)} 张`, `候选勾选 ${count(group.selected)} 张`);
    if (group?.pending_draws > 0) bits.push(`待生成 ${count(group.pending_draws)} 次`);
    groupLine.textContent = bits.join(" · ");
    renderSaveState();
  }

  function renderSaveState() {
    clear(saveLine);
    const save = client.save;
    if (client.conflict) {
      saveLine.className = "gm-save-state warn";
      saveLine.appendChild(h("span", null, "筛选进度已在其他页面更新；不会自动覆盖。"));
      return;
    }
    if (save.position === "saving" || save.decision === "saving") {
      saveLine.className = "gm-save-state saving";
      saveLine.appendChild(h("span", null, save.decision === "saving" ? "正在确认本组…" : "进度保存中…"));
      return;
    }
    if (save.position === "failed") {
      saveLine.className = "gm-save-state bad";
      saveLine.appendChild(h("span", null, `进度保存失败：${save.message || "服务器未确认"}（保留上次断点）`));
      return;
    }
    if (save.position === "conflict") {
      saveLine.className = "gm-save-state warn";
      saveLine.appendChild(h("span", null, "进度保存冲突；请读取最新进度。"));
      return;
    }
    if (save.at) {
      saveLine.className = "gm-save-state ok";
      saveLine.appendChild(h("span", null, `进度已保存 ${fmtTime(new Date(save.at).toISOString())}`));
    } else {
      saveLine.className = "gm-save-state";
      saveLine.appendChild(h("span", null, "进度由服务器保存"));
    }
  }

  function renderStage() {
    const source = client.source;
    const output = client.currentOutput;
    const { group } = client;
    sourceUrl = previewUrl("sources", source);
    resultUrl = previewUrl("outputs", output);
    viewportHint.textContent = "窗口预览 · 方向键切换，空格勾选";
    originalSource.disabled = client.busy || !source;
    originalResult.disabled = client.busy || !output;
    noResults.hidden = Boolean(output) || !source;
    noResults.textContent = client.viewState === "loading" ? "正在读取本组…" :
      client.resultView === "new" ? "本组暂无新增待看。" :
      client.resultView === "selected" ? "本组暂无可用的已勾选结果。" : "本组暂无可用结果。";
    resultViewBar.hidden = !source;
    for (const [view, control] of Object.entries(resultViews)) {
      const active = view === client.resultView;
      control.classList.toggle("active", active);
      control.setAttribute("aria-pressed", String(active));
      control.disabled = client.busy || active || (view === "new" && !client.newCount);
    }
    setPreview(sourceImg, sourceError, sourceUrl, source?.original_name || "原图");
    setPreview(resultImg, resultError, resultUrl, output ? outputLabel(output) : "生成结果", output?.id);
    const pending = Boolean(output && selection?.isPending(output.id));
    selectButton.disabled = !output || pending || client.busy || Boolean(client.conflict)
      || client.canRetryDecision || source?.review?.deferred || output.health !== "VERIFIED";
    selectButton.textContent = pending ? "保存中…" : output?.selected ? "取消入选（Space）" : "入选（Space）";
    selectButton.classList.toggle("selected", Boolean(output?.selected));
    const signature = [output?.id, output?.selected, output?.is_new, pending, group?.review?.reason].join("|");
    if (stageSignature !== signature) {
      stageSignature = signature;
      resultMeta.replaceChildren();
      if (output) resultMeta.append(h("div", { class: "gm-compare-info" },
        h("span", { class: "gm-mono" }, outputLabel(output)),
        output.is_new ? badge("新增", "warn") : null,
        badge(output.selected ? "已勾选" : "未勾选", output.selected ? "ok" : "muted"),
        pending ? badge("保存中", "warn") : null,
      ));
      if (group?.review?.reason) resultMeta.append(h("p", { class: "gm-help" }, `跳过原因 · ${group.review.reason}`));
    }
    renderMode();
    schedulePreviews();
  }

  function renderPager() {
    const pager = client.pager;
    if (!pager) {
      pageLabel.textContent = "—";
      firstBtn.disabled = true;
      prevBtn.disabled = true;
      nextBtn.disabled = true;
      retryBtn.hidden = true;
      pageLoading.hidden = true;
      return;
    }
    const total = pager.total;
    pageLabel.textContent = `第 ${pager.currentIndex + 1} 页 · 本页 ${count(pager.items.length)} 张`
      + `${total === null ? "" : ` · 合计 ${count(total)} 张`} · 缓存 ${count(pager.cachedPages)} 页`;
    firstBtn.disabled = !pager.hasPrev || pager.loading || client.busy;
    prevBtn.disabled = !pager.hasPrev || pager.loading || client.busy;
    nextBtn.disabled = !pager.hasNext || pager.loading || client.busy;
    retryBtn.hidden = !pager.error;
    pageLoading.hidden = !pager.loading;
  }

  function releaseThumbs() {
    for (const ref of thumbRefs) {
      try { thumbnailLoader.release(ref.img); } catch { /* ignore */ }
    }
    thumbRefs = [];
    clear(thumbsGrid);
  }

  function renderThumbs() {
    const pager = client.pager;
    const items = pager?.items || [];
    const pageSignature = `${pager?.currentIndex}|${items.map((item) => item.id).join(",")}`;
    thumbsLabel.textContent = `当前页 ${count(items.length)} 张 · 缩略图切换预览，星标勾选候选`;
    if (pageSignature === lastThumbSignature && thumbsGrid.childElementCount === items.length) {
      thumbRefs.forEach((ref, index) => updateThumb(ref, items[index]));
      return;
    }
    lastThumbSignature = pageSignature;
    releaseThumbs();
    for (const item of items) {
      const card = h("div", { class: "gm-thumb-card", dataset: { outputId: item.id } });
      const openButton = h("button", {
        class: "gm-thumb-open", type: "button",
        onclick: () => client.selectOutput(item.id),
      });
      const img = thumbnailLoader.create(
        ctx.api.imageUrl(item.thumbnail_url || `/outputs/${item.id}/thumbnail`),
        outputLabel(item),
        "gm-thumb",
      );
      openButton.appendChild(img);
      openButton.setAttribute("aria-label", `预览 ${outputLabel(item)}`);
      const mono = h("span", { class: "gm-mono" }, `D${item.draw_no}/O${item.out_no}`);
      const state = h("span", { class: "gm-thumb-state" });
      const star = h("button", {
        class: "gm-star", type: "button",
        onclick: (event) => { event.stopPropagation(); client.toggleOutput(item.id); },
      });
      const health = h("span", { class: "gm-badge bad gm-thumb-health", hidden: item.health === "VERIFIED" });
      if (item.health !== "VERIFIED") health.textContent = item.health;
      card.append(openButton, h("div", { class: "gm-thumb-foot" }, mono, state, star), health);
      const ref = { card, img, star, state, health };
      updateThumb(ref, item);
      thumbsGrid.appendChild(card);
      thumbRefs.push(ref);
    }
  }

  function updateThumb(ref, item) {
    const pending = Boolean(selection?.isPending(item.id));
    const current = item.id === client.currentOutputId;
    const disabled = pending || item.health !== "VERIFIED" || client.busy
      || Boolean(client.source?.review?.deferred || client.conflict || client.canRetryDecision);
    const signature = [current, item.selected, pending, item.is_new, item.health, disabled].join("|");
    if (signature === ref.signature) return;
    ref.signature = signature;
    ref.card.classList.toggle("current", current);
    ref.card.classList.toggle("selected", Boolean(item.selected));
    ref.card.classList.toggle("pending", pending);
    ref.card.classList.toggle("unhealthy", item.health !== "VERIFIED");
    ref.star.textContent = item.selected ? "★" : "☆";
    ref.star.classList.toggle("on", Boolean(item.selected));
    ref.star.disabled = disabled;
    ref.star.setAttribute("aria-label", item.selected ? "取消勾选" : "勾选");
    ref.health.hidden = item.health === "VERIFIED";
    ref.health.textContent = ref.health.hidden ? "" : item.health;
    ref.state.textContent = pending ? "保存中…" : item.is_new ? "新增" : "";
  }

  function renderFooter() {
    const selected = client.selectedCount;
    const pending = client.pendingSelectionCount || client._groupRefreshPending;
    const deferred = Boolean(client.source?.review?.deferred);
    const review = client.source?.review;
    backBtn.disabled = !client.canBack;
    backBtn.title = client.session?.history?.length ? "返回本轮上一组查看或修改" : "还没有可返回的上一组";
    skipBtn.disabled = !client.canSkip;
    retainBtn.disabled = !client.canRetain;
    skipBtn.hidden = deferred || !client.group?.available;
    retainBtn.hidden = skipBtn.hidden;
    skipBtn.textContent = pending ? "保存中…" : "跳过并下一张";
    retainBtn.textContent = client.save.decision === "saving"
      ? "正在确认…"
      : pending
        ? "保存中…"
        : `保留并下一张（勾选 ${selected}）`;
    skipBtn.title = "暂时跳过本组，保留候选勾选以便以后继续";
    retainBtn.title = selected > 0
      ? "确认本组全部已保存的入选结果，然后进入下一张原图"
      : "请先入选至少一张结果";
    keepBtn.hidden = !client.newCount || deferred;
    keepBtn.disabled = !client.canAcknowledge;
    keepBtn.textContent = review?.decision === "SELECTED" ? "维持原选择并继续"
      : review?.decision === "SKIPPED" ? "新增已看，继续搁置" : "新增已看并继续";
    nextGroupBtn.hidden = !deferred && Boolean(client.group?.available);
    nextGroupBtn.disabled = !client.canDecide;
    more.hidden = !client.source;
    deferBtn.hidden = deferred;
    restoreBtn.hidden = !deferred;
    deferBtn.disabled = restoreBtn.disabled = !client.canDecide;
    skipReason.hidden = skipWithReason.hidden = skipBtn.hidden;
    skipWithReason.disabled = !client.canSkip;
    appendBtn.hidden = !onAppend;
    appendBtn.disabled = client.busy || client.canRetryDecision;
    retryDecisionBtn.hidden = !client.canRetryDecision;
    reloadBtn.hidden = !client.conflict;
    retryPositionBtn.hidden = client.save.position !== "failed" || Boolean(client.conflict);
    retryNextBtn.hidden = true;
    footerLeft.hidden = false;
    footerRight.hidden = false;
  }

  function renderLoadFailure() {
    clear(failureHost);
    failureHost.append(
      h("div", { class: "gm-notice warn" },
        h("strong", null, "筛选进度读取失败"),
        h("p", null, "服务器断点没有被删除；恢复网络或修复错误后可重试。"),
        errorBox(client.error || { code: "REVIEW_SESSION", message: "无法读取筛选会话。" }),
        h("div", { class: "gm-inline-actions" },
          button("重试读取", () => client.reload(), { kind: "primary" }),
          button("退出筛选", () => dialog.close("exit"), { kind: "muted" }),
        ),
      ),
    );
  }

  function renderErrors() {
    clear(errorArea);
    if (client.viewState === "error" && client.source) {
      errorArea.append(h("div", { class: "gm-inline-error", role: "alert" },
        h("p", null, `本组读取失败：${client.error?.message || client.error || "请重试"}`),
        h("div", { class: "gm-inline-actions" },
          button("重试读取", () => client.reload(), { kind: "muted" }),
          button("读取最新进度", () => client.reload(), { kind: "muted" }),
        ),
      ));
      return;
    }
    if (client.save.decision === "blocked" && client.error) {
      errorArea.append(h("div", { class: "gm-inline-error", role: "alert" }, client.error.message || String(client.error)));
    } else if (client.save.decision === "failed" && client.error && !client.conflict) {
      errorArea.append(errorBox(client.error));
    }
    if (client.conflict) {
      errorArea.append(h("div", { class: "gm-notice warn" },
        h("strong", null, "筛选进度已在其他页面变化"),
        h("p", null, "本页不会自动重发旧决定；请读取最新进度后重新确认。"),
        h("div", { class: "gm-inline-actions" },
          button("读取最新进度", () => client.reload(), { kind: "primary" }),
        ),
      ));
    }
  }

  function renderNextFailure() {
    clear(failureHost);
    failureHost.append(
      h("div", { class: "gm-notice warn" },
        h("strong", null, "本组已保存，下一组加载失败"),
        h("p", null, `上一组的确认与继续边界已提交；重试只会重新加载下一组，不会重复确认，也不会再次改选。`),
        h("p", { class: "gm-help" }, client.error?.message || String(client.error || "")),
        h("div", { class: "gm-inline-actions" },
          button("重试加载下一组", () => client.retryNext(), { kind: "primary" }),
          button("读取最新进度", () => client.reload(), { kind: "muted" }),
          button("退出筛选", () => dialog.close("exit"), { kind: "muted" }),
        ),
      ),
    );
    dialog.footer.hidden = false;
    footerLeft.hidden = false;
    footerRight.hidden = false;
    backBtn.disabled = true;
    skipBtn.disabled = true;
    retainBtn.disabled = true;
    reloadBtn.hidden = true;
    retryPositionBtn.hidden = true;
    retryNextBtn.hidden = false;
  }

  function renderCompletion() {
    const summary = client.summary || {};
    const round = client.session?.round || {};
    const signature = [round.selected, round.skipped, round.other, summary.pending_sources, summary.skipped_groups,
      summary.new_groups, summary.selected_groups, summary.no_result_sources, client.scope, Boolean(client.conflict), client.busy].join("|");
    if (signature === completionSignature) return;
    completionSignature = signature;
    completionHost.replaceChildren(
      h("div", { class: "gm-review-complete" },
        h("h3", null, "本轮筛选完成"),
        h("p", null, `本轮保留 ${count(round.selected)} 次 · 跳过 ${count(round.skipped)} 次 · 其他处理 ${count(round.other)} 次`),
        h("p", { class: "gm-help" }, `仍未选定 ${count(summary.pending_sources)} 组 · 暂无可用结果 ${count(summary.no_result_sources)} 组`),
        client.conflict ? errorBox(client.error) : null,
        h("div", { class: "gm-inline-actions" },
          button("回看跳过", () => client.chooseScope("skipped"), {
            kind: "primary", disabled: !summary.skipped_groups || client.busy || Boolean(client.conflict),
          }),
          button("查看已选定", () => client.chooseScope("selected"), {
            kind: "muted", disabled: !summary.selected_groups || client.busy || Boolean(client.conflict),
          }),
          button("查看新增", () => client.chooseScope("new"), {
            kind: "muted", disabled: !summary.new_groups || client.busy || Boolean(client.conflict),
          }),
          button("重新查看本范围", () => client.requeue(), { kind: "muted", disabled: client.busy || Boolean(client.conflict) }),
          client.conflict ? button("读取最新进度", () => client.reload(), { kind: "warn" }) : null,
          button("返回任务详情", () => dialog.close("done"), { kind: "muted" }),
          button("进入导出", () => { dialog.close("export"); onExport?.(); }, { kind: "muted" }),
        ),
      ),
    );
  }

  // -------------------------------------------------------------- mode
  function setMode(nextMode) {
    if (nextMode === mode) return;
    releasePreviews();
    mode = nextMode;
    sideButton.classList.toggle("active", mode === "side");
    sliderButton.classList.toggle("active", mode === "slider");
    sideButton.setAttribute("aria-pressed", mode === "side" ? "true" : "false");
    sliderButton.setAttribute("aria-pressed", mode === "slider" ? "true" : "false");
    render();
  }

  function renderMode() {
    sideGrid.hidden = mode !== "side";
    sliderHost.hidden = mode !== "slider";
    sliderNotice.hidden = true;
    if (mode !== "slider") {
      compare?.destroy();
      compare = null;
      return;
    }
    const output = client.currentOutput;
    if (!output || !sourceUrl) {
      compare?.destroy();
      compare = null;
      return;
    }
    if (!compare) {
      compare = createImageCompare({
        sourceUrl,
        resultUrl,
        onUnavailable: (reason, detail) => {
          if (reason === "mismatch") {
            clear(sliderNotice);
            sliderNotice.hidden = false;
            sliderNotice.append(
              h("p", null, "图片比例不同，滑动对比已禁用；两张图保持完整比例。"),
              button("返回并排对照", () => setMode("side"), { kind: "primary" }),
            );
          } else if (reason === "error") {
            clear(sliderNotice);
            sliderNotice.hidden = false;
            sliderNotice.append(
              h("p", null, `图片加载失败（${detail?.side === "source" ? "原图" : "生成结果"}）。`),
              h("div", { class: "gm-inline-actions" },
                button("重试加载", () => compare?.retry(), { kind: "muted" }),
                button("返回并排对照", () => setMode("side"), { kind: "muted" }),
              ),
            );
          }
        },
      });
      sliderHost.appendChild(compare.element);
    } else {
      compare.update({ sourceUrl, resultUrl });
    }
  }

  // ------------------------------------------------------------ keyboard
  function onKey(event) {
    if (closed || event.defaultPrevented || !isTopModal(dialog.dialog)) return;
    if (event.key === "Escape") return;
    const target = event.target;
    const element = target instanceof Element ? target : document.activeElement;
    if (element?.closest?.("input, select, textarea, [contenteditable='true'], [role='slider'], [role='textbox']")) return;
    const onButton = element?.closest?.("button, a, [role='button'], [role='link']");
    const isSpace = event.key === " " || event.code === "Space";
    if (isSpace && onButton) return;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      event.stopPropagation();
      client.moveResult(-1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      client.moveResult(1);
    } else if (isSpace) {
      event.preventDefault();
      event.stopPropagation();
      toggleCurrent();
    }
  }
  document.addEventListener("keydown", onKey, true);
  unsubscribers.push(() => document.removeEventListener("keydown", onKey, true));

  // ComfyUI's global queue/cancel shortcuts must not fire while the workspace
  // owns the keyboard.  Escape stays with the modal close lifecycle.
  const swallow = (event) => {
    if (event.key !== "Escape") event.stopPropagation();
  };
  dialog.dialog.addEventListener("keydown", swallow);
  dialog.dialog.addEventListener("keyup", swallow);
  unsubscribers.push(() => {
    dialog.dialog.removeEventListener("keydown", swallow);
    dialog.dialog.removeEventListener("keyup", swallow);
  });

  // ------------------------------------------------------------- cleanup
  function cleanup() {
    if (closed) return;
    closed = true;
    clearTimeout(prefetchTimer);
    detailDialog?.close("parent");
    for (const unsubscribe of unsubscribers.splice(0)) {
      try { unsubscribe(); } catch { /* ignore cleanup errors */ }
    }
    compare?.destroy();
    compare = null;
    releaseThumbs();
    releasePreviews();
    sourceImg.removeAttribute("src");
    resultImg.removeAttribute("src");
    client.close().finally(() => onClose?.());
  }

  render();
  client.open({ startSourceId, startOutputId, scope });
  return {
    close: () => dialog.close("program"),
    getClient: () => client,
    element: dialog.root,
  };
}
