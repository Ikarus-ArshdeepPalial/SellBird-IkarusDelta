"""Open tracking: off by default; on, each email carries the picture and
opens read back from the tracking server land on the sent email."""

import shutil
from pathlib import Path

import httpx
import pytest
import yaml

from sellbird import tracking
from sellbird.config import TrackingConfig
from sellbird.integrations.signature import needs_html, render_html
from tests.test_outbox_native import (  # noqa: F401  (fixture)
    Cfg, FakeProvider, make_sender, seed_campaign, seed_prospect, state,
)

SERVER = "https://t.example.com"


class PixelProvider(FakeProvider):
    async def send_email(self, to_email, subject, body, thread_ref="", in_reply_to="", pixel_url=""):
        result = await super().send_email(to_email, subject, body, thread_ref, in_reply_to)
        self.sent[-1]["pixel_url"] = pixel_url
        return result


def _with_tracking(sender, enabled=True, url=SERVER):
    sender.config.channels.email.tracking = TrackingConfig(enabled=enabled, url=url)


class Env:
    track_secret = "s3cret"


def test_the_picture_makes_the_email_html_and_sits_at_the_end():
    assert not needs_html("Hi there", None)
    assert needs_html("Hi there", None, pixel=f"{SERVER}/p/abc.gif")
    out = render_html("Hi there", None, pixel=f"{SERVER}/p/abc.gif")
    assert f'<img src="{SERVER}/p/abc.gif" width="1" height="1"' in out


def test_off_by_default():
    assert TrackingConfig().enabled is False
    assert not tracking.is_on(Cfg())


@pytest.mark.asyncio
async def test_off_sends_no_picture(state):
    pid = await seed_prospect(state)
    await seed_campaign(state, [pid])
    provider = PixelProvider()
    sender = make_sender(state, provider, require_approval=False)
    _with_tracking(sender, enabled=False)
    try:
        await sender._run_native()
    finally:
        del sender.config.channels.email.tracking
    assert provider.sent[0]["pixel_url"] == ""
    assert (await state.get_outbox(status="sent"))[0]["track_id"] == ""


@pytest.mark.asyncio
async def test_on_each_email_gets_its_own_picture_and_opens_come_back(state):
    pid = await seed_prospect(state)
    await seed_campaign(state, [pid])
    provider = PixelProvider()
    sender = make_sender(state, provider, require_approval=False)
    _with_tracking(sender)
    try:
        await sender._run_native()
    finally:
        del sender.config.channels.email.tracking
    sent = (await state.get_outbox(status="sent"))[0]
    assert sent["track_id"] and provider.sent[0]["pixel_url"] == f"{SERVER}/p/{sent['track_id']}.gif"

    seen = []

    def handler(request: httpx.Request):
        seen.append(request)
        if request.headers.get("Authorization") != "Bearer s3cret":
            return httpx.Response(401)
        if int(request.url.params["after"]) >= 3:
            return httpx.Response(200, json={"opens": []})
        return httpx.Response(200, json={"opens": [
            {"n": 1, "id": sent["track_id"], "at": "2026-12-17T10:00:00Z"},
            {"n": 2, "id": sent["track_id"], "at": "2026-12-17T12:00:00Z"},
            {"n": 3, "id": "unknownunknownunknown", "at": "2026-12-17T12:00:00Z"},
        ]})

    class C:
        class channels:
            class email:
                tracking = TrackingConfig(enabled=True, url=SERVER)

    matched = await tracking.pull_opens(state, C(), Env(), transport=httpx.MockTransport(handler))
    assert matched == 2
    row = await state.get_outbox_item(sent["id"])
    assert row["open_count"] == 2
    assert row["first_opened_at"].startswith("2026-12-17T10")
    assert row["last_opened_at"].startswith("2026-12-17T12")
    assert await state.get_setting(tracking.CURSOR_KEY) == "3"

    # Read again: the cursor means nothing is counted twice.
    assert await tracking.pull_opens(state, C(), Env(), transport=httpx.MockTransport(handler)) == 0
    assert (await state.get_outbox_item(sent["id"]))["open_count"] == 2


@pytest.mark.asyncio
async def test_a_wrong_secret_is_noted_not_raised(state):
    class C:
        class channels:
            class email:
                tracking = TrackingConfig(enabled=True, url=SERVER)

    class Wrong:
        track_secret = "nope"

    transport = httpx.MockTransport(lambda r: httpx.Response(401))
    assert await tracking.pull_opens(state, C(), Wrong(), transport=transport) == 0
    assert "refused" in await state.get_setting(tracking.PROBLEM_KEY)


def test_the_switch_saves_and_checks(tmp_path):
    from sellbird.limits import LimitError, save_limit
    repo = Path(__file__).resolve().parents[1]
    cfg = tmp_path / "sellbird.local.yaml"
    shutil.copy(repo / "sellbird.yaml", cfg)
    with pytest.raises(LimitError):
        save_limit(cfg, "track_opens", {"on": True, "url": ""})
    with pytest.raises(LimitError):
        save_limit(cfg, "track_opens", {"on": True, "url": "http://t.example.com"})
    save_limit(cfg, "track_opens", {"on": True, "url": SERVER + "/"})
    data = yaml.safe_load(cfg.read_text(encoding="utf-8"))
    assert data["channels"]["email"]["tracking"] == {"enabled": True, "url": SERVER}
    save_limit(cfg, "track_opens", {"on": False, "url": SERVER})
    data = yaml.safe_load(cfg.read_text(encoding="utf-8"))
    assert data["channels"]["email"]["tracking"]["enabled"] is False
