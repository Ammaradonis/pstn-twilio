"""Deepen: more addresses for a school that already has one. No network."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from email_finder.cache import Cache  # noqa: E402
from email_finder.engine import Engine, Finding, Row, _Job  # noqa: E402
from email_finder.google_free import GoogleFreeSearch  # noqa: E402
from email_finder.search import Result  # noqa: E402
from email_finder.worker import (  # noqa: E402
    MAX_ADDRESSES_PER_SCHOOL,
    MAX_EMAIL_LIST_CHARS,
    address_list,
    to_result,
    to_row,
)


class _Fetcher:
    use_browser = False

    async def get(self, url):
        return None

    async def render(self, url):
        return None


class _Domains:
    async def accepts_mail(self, domain):
        return True


class _Brave:
    enabled = True

    def __init__(self):
        self.queries = []

    async def search(self, q, country="US"):
        self.queries.append(q)
        return []


class _Google:
    enabled = True

    def __init__(self, results=(), spare=True):
        self.results, self.spare = list(results), spare
        self.queries = []

    def has_spare(self):
        return self.spare

    async def search(self, q, country="US"):
        self.queries.append(q)
        return self.results

    async def business_profile(self, q, country="US"):
        return None


ROW = dict(title="Tiger Dojo", address="1 Main St, Austin, TX 78701", phone="+1 512 921 4950",
           website="https://tigerdojo.com")
LISTING = Result("https://www.martialartsguide.org/schools/tiger-dojo", "Tiger Dojo - Austin, TX",
                 "Tiger Dojo in Austin. Write to info@tigerdojo.com or contact the owner: owner@tigerdojo.com",
                 provider="google-web")


def test_deepen_searches_the_known_address_first_and_finds_the_others():
    google, brave = _Google([LISTING]), _Brave()
    engine = Engine(_Fetcher(), brave, _Domains(), google=google, google_mode="bare")  # type: ignore[arg-type]
    finding = asyncio.run(engine.deepen(Row(**ROW, known_emails=["Info@TigerDojo.com"])))
    # The address on file is the best query there is, so it goes first.
    assert google.queries[0] == '"info@tigerdojo.com"'
    assert "owner@tigerdojo.com" in finding.emails
    # A row with an address on file never pays for search.
    assert brave.queries == [] and finding.searches == 0
    result = to_result("r1", finding, "lease", "DEEPEN", ["Info@TigerDojo.com"])
    assert result["status"] == "FOUND" and result["mode"] == "DEEPEN"
    assert result["email"] == "owner@tigerdojo.com"  # only what the row didn't have


def test_deepen_never_pays_for_search_for_a_row_with_an_address():
    brave = _Brave()
    engine = Engine(_Fetcher(), brave, _Domains())  # type: ignore[arg-type]  # free Google off
    finding = asyncio.run(engine.deepen(Row(**ROW, known_emails=["info@tigerdojo.com"])))
    assert brave.queries == []
    # Not "search not configured": the row has an address and needs no paid search.
    assert finding.research_complete is True
    # The same row with nothing on file does pay (the control).
    asyncio.run(engine.find(Row(**ROW)))
    assert brave.queries


def test_deepen_reads_everything_even_when_the_engine_stops_at_the_first_address():
    engine = Engine(_Fetcher(), _Brave(), _Domains(), collect="first")  # type: ignore[arg-type]
    assert _Job(engine, Row(**ROW), deepen=True).collect_all
    assert not _Job(engine, Row(**ROW)).collect_all


def test_deepen_leaves_free_google_to_schools_with_nothing_once_the_day_runs_low():
    engine = Engine(_Fetcher(), _Brave(), _Domains(), google=_Google(spare=False))  # type: ignore[arg-type]
    assert not _Job(engine, Row(**ROW, known_emails=["info@tigerdojo.com"]), deepen=True)._google_first()
    engine = Engine(_Fetcher(), _Brave(), _Domains(), google=_Google(spare=True))  # type: ignore[arg-type]
    assert _Job(engine, Row(**ROW, known_emails=["info@tigerdojo.com"]), deepen=True)._google_first()


def test_google_keeps_part_of_the_day_for_rows_with_nothing(tmp_path):
    google = GoogleFreeSearch(Cache(tmp_path / "c.db"), daily_limit=10)
    for _ in range(5):
        assert google.cache.reserve("google-web", 10)
    assert google.has_spare()
    assert google.cache.reserve("google-web", 10)
    assert not google.has_spare()  # 6 of 10 used: the last 4 wait for empty rows


def test_an_address_on_file_names_the_school_domain_when_there_is_no_website():
    row = Row(title="Tiger Dojo", known_emails=["owner@tigerdojo.com", "tiger@gmail.com"])
    job = _Job(Engine(_Fetcher(), _Brave(), _Domains()), row, deepen=True)  # type: ignore[arg-type]
    assert job.own_domains == {"tigerdojo.com"}
    # A page that publishes a known address is about this school.
    assert job._search_identity("Contact: owner@tigerdojo.com")


def test_the_worker_hands_deepen_its_known_addresses():
    row = to_row({"title": "Tiger Dojo", "knownEmails": ["info@tigerdojo.com", 7, None]})
    assert row.known_emails == ["info@tigerdojo.com"]
    assert to_row({"title": "Tiger Dojo"}).known_emails == []


def test_deepen_reports_nothing_new_as_not_found_with_a_reason():
    finding = Finding(email="info@tigerdojo.com", emails=["info@tigerdojo.com"], email_type="business",
                      method="Website contact page")
    result = to_result("r1", finding, "lease", "DEEPEN", ["INFO@tigerdojo.com"])
    assert result["status"] == "NOT_FOUND" and result["email"] is None and result["method"] is None
    assert result["notes"].startswith("No address beyond the 1 already on file")
    # A contact form is no news for a school that has an address.
    form_only = Finding(contact_form_url="https://tigerdojo.com/contact")
    assert to_result("r1", form_only, "lease", "DEEPEN", ["info@tigerdojo.com"])["status"] == "NOT_FOUND"
    # Deferred research stays deferred while it has found nothing new.
    waiting = Finding(retry_after=1800, research_complete=False)
    assert to_result("r1", waiting, "lease", "DEEPEN", ["info@tigerdojo.com"])["status"] == "RETRY"


def test_address_lists_are_whole_addresses_within_the_column_and_the_cap():
    many = [f"coach{i}@a-rather-long-martial-arts-school-domain.com" for i in range(60)]
    kept, dropped = address_list(many + ["COACH1@a-rather-long-martial-arts-school-domain.com"])
    assert len(kept) == MAX_ADDRESSES_PER_SCHOOL
    assert len(", ".join(kept)) <= MAX_EMAIL_LIST_CHARS
    assert kept == many[:MAX_ADDRESSES_PER_SCHOOL]  # best first, each once
    assert dropped == many[MAX_ADDRESSES_PER_SCHOOL:]
    long_ones = [("x" * 60) + f"{i}@school.com" for i in range(40)]
    kept, dropped = address_list(long_ones)
    assert len(", ".join(kept)) <= MAX_EMAIL_LIST_CHARS and kept and all(k in long_ones for k in kept)
    assert address_list(["a@x.com", "b@x.com"], known=["A@X.com"]) == (["b@x.com"], [])


def test_an_email_result_notes_the_addresses_left_out():
    many = [f"coach{i}@dojo.com" for i in range(MAX_ADDRESSES_PER_SCHOOL + 2)]
    result = to_result("r1", Finding(email=many[0], emails=many), "lease")
    assert result["status"] == "FOUND"
    assert result["email"].split(", ") == many[:MAX_ADDRESSES_PER_SCHOOL]
    assert "2 more address(es) left out" in result["notes"]


def test_collecting_every_address_runs_every_free_google_query():
    """A strong owner address used to end the free Google strategies early
    even when every address was wanted; the street-address query is the last."""
    owner = Result("https://www.usadojo.com/schools/tiger-dojo", "Tiger Dojo - Austin, TX",
                   "Tiger Dojo, Austin. Owner and head instructor John Smith: john@tigerdojo.com",
                   provider="google-web")
    google = _Google([owner])
    engine = Engine(_Fetcher(), _Brave(), _Domains(), google=google, google_mode="all")  # type: ignore[arg-type]
    asyncio.run(engine.find(Row(**ROW)))
    assert any(q.startswith('"1 Main St"') for q in google.queries)
