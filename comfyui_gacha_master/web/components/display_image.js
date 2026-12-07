import { button, h, modal } from "../dom.js";

const PREVIEW_CACHE_ITEMS = 32;
const PREVIEW_CACHE_BYTES = 8 * 1024 * 1024;

export function windowPreview(api, owner, item, mode) {
  if (!item) return "";
  const width = Math.min(1320, window.innerWidth || 1024);
  const pane = mode === "slider" ? width : width > 760 ? width / 2 : width;
  const desired = Math.max(pane, Math.min(window.innerHeight * .6, 620)) * Math.min(2, window.devicePixelRatio || 1);
  const edge = desired <= 640 ? 640 : desired <= 960 ? 960 : 1280;
  return api.imageUrl("/" + owner + "/" + item.id + "/preview?edge=" + edge + "&v=" + (item.sha256 || "").slice(0, 16));
}

function abortError() {
  return new DOMException("Image request was replaced", "AbortError");
}

function pause(delay, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, delay);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

export class DisplayImageLoader {
  constructor() {
    this.view = globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2);
    this.sequence = 0;
    this.entries = new Map();
    this.warmed = new Map();
    this.cache = new Map();
    this.cacheBytes = 0;
  }

  async request(url, slot, signal, prefetch) {
    const headers = {
      "X-Gacha-Image-View": this.view,
      "X-Gacha-Image-Slot": slot,
      "X-Gacha-Image-Sequence": String(++this.sequence),
      "X-Gacha-Image-Priority": prefetch ? "prefetch" : "current",
    };
    const remembered = !prefetch ? this.cache.get(url) : null;
    if (remembered) headers["If-None-Match"] = remembered.tag;
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetch(url, {
        headers, signal, credentials: "same-origin", priority: prefetch ? "low" : "high",
        cache: headers["If-None-Match"] ? "no-store" : "default",
      });
      const cached = !prefetch ? this.cache.get(url) : null;
      if (response.status === 304) {
        if (cached && cached.tag === headers["If-None-Match"]) {
          this._touch(url, cached);
          return cached;
        }
        // A second active pane can evict the local object before 304 arrives.
        if (headers["If-None-Match"]) {
          delete headers["If-None-Match"];
          continue;
        }
      }
      if (response.ok) {
        const tag = response.headers.get("ETag");
        if (cached && tag && cached.tag === tag) {
          void response.body?.cancel().catch(() => {});
          this._touch(url, cached);
          return cached;
        }
        const blob = await response.blob();
        return { blob, tag };
      }
      if (!prefetch && attempt < 2 && (response.status === 503 || response.status === 429)) {
        await response.body?.cancel();
        await pause(80 * (attempt + 1), signal);
        continue;
      }
      await response.body?.cancel();
      throw new Error("图片读取失败（HTTP " + response.status + "）");
    }
  }

  show(img, url, slot, { retry = false } = {}) {
    const previous = this.entries.get(img);
    if (!retry && previous?.url === url) return previous.promise;
    this.release(img);
    if (!url) return Promise.resolve(false);
    img.dataset.previewUrl = url;
    const entry = { url, controller: new AbortController(), image: null };
    this.entries.set(img, entry);
    entry.promise = (async () => {
      const representation = await this.request(url, slot, entry.controller.signal, false);
      if (this.entries.get(img) !== entry) throw abortError();
      if (representation.objectUrl) {
        entry.image = representation;
      } else {
        const { blob, tag } = representation;
        entry.image = { objectUrl: URL.createObjectURL(blob), tag, size: blob.size };
        if (tag) this._remember(url, entry.image);
      }
      img.src = entry.image.objectUrl;
      img.hidden = false;
      try {
        await img.decode();
      } catch (error) {
        if (this.entries.get(img) === entry) img.hidden = true;
        throw error;
      }
      if (this.entries.get(img) !== entry) throw abortError();
      return true;
    })();
    return entry.promise;
  }

  release(img) {
    const entry = this.entries.get(img);
    if (entry) {
      this.entries.delete(img);
      entry.controller.abort();
      if (entry.image && this.cache.get(entry.url) !== entry.image) this._revoke(entry.image);
    }
    img.removeAttribute("src");
    delete img.dataset.previewUrl;
  }

  _touch(url, representation) {
    this.cache.delete(url);
    this.cache.set(url, representation);
  }

  _remember(url, representation) {
    if (representation.size > PREVIEW_CACHE_BYTES) return;
    const previous = this.cache.get(url);
    this._touch(url, representation);
    this.cacheBytes += representation.size - (previous?.size || 0);
    if (previous) this._revoke(previous);
    while (this.cache.size > PREVIEW_CACHE_ITEMS || this.cacheBytes > PREVIEW_CACHE_BYTES) {
      const [key, old] = this.cache.entries().next().value;
      this.cache.delete(key);
      this.cacheBytes -= old.size;
      this._revoke(old);
    }
  }

  _revoke(representation) {
    if (![...this.entries.values()].some((entry) => entry.image === representation)) {
      URL.revokeObjectURL(representation.objectUrl);
    }
  }

  prefetch(url) {
    if (!url || this.warmed.has(url)) return;
    this.cancelPrefetch();
    const controller = new AbortController();
    this.warmed.set(url, controller);
    this.request(url, "prefetch", controller.signal, true).catch(() => {
      if (this.warmed.get(url) === controller) this.warmed.delete(url);
    });
  }

  cancelPrefetch() {
    for (const controller of this.warmed.values()) controller.abort();
    this.warmed.clear();
  }

  destroy() {
    this.cancelPrefetch();
    for (const img of this.entries.keys()) this.release(img);
    for (const representation of this.cache.values()) this._revoke(representation);
    this.cache.clear();
    this.cacheBytes = 0;
  }
}

export function openOriginalImage(api, side, item, label, onClose) {
  const owner = side === "result" ? "outputs" : "sources";
  const img = h("img", { class: "gm-review-original", alt: label, draggable: false });
  const hint = h("p", { class: "gm-help", role: "status" }, "正在读取原尺寸…");
  let closed = false;
  const dialog = modal({ title: "原尺寸检查 · " + label, wide: true, onClose: () => {
    closed = true;
    img.removeAttribute("src");
    onClose?.();
  } });
  dialog.body.append(hint, h("div", {
    class: "gm-review-original-scroll", tabindex: "0", role: "region", "aria-label": "按原尺寸滚动查看图片",
  }, img));
  function load() {
    hint.textContent = "正在读取原尺寸…";
    img.src = api.imageUrl(item.image_url || "/" + owner + "/" + item.id + "/image");
    img.decode().then(() => {
      if (!closed) hint.textContent = "原尺寸 " + img.naturalWidth + " × " + img.naturalHeight + " · 滚动查看细节";
    }).catch(() => {
      if (!closed) hint.replaceChildren("原尺寸图片加载失败。", button("重试读取", load, { kind: "muted" }));
    });
  }
  dialog.footer.append(button("返回预览", () => dialog.close("back"), { kind: "primary" }));
  load();
  return dialog;
}
