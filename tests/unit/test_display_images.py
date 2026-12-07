"""Image admission, sharing, and independent cache lifecycle regressions."""
import asyncio
import io
import threading
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from PIL import Image

from comfyui_gacha_master.backend.display_images import CURRENT, PREFETCH, THUMBNAIL, DisplayImages, ImageAsset
from comfyui_gacha_master.backend.errors import GachaError


class DisplayImagesTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.scratch = TemporaryDirectory(prefix="gacha-display-")
        self.addCleanup(self.scratch.cleanup)
        self.root = Path(self.scratch.name)
        self.images = self.make_loader()
        self.addCleanup(self.images.close)

    def make_loader(self):
        return DisplayImages(root=self.root / "thumbnails", disk_reserve=lambda: 0, io=asyncio.to_thread)

    def interest(self, serial, *, slot="result", priority=CURRENT):
        request = SimpleNamespace(headers={
            "X-Gacha-Image-View": "test", "X-Gacha-Image-Slot": slot,
            "X-Gacha-Image-Sequence": str(serial),
        }, transport=None)
        return self.images.interest(request, priority)

    async def test_thumbnail_and_preview_share_decode_and_survive_restart(self):
        from comfyui_gacha_master.backend.images import load_display_pixels

        original = self.root / "result.png"
        with Image.new("RGB", (1600, 900), "seagreen") as image:
            image.save(original)
        asset = ImageAsset.from_file(str(original), "original", 100_000_000)
        with patch("comfyui_gacha_master.backend.display_images.load_display_pixels", wraps=load_display_pixels) as decode:
            thumbnail, preview = await asyncio.gather(
                self.images.get(asset, 320, self.interest(1, slot="thumb", priority=THUMBNAIL)),
                self.images.get(asset, 960, self.interest(1)),
            )
            self.assertEqual(decode.call_count, 1)
        self.assertEqual(Image.open(io.BytesIO(thumbnail)).size, (320, 180))
        self.assertEqual(Image.open(io.BytesIO(preview)).size, (960, 540))
        await asyncio.gather(*self.images.disk_writes)
        reader = self.make_loader()
        self.addCleanup(reader.close)
        with patch.object(reader, "_render", side_effect=AssertionError("expected disk hit")):
            self.assertEqual(await reader.get(asset, 960, self.interest(2)), preview)

        with Image.new("RGB", (1600, 900), "navy") as changed:
            changed.save(original)
        revised = ImageAsset.from_file(str(original), "original", 100_000_000)
        self.assertNotEqual(revised.identity, asset.identity)
        actual = await reader.get(revised, 960, self.interest(3))
        self.assertNotEqual(actual, preview)

    async def test_replaced_interest_leaves_room_for_latest(self):
        ran = []
        started = threading.Event()
        release = threading.Event()

        def render(work, edge, base_edge):
            ran.append(work.asset.identity)
            if work.asset.identity == "blocked":
                started.set()
                release.wait(3)
            return b"test variant"

        def asset(identity):
            return ImageAsset("unused", identity, (), 100_000_000)

        with patch.object(self.images, "_render", side_effect=render):
            blocked = asyncio.create_task(self.images.get(asset("blocked"), 960,
                self.interest(0, slot="prefetch", priority=PREFETCH)))
            try:
                self.assertTrue(await asyncio.to_thread(started.wait, 1))
                old = self.interest(1)
                for sequence in range(2, 24):
                    self.interest(sequence)
                with self.assertRaises(GachaError):
                    await self.images.get(asset("stale"), 960, old)
                result = await asyncio.wait_for(
                    self.images.get(asset("latest"), 960, self.interest(24)), timeout=1,
                )
                self.assertEqual(result, b"test variant")
                self.assertEqual(ran, ["blocked", "latest"])
            finally:
                release.set()
                await blocked

    async def test_clear_during_render_prevents_old_generation_from_refilling(self):
        original = self.root / "result.png"
        with Image.new("RGB", (900, 600), "blue") as image:
            image.save(original)
        asset = ImageAsset.from_file(str(original), "original", 100_000_000)
        started = threading.Event()
        release = threading.Event()
        real_render = self.images._render

        def delay(*args):
            started.set()
            release.wait(3)
            return real_render(*args)

        with patch.object(self.images, "_render", side_effect=delay):
            pending = asyncio.create_task(self.images.get(asset, 640, self.interest(1)))
            try:
                self.assertTrue(await asyncio.to_thread(started.wait, 1))
                self.images.invalidate()
            finally:
                release.set()
                await pending
        self.assertFalse(self.images.encoded)
        self.assertFalse(self.images.disk_writes)
