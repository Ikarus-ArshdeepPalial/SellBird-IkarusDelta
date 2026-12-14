"""Signature lines, and the pictures and links Sellbird may share later on."""

import base64
import email
import email.policy
import io
import json
from email.message import EmailMessage
from types import SimpleNamespace

import pytest
import yaml
from PIL import Image

import sellbird.dashboard as dash
from sellbird import media
from sellbird.config import LibraryConfig, LibraryItem, SignatureConfig, load_config
from sellbird.email_style import style_problems
from sellbird.gate import allowed_link_domains, autopilot_review
from sellbird.integrations.signature import load_signature, plain_body, set_body

CONFIG = {
    "persona": {"name": "Ada Example", "company": "Example Studio", "role": "Owner",
                "email": "ada@example.com", "linkedin": "", "tone": "plain"},
    "product": {"name": "P", "description": "D", "pricing": "$1",
                "key_benefits": ["x"], "objection_responses": {}},
    "icp": {"industries": ["Furniture"], "company_size": "10-50",
            "titles": ["Owner"], "geography": ["US"]},
    "channels": {"email": {"provider": "gmail"}},
}


def png_bytes(w=40, h=20) -> bytes:
    out = io.BytesIO()
    Image.new("RGB", (w, h), (200, 90, 70)).save(out, "PNG")
    return out.getvalue()


def cfg(provider="gmail", lines=(), items=(), replies=True, follow_ups=False, logo=""):
    return SimpleNamespace(
        persona=SimpleNamespace(company="Example Studio", email="ada@example.com", name="Ada Example"),
        product=SimpleNamespace(offer=SimpleNamespace(booking_url="")),
        channels=SimpleNamespace(email=SimpleNamespace(
            provider=provider, link_domains=[], phone_numbers=[],
            signature=SignatureConfig(lines=list(lines), logo=logo),
            library=LibraryConfig(replies=replies, follow_ups=follow_ups, items=list(items)))),
        compliance=None)


@pytest.fixture
def picture(tmp_path):
    path = tmp_path / "sofa.png"
    path.write_bytes(png_bytes(800, 400))
    return LibraryItem(id="sofa1", kind="picture", title="A sofa we made",
                       when="they ask what it looks like", file=str(path))


LINK = LibraryItem(id="work1", kind="link", title="Our portfolio", url="https://portfolio.example.org/work")


# ── markers ──

def test_markers_come_out_and_go_back_before_the_sign_off():
    body, ids = media.take_pictures("Sam,\n\nHere is one.\n\n[picture: sofa1]\n\nAda")
    assert ids == ["sofa1"] and "[picture" not in body
    assert media.put_pictures(body, ids, "Ada Example").endswith("[picture: sofa1]\n\nAda")
    assert media.put_pictures("Thanks.", ["a", "b"]) == "Thanks.\n\n[picture: a]"   # one at most
    # A marker inside a sentence is never sent as text.
    assert "[picture" not in media.take_pictures("See [picture: x] here")[0]


def test_writing_rules_dont_count_a_marker():
    body = "Sam,\n\nHere is the one we built.\n\n[picture: sofa1]\n\nAda"
    assert not any("formatting" in r for r in style_problems("", body, kind="reply"))


def test_only_allowed_places_get_the_library(picture):
    assert media.prompt_block(cfg(items=[picture]), "follow_ups") == ""
    block = media.prompt_block(cfg(items=[picture, LINK]), "replies")
    assert "[picture: sofa1]" in block and LINK.url in block
    # Instantly can't embed a picture: links only.
    block = media.prompt_block(cfg(provider="instantly", items=[picture, LINK]), "replies")
    assert "sofa1" not in block and LINK.url in block


# ── what goes out ──

def test_lines_alone_stay_plain_text():
    sig = load_signature(cfg(lines=["Example Studio", "example.com"]))
    msg = EmailMessage()
    set_body(msg, "Thanks.\n\nAda", sig)
    assert msg.get_content_type() == "text/plain"
    assert msg.get_content().strip() == "Thanks.\n\nAda\nExample Studio\nexample.com"


