"""Developer mode's Send now: one email at once, outside its sending hours,
with every other check still in place."""
import pytest

from tests.test_outbox_native import FakeProvider
from tests.test_outbox_review import client  # noqa: F401
from tests.test_send_window import WED_0200, approved, pin_now, seed_at, state, window_sender  # noqa: F401


@pytest.mark.asyncio
async def test_send_now_goes_outside_sending_hours(state, monkeypatch):  # noqa: F811
    pin_now(monkeypatch, WED_0200)                     # night in Toronto
    pid = await seed_at(state, "Toronto, ON, Canada", "jane@austin.example")
    item = await approved(state, pid, "jane@austin.example")

    provider = FakeProvider()
    await window_sender(state, provider, monkeypatch)._drain_due()
    assert provider.sent == []                         # waits for their morning

    sender = window_sender(state, provider, monkeypatch)
    sender.send_now_id = item
    await sender._drain_due()
    row = await state.get_outbox_item(item)
    assert (row["status"], row["error"], len(provider.sent)) == ("sent", "", 1)


@pytest.mark.asyncio
async def test_send_now_sends_only_that_one_and_never_before_the_email_it_follows(state, monkeypatch):  # noqa: F811
    pin_now(monkeypatch, WED_0200)
    pid = await seed_at(state, "Toronto, ON, Canada", "jane@austin.example")
    other = await seed_at(state, "Austin, TX", "sam@austin2.example")
    await approved(state, other, "sam@austin2.example", campaign="c2")
    await approved(state, pid, "jane@austin.example", step=1)       # not sent yet
    follow = await approved(state, pid, "jane@austin.example", step=2)

    provider = FakeProvider()
    sender = window_sender(state, provider, monkeypatch)
    sender.send_now_id = follow
    await sender._drain_due()
    assert provider.sent == []
    assert (await state.get_outbox_item(follow))["status"] == "approved"


@pytest.mark.asyncio
async def test_send_now_still_respects_the_never_email_list(state, monkeypatch):  # noqa: F811
    pin_now(monkeypatch, WED_0200)
    pid = await seed_at(state, "Toronto, ON, Canada", "jane@austin.example")
    item = await approved(state, pid, "jane@austin.example")
    await state.add_suppression("address", "jane@austin.example", reason="test")

    provider = FakeProvider()
    sender = window_sender(state, provider, monkeypatch)
    sender.send_now_id = item
    await sender._drain_due()
    assert provider.sent == []
    assert (await state.get_outbox_item(item))["status"] == "cancelled"


def test_send_now_needs_developer_mode(client):  # noqa: F811
    import asyncio
    from tests.test_outbox_review import _seed
    _, item = asyncio.run(_seed(client.db_path))
    r = client.post(f"/api/outbox/{item}/send-now")
    assert r.status_code == 403 and "developer mode" in r.json()["message"]
    assert client.get("/api/dev-mode").json() == {"on": False}
    assert client.post("/api/dev-mode", json={"on": True}).json()["on"] is True
    assert client.get("/api/outbox").json()["dev_mode"] is True
    assert client.post("/api/dev-mode", json={"on": False}).json()["on"] is False


@pytest.mark.asyncio
async def test_send_now_sends_a_follow_up_before_its_gap(state, monkeypatch):  # noqa: F811
    from datetime import datetime, timedelta, timezone
    pin_now(monkeypatch, WED_0200)
    pid = await seed_at(state, "Toronto, ON, Canada", "jane@austin.example")
    first = await approved(state, pid, "jane@austin.example", step=1)
    just_now = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(minutes=5)
    await state.update_outbox_item(first, status="sent", sent_at=just_now.isoformat())
    follow = await approved(state, pid, "jane@austin.example", step=2)

    provider = FakeProvider()
    sender = window_sender(state, provider, monkeypatch)
    sender.send_now_id = follow
    await sender._drain_due()
    assert (await state.get_outbox_item(follow))["status"] == "sent" and len(provider.sent) == 1
