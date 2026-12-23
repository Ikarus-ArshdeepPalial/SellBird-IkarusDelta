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


# ── Every open, clicks and bounces ──

class ClickCfg:
    class channels:
        class email:
            tracking = TrackingConfig(enabled=True, url=SERVER, clicks=True)


def _server(opens=(), clicks=(), clicks_status=200):
    def handler(request):
        kind = request.url.path.strip("/")
        if kind == "clicks" and clicks_status != 200:
            return httpx.Response(clicks_status)
        after = int(request.url.params["after"])
        rows = [r for r in (opens if kind == "opens" else clicks) if r["n"] > after]
        return httpx.Response(200, json={kind: rows})
    return httpx.MockTransport(handler)


async def _sent(state, body="Hi there", sent_at="2026-12-17T10:00:00", track_id="t" * 24):
    pid = await seed_prospect(state)
    await seed_campaign(state, [pid])
    sender = make_sender(state, PixelProvider(), require_approval=False)
    await sender._run_native()
    item = (await state.get_outbox(status="sent"))[0]
    await state.update_outbox_item(item["id"], track_id=track_id, sent_at=sent_at, body=body,
                                   track_links='["https://example.com/a", "https://example.com/b"]')
    return pid, item["id"]


@pytest.mark.asyncio
async def test_opens_counted_before_get_their_times_and_are_not_counted_twice(state):
    import sqlite3
    from contextlib import closing
    pid, oid = await _sent(state)
    with closing(sqlite3.connect(state.db_path)) as db:   # as an older Sellbird left it: a count, no times
        db.execute("UPDATE outbox SET open_count = 2, first_opened_at = '2026-12-17T11:00:00Z', "
                   "last_opened_at = '2026-12-17T12:00:00Z'")
        db.commit()
    await state.set_setting("tracking_cursor", "2")
    rows = [{"n": i + 1, "id": "t" * 24, "at": f"2026-12-17T1{i + 1}:00:00Z"} for i in range(3)]
    assert await tracking.pull_opens(state, ClickCfg(), Env(), transport=_server(opens=rows)) == 3
    email = (await state.person_record(pid))["emails"][0]
    assert email["open_count"] == 3 and email["last_opened_at"] == "2026-12-17T13:00:00Z"
    assert [e["at"][11:13] for e in email["events"]] == ["13", "12", "11"]


@pytest.mark.asyncio
async def test_clicks_land_on_their_link_and_a_scanner_is_not_counted(state):
    pid, oid = await _sent(state)
    clicks = [{"n": 1, "id": "t" * 24, "link": 0, "at": "2026-12-17T10:00:05Z"},
              {"n": 2, "id": "t" * 24, "link": 1, "at": "2026-12-17T15:00:00Z"},
              {"n": 3, "id": "unknownunknownunknown", "link": 0, "at": "2026-12-17T15:00:00Z"}]
    assert await tracking.pull_clicks(state, ClickCfg(), Env(), transport=_server(clicks=clicks)) == 2
    email = (await state.person_record(pid))["emails"][0]
    assert email["click_count"] == 1 and email["track_links"][1] == "https://example.com/b"
    assert [(e["link"], e["auto"]) for e in email["events"]] == [(1, 0), (0, 1)]


@pytest.mark.asyncio
async def test_links_stay_untouched_until_the_server_can_take_them(state):
    ready = lambda cfg=ClickCfg, env=Env: tracking.clicks_ready(state, cfg(), env())  # noqa: E731
    assert not await ready()
    await tracking.pull_clicks(state, ClickCfg(), Env(), transport=_server(clicks_status=404))
    assert not await ready() and "update it" in await state.get_setting(tracking.CLICK_PROBLEM_KEY)
    await tracking.pull_clicks(state, ClickCfg(), Env(), transport=_server())
    assert await ready() and not await state.get_setting(tracking.CLICK_PROBLEM_KEY)

    class NewSecret:
        track_secret = "changed"

    class Off:
        class channels:
            class email:
                tracking = TrackingConfig(enabled=True, url=SERVER)

    assert not await ready(env=NewSecret) and not await ready(cfg=Off)
    await tracking.pull_clicks(state, ClickCfg(), Env(), transport=_server(clicks_status=401))
    assert not await ready()


@pytest.mark.asyncio
async def test_a_sent_email_remembers_its_links(state):
    class LinkProvider(PixelProvider):
        async def send_email(self, *a, track_link=None, **kw):
            if track_link:
                track_link("https://example.com/x")
            self.linked = track_link
            return await super().send_email(*a, **kw)

    pid = await seed_prospect(state)
    await seed_campaign(state, [pid])
    provider = LinkProvider()
    sender = make_sender(state, provider, require_approval=False)
    had_env, sender.env = sender.env, Env()
    sender.config.channels.email.tracking = ClickCfg.channels.email.tracking
    await tracking.pull_clicks(state, ClickCfg(), Env(), transport=_server())
    try:
        await sender._run_native()
    finally:
        del sender.config.channels.email.tracking
        sender.env = had_env
    assert provider.linked is not None
    assert (await state.get_outbox(status="sent"))[0]["track_links"] == '["https://example.com/x"]'