def test_a_picture_is_embedded_and_an_unknown_one_left_out(picture):
    sig = load_signature(cfg(items=[picture]))
    msg = EmailMessage()
    set_body(msg, "Here.\n\n[picture: sofa1]\n\n[picture: gone99]\n\nAda", sig)
    parsed = email.message_from_bytes(msg.as_bytes(), policy=email.policy.default)
    plain, related = parsed.get_payload()
    assert "[picture" not in plain.get_content()
    html_part, image = related.get_payload()
    pic = sig.pictures["sofa1"]
    assert f'src="cid:{pic.content_id}"' in html_part.get_content()
    assert pic.width == 480                       # shown no wider than 480
    assert "gone99" not in html_part.get_content()
    assert image.get_content_type() == "image/png"


def test_no_signature_still_strips_markers():
    assert plain_body("Hi.\n\n[picture: x]\n\nAda", None) == "Hi.\n\nAda"


# ── autopilot ──

def test_library_and_signature_links_count_as_yours():
    config = cfg(lines=["Book a call: https://book.example.net/ada"], items=[LINK])
    assert {"portfolio.example.org", "book.example.net"} <= allowed_link_domains(config)
    assert autopilot_review("hi", "See https://portfolio.example.org/other", config) == []
    # Anything from the library waits for the user, even on autopilot.
    assert "always waits" in autopilot_review("hi", "See https://portfolio.example.org/work", config)[0]
    assert "always waits" in autopilot_review("hi", "Here.\n\n[picture: sofa1]", config)[0]
    assert autopilot_review("hi", "See https://elsewhere-site.org", config)


# ── the dashboard ──

@pytest.fixture
def config_file(tmp_path, monkeypatch):
    path = tmp_path / "sellbird.local.yaml"
    path.write_text(yaml.safe_dump(CONFIG), encoding="utf-8")
    monkeypatch.setattr(dash, "_offer_config_file", lambda: path)
    monkeypatch.setattr("sellbird.config.load_config", lambda *a: load_config(str(path)))
    monkeypatch.setattr(media, "PROJECT_ROOT", tmp_path)
    monkeypatch.setattr("sellbird.integrations.signature.PROJECT_ROOT", tmp_path)
    return path


class Req:
    def __init__(self, body):
        self.headers = {"content-type": "application/json"}
        self._body = body

    async def json(self):
        return self._body


def data_url(raw: bytes) -> str:
    return "data:image/png;base64," + base64.b64encode(raw).decode()


@pytest.mark.asyncio
async def test_adding_a_picture_and_a_link(config_file):
    r = await dash.library_add(Req({"kind": "picture", "title": "A sofa", "when": "they ask",
                                    "data": data_url(png_bytes())}))
    assert r["success"] and r["library"]["items"][0]["preview"].startswith("data:image/png")
    r = await dash.library_add(Req({"kind": "link", "title": "Portfolio", "url": "portfolio.example.org/work"}))
    assert r["library"]["items"][1]["url"] == "https://portfolio.example.org/work"
    saved = yaml.safe_load(config_file.read_text())["channels"]["email"]["library"]["items"]
    assert [i["kind"] for i in saved] == ["picture", "link"]
    r = await dash.library_remove(saved[0]["id"])
    assert [i["kind"] for i in r["library"]["items"]] == ["link"]


@pytest.mark.asyncio
async def test_bad_uploads_are_refused_with_a_reason(config_file):
    for body in ({"kind": "picture", "title": "x", "data": data_url(b"not an image")},
                 {"kind": "link", "title": "x", "url": "not a link"},
                 {"kind": "link", "title": "", "url": "https://example.org"}):
        r = await dash.library_add(Req(body))
        assert r.status_code == 400
    import os
    out = io.BytesIO()
    Image.frombytes("RGB", (700, 700), os.urandom(700 * 700 * 3)).save(out, "PNG")
    big = out.getvalue()
    r = await dash.upload_logo(Req({"data": data_url(big)}))
    assert r.status_code == 400 and b"KB" in r.body


@pytest.mark.asyncio
async def test_signature_saves_lines_and_logo(config_file):
    r = await dash.upload_logo(Req({"data": data_url(png_bytes())}))
    assert r["signature"]["logo"] and r["signature"]["problem"] == ""
    r = await dash.save_signature(Req({"lines": "Example Studio\nexample.com\n\n", "link": "example.com",
                                       "width": 9999}))
    sig = yaml.safe_load(config_file.read_text())["channels"]["email"]["signature"]
    assert sig["lines"] == ["Example Studio", "example.com"]
    assert sig["link"] == "https://example.com" and sig["width"] == 600
    assert (await dash.remove_logo())["signature"]["logo"] is False
    assert json.loads(json.dumps(dash._extras_view()))["native"] is True


