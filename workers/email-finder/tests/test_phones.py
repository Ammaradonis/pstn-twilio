"""Phone Hunter: the numbers a school publishes beyond its listing's. No network."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from email_finder import phones  # noqa: E402
from email_finder.engine import Engine, Finding, Row  # noqa: E402
from email_finder.search import Result  # noqa: E402
from email_finder.worker import (  # noqa: E402
    PHONE_CELL_LIMIT,
    to_result,
    to_row,
)


# ── normalising and validating ───────────────────────────────────────────────


def test_numbers_are_normalised_the_way_the_api_stores_them():
    assert phones.national_digits("(205) 612-1234") == "2056121234"
    assert phones.national_digits("+1 205-612-1234") == "2056121234"
    assert phones.national_digits("205.612.1234 ext 12") == "2056121234"
    assert phones.national_digits("+1-205-612-1234;ext=12") == "2056121234"
    assert phones.national_digits("+44 20 4572 6501") == "02045726501"
    assert phones.national_digits("020 4572 6501") == "02045726501"
    assert phones.national_digits("+44 (0)20 4572 6501") == "02045726501"
    # Not whole phone numbers: a date, a ZIP+4, a price, a long ID.
    assert phones.national_digits("12.05.2024") is None
    assert phones.national_digits("94015-1234") is None
    assert phones.national_digits("1234567890123456") is None
    assert phones.e164("2056121234", "US") == "+12056121234"
    assert phones.e164("02045726501", "GB") == "+442045726501"


def test_impossible_and_placeholder_numbers_are_rejected():
    assert phones.plausible("2056121234", "US")
    assert not phones.plausible("0056121234", "US")  # a NANP area code starts 2-9
    assert not phones.plausible("2051121234", "US")  # as is the exchange
    assert not phones.plausible("2055551234", "US")  # the 555 exchange is a placeholder
    assert not phones.plausible("1111111111", "US")
    assert not phones.plausible("6502530000", "US")  # Google's own support line
    assert phones.plausible("02045726501", "GB")
    assert not phones.plausible("0204572650", "GB")


# ── reading a page ───────────────────────────────────────────────────────────


def test_a_pages_own_markup_is_read_before_its_prose():
    html = """
    <html><body>
      <a href="tel:+1 (205) 612-9999">Call us</a>
      <script type="application/ld+json">{"@type":"SportsActivityLocation","telephone":"+1-205-612-8888"}</script>
      <p itemscope><span itemprop="telephone">205-612-7777</span></p>
      <p>Front desk: 205.612.1234. Fax: 205-612-0000</p>
    </body></html>"""
    found = {c.number: c.source for c in phones.phones_in_html("https://dojo.test/contact", html, "contact")}
    assert found["2056129999"] == "tel"
    assert found["2056128888"] == "jsonld"
    assert found["2056127777"] == "microdata"
    assert found["2056121234"] == "text"
    # A fax line is labelled as one: it is never a number to call.
    assert "2056120000" not in found


def test_a_fax_anchor_is_not_read_but_the_front_desk_beside_it_is():
    html = """<html><body>
    <a href="tel:+12056129999">Call us</a>
    <p>Front desk: (205) 612-1234</p>
    <p>Fax: <a href="tel:+12056120000">205-612-0000</a></p>
    </body></html>"""
    found = {c.number for c in phones.phones_in_html("https://dojo.test/contact", html, "contact")}
    assert "2056120000" not in found
    assert {"2056129999", "2056121234"} <= found


def test_text_that_only_looks_like_numbers_is_not_read():
    text = ("Classes start 01.15.2025, ZIP 78701-1234, fees $129.00, "
            "membership #1234567890123456. Office: (512) 719-1234.")
    assert [c.number for c in phones.phones_in_text(text, "u")] == ["5127191234"]


# ── the hunt ─────────────────────────────────────────────────────────────────


class _Fetcher:
    use_browser = False

    def __init__(self, pages=None):
        self.pages = pages or {}

    async def get(self, url):
        return self.pages.get(url)

    async def render(self, url):
        return None

    def social_paused(self, platform):
        return 0.0


class _Page:
    def __init__(self, html, final_url, blocked=False, via=""):
        self.html, self.final_url, self.status, self.blocked, self.via = html, final_url, 200, blocked, via


class _Brave:
    enabled = True

    def __init__(self, results=()):
        self.results, self.queries = list(results), []

    async def search(self, q, country="US"):
        self.queries.append(q)
        return self.results


class _Google:
    enabled = True

    def __init__(self, panel=None):
        self.panel, self.queries = panel, []

    async def business_profile(self, q, country="US"):
        self.queries.append(q)
        return self.panel

    async def search(self, q, country="US"):
        self.queries.append(q)
        return []


class _Domains:
    async def accepts_mail(self, domain):
        return True


ROW = dict(
    title="Tiger Dojo",
    address="1 Main St, Austin, TX 78701",
    phone="+1 512 719 0001",
    website="https://tigerdojo.com",
    category="karate",
)

SITE = {
    "https://tigerdojo.com": _Page(
        '<html><body><a href="/contact">Contact</a><p>Call the dojo: (512) 719-0001</p></body></html>',
        "https://tigerdojo.com/",
    ),
    "https://tigerdojo.com/contact": _Page(
        """<html><body>
        <a href="tel:+15127190123">Front desk</a>
        <p>Owner and head instructor John Smith: (512) 719-0456</p>
        <p>Fax: (512) 719-0000</p>
        </body></html>""",
        "https://tigerdojo.com/contact",
    ),
}


def _hunt(engine, row):
    return asyncio.run(engine.phones(row))


def test_the_hunt_reads_the_own_site_and_keeps_the_best_numbers():
    engine = Engine(_Fetcher(SITE), _Brave(), _Domains())  # type: ignore[arg-type]
    finding = _hunt(engine, Row(**ROW))
    # The number the sheet already has is never reported again.
    assert "5127190001" not in finding.phones
    assert "5127190123" in finding.phones  # the tap-to-call link
    assert "5127190456" in finding.phones  # the owner's line in the text
    assert "5127190000" not in finding.phones  # a fax is never a number to call
    # The best-sourced number names how it was found.
    assert finding.method and "tap-to-call" in finding.method
    assert finding.research_complete is True


def test_the_hunt_never_repeats_a_number_the_row_already_has():
    engine = Engine(_Fetcher(SITE), _Brave(), _Domains())  # type: ignore[arg-type]
    finding = _hunt(engine, Row(**ROW, known_phones=["+15127190123"]))
    assert "5127190123" not in finding.phones
    assert "5127190456" in finding.phones


def test_a_bare_row_is_searched_and_its_listing_pages_read():
    listing = Result(
        "https://www.yellowpages.com/austin/tiger-dojo",
        "Tiger Dojo - Austin, TX",
        "Tiger Dojo, 1 Main St, Austin TX. Phone: (512) 719-7788. Call us for classes.",
        provider="google-web",
    )
    page = _Page(
        "<html><body><h1>Tiger Dojo, Austin</h1><p>Call (512) 719-7788</p>"
        "<p>Owner: (512) 719-9911</p></body></html>",
        "https://www.yellowpages.com/austin/tiger-dojo",
    )
    fetcher = _Fetcher({listing.url: page})
    brave = _Brave([listing])
    engine = Engine(fetcher, brave, _Domains(), google=_Google())  # type: ignore[arg-type]
    row = Row(title="Tiger Dojo", address="1 Main St, Austin, TX 78701", phone="+1 512 719 0001")
    finding = _hunt(engine, row)
    assert "5127197788" in finding.phones
    assert "5127199911" in finding.phones
    assert brave.queries, "free Google had no panel and no results, so Brave was asked"


def test_the_business_profile_panel_supplies_the_schools_own_number():
    panel = {"name": "Tiger Dojo", "phone": "+1 512-719-0001", "address": "1 Main St, Austin, TX 78701",
             "website": "", "profiles": {}}
    # The panel's number is the one the row has, so there is nothing to add.
    engine = Engine(_Fetcher(), _Brave(), _Domains(), google=_Google(panel))  # type: ignore[arg-type]
    finding = _hunt(engine, Row(**ROW))
    assert finding.phones == []
    assert "No number beyond the 1 already on the row" in " ".join(finding.notes)


def test_at_most_one_cell_of_numbers_is_reported():
    numbers = " ".join(f"(512) 719-{2000 + i}" for i in range(PHONE_CELL_LIMIT + 4))
    html = f"<html><body><h1>Tiger Dojo Austin</h1><p>{numbers}</p></body></html>"
    fetcher = _Fetcher({"https://tigerdojo.com": _Page(html, "https://tigerdojo.com/")})
    engine = Engine(fetcher, _Brave(), _Domains())  # type: ignore[arg-type]
    finding = _hunt(engine, Row(**ROW))
    assert len(finding.phones) == PHONE_CELL_LIMIT
    # Whole numbers only, and the ones left out are named rather than dropped silently.
    assert "4 more number(s) didn't fit" in " ".join(finding.notes)


# ── the worker's result ──────────────────────────────────────────────────────


def test_a_phone_result_carries_numbers_and_never_an_address():
    finding = Finding(phones=["5127190123", "5127190456"], method="Found on the site's own tap-to-call link")
    result = to_result("r1", finding, "lease", "PHONE")
    assert result["status"] == "FOUND"
    assert result["mode"] == "PHONE"
    assert result["phones"] == ["5127190123", "5127190456"]
    assert result["email"] is None
    assert "tap-to-call" in result["method"]


def test_no_new_number_is_not_found_with_the_reason():
    result = to_result("r1", Finding(notes=["No number beyond the 1 already on the row"]), "lease", "PHONE")
    assert result["status"] == "NOT_FOUND"
    assert "No number beyond" in result["notes"]
    assert "phones" not in result


def test_the_worker_hands_the_hunt_its_known_numbers_and_country():
    row = to_row({
        "title": "Tiger Dojo",
        "knownPhones": ["+15127190001", 7, None],
        "country": "US",
    })
    assert row.known_phones == ["+15127190001"]
    assert row.country == "US"
    assert to_row({"title": "Tiger Dojo"}).known_phones == []
