"""Prioritized rendering and bounded caches for disposable image variants."""

from __future__ import annotations

import asyncio
import os
import threading
import time
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from shutil import disk_usage
from stat import S_ISREG
from tempfile import NamedTemporaryFile
from typing import Any

from .errors import GachaError
from .images import encode_display_jpeg, load_display_pixels
from .util import is_link_like, sha256_text

DISPLAY_CACHE_DIR = "display-v1"
ENCODED_BYTES = 32 * 1024 * 1024
ENCODED_ITEMS = 96
PIXEL_BYTES = 32 * 1024 * 1024
PIXEL_ITEMS = 8
PREVIEW_READ_BUFFER = 1024 * 1024
DISK_BYTES = 512 * 1024 * 1024
DISK_ITEMS = 5000
PREFETCH, THUMBNAIL, CURRENT = range(3)


def _busy():
    return GachaError("SERVICE_NOT_READY", "图片预览繁忙，请稍后重试。", retryable=True,
                      details={"retry_after_ms": 80})


@dataclass(frozen=True)
class ImageAsset:
    path: str
    identity: str
    signature: tuple[int, ...]
    max_pixels: int

    @staticmethod
    def fingerprint(stat):
        identity = (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns)
        return identity if os.name == "nt" else (*identity, stat.st_ctime_ns)

    @classmethod
    def from_file(cls, path, digest, max_pixels):
        try:
            metadata = os.stat(path)
        except OSError as exc:
            raise FileNotFoundError(path) from exc
        if not S_ISREG(metadata.st_mode):
            raise FileNotFoundError(path)
        signature = cls.fingerprint(metadata)
        fallback = "" if signature[1] else os.path.normcase(path)
        return cls(path, sha256_text(repr((digest, signature, fallback))), signature, max_pixels)


@dataclass(frozen=True)
class Interest:
    slot: tuple[str, str] | None
    sequence: int
    priority: int
    transport: Any


@dataclass
class Demand:
    interest: Interest
    edge: int
    future: asyncio.Future


@dataclass
class Render:
    asset: ImageAsset
    epoch: int
    demands: list[Demand] = field(default_factory=list)
    task: asyncio.Task | None = None
    background: bool = False
    cancelled: threading.Event = field(default_factory=threading.Event)

    @property
    def priority(self):
        return max((demand.interest.priority for demand in self.demands), default=-1)


