"""WhatsApp outreach: the link rule, what the phone reads on screen, and the
sender that maps a send to a result. No network, no phone."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from email_finder.android import (  # noqa: E402
    WaLookup,
    wa_chat_is,
    wa_composer,
    wa_digits,
    wa_incoming,
    wa_invalid,
    wa_invite,
    wa_message_shown,
    wa_pushback,
    wa_same_text,
    wa_send_button,
    parse_dump,
)
from email_finder.phone_links import digits_for, link_for, wa_digits as normalize  # noqa: E402
from email_finder.whatsapp_runner import WhatsAppRunner, status_for  # noqa: E402

WA = "com.whatsapp"


def dump(*nodes: str) -> list:
    """A screen as the phone dumps it: (resource-id, text, desc, clickable, bounds)."""
    rows = []
    for index, (rid, text, desc, clickable, bounds) in enumerate(nodes):
        rows.append(
            f'<node index="{index}" text="{text}" resource-id="{rid}" '
            f'resource-id-short="" class="android.widget.TextView" package="{WA}" '
            f'content-desc="{desc}" clickable="{"true" if clickable else "false"}" '
            f'bounds="{bounds}" />'
        )
    return parse_dump(
        "<?xml version='1.0' encoding='UTF-8'?><hierarchy rotation='0'>"
        + "".join(rows)
        + "</hierarchy>"
    )


CHAT_TITLE = f"{WA}:id/conversation_contact_name"
COMPOSER = f"{WA}:id/entry"
SEND = f"{WA}:id/send"
MESSAGE = f"{WA}:id/message_text"


def chat(*, number="+1 512-719-0123", typed="", sent: str = "", incoming: bool = False) -> list:
    nodes = [
        (CHAT_TITLE, number, "", False, "[24,60][500,110]"),
        (COMPOSER, typed, "Message", True, "[24,1400][600,1480]"),
        (SEND, "", "Send", True, "[620,1400][700,1480]"),
    ]
    if sent:
        nodes.append((MESSAGE, sent, "", False, "[300,1200][650,1340]"))
    if incoming:
        nodes.append((MESSAGE, "who is this?", "", False, "[40,1000][330,1080]"))
    return dump(*nodes)


# ── the link rule ───────────────────────────────────────────────────────────


def test_only_a_digits_wa_me_link_is_accepted():
    assert wa_digits("https://wa.me/15127190123") == "15127190123"
    assert wa_digits("https://wa.me/442045726501?text=hi") == "442045726501"
    # The "+" is exactly what wa.me refuses, and the API never builds one.
    assert wa_digits("https://wa.me/+15127190123") == ""
    assert wa_digits("https://wa.me/1 512 719 0123") == ""
    assert wa_digits("https://t.me/15127190123") == ""
    assert wa_digits("") == ""


def test_the_python_rule_matches_the_typescript_one():
    """Both sides build the same link, so a row can never hold a rejected one."""
    cases = {
        "+15127190123": "https://wa.me/15127190123",
        "+1 (512) 719-0123": "https://wa.me/15127190123",
        "512.719.0123": "https://wa.me/15127190123",
        "1 512 719 0123": "https://wa.me/15127190123",
        "+44 (0)20 4572 6501": "https://wa.me/442045726501",
        "020 4572 6501": "https://wa.me/442045726501",
        "0044 20 4572 6501": "https://wa.me/442045726501",
    }
    for raw, expected in cases.items():
        assert link_for(raw) == expected, raw
    for bad in ("", "call the office", "12345", "1234567890123456"):
        assert link_for(bad) is None, bad
    assert digits_for("https://wa.me/15127190123?text=x") == "15127190123"
    assert normalize("+15127190123") == "15127190123"


# ── what the phone reads ────────────────────────────────────────────────────


def test_reads_the_chat_it_opened_from_the_number_in_the_title():
    nodes = chat()
    assert wa_composer(nodes) is not None
    assert wa_send_button(nodes) is not None
    assert wa_chat_is(nodes, "15127190123")
    assert not wa_chat_is(nodes, "15127199999")


def test_a_chat_saved_under_a_name_is_accepted_but_an_unknown_screen_is_not():
    named = dump((CHAT_TITLE, "Tiger Dojo Austin", "", False, "[24,60][500,110]"),
                 (COMPOSER, "", "Message", True, "[24,1400][600,1480]"))
    # A contact name cannot be compared with the digits; the link opened it.
    assert wa_chat_is(named, "15127190123")
    assert not wa_chat_is([], "15127190123")


def test_says_when_whatsapp_will_not_talk_to_the_number():
    invalid = dump((WA + ":id/message_text", "Phone number shared via url is invalid.", "", False,
                    "[40,700][680,760]"))
    assert wa_invalid(invalid) and not wa_invite(invalid)
    invite = dump((WA + ":id/message_text", "This number isn't on WhatsApp. Invite to WhatsApp", "", False,
                   "[40,700][680,760]"))
    assert wa_invite(invite) and not wa_invalid(invite)
    blocked = dump((WA + ":id/message_text", "You're temporarily blocked from sending messages", "", False,
                    "[40,700][680,760]"))
    assert "blocked" in wa_pushback(blocked)


def test_a_reply_in_the_thread_is_read_from_which_side_the_bubble_is_on():
    assert not wa_incoming(chat(sent="hello there"))
    assert wa_incoming(chat(sent="hello there", incoming=True))


def test_the_message_counts_as_sent_only_once_it_left_the_box():
    text = "Hey, I rang Tiger Dojo and it just rang out."
    assert wa_message_shown(chat(typed="", sent=text), text)
    # Still in the box: Send did not take it.
    assert not wa_message_shown(chat(typed=text), text)
    assert wa_same_text("Hey,  I rang Tiger Dojo\nand it just rang out.", text)
    assert not wa_same_text("Hey, I rang", text)


# ── the sender ──────────────────────────────────────────────────────────────


class FakeGalaxy:
    """The phone, answering with whatever the test set up."""

    def __init__(self, results: list[WaLookup] | None = None, paused: bool = False):
        self.results = list(results or [])
        self.sent: list[tuple[str, str]] = []
        self.paused = paused

    def phone_paused_for(self) -> float:
        return 3600 if self.paused else 0.0

    def paused_for(self, app: str) -> float:
        return 0.0

    async def whatsapp(self, link: str, text: str, dry_run: bool = False,
                       check_reply: bool = True) -> WaLookup:
        self.sent.append((link, text))
        return self.results.pop(0) if self.results else WaLookup(sent=True)


class FakeRemote:
    def __init__(self):
        self.batches: list[list[dict]] = []

    async def results(self, results: list[dict]) -> None:
        self.batches.append(results)

    async def claim(self, max_dms: int = 5) -> dict:
        return {"threads": [], "waitSeconds": 0, "waitReason": None, "sendable": False}

    async def heartbeat(self) -> None:
        return None

    async def close(self) -> None:
        return None


def thread(index: int = 1) -> dict:
    return {
        "id": f"1111111{index}-1111-4111-8111-11111111111{index}",
        "leaseToken": "22222222-2222-4222-8222-222222222222",
        "numberE164": "+15127190123",
        "link": "https://wa.me/15127190123",
        "body": "Hey, I rang Tiger Dojo on (512) 719-0123 and it just rang out.",
        "step": 1,
        "school": "Tiger Dojo",
        "tag": "Rang out",
    }


def test_a_send_becomes_the_result_the_api_records():
    assert status_for(WaLookup(sent=True))[0] == "SENT"
    assert status_for(WaLookup(unverified=True))[0] == "SENT_UNVERIFIED"
    assert status_for(WaLookup(replied=True))[0] == "REPLIED"
    assert status_for(WaLookup(not_on_whatsapp=True))[0] == "NOT_ON_WHATSAPP"
    assert status_for(WaLookup(invalid=True))[0] == "INVALID_NUMBER"
    status, note = status_for(WaLookup(blocked="the chat did not open"))
    assert status == "HELD" and "did not open" in note


def test_a_batch_sends_each_dm_and_reports_every_one():
    phone, remote = FakeGalaxy([WaLookup(sent=True), WaLookup(invalid=True)]), FakeRemote()
    runner = WhatsAppRunner(phone, remote)  # type: ignore[arg-type]
    asyncio.run(runner.run_batch([thread(1), thread(2)], asyncio.Event()))
    assert len(phone.sent) == 2
    assert phone.sent[0][0] == "https://wa.me/15127190123"
    report = remote.batches[0]
    assert [r["status"] for r in report] == ["SENT", "INVALID_NUMBER"]
    assert all(r["leaseToken"] == "22222222-2222-4222-8222-222222222222" for r in report)


def test_a_paused_phone_holds_the_rest_without_a_failed_attempt():
    phone, remote = FakeGalaxy([WaLookup(sent=True)], paused=True), FakeRemote()
    runner = WhatsAppRunner(phone, remote)  # type: ignore[arg-type]
    asyncio.run(runner.run_batch([thread(1), thread(2)], asyncio.Event()))
    assert phone.sent == []  # nothing was attempted
    assert {r["status"] for r in remote.batches[0]} == {"HELD"}
    assert "paused" in remote.batches[0][0]["note"]


def test_two_structural_failures_stop_the_batch():
    phone, remote = FakeGalaxy([WaLookup(blocked="the chat did not open")] * 4), FakeRemote()
    runner = WhatsAppRunner(phone, remote)  # type: ignore[arg-type]
    asyncio.run(runner.run_batch([thread(1), thread(2), thread(3), thread(4)], asyncio.Event()))
    # Two real attempts, then the rest is held rather than hammering the screen.
    assert len(phone.sent) == 2
    statuses = [r["status"] for r in remote.batches[0]]
    assert statuses == ["HELD", "HELD", "HELD", "HELD"]


def test_a_stopped_run_holds_everything_it_never_got_to():
    phone, remote = FakeGalaxy([]), FakeRemote()
    runner = WhatsAppRunner(phone, remote)  # type: ignore[arg-type]
    stop = asyncio.Event()
    stop.set()
    asyncio.run(runner.run_batch([thread(1), thread(2)], stop))
    assert phone.sent == []
    assert all("stopped" in r["note"] for r in remote.batches[0])