# ── the Outbox editor's marks ──

def test_bold_and_links_become_html_and_plain_words():
    from sellbird.integrations.signature import needs_html, render_html
    body = "Hi [b]Sam[/b],\n\nSee [link: our work | https://portfolio.example.org/w].\n\nAda"
    assert needs_html(body, None)
    html = render_html(body, None)
    assert "<b>Sam</b>" in html and '<a href="https://portfolio.example.org/w">our work</a>' in html
    assert plain_body(body, None) == "Hi Sam,\n\nSee our work (https://portfolio.example.org/w).\n\nAda"
    # The writing rules read the words, and the gate still sees the address.
    assert style_problems("hi", body, kind="reply") == []
    assert autopilot_review("hi", "See [link: ours | https://elsewhere-site.org]", cfg())


def test_a_picture_inside_a_paragraph_still_shows(picture):
    from sellbird.integrations.signature import render_html
    sig = load_signature(cfg(items=[picture]))
    html = render_html("Here it is\n[picture: sofa1]\nAda", sig)
    assert "cid:" + sig.pictures["sofa1"].content_id in html and "sofa1" not in html.replace(
        sig.pictures["sofa1"].content_id, "")


# ── Send me a test ──

@pytest.mark.asyncio
async def test_a_test_goes_to_you_as_it_would_go_out(config_file, tmp_path, monkeypatch):
    from sellbird.integrations.mail_provider import SendResult
    from sellbird.state import StateManager
    db = tmp_path / "t.db"
    monkeypatch.setattr(dash, "DB_PATH", db)
    monkeypatch.setattr("sellbird.state.DB_PATH", db)
    state = StateManager(str(db))
    await state.init_db()
    item = {"id": "o1", "kind": "sequence", "status": "pending_review", "subject": "your sofas",
            "body": "Sam,\n\nHi.\n\nAda", "prospect_id": ""}
    monkeypatch.setattr(StateManager, "get_outbox_item", lambda self, i: _async(item if i == "o1" else None))
    sent = []

    class Fake:
        def is_configured(self):
            return True

        async def send_email(self, to, subject, body, **kw):
            sent.append((to, subject, body))
            return SendResult(ok=True)
    monkeypatch.setattr("sellbird.integrations.mail_provider.get_mail_provider", lambda c, e: Fake())
    dash._test_sends.clear()

    r = await dash.outbox_test("o1", Req({"to": "me@example.net", "body": "Sam,\n\nEdited.\n\nAda"}))
    assert r["success"]
    to, subject, body = sent[0]
    assert to == "me@example.net" and subject == "[Test] your sofas"
    assert body.startswith("Sam,\n\nEdited.")                # the unsaved edit
    assert item["status"] == "pending_review"                 # nothing approved
    assert (await dash.outbox_test("o1", Req({}))) and sent[1][0] == "ada@example.com"   # default: you
    assert (await dash.outbox_test("o1", Req({"to": "not an address"}))).status_code == 400
    assert (await dash.outbox_test("missing", Req({}))).status_code == 409
    dash._test_sends[:] = [dash._test_sends[-1]] * dash.TEST_SENDS_MAX
    assert (await dash.outbox_test("o1", Req({}))).status_code == 429


async def _async(value):
    return value


def test_the_cold_email_footer_stays_last_under_the_signature():
    from sellbird.config import ComplianceConfig
    from sellbird.integrations.signature import render_html
    config = cfg(lines=["Example Studio"])
    config.compliance = ComplianceConfig(postal_address="100 Example Street", opt_out_line="Not interested? Tell me.")
    sig = load_signature(config)
    body = "Hi.\n\nAda\n\n100 Example Street\nNot interested? Tell me."
    assert plain_body(body, sig) == "Hi.\n\nAda\nExample Studio\n\n100 Example Street\nNot interested? Tell me."
    html = render_html(body, sig)
    assert html.index("Example Studio") < html.index("100 Example Street")
    # A reply has no footer: the lines simply go under the name.
    assert plain_body("Thanks.\n\nAda", sig) == "Thanks.\n\nAda\nExample Studio"