class DisplayImages:
    def __init__(self, *, root, disk_reserve, io, workers=2):
        self.root = Path(root) / DISPLAY_CACHE_DIR
        self.disk_reserve = disk_reserve
        self.io = io
        self.executor = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="gacha-preview")
        self.workers = workers
        self.disk_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="gacha-preview-cache")
        self.disk_writes = set()
        self.epoch = 0
        self.closed = False
        self.slots = OrderedDict()
        self.work = {}
        self.encoded = OrderedDict()
        self.encoded_bytes = 0
        self.pixels = OrderedDict()
        self.pixel_lock = threading.Lock()
        self.disk_lock = threading.Lock()
        self.disk_entries: OrderedDict[str, int] | None = None
        self.disk_bytes = 0

    def interest(self, request, priority):
        headers = request.headers
        if headers.get("X-Gacha-Image-Priority") == "prefetch":
            priority = PREFETCH
        view = headers.get("X-Gacha-Image-View", "")
        pane = headers.get("X-Gacha-Image-Slot", "")
        sequence = headers.get("X-Gacha-Image-Sequence", "")
        slot = None
        serial = 0
        if 0 < len(view) <= 64 and 0 < len(pane) <= 24 and sequence.isascii() and sequence.isdecimal() and len(sequence) <= 12:
            serial = int(sequence)
            slot = (view, pane)
            if serial >= self.slots.get(slot, -1):
                self.slots[slot] = serial
                self.slots.move_to_end(slot)
                while len(self.slots) > 256:
                    self.slots.popitem(last=False)
                self._pump()
        return Interest(slot, serial, priority, request.transport)

    def _current(self, interest):
        transport = interest.transport
        return ((transport is None or not transport.is_closing())
                and (interest.slot is None or self.slots.get(interest.slot, interest.sequence) == interest.sequence))

    def _prune(self):
        for key, render in list(self.work.items()):
            for demand in render.demands[:]:
                if demand.future.done() or not self._current(demand.interest):
                    if not demand.future.done():
                        demand.future.set_exception(_busy())
                    render.demands.remove(demand)
            if render.demands:
                continue
            if render.task is None:
                self.work.pop(key, None)
            else:
                render.cancelled.set()

    async def get(self, asset, edge, interest):
        if self.closed or not self._current(interest):
            raise _busy()
        epoch = self.epoch
        key = (asset.identity, edge)
        if key in self.encoded:
            self.encoded.move_to_end(key)
            return self.encoded[key]
        data = None
        index = self.disk_entries
        if index is None or self._path(asset.identity, edge).name in index:
            data = await self.io(self._read_disk, asset.identity, edge)
        if self.closed or not self._current(interest):
            raise _busy()
        if data is not None and epoch == self.epoch:
            self._remember(key, data)
            return data

        self._prune()
        work_key = (self.epoch, asset.identity)
        render = self.work.get(work_key)
        if render is None:
            if interest.priority == PREFETCH and sum(r.priority == PREFETCH for r in self.work.values()) >= 2:
                raise _busy()
            if len(self.work) >= self.workers + 6:
                waiting = [(entry.priority, key) for key, entry in self.work.items()
                           if entry.task is None and entry.priority < interest.priority]
                if not waiting:
                    raise _busy()
                _, evicted = min(waiting, key=lambda entry: entry[0])
                for abandoned in self.work.pop(evicted).demands:
                    abandoned.future.set_exception(_busy())
            render = self.work[work_key] = Render(asset, self.epoch)
        render.cancelled.clear()
        future = asyncio.get_running_loop().create_future()
        demand = Demand(interest, edge, future)
        render.demands.append(demand)
        self._pump()
        try:
            return await future
        finally:
            if demand in render.demands:
                render.demands.remove(demand)
            self._pump()

    def _pump(self):
        self._prune()
        if self.closed:
            return
        running = [render for render in self.work.values() if render.task is not None]
        available = self.workers - len(running)
        background = any(render.background for render in running)
        waiting = sorted(self.work.items(), key=lambda entry: entry[1].priority, reverse=True)
        for key, render in waiting:
            if available <= 0:
                break
            if render.task is not None or not render.demands:
                continue
            demand = max(render.demands, key=lambda item: item.interest.priority)
            render.background = demand.interest.priority < CURRENT
            if render.background and background:
                continue
            background = background or render.background
            largest = max(item.edge for item in render.demands)
            # A strip thumbnail often arrives just before its window preview.
            base_edge = max(1280, largest) if demand.interest.priority == THUMBNAIL else largest
            render.task = asyncio.create_task(self._run(render, demand.edge, base_edge))
            available -= 1

    async def _run(self, render, edge, base_edge):
        data = failure = None
        cache_key = (render.asset.identity, edge)
        try:
            data = self.encoded.get(cache_key)
            if data is None:
                data = await asyncio.get_running_loop().run_in_executor(
                    self.executor, self._render, render, edge, base_edge,
                )
                if data is not None and render.epoch == self.epoch:
                    self._remember(cache_key, data)
                    if not self.closed and not render.cancelled.is_set() and len(self.disk_writes) < 8:
                        write = asyncio.get_running_loop().run_in_executor(
                            self.disk_executor, self._write_disk, render.asset.identity, edge, data, render.epoch,
                        )
                        self.disk_writes.add(write)
                        write.add_done_callback(self._disk_write_finished)
        except Exception as exc:
            failure = exc
        finally:
            for demand in render.demands[:]:
                if demand.edge != edge or (data is None and failure is None):
                    continue
                render.demands.remove(demand)
                if demand.future.done():
                    continue
                if not self._current(demand.interest):
                    demand.future.set_exception(_busy())
                elif failure is not None:
                    demand.future.set_exception(failure)
                else:
                    demand.future.set_result(data)
            render.task = None
            self._pump()

    def _disk_write_finished(self, write):
        self.disk_writes.discard(write)
        if not write.cancelled():
            write.exception()

    def _remember(self, key, data):
        if len(data) > ENCODED_BYTES:
            return
        previous = self.encoded.pop(key, b"")
        self.encoded[key] = data
        self.encoded_bytes += len(data) - len(previous)
        while len(self.encoded) > ENCODED_ITEMS or self.encoded_bytes > ENCODED_BYTES:
            _, old = self.encoded.popitem(last=False)
            self.encoded_bytes -= len(old)

    def _render(self, render, edge, base_edge):
        asset = render.asset
        if render.cancelled.is_set():
            return None
        pixel_key = (render.epoch, asset.identity)
        with self.pixel_lock:
            now = time.monotonic()
            for key, (expires, _, _, _) in list(self.pixels.items()):
                if expires <= now:
                    self.pixels.pop(key)
            cached = self.pixels.get(pixel_key)
            if cached and cached[3] >= edge:
                self.pixels.move_to_end(pixel_key)
            else:
                cached = None
        if cached:
            image = cached[1]
        else:
            # Each preview worker reads sequentially, often across many PNG chunks.
            with open(asset.path, "rb", buffering=PREVIEW_READ_BUFFER) as handle:
                if asset.fingerprint(os.fstat(handle.fileno())) != asset.signature:
                    raise GachaError("OUTPUT_CONFLICT", "图片文件已变化，请重新读取。", retryable=True)
                image = load_display_pixels(handle, edge=base_edge, max_pixels=asset.max_pixels)
                if asset.fingerprint(os.fstat(handle.fileno())) != asset.signature:
                    raise GachaError("OUTPUT_CONFLICT", "图片文件已变化，请重新读取。", retryable=True)
            with self.pixel_lock:
                if render.epoch == self.epoch:
                    size = image.width * image.height * 4
                    self.pixels[pixel_key] = (time.monotonic() + 10, image, size, base_edge)
                    while len(self.pixels) > PIXEL_ITEMS or sum(item[2] for item in self.pixels.values()) > PIXEL_BYTES:
                        self.pixels.popitem(last=False)
        if render.cancelled.is_set():
            return None
        return encode_display_jpeg(image, edge=edge)

    def _path(self, identity, edge):
        return self.root / f"{identity}-{edge}.jpg"

    def _read_disk(self, identity, edge):
        path = self._path(identity, edge)
        try:
            if is_link_like(self.root.parent) or is_link_like(self.root) or is_link_like(path):
                return None
            with path.open("rb") as handle:
                data = handle.read(ENCODED_BYTES + 1)
            if len(data) > ENCODED_BYTES or not data.startswith(b"\xff\xd8") or not data.endswith(b"\xff\xd9"):
                return None
            if time.time() - path.stat().st_mtime > 60:
                os.utime(path, None)
            with self.disk_lock:
                if self.disk_entries is not None and path.name in self.disk_entries:
                    self.disk_entries.move_to_end(path.name)
            return data
        except OSError:
            return None

    def _scan_disk(self):
        entries = []
        for entry in self.root.iterdir():
            if entry.name.startswith(".gacha-display-") and entry.suffix == ".pending" and not is_link_like(entry):
                try:
                    if time.time() - entry.stat().st_mtime > 3600:
                        entry.unlink()
                except OSError:
                    pass
                continue
            if not is_link_like(entry) and entry.suffix == ".jpg":
                try:
                    stat = entry.stat()
                    if entry.is_file():
                        entries.append((stat.st_mtime, entry.name, stat.st_size))
                except OSError:
                    continue
        self.disk_entries = OrderedDict((name, size) for _, name, size in sorted(entries))
        self.disk_bytes = sum(self.disk_entries.values())

    def _write_disk(self, identity, edge, data, epoch):
        if len(data) > DISK_BYTES or epoch != self.epoch:
            return
        target = self._path(identity, edge)
        temporary = None
        try:
            if is_link_like(self.root.parent) or is_link_like(self.root):
                return
            self.root.mkdir(parents=True, exist_ok=True)
            if disk_usage(self.root).free < self.disk_reserve() + len(data):
                return
            # The cache can be rebuilt. Atomic replacement protects in-flight
            # readers, while the result file itself has its own durable save.
            with NamedTemporaryFile(dir=self.root, prefix=".gacha-display-", suffix=".pending", delete=False) as handle:
                temporary = handle.name
                handle.write(data)
            with self.disk_lock:
                if epoch != self.epoch or is_link_like(target):
                    return
                if self.disk_entries is None:
                    self._scan_disk()
                old_size = self.disk_entries.pop(target.name, 0)
                self.disk_bytes -= old_size
                while self.disk_entries and (
                    len(self.disk_entries) >= DISK_ITEMS or self.disk_bytes + len(data) > DISK_BYTES
                ):
                    name, size = next(iter(self.disk_entries.items()))
                    path = self.root / name
                    if is_link_like(path):
                        raise OSError("cache entry became a link")
                    path.unlink(missing_ok=True)
                    del self.disk_entries[name]
                    self.disk_bytes -= size
                os.replace(temporary, target)
                self.disk_entries[target.name] = len(data)
                self.disk_bytes += len(data)
        except OSError:
            # Failing to populate a disposable cache must not fail the request.
            with self.disk_lock:
                self.disk_entries = None
        finally:
            if temporary:
                try:
                    os.unlink(temporary)
                except OSError:
                    pass

    def invalidate(self):
        self.epoch += 1
        self.encoded.clear()
        self.encoded_bytes = 0
        with self.pixel_lock:
            self.pixels.clear()

    def clear_disk(self, clear):
        with self.disk_lock:
            self.disk_entries = None
            self.disk_bytes = 0
            return clear()

    def close(self):
        self.closed = True
        self.invalidate()
        for render in self.work.values():
            render.cancelled.set()
        self.executor.shutdown(wait=True, cancel_futures=True)
        self.disk_executor.shutdown(wait=True, cancel_futures=True)