def test_only_where_a_link_goes_changes_never_its_words_or_the_opt_out():
    from sellbird.integrations.signature import plain_body
    links = tracking.Links(ClickCfg(), Env(), "t" * 24)
    body = ("See https://example.com/a and [link: our work | https://example.com/b].\n\nAgain https://example.com/a\n\n"
            "https://example.com/unsubscribe?x=1")
    out = render_html(body, None, pixel=f"{SERVER}/p/x.gif", link=links)
    assert links.urls == ["https://example.com/a", "https://example.com/b"]
    assert ">https://example.com/a</a>" in out and ">our work</a>" in out
    assert out.count(f'href="{SERVER}/c/') == 3
    assert 'href="https://example.com/unsubscribe?x=1"' in out
    assert SERVER not in plain_body(body, None)


@pytest.mark.asyncio
async def test_bounced_and_not_opened_are_told_apart(state, monkeypatch):
    from types import SimpleNamespace

    from sellbird import dashboard
    from sellbird.agents.handler import Handler
    pid, oid = await _sent(state)
    monkeypatch.setattr(dashboard, "DB_PATH", Path(state.db_path))
    monkeypatch.setattr(dashboard, "_state", lambda: state)
    assert (await dashboard.get_outbox_api("not_opened"))["sent_counts"]["not_opened"] == 1
    await state.update_outbox_item(oid, message_id="<m1@example.com>")
    handler = Handler.__new__(Handler)
    handler.state, handler.config = state, SimpleNamespace(channels=SimpleNamespace(email=SimpleNamespace(max_bounce_rate=0)))
    await handler._handle_bounce(SimpleNamespace(in_reply_to="<m1@example.com>", subject="Undeliverable"))
    data = await dashboard.get_outbox_api("bounced")
    assert [r["id"] for r in data["sent"]] == [oid]
    assert data["sent_counts"] == {"all": 1, "opened": 0, "not_opened": 0, "clicked": 0, "bounced": 1}
    assert len((await dashboard.get_outbox_api("nonsense' OR 1"))["sent"]) == 1


def test_clicks_have_their_own_switch(tmp_path):
    from sellbird.limits import save_limit
    cfg = tmp_path / "sellbird.local.yaml"
    shutil.copy(Path(__file__).resolve().parents[1] / "sellbird.yaml", cfg)
    read = lambda: yaml.safe_load(cfg.read_text(encoding="utf-8"))["channels"]["email"]["tracking"]  # noqa: E731
    save_limit(cfg, "track_opens", {"on": True, "url": SERVER, "clicks": True})
    assert read()["clicks"] is True
    save_limit(cfg, "track_opens", {"on": False, "url": SERVER, "clicks": True})
    assert "clicks" not in read()


async def _thread(state):
    """One person's sequence, three emails sent a day apart, each tracked."""
    pid = await seed_prospect(state)
    await seed_campaign(state, [pid])
    sender = make_sender(state, PixelProvider(), require_approval=False)
    await sender._run_native()
    items = sorted([i for i in await state.get_outbox() if i["prospect_id"] == pid], key=lambda i: i["step"])
    assert [i["step"] for i in items] == [1, 2]
    third = await state.add_outbox_item(prospect_id=pid, campaign_id=items[0]["campaign_id"], step=3, send_at="2026-12-17T10:00:00",
                                          to_email=items[0]["to_email"], subject="Re", body="Last one")
    items.append(await state.get_outbox_item(third))
    for n, item in enumerate(items):
        await state.update_outbox_item(item["id"], status="sent", track_id=str(n + 1) * 24,
                                       sent_at=f"2026-12-1{n + 5}T10:00:00")
    return pid, [i["id"] for i in items]


@pytest.mark.asyncio
async def test_one_look_at_a_thread_counts_once_on_its_newest_email(state):
    pid, (e1, e2, e3) = await _thread(state)
    # Email 1 opened on its own before the follow-ups went: a real open.
    await state.record_track_events("open", [("1" * 24, -1, "2026-12-15T12:00:00Z")])
    # Opening the thread after Email 3: all three pictures load together.
    look = [("1" * 24, -1, "2026-12-17T12:00:01Z"), ("2" * 24, -1, "2026-12-17T12:00:02Z"),
            ("3" * 24, -1, "2026-12-17T12:00:03Z")]
    await state.record_track_events("open", look)
    counts = {i: (await state.get_outbox_item(i))["open_count"] for i in (e1, e2, e3)}
    assert counts == {e1: 1, e2: 0, e3: 1}
    assert (await state.get_outbox_item(e1))["last_opened_at"] == "2026-12-15T12:00:00Z"
    assert (await state.get_outbox_item(e2))["first_opened_at"] is None
    email1 = [e for e in (await state.person_record(pid))["emails"] if e["id"] == e1][0]
    assert sorted(ev["auto"] for ev in email1["events"]) == [0, 2]
    # Read again from the server: nothing changes.
    await state.record_track_events("open", look)
    assert (await state.get_outbox_item(e3))["open_count"] == 1


@pytest.mark.asyncio
async def test_an_older_email_arriving_late_still_counts_as_the_same_look(state):
    pid, (e1, e2, e3) = await _thread(state)
    await state.record_track_events("open", [("3" * 24, -1, "2026-12-17T12:00:00Z")])
    await state.record_track_events("open", [("2" * 24, -1, "2026-12-17T12:00:05Z")])
    assert (await state.get_outbox_item(e2))["open_count"] == 0
    assert (await state.get_outbox_item(e3))["open_count"] == 1
    # A minute later is a separate look at Email 2.
    await state.record_track_events("open", [("2" * 24, -1, "2026-12-17T12:01:30Z")])
    assert (await state.get_outbox_item(e2))["open_count"] == 1
