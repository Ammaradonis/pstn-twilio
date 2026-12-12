"""The phone's Google searches: what is read off the screen and how surfaces rotate.

These run without a phone: the parsing of the Google app's screen, the URL
filter, the suggestion pick, and the rule that a refused surface rests while the
other keeps answering.
"""

from __future__ import annotations

import asyncio

import pytest

from email_finder.android import Node
from email_finder.phone_google import (
    panel_findings,
    PhoneFirstGoogle,
    PhoneGoogle,
    PhoneGoogleUnavailable,
    _best_suggestion,
    _suggestions,
    blocked,
    google_results,
    is_result_url,
)


def node(text: str, *, rid: str = "", cls: str = "android.widget.TextView", package: str = "com.google.android.googlequicksearchbox", bounds=(0, 0, 0, 0)) -> Node:
    return Node(text=text, desc="", rid=rid, package=package, clickable=False,
                center=(0, 0), bounds=bounds, cls=cls)


def box(top: int = 65, bottom: int = 149) -> Node:
    return Node(text="Ask Google", desc="", rid="com.google.android.googlequicksearchbox:id/googleapp_search_box",
                package="com.google.android.googlequicksearchbox", clickable=True,
                center=(321, (top + bottom) // 2), bounds=(112, top, 531, bottom),
                cls="android.widget.EditText")


class TestResults:
    def test_pairs_each_url_with_the_title_above_it(self):
        nodes = [
            node("Haus des Meeres"),
            node("https://www.haus-des-meeres.at"),
            node("vienna.info"),
            node("https://www.wien.info"),
        ]
        results = google_results(nodes)
        assert [(r.title, r.url) for r in results] == [
            ("Haus des Meeres", "https://www.haus-des-meeres.at"),
            ("vienna.info", "https://www.wien.info"),
        ]
        assert all(r.provider == "google-phone-widget" for r in results)

    def test_keeps_the_addresses_and_numbers_the_panel_shows(self):
        nodes = [
            node("Haus des Meeres (House of the Sea)"),
            node("01 5871417"),
            node("Email:"),
            node("office@haus-des-meeres.at"),
            node("https://www.haus-des-meeres.at"),
        ]
        first = google_results(nodes)[0]
        assert "office@haus-des-meeres.at" in first.extra
        assert "015871417" in first.extra

    def test_a_panel_only_answer_names_the_site_from_its_email(self):
        # No organic link on screen: the address Google shows is still an answer,
        # and its domain is the site to read.
        nodes = [node("Email:"), node("office@haus-des-meeres.at")]
        results = google_results(nodes)
        assert [(r.url, r.extra[0]) for r in results] == [
            ("https://haus-des-meeres.at/", "office@haus-des-meeres.at")
        ]

    def test_the_search_accounts_own_address_is_never_a_lead_email(self):
        nodes = [node("Signed in as Ammar Alkheder aalkheder94@gmail.com"),
                 node("Noodle King"), node("https://noodleking.app/")]
        first = google_results(nodes)[0]
        assert first.extra == []
        assert first.url == "https://noodleking.app/"
    def test_a_free_mailbox_is_not_a_site(self):
        assert google_results([node("info@gmail.com")]) == []

    def test_google_hosts_and_its_redirect_are_not_results(self):
        for url in ("https://www.google.com/search?q=x", "https://maps.gstatic.com/x",
                    "https://youtube.com/redirect?q=x", "https://accounts.google.com/x"):
            assert not is_result_url(url), url
        for url in ("https://www.haus-des-meeres.at/", "https://wien.info/de/x"):
            assert is_result_url(url), url

    def test_duplicate_links_appear_once(self):
        nodes = [node("Title"), node("https://example.at"), node("https://example.at")]
        assert len(google_results(nodes)) == 1


class TestBusinessPanel:
    def test_the_panel_is_read_into_the_shape_the_phone_hunter_expects(self):
        nodes = [
            node("Haus des Meeres (House of the Sea) Rated"),
            node("01 5871417"),
            node("Primary phone number"),
            node("Directions"),
            node("Address:"),
            node("Fritz-Grünbaum-Platz 1, 1060 Wien"),
            node("Email:"),
            node("office@haus-des-meeres.at"),
            node("https://www.lieferando.at"),
            node("https://www.haus-des-meeres.at"),
        ]
        panel = panel_findings(nodes)
        assert panel["name"] == "Haus des Meeres (House of the Sea)"
        assert panel["phone"] == "01 5871417"
        assert panel["address"] == "Fritz-Grünbaum-Platz 1, 1060 Wien"
        assert panel["website"] == "https://www.haus-des-meeres.at"   # not the delivery platform
        assert panel["emails"] == ["office@haus-des-meeres.at"]

    def test_a_clock_or_a_tab_label_is_not_a_business_name(self):
        nodes = [node("16:05"), node("Search"), node("Images"), node("Home")]
        assert panel_findings(nodes)["name"] == ""
    def test_an_empty_screen_is_no_panel(self):
        assert not panel_findings([])["name"]
class TestSuggestions:
    def test_rows_below_the_box_are_the_suggestions(self):
        search_box = box()
        nodes = [search_box, node("Haus des Meeres Wien Telefon"),
                 node("haus des meeres telefon", bounds=(126, 278, 370, 312))]
        assert [n.text for n in _suggestions(nodes, search_box)] == ["haus des meeres telefon"]

    def test_the_completion_closest_to_the_query_is_picked(self):
        search_box = box()
        rows = [node("haus des meeres telefon"), node("Haus des Meeres Wien Telefonnummer"),
                node("gasthaus irgendwas")]
        for row, top in zip(rows, (278, 369, 460)):
            row.bounds = (126, top, 450, top + 34)
        picked = _best_suggestion([search_box, *rows], search_box, "Haus des Meeres Wien Telefon")
        assert picked is not None and picked.text == "Haus des Meeres Wien Telefonnummer"

    def test_an_unrelated_list_is_not_used(self):
        search_box = box()
        other = node("gasthaus irgendwas")
        other.bounds = (126, 278, 450, 312)
        assert _best_suggestion([search_box, other], search_box, "Haus des Meeres") is None

    def test_a_captcha_screen_is_recognised(self):
        assert blocked([node("Our systems have detected unusual traffic from your network")])
        assert not blocked([node("Haus des Meeres"), node("https://www.haus-des-meeres.at")])


class FakeCache:
    """Just the counters and the key/value store PhoneGoogle uses."""

    def __init__(self) -> None:
        self.counters: dict[str, int] = {}
        self.kv: dict[tuple[str, str], dict] = {}

    def count(self, name: str) -> int:
        return self.counters.get(name, 0)

    def bump(self, name: str) -> int:
        self.counters[name] = self.counters.get(name, 0) + 1
        return self.counters[name]

    def get(self, ns: str, key: str):
        return self.kv.get((ns, key))

    def set(self, ns: str, key: str, value, ttl: float) -> None:
        self.kv[(ns, key)] = value


class TestSurfaces:
    def test_successive_queries_start_on_the_other_account(self):
        firsts: list[str] = []
        phone = PhoneGoogle(galaxy=object(), cache=FakeCache())  # type: ignore[arg-type]

        async def widget(_query: str):
            firsts.append("widget")
            return []

        async def chrome(_query: str):
            firsts.append("chrome")
            return []

        phone._widget = widget  # type: ignore[assignment]
        phone._chrome = chrome  # type: ignore[assignment]

        async def run() -> None:
            for _ in range(4):
                with pytest.raises(PhoneGoogleUnavailable):
                    await phone.search("q")

        asyncio.run(run())
        # Both surfaces answer nothing above, so each search also tries the other
        # one; what matters is that the first try alternates.
        assert firsts[0::2] == ["widget", "chrome", "widget", "chrome"]
        assert firsts[1::2] == ["chrome", "widget", "chrome", "widget"]

    def test_a_refused_surface_rests_and_the_other_answers(self):
        from email_finder.phone_google import PhoneGoogleBlocked

        calls: list[str] = []
        phone = PhoneGoogle(galaxy=object(), cache=FakeCache())  # type: ignore[arg-type]
        good = type("R", (), {"url": "https://example.at", "title": "Example"})()

        async def widget(_query: str):
            calls.append("widget")
            raise PhoneGoogleBlocked("unusual traffic")

        async def chrome(_query: str):
            calls.append("chrome")
            return [good]

        phone._widget = widget  # type: ignore[assignment]
        phone._chrome = chrome  # type: ignore[assignment]

        async def run() -> list:
            return await phone.search("q")

        results = asyncio.run(run())
        assert [r.url for r in results] == ["https://example.at"]
        assert calls == ["widget", "chrome"]
        assert phone.paused_for("widget") > 0
        # The resting surface is skipped rather than tried again.
        calls.clear()
        asyncio.run(run())
        assert calls == ["chrome"]

    def test_the_fallback_is_used_when_the_phone_cannot_answer(self):
        class Fallback:
            enabled = True

            def __init__(self) -> None:
                self.calls = 0

            async def search(self, query, country="US", count=10, **kwargs):
                self.calls += 1
                return []

            def has_spare(self, keep: float = 0.4) -> bool:
                return True

            def paused_for(self) -> float:
                return 0.0

        fallback = Fallback()
        phone = PhoneGoogle(galaxy=object(), cache=FakeCache())  # type: ignore[arg-type]

        async def widget(_query: str):
            raise PhoneGoogleUnavailable("phone busy")

        async def chrome(_query: str):
            raise PhoneGoogleUnavailable("phone busy")

        phone._widget = widget  # type: ignore[assignment]
        phone._chrome = chrome  # type: ignore[assignment]
        google = PhoneFirstGoogle(phone, fallback)
        asyncio.run(google.search("q"))
        assert fallback.calls == 1
