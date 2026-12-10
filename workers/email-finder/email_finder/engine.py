"""Find the best email for one school row: the decision maker's if possible.

Strategy, cheapest first, stopping once a decision maker's address is solid:
  1. The school's website: home, contact, about/team/instructor pages,
     privacy/terms (often carry an address); JavaScript-only pages are
     rendered in headless Chrome.
     - Cloudflare-obfuscated emails are decoded automatically.
     - Math-challenge reveals: if a page gates the email behind "Solve 3+4",
       the engine calculates the answer, types it into the input field, and
       re-reads the page.
  2. Search for the school by name + town: snippets frequently quote the
     email from Google/Facebook/Instagram/directory listings; finds the
     website when the sheet has none (or only a Facebook page).
     When there's nothing to go on (no website, no Facebook/Instagram,
     nothing from a listing), every search runs on free Google first
     (google_free.py, GOOGLE-FREE-SEARCH.txt), plus Google-only queries
     (free-mail addresses, the phone number, owner mentions, the street).
     Brave keys are used only if that finds no address or Google is paused.
  3. Logged-in Facebook and Instagram profile scraping (uses the user's
     own Chrome profile — already signed in).  FB About/Contact Info tab,
     IG bio + Contact button dropdown.
  4. Martial-arts directories, federations and tournament/team listings for
     the school's style and country (email-hunt.txt), read when public.
  5. Last resort: if only a contact form was found, record it.

Every address is checked (syntax + domain mail servers), then scored with
spaCy's view of who it belongs to.
"""

from __future__ import annotations

import asyncio
import logging
import math
import re
from datetime import datetime, timezone, timedelta
from dataclasses import dataclass, field
from urllib.parse import parse_qs, urlsplit

import tldextract
from rapidfuzz import fuzz

from . import nlp
from .nlp import context_score_delta
from .extract import Candidate, PageInfo, _is_profile, contact_like_links, emails_in_text, parse_page
from .fetch import Fetcher, instagram_profile_url
from .google_free import GoogleBlocked, GoogleFreeSearch, GoogleUnavailable
from .search import BraveSearch, Result, SearchBudgetExhausted, SearchUnavailable
from .sources import (
    FEDERATION_SITES_BY_STYLE,
    FEDERATION_SITES_GENERAL,
    FREE_MAIL_DOMAINS,
    LINK_IN_BIO_HOSTS,
    PLATFORM_HOSTS,
    SNIPPET_ONLY_HOSTS,
    SOCIAL_HOSTS,
    NO_EMAIL_HOSTS,
    VENDOR_HOSTS,
    directory_sites,
    host_matches,
)
from .validate import DomainChecker, DnsUnavailable, plausible
from .scoring import ScoreWeights, load_weights
from .social import (PROFILE_HOSTS, SIGNED_IN_HOSTS, candidate_handles,
                     is_profile as social_is_profile, normalise as social_normalise,
                     platform_of as social_platform_of)

log = logging.getLogger(__name__)
_extract = tldextract.TLDExtract(suffix_list_urls=(), cache_dir=None)
_nlp_lock = asyncio.Lock()

UK_POSTCODE = re.compile(r"\b([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})\b", re.I)
US_STATE_ZIP = re.compile(r",?\s*\b([A-Z]{2})\s+(\d{5})(?:-\d{4})?\s*$")
# Austria writes a four-digit postcode before the town ("1230 Wien"), and a row
# that comes from a Google Maps export ends its address with the country name.
AUSTRIA_ADDRESS = re.compile(
    r"\bAustria\b|\bÖsterreich\b|\b\d{4}\s+(?:Wien|Graz|Linz|Salzburg|Innsbruck|Klagenfurt)\b", re.I
)
GENERIC_TITLE_WORDS = {
    "the", "and", "of", "in", "at", "for", "&", "martial", "arts", "art", "academy", "club", "school",
    "studio", "dojo", "gym", "centre", "center", "karate", "taekwondo", "jiu", "jitsu", "jiujitsu",
    "bjj", "kung", "fu", "mma", "kickboxing", "boxing", "judo", "self", "defense", "defence", "fitness",
    "training", "team", "kids", "family", "llc", "ltd", "inc", "tkd", "muay", "thai", "krav", "maga",
}
LISTING_WORDS = (
    "directory", "dojos", "yell", "chamber", "listing", "local", "map", "find", "near",
    "biz", "business", "places", "guide", "review", "top10", "best", "dotuk", "cylex", "hotfrog",
)
LISTING_PATH = re.compile(r"/(details?|listing|listings|biz|place|places|business|company|companies|profile)/", re.I)
DESIGNER_CONTEXT = re.compile(
    r"(web ?site|web design|designed|developed|built|powered|created|hosted|seo|marketing) by|"
    r"design(s|ed)? by|agency|web ?master",
    re.I,
)
SOURCE_BASE = {"mailto": 40, "app-contact": 40, "jsonld": 38, "cf_decode": 36, "text": 34, "spelled": 34, "snippet": 26, "directory": 24}

# A bare row whose free Google pass couldn't answer (the browser was slow or
# torn down) waits this long and is researched again; Brave is not paid for it.
RETRY_WHEN_GOOGLE_STALLS = 600
# A known profile the phone couldn't read (busy, limited for the day, restarting)
# waits this long instead of being closed as "no address here".
RETRY_WHEN_PHONE_UNAVAILABLE = 1800
# google_free.py's wording when free search is paused after Google refused.
PAUSED = re.compile(r"paused|resumes in", re.I)

# Google Forms host patterns
GOOGLE_FORMS_HOSTS = ("docs.google.com", "forms.gle")

# Selectors and patterns for math-challenge reveal
MATH_INPUT_SELECTORS = [
    "input[name*='answer']",
    "input[name*='captcha']",
    "input[name*='math']",
    "input[name*='sum']",
    "input[placeholder*='answer']",
    "input[type='text']",  # generic fallback
]


@dataclass
class Row:
    title: str
    website: str = ""
    address: str = ""
    phone: str = ""
    category: str = ""
    facebook: str = ""
    instagram: str = ""
    shared_domain_count: int = 1
    # Deepen rows: the addresses the sheet already has for this school.
    known_emails: list[str] = field(default_factory=list)
    # Phone Hunter rows: the numbers the sheet already has, in E.164 (its own
    # phoneNumber plus whatever morePhoneNumbers holds). The hunt reports only
    # numbers beyond these.
    known_phones: list[str] = field(default_factory=list)
    # Phone Hunter rows: the country the sheet's own number belongs to.
    country: str = ""


@dataclass
class Finding:
    email: str | None = None
    email_type: str | None = None  # decision-maker | business | staff
    confidence: int = 0
    source_url: str | None = None
    decision_maker: str | None = None  # "Name (role)"
    contact_form_url: str | None = None
    notes: list[str] = field(default_factory=list)
    searches: int = 0
    retry_after: int | None = None
    research_complete: bool = True
    # How the chosen address was found, in words (shown on the Dial page).
    method: str | None = None
    # Verified details for the sheet's empty cells: websiteUrl, phoneNumber,
    # facebookUrl, instagramUrl, youtubeUrl, twitterUrl, linkedinUrl, tiktokUrl.
    enrichment: dict[str, str] = field(default_factory=dict)
    # All validated email addresses found for this school, best first.
    # The primary `email` field holds the highest-scored address; `emails`
    # holds every address that passed DNS validation and scoring minimum,
    # comma-separated when written to the sheet.
    emails: list[str] = field(default_factory=list)
    # What the school publishes about itself (programmes, instructors, the
    # timetable, events, offers, age). Profile mode fills it; the API turns it
    # into the three personalised sentences in the Status cell.
    profile: dict | None = None
    # Phone Hunter: the numbers found beyond the ones the row has (national
    # digits, best first). The API writes them into morePhoneNumbers as E.164.
    phones: list[str] = field(default_factory=list)

    @property
    def status(self) -> str:
        if self.email:
            return "FOUND"
        return "CONTACT_FORM" if self.contact_form_url else "NOT_FOUND"


@dataclass
class _Scored:
    email: str
    score: int
    kind: str
    url: str
    person: nlp.Person | None = None
    source: Candidate | None = None  # the strongest sighting of the address


class Engine:
    def __init__(self, fetcher: Fetcher, search: BraveSearch, domains: DomainChecker, max_site_pages: int = 8,
                 *, scoring: ScoreWeights | None = None, people_executor=None,
                 google: GoogleFreeSearch | None = None, google_mode: str = "bare", galaxy=None,
                 collect: str = "all"):
        self.fetcher = fetcher
        # "all": every free source is read even after the first address, so a
        # school's every published address is collected; "paid" adds paid search
        # for rows that already have one; "first" stops at the first good address.
        self.collect = collect if collect in ("all", "paid", "first") else "all"
        self.search = search
        # The user's Galaxy A20e (android.Galaxy): the real Meta apps as a backup.
        self.galaxy = galaxy
        # Free Google before Brave: "bare" rows only (default), "all" rows, or "off".
        self.google = google
        self.google_mode = google_mode
        self.domains = domains
        self.max_site_pages = max_site_pages
        self.scoring = scoring if scoring is not None else load_weights()
        self.people_executor = people_executor

    @property
    def collect_all(self) -> bool:
        return self.collect in ("all", "paid")

    async def find(self, row: Row) -> Finding:
        job = _Job(self, row)
        try:
            return await job.run()
        except Exception as err:  # noqa: BLE001
            log.exception("row failed: %s", row.title)
            return Finding(notes=[f"error: {err}"])

    async def enrich(self, row: Row) -> Finding:
        """Enrichment mode: hunt the row's social profile URLs, nothing else.

        The email finder stops as soon as it has an address; this keeps going
        until every platform it can has been tried, because the sheet's
        facebook/instagram/youtube/twitter/linkedin/tiktok columns are the goal.
        No address validation, no people lookup, no contact-form work: those are
        the expensive parts of `find()` and play no part in filling those cells.
        """
        job = _Job(self, row, social_only=True)
        try:
            return await job.run()
        except Exception as err:  # noqa: BLE001
            log.exception("enrichment failed: %s", row.title)
            return Finding(notes=[f"error: {err}"])

    async def deepen(self, row: Row) -> Finding:
        """Deepen: more addresses for a school that already has some.

        The address hunt with every free source read to the end, whatever
        EMAIL_FINDER_COLLECT says, seeded with the addresses on file
        (`row.known_emails`): a free Google search for them finds the pages that
        publish them, which tend to list the school's other inboxes too. Those
        addresses count as "already has one" wherever the hunt spends something
        scarce, so paid search runs only with EMAIL_FINDER_COLLECT=paid, the
        Galaxy only while it has lookups to spare and free Google only while the
        day's searches have room for schools with no address at all. Returns
        every address found; the worker reports the new ones.
        """
        job = _Job(self, row, deepen=True)
        try:
            return await job.run()
        except Exception as err:  # noqa: BLE001
            log.exception("deepen failed: %s", row.title)
            return Finding(notes=[f"error: {err}"])

    async def phones(self, row: Row) -> Finding:
        """Phone Hunter: the numbers the school publishes beyond its listing's.

        The sheet's phoneNumber column is the number Google's Business Profile
        carries; schools publish more (a front desk, the owner's mobile, a second
        branch, a WhatsApp line), and those go into the tab's morePhoneNumbers
        column, at most ten per cell. phones.py does the hunting: the school's own
        tap-to-call links and structured data, its Facebook/Instagram profiles,
        free Google and then Brave searches, business listings, and the style
        federations and associations that list member schools. Every number is
        scored by where it was found, checked against the numbers the row has and
        returned best first.
        """
        from .phones import PhoneHunt  # the email path's import cost stays flat

        try:
            result = await PhoneHunt(self, row).run()
        except Exception as err:  # noqa: BLE001
            log.exception("phone hunt failed: %s", row.title)
            return Finding(notes=[f"error: {err}"])
        log.info("Phone hunt: %d number(s) for %s (%s)", len(result.phones), row.title,
                 result.method or "no source")
        return Finding(
            phones=result.phones,
            method=result.method,
            source_url=result.source_url,
            notes=result.notes,
            research_complete=result.research_complete,
            retry_after=result.retry_after,
        )

    async def profile(self, row: Row) -> Finding:
        """What the school publishes about itself: programmes, staff, timetable.

        Profile mode. The facts become the three sentences in the Status cell
        after a call, so this reads what a visitor reads: the site's home page
        and its class/about/contact pages, and the Facebook or Instagram profile
        when the site has no programmes of its own. Pages come from the same
        cache the address hunt fills, so a tab it already researched costs no
        requests. No addresses, forms or searches: this pass writes no sheet
        column, it only fills the row's profile.
        """
        from .profile import extract  # spaCy only when a profile is asked for

        pages: list[tuple[str, str]] = []
        read: list[str] = []

        async def read_page(url: str) -> PageInfo | None:
            page = await self.fetcher.get(url)
            if page is None or page.blocked or not page.html:
                return None
            info = parse_page(page.final_url or url, page.html)
            if len(info.text.strip()) < 400 and self.fetcher.use_browser:
                # A JavaScript-only site hands a plain request an empty shell;
                # the browser render is what a visitor actually sees.
                rendered = await self.fetcher.render(page.final_url or url)
                if rendered and rendered.html and not rendered.blocked:
                    info = parse_page(rendered.final_url or url, rendered.html)
            if info.text.strip():
                pages.append((url, info.text))
                read.append(url)
            return info

        site = row.website.strip()
        info = await read_page(site) if site else None
        if info is not None:
            for url in self._profile_links(info, site):
                await read_page(url)
        facts = extract(pages, title=row.title, category=row.category)
        if not facts.facts() and (row.facebook or row.instagram):
            # The social profile is the last resort: it costs one of the day's
            # social lookups, so it is only spent when the site said nothing.
            for url in (row.facebook, row.instagram):
                if not url:
                    continue
                page = (await self.fetcher.fetch_fb_profile(url) if "facebook" in url.lower()
                        else await self.fetcher.fetch_ig_profile(url))
                if page is None or page.blocked or not page.html:
                    continue
                text = parse_page(page.final_url or url, page.html).text
                if text.strip():
                    pages.append((url, text))
                    read.append(url)
            facts = extract(pages, title=row.title, category=row.category)
        if not read:
            return Finding(notes=["No page with text could be read for this row"],
                           research_complete=True)
        notes = [f"Read {len(read)} page(s)"] if facts.facts() else [
            "Nothing specific about programmes, staff or the timetable on the pages read"]
        log.info("Profile: %d programme(s), %d instructor(s), %d day(s) from %d page(s) for %s",
                 len(facts.programs), len(facts.instructors), len(facts.days), len(read), row.title)
        return Finding(profile=facts.to_dict() if facts.facts() else None,
                       notes=notes, research_complete=True)

    def _profile_links(self, info: PageInfo, site: str, limit: int = 4) -> list[str]:
        """Same-site pages that hold programmes and timetables, best first."""
        host = _host(site)
        wanted = re.compile(
            r"class|program|timetable|schedule|lesson|course|junior|kids|adult|beginner|"
            r"about|instructor|team|coach|staff|contact", re.I)
        scored: list[tuple[int, str]] = []
        seen: set[str] = set()
        for link, anchor in info.links:
            parts = urlsplit(link)
            if parts.netloc.lower().removeprefix("www.") != host or link in seen:
                continue
            if re.search(r"\.(pdf|jpg|jpeg|png|gif|zip|mp4|docx?)$", parts.path, re.I):
                continue
            seen.add(link)
            hay = f"{parts.path} {anchor}"
            if not wanted.search(hay):
                continue
            score = 0
            if re.search(r"timetable|schedule|class|program|lesson|course", hay, re.I):
                score += 5
            if re.search(r"about|team|instructor|coach|staff|junior|kids|adult", hay, re.I):
                score += 3
            if re.search(r"contact", hay, re.I):
                score += 1
            scored.append((score, link))
        scored.sort(key=lambda item: -item[0])
        return [link for _, link in scored[:limit]]


class _Job:
    def __init__(self, engine: Engine, row: Row, social_only: bool = False,
                 deepen: bool = False) -> None:
        self.e = engine
        self.row = row
        # Deepen (Engine.deepen): the row already has addresses; find the rest.
        self.deepen = deepen
        self.known: set[str] = {e.strip().lower() for e in (getattr(row, "known_emails", None) or [])
                                if "@" in (e or "")}
        # Enrichment mode (Engine.enrich): fill the sheet's social columns and
        # nothing else, so the address hunt, its DNS work and its people lookup
        # are all skipped.
        self.social_only = social_only
        self.country = (
            "GB"
            if row.phone.replace(" ", "").startswith("+44") or UK_POSTCODE.search(row.address)
            else "AT"
            if row.phone.replace(" ", "").startswith("+43") or AUSTRIA_ADDRESS.search(row.address)
            else "US"
        )
        # The country-signed national form: the row's own number is what every
        # quoted search and every "is this the school's number" check compares to.
        from .phones import national_digits  # deferred: phones imports this module

        self.phone_digits = national_digits(row.phone, self.country) or re.sub(r"\D", "", row.phone)
        self.town, self.street = _locality(row.address, self.country)
        self.tokens = _title_tokens(row.title)
        self.phone_digits = re.sub(r"\D", "", row.phone)[-10:]
        self.candidates: list[Candidate] = []
        self.pages: list[PageInfo] = []
        self.snippet_texts: list[str] = []
        self.social: set[str] = {u for u in (row.facebook, row.instagram) if u}
        self.forms: list[str] = []
        self.site_host: str | None = None
        self.site_domain: str | None = None
        self.site_is_schools = False
        self._persons_cache: list[nlp.Person] = []
        self._people_blob: str | None = None
        self.own_domains: set[str] = set()
        if row.website and not host_matches(_host(row.website), SOCIAL_HOSTS | LINK_IN_BIO_HOSTS):
            self.own_domains.add(_registered(_host(row.website)))
        elif self.known:
            # No website of its own: an address on file at a non-free-mail
            # domain says which domain is the school's.
            for email in self.known:
                domain = email.split("@", 1)[1]
                if domain not in FREE_MAIL_DOMAINS:
                    self.own_domains.add(_registered(domain))
        self.finding = Finding()
        # Search engine that led to a site, profile or listing (see _origin_key).
        self.discovered_by: dict[str, str] = {}
        self._free_only = False  # searches go to free Google only (the Google pass)
        self._google_blocked = False
        self._cse_answered = False  # the user's Programmable Search Engine found this school
        self._panel_used = False  # a Google Business Profile matched this row
        self._google_answered = False  # free Google replied (a result or "none")
        self._google_stalled = False  # free Google couldn't answer this row
        self._google_stall_logged = False
        self._scraped: set[str] = set()
        self._all_validated: list[str] = []  # all addresses that passed DNS + scoring

    @property
    def collect_all(self) -> bool:
        """Read every source to the end: the engine's collect mode, or Deepen."""
        return self.deepen or self.e.collect_all

    def _sheet_is_bare(self) -> bool:
        """The sheet row itself has nothing to go on: no website of its own and
        no Facebook/Instagram (a link-in-bio page counts as nothing to go on)."""
        if self.row.facebook or self.row.instagram:
            return False
        site = (self.row.website or "").strip()
        return not site or host_matches(_host(site), SOCIAL_HOSTS | LINK_IN_BIO_HOSTS)

    # ── orchestration ─────────────────────────────────────────────────────────

    async def run(self) -> Finding:
        if self.social_only:
            finding = await self._run_enrichment()
            self._finalize_enrichment()
            return finding
        finding = await self._run()
        self._finalize_enrichment()
        return finding

    def _finalize_enrichment(self) -> None:
        """The details reported for the sheet's empty cells, once the row is done."""
        f = self.finding
        # Profiles the school's own website links to.
        if self.site_is_schools and self.site_host:
            for info in self.pages:
                if _host(info.url) == self.site_host:
                    for link in sorted(info.social):
                        platform = social_platform_of(link)
                        if platform:
                            f.enrichment.setdefault(PROFILE_COLUMNS[platform], link)
        if self.social_only:
            # Enrichment mode owns the social columns: the user asked for found
            # URLs to be written even where a cell already holds one, so nothing
            # is dropped here. Only the details it does not hunt are filtered.
            for column, have in (("websiteUrl", self.row.website), ("phoneNumber", self.row.phone)):
                if have:
                    f.enrichment.pop(column, None)
            return
        # Never report what the sheet already has.
        for column, have in (("websiteUrl", self.row.website), ("phoneNumber", self.row.phone),
                             ("facebookUrl", self.row.facebook), ("instagramUrl", self.row.instagram)):
            if have:
                f.enrichment.pop(column, None)

    # ── enrichment mode ───────────────────────────────────────────────────────

    async def _run_enrichment(self) -> Finding:
        """Every method that can name a school's social profile, cheapest first.

        Each method feeds `self.finding.enrichment`; a method that finds nothing
        is not an error. The row is `research_complete = False` only when a
        method that would normally answer was unavailable (Google blocked, the
        phone busy), so a later attempt picks the row up again.
        """
        found = self.finding.enrichment
        for method in (
            self._enrich_business_profile,
            self._enrich_own_site,
            self._enrich_web_search,
            self._enrich_phone_discovery,
        ):
            try:
                await method()
            except (GoogleBlocked, GoogleUnavailable) as err:
                log.info("Enrichment method %s skipped (%s)", method.__name__, err)
                self.finding.research_complete = False
                continue
            except Exception as err:  # noqa: BLE001 - one method must not sink the row
                log.warning("Enrichment method %s failed: %s", method.__name__, err)
                continue
            if self._enrichment_goal_met():
                break
        for link in list(self.social):
            self._record_social(link)
        self.finding.notes.append(
            "social: " + (", ".join(sorted(found)) if found else "none found")
        )
        self.finding.research_complete = self.finding.research_complete and True
        return self.finding

    def _enrichment_goal_met(self) -> bool:
        """Stop early once every platform a school realistically has is filled.

        Facebook and Instagram are near-universal for these schools; the other
        four are a bonus. Once both of the universal ones are known, paying for
        more searches is not worth it.
        """
        return bool(self.finding.enrichment.get("facebookUrl")
                    and self.finding.enrichment.get("instagramUrl"))

    def _record_social(self, url: str) -> None:
        """Store one found profile under its sheet column, best value wins."""
        platform = social_platform_of(url)
        if not platform:
            return
        column = PROFILE_COLUMNS[platform]
        clean = social_normalise(url)
        if not clean:
            return
        existing = self.finding.enrichment.get(column)
        # An existing value is only replaced by a profile on the canonical host
        # (never by a share/tracking URL).
        if not existing:
            self.finding.enrichment[column] = clean

    async def _enrich_business_profile(self) -> None:
        """Google's own Business Profile panel: the pages the school registered."""
        google = self.e.google
        if google is None or not google.enabled or self.e.google_mode == "off" or self._google_blocked:
            return
        queries = [self.row.title] + ([f"{self.row.title} {self.row.address}"] if self.row.address else [])
        for query in queries:
            panel = await google.business_profile(query, country=self.country)
            if panel and self._panel_matches(panel):
                await self._use_panel(panel)
                return

    async def _enrich_own_site(self) -> None:
        """The school's own website, whose footer carries its social links."""
        site = (self.row.website or "").strip()
        if not site:
            # No site in the sheet: let the business profile name one first.
            site = (self.finding.enrichment.get("websiteUrl") or "").strip()
        if not site:
            return
        host = _host(site)
        if host_matches(host, SIGNED_IN_HOSTS["facebook"] | SIGNED_IN_HOSTS["instagram"]):
            self._record_social(site)
            return
        if host_matches(host, LINK_IN_BIO_HOSTS):
            await self._crawl_link_page(site)
            return
        await self._crawl_site(site)
        for info in self.pages:
            for link in info.social:
                self._record_social(link)

    async def _enrich_web_search(self) -> None:
        """One query per platform the sheet still has empty."""
        wanted = [p for p in ENRICH_QUERY_ORDER
                  if not self.finding.enrichment.get(PROFILE_COLUMNS[p])]
        if not wanted:
            return
        where = self.town or self.street or ""
        for platform in wanted:
            hosts = " OR ".join(f"site:{h}" for h in sorted(PROFILE_HOSTS[platform])[:2])
            results = await self._query(f'"{self.row.title}" {where} ({hosts})'.strip())
            for r in results:
                if social_platform_of(r.url) == platform and social_is_profile(r.url):
                    self._record_social(r.url)
            if self._enrichment_goal_met():
                return

    async def _enrich_phone_discovery(self) -> None:
        """The Galaxy A20e: open guessed and searched profiles in the real app.

        The phone is the last resort because it is slow and rate-limited (see
        android.py), but it is also the only method that can confirm a profile
        the web never surfaced. Instagram guesses are checked against the
        profile's own text; the phone reads the bio rather than trusting the URL.
        """
        galaxy = self.e.galaxy
        if galaxy is None:
            return
        if _phone_wait_seconds(galaxy, "instagram"):
            # Paused, or out of lookups for the day: every lookup below would be
            # refused in turn, so none is queued behind the phone's lock.
            self.finding.research_complete = False
            self.finding.notes.append("Galaxy A20e paused or out of lookups for social discovery")
            return
        if not await galaxy.available():
            self.finding.research_complete = False
            self.finding.notes.append("Galaxy A20e not available for social discovery")
            return
        # 1. Profiles the earlier methods already named. Those links are the
        #    row's answer already, so the phone refusing must not hold the row
        #    back: it did, and found links went unwritten for hours while the row
        #    was researched again every half hour. All the app can still add is
        #    the number on Instagram's Contact sheet (this mode writes no
        #    address), so a profile is only opened while the row has no number.
        if not (self.row.phone or self.finding.enrichment.get("phoneNumber")):
            for url in sorted(self.social):
                if social_platform_of(url) != "instagram":
                    continue
                before = dict(self.finding.enrichment)
                await self._galaxy_lookup("instagram", url, optional=True)
                for column, value in self.finding.enrichment.items():
                    if column not in before:
                        log.info("Galaxy A20e confirmed %s for %s", column, self.row.title)
                if self._enrichment_goal_met():
                    return
        # 2. Guessed Instagram handles, confirmed by reading the profile.
        if not self.finding.enrichment.get("instagramUrl"):
            for handle in candidate_handles(self.row.title, self.row.website):
                url = f"https://www.instagram.com/{handle}/"
                await self._galaxy_lookup("instagram", url, must_match=True)
                if self.finding.enrichment.get("instagramUrl"):
                    return

    async def _run(self) -> Finding:
        # The default first step: the school's Google Business Profile, for its
        # own website, phone and social pages, verified against the row.
        if not all((self.row.website, self.row.phone, self.row.facebook, self.row.instagram)):
            await self._google_business_profile()
        site = self.row.website.strip()
        host = _host(site)
        if site and host_matches(host, SOCIAL_HOSTS):
            self.social.add(site)
        elif site and host_matches(host, LINK_IN_BIO_HOSTS):
            await self._crawl_link_page(site)
        elif site and _is_listing(site):
            self.own_domains.discard(_registered(host))
            await self._read_directory_page(site)
        elif site:
            await self._crawl_site(site)

        best = await self._decide()
        if (not best or self.collect_all) and self._panel_used and self.social:
            # The profiles its Business Profile lists, before any paid search.
            # Collecting every address, they are read even when the site had one:
            # the owner's own inbox is often only on Facebook or Instagram.
            await self._scrape_social_profiles()
            best = await self._decide()
        free_route = self._google_first()
        if free_route:
            # One free pass, then: an answer is used, and a failure of ours is
            # deferred rather than paid for. Every query in the row has then been
            # asked of Google before any Brave credit is considered.
            best = await self._google_pass()
            if (not best or self.collect_all) and self.social:
                # Profiles Google turned up are read before paying for a search.
                await self._scrape_social_profiles()
                best = await self._decide()
            if not best and self._google_stalled and not self._google_answered and not self._google_blocked:
                # Free Google never managed to answer (a slow load or a
                # torn-down browser). These rows exist to be served by the free
                # pass, so the row waits for it rather than spending Brave
                # credits here; the next run retries Google first.
                self.finding.research_complete = False
                self.finding.retry_after = RETRY_WHEN_GOOGLE_STALLS
                await self._finish(best)
                return self.finding
        # Anything the free pass answered skips Brave: these rows exist to be
        # served before any credit is spent. A bare row whose free pass never got
        # an answer was already deferred above, so reaching here with no answer
        # means Google said "none" or refused. Paid search for a row that already
        # has an address only runs when collect is "paid".
        paid_extra = self.e.collect == "paid" and not free_route
        # Addresses on file (Deepen) count as having one: paid search for such a
        # row only runs when collect is "paid", like any row with an address.
        needs_paid = (not best and not self.known) or paid_extra
        if needs_paid and self.e.search.enabled and (
            not free_route or self._google_blocked or self._google_answered
        ):
            try:
                for stage in self._search_stages():
                    if (best and best.kind == "decision-maker" and best.score >= 85
                            and not self.collect_all):
                        break
                    await stage()
                    best = await self._decide()
            except (SearchBudgetExhausted, SearchUnavailable) as err:
                self.finding.research_complete = False
                now = datetime.now(timezone.utc)
                midnight = (now + timedelta(days=1)).replace(hour=0, minute=0, second=5, microsecond=0)
                self.finding.retry_after = min(86400, max(60, int((midnight - now).total_seconds()))) if isinstance(err, SearchBudgetExhausted) else 7200
                self.finding.notes.append(str(err))
        elif not best and not free_route and not self.known:
            self.finding.research_complete = False
            self.finding.notes.append("Search not configured; website-only research")

        if self.collect_all or not best or best.kind != "decision-maker":
            await self._scrape_social_profiles()
            best = await self._decide()

        await self._finish(best)
        return self.finding

    async def _google_business_profile(self) -> None:
        """The school's own Facebook/Instagram pages from its Google Business
        Profile: Google's panel lists the social pages the school added itself,
        the most accurate source there is. Searched by name, then by name and
        address when the first panel isn't clearly this school; a panel is only
        used when it matches the row's phone or address."""
        google = self.e.google
        if google is None or not google.enabled or self.e.google_mode == "off" or self._google_blocked:
            return
        queries = [self.row.title] + ([f"{self.row.title} {self.row.address}"] if self.row.address else [])
        for query in queries:
            try:
                panel = await google.business_profile(query, country=self.country)
            except GoogleBlocked as err:
                self._google_blocked = True
                log.info("Google Business Profile lookup skipped (%s)", err)
                return
            except GoogleUnavailable as err:
                log.info("Google Business Profile lookup failed (%s)", err)
                return
            if panel and self._panel_matches(panel):
                await self._use_panel(panel)
                return

    def _panel_matches(self, panel: dict) -> bool:
        name_ok = fuzz.token_set_ratio(self.row.title.lower(), (panel.get("name") or "").lower()) >= 85
        phone = re.sub(r"\D", "", panel.get("phone") or "")[-10:]
        phone_ok = bool(self.phone_digits) and len(phone) == 10 and phone == self.phone_digits
        address_ok = _same_address(self.row.address, panel.get("address") or "")
        return (name_ok and (phone_ok or address_ok)) or (phone_ok and address_ok)

    async def _use_panel(self, panel: dict) -> None:
        self._panel_used = True
        enrich = self.finding.enrichment
        if (panel.get("website") or "").startswith("http"):
            enrich.setdefault("websiteUrl", panel["website"])
        if panel.get("phone"):
            enrich.setdefault("phoneNumber", panel["phone"])
        for site, url in (panel.get("profiles") or {}).items():
            column = PROFILE_COLUMNS.get(site)
            if column:
                enrich.setdefault(column, instagram_profile_url(url) if site == "instagram"
                                  else url if "profile.php" in url else url.split("?")[0])
        found = []
        for site, url in (panel.get("profiles") or {}).items():
            if site == "instagram":
                url = instagram_profile_url(url)
            elif site == "facebook" and "profile.php" not in url:
                url = url.split("?")[0]
            else:
                continue
            self.social.add(url)
            self.discovered_by.setdefault(_origin_key(url), "google-business-profile")
            found.append(site)
        website = panel.get("website") or ""
        if website.startswith("http") and not self.site_host and not self.row.website:
            self.discovered_by.setdefault(_origin_key(website), "google-business-profile")
            await self._crawl_site(website)
            found.append("website")
        log.info("Google Business Profile matched %s: %s", self.row.title, ", ".join(found) or "no links")

    def _search_stages(self) -> list:
        stages = [self._search_general, self._search_social, self._search_cse,
                  self._search_directories, self._search_federations]
        # The no-website fallback, when the sheet row has no real site.
        has_real_site = bool(self.row.website) and not self.social
        if not has_real_site or not self.site_host:
            stages.append(self._search_no_website_fallback)
        return stages

    def _google_first(self) -> bool:
        """Free Google before the paid chain.

        In "bare" mode the free pass is for rows the sheet gave us nothing for.
        The old test looked only at what the engine had *already* collected, so a
        bare row stopped qualifying the moment its Google Business Profile
        supplied a website or a social page — exactly the rows that still have no
        address. Google is also what finds those pages in the first place, so a
        bare row now keeps its free pass even then, as long as the business
        profile has not already produced an address candidate. Every other row
        qualifies only when there is still nothing to go on, as before. In "all"
        mode every row gets the free pass. False whenever free Google is off, so
        a row is never left with no search at all.
        """
        google = self.e.google
        if google is None or not google.enabled or self.e.google_mode not in ("bare", "all"):
            return False
        if self.deepen:
            # Deepen rows search free Google too (the addresses on file are its
            # best queries), but only while the day's free searches keep room
            # for the schools that have no address at all.
            return google.has_spare()
        if self.e.google_mode == "all":
            return True
        if not (self.site_host or self.social or self.candidates):
            return True
        # A bare row keeps its free pass even after its business profile turned
        # up a website or a social page, because that is not an address and
        # Google is what surfaced those pages in the first place. An address
        # candidate (from the site crawl or a directory listing) ends it.
        return self._sheet_is_bare() and not self.candidates

    async def _google_pass(self) -> _Scored | None:
        """The Google-only queries, then every usual stage, all on free Google."""
        self._free_only = True
        self._google_answered = False
        self._google_stalled = False
        self._google_stall_logged = False
        best = None
        try:
            for stage in (self._search_google_strategies, *self._search_stages()):
                await stage()
                best = await self._decide()
                if self._google_blocked:
                    break
                if best and best.kind == "decision-maker" and best.score >= 85 and not self.collect_all:
                    break
        finally:
            self._free_only = False
        return best

    # ── website crawling ──────────────────────────────────────────────────────

    async def _crawl_site(self, url: str) -> None:
        if not url.startswith("http"):
            url = "https://" + url
        found_before = len(self.candidates)
        home = await self.e.fetcher.get(url)
        if not home:
            home = await self.e.fetcher.render(url)
        if not home:
            return
        if home.blocked and self.e.fetcher.use_browser:
            # Many bot walls answer plain HTTP with 403 but let a real browser in.
            rendered = await self.e.fetcher.render(url)
            if rendered and not rendered.blocked:
                home = rendered
        if home.blocked:
            self.finding.notes.append(f"Human verification required: {home.final_url}")
            return
        self.site_host = _host(home.final_url)
        self.site_domain = _registered(self.site_host)
        self.own_domains |= {self.site_domain, _registered(_host(url))}
        self.site_is_schools = self.row.shared_domain_count < 3 and (
            self._domain_matches_name(self.site_host) or self._header_names_school(home.html)
        )
        info = self._take(home.final_url, home.html, home.via)
        if len(info.text) < 300 and self.e.fetcher.use_browser:
            rendered = await self.e.fetcher.render(home.final_url)
            if rendered and not rendered.blocked:
                info = self._take(rendered.final_url, rendered.html, rendered.via)

        # Math challenge: try to resolve inline before crawling sub-pages
        if info.challenge and info.math_answer is not None and self.e.fetcher.use_browser:
            await self._resolve_math_challenge(home.final_url, info.math_answer)

        to_visit = contact_like_links(info, self.site_host, self.e.max_site_pages - 1)
        for guess in ("/contact", "/contact-us", "/about", "/about-us"):
            candidate = f"{urlsplit(home.final_url).scheme}://{urlsplit(home.final_url).netloc}{guess}"
            if len(to_visit) < self.e.max_site_pages - 1 and candidate not in to_visit:
                to_visit.append(candidate)
        for link in to_visit:
            page = await self.e.fetcher.get(link)
            if page and page.blocked:
                self.finding.notes.append(f"Human verification required: {page.final_url}")
            elif page:
                sub_info = self._take(page.final_url, page.html, page.via)
                # Resolve math challenges on sub-pages too
                if sub_info.challenge and sub_info.math_answer is not None and self.e.fetcher.use_browser:
                    await self._resolve_math_challenge(page.final_url, sub_info.math_answer)
            if not self.collect_all and self._has_strong_owner_email():
                break

        # Nothing from this site's plain HTML (other sources don't count): many
        # site builders only put the address on the page with JavaScript, so
        # render the contact page, then the homepage.
        if len(self.candidates) == found_before and self.e.fetcher.use_browser:
            contact = next((l for l in to_visit if re.search(r"contact", l, re.I)), None)
            for target in (contact, home.final_url):
                if not target:
                    continue
                rendered = await self.e.fetcher.render(target)
                if rendered and not rendered.blocked:
                    self._take(rendered.final_url, rendered.html, rendered.via)
                if len(self.candidates) > found_before:
                    break

    async def _crawl_found_site(self, url: str) -> None:
        before_state = (self.site_host, self.site_domain, self.site_is_schools, set(self.own_domains), set(self.social))
        before_pages, before_cands, before_forms = len(self.pages), len(self.candidates), len(self.forms)
        await self._crawl_site(url)
        text = " ".join(p.text for p in self.pages[before_pages:])
        digits = re.sub(r"\D", "", text)
        town = (self.town or "").lower()
        if (self.phone_digits and self.phone_digits in digits) or (town and town in text.lower()):
            return
        del self.pages[before_pages:], self.candidates[before_cands:], self.forms[before_forms:]
        self.site_host, self.site_domain, self.site_is_schools, self.own_domains, self.social = before_state

    async def _crawl_link_page(self, url: str) -> None:
        page = await self.e.fetcher.get(url)
        if not page:
            return
        info = self._take(page.final_url, page.html, page.via)
        for link, _ in info.links:
            h = _host(link)
            if host_matches(h, SOCIAL_HOSTS):
                self.social.add(link)
            elif not self.site_host and not host_matches(h, SNIPPET_ONLY_HOSTS | LINK_IN_BIO_HOSTS):
                await self._crawl_site(link)
                break

    def _take(self, url: str, html: str, via: str = "") -> PageInfo:
        info = parse_page(url, html)
        found_by = self.discovered_by.get(_origin_key(url), "")
        for c in info.candidates:
            c.via = via
            c.found_by = found_by
        self.pages.append(info)
        self.candidates.extend(info.candidates)
        self.social |= info.social
        self.forms.extend(info.forms)
        if info.challenge and info.math_answer is None:
            self.finding.notes.append(f"email hidden behind a challenge at {url} (check by hand)")
        return info

    def _has_strong_owner_email(self) -> bool:
        return any(nlp.classify_local(c.email.split("@")[0]) == "decision" for c in self.candidates)

    # ── math challenge resolver ───────────────────────────────────────────────

    async def _resolve_math_challenge(self, url: str, answer: int) -> None:
        page = await self.e.fetcher.reveal_math(url)
        if page and not page.blocked:
            self._take(page.final_url, page.html, page.via)

    # ── logged-in FB/IG social scraping ───────────────────────────────────────

    async def _scrape_social_profiles(self) -> None:
        """Facebook first, then Instagram in iPhone emulation.

        Instagram is the backup, never a dead end: when Facebook gives no
        address it is always tried (the profile from the sheet or search, else
        the Facebook page's handle on Instagram, used only if that profile
        names the school), and the website and link-in-bio pages the Instagram
        profile lists are read too.
        """
        urls = sorted(self.social)
        # Only real profiles: Meta's own pages (policy.php, privacy, login …) and
        # Facebook's share/reel/dialog paths turn up in search results and in
        # panels, and reading one wastes a page load and can park the phone on a
        # page that has nothing to do with the school.
        facebook = [u for u in urls
                    if host_matches(_host(u), {"facebook.com", "fb.com", "m.facebook.com"})
                    and _is_profile(u)][:3]
        instagram = list(dict.fromkeys(
            u for u in (instagram_profile_url(v) for v in urls
                        if host_matches(_host(v), {"instagram.com"}))
            if _is_profile(u)))[:3]
        for url in facebook:
            if url in self._scraped:
                continue
            self._scraped.add(url)
            page = await self.e.fetcher.fetch_fb_profile(url)
            if page and not page.blocked:
                self._take(page.final_url, page.html, page.via)
            else:
                if page:
                    self.finding.notes.append(f"Social login or human verification required: {url}")
                # Facebook resisted the browser (blocked, paused, out of page loads): the phone.
                # With an address already in hand that lookup is only nice to have.
                if await self._has_address():
                    galaxy = self.e.galaxy
                    if self.collect_all and galaxy is not None and galaxy.has_spare():
                        await self._galaxy_lookup("facebook", url, optional=True)
                    continue
                await self._galaxy_lookup("facebook", url)

        guessed: set[str] = set()
        if not instagram and not await self._has_address():
            for url in facebook:
                handle = _facebook_handle(url)
                if handle:
                    guess = f"https://www.instagram.com/{handle}/"
                    guessed.add(guess)
                    instagram.append(guess)
        links: list[str] = []
        on_phone: list[str] = []  # Instagram profiles for the Galaxy if the browser gets nowhere
        for url in instagram[:3]:
            if url in self._scraped:
                continue
            self._scraped.add(url)
            page = await self.e.fetcher.fetch_ig_profile(url)
            if page and page.blocked:
                self.finding.notes.append(f"Social login or human verification required: {url}")
                on_phone.append(url)
                continue
            if not page:
                on_phone.append(url)
                continue
            if url in guessed and not self._relevant(parse_page(page.final_url, page.html).text):
                log.info("Instagram %s isn't this school; not used", url)
                continue
            on_phone.append(url)
            self.social.add(url)
            info = self._take(page.final_url, page.html, page.via)
            links += [link for link in _profile_links(info) if link not in links]
        if links and (self.collect_all or not await self._decide()):
            await self._follow_profile_links(links)
        # A Facebook page the Instagram profile links to (one round, no further hops).
        for url in sorted(self.social - set(facebook) - self._scraped)[:1]:
            if (host_matches(_host(url), {"facebook.com", "fb.com", "m.facebook.com"})
                    and _is_profile(url) and (self.collect_all or not await self._decide())):
                self._scraped.add(url)
                page = await self.e.fetcher.fetch_fb_profile(url)
                if page and not page.blocked:
                    self._take(page.final_url, page.html, page.via)
        # Still nothing: the Instagram app on the Galaxy, which has the Contact
        # button Instagram's website lacks.
        for url in on_phone[:2]:
            if await self._has_address():
                # Already an address: the app's Contact button may list another
                # one, but only while the phone has lookups to spare, so rows with
                # nothing yet keep their share of the day's limit.
                galaxy = self.e.galaxy
                if not self.collect_all or galaxy is None or not galaxy.has_spare():
                    break
                await self._galaxy_lookup("instagram", url, must_match=url in guessed, optional=True)
                continue
            await self._galaxy_lookup("instagram", url, must_match=url in guessed)

    async def _has_address(self) -> bool:
        """An address in hand: found by this run, or (Deepen) already on file."""
        return bool(self.known) or bool(await self._decide())

    async def _galaxy_lookup(self, app: str, url: str, must_match: bool = False,
                             optional: bool = False) -> None:
        """Read a profile in the real app on the user's Galaxy A20e.

        `optional` is a lookup the row can be finished without: the phone
        refusing it then leaves the row as it is instead of deferring it.
        """
        galaxy = self.e.galaxy
        if galaxy is None:
            return
        if app == "instagram":
            handle = urlsplit(url).path.strip("/").split("/")[0]
            if not re.fullmatch(r"[A-Za-z0-9._]{1,30}", handle):
                return
            found = await galaxy.instagram(handle)
        else:
            found = await galaxy.facebook(url)
        if found.blocked:
            # The phone could not read a profile we know is real. That is not an
            # answer of "no address here": without this the row was written to
            # the sheet as NOT_FOUND and never tried again, even though the phone
            # was merely busy, limited for the day, or mid-restart. A profile app
            # that is genuinely paused (a login wall, a checkpoint) needs the
            # user, so that defers for longer.
            log.info("Galaxy A20e didn't look at %s (%s)", url, found.blocked)
            if not (must_match or optional):
                # A guessed handle is the exception: the phone refusing it is
                # useful information and the row carries on.
                self.finding.research_complete = False
                self.finding.retry_after = (_phone_wait_seconds(galaxy, app)
                                            or RETRY_WHEN_PHONE_UNAVAILABLE)
                self.finding.notes.append(f"Galaxy A20e didn't look at {url} ({found.blocked})")
            return
        if found.missing:
            log.info("Instagram says %s doesn't exist (tried twice on the Galaxy A20e)", url)
            return
        if must_match and not self._relevant(found.context):
            log.info("Galaxy A20e: %s isn't this school; not used", url)
            return
        found_by = self.discovered_by.get(_origin_key(url), "")
        for email, where in found.emails.items():
            self.candidates.append(Candidate(
                email, "app-contact" if where == "contact" else "text", url,
                _around(found.context, email, 220) if email in found.context.lower() else found.context[:600],
                via="galaxy", found_by=found_by))
        if found.emails:
            log.info("Galaxy A20e found %d address(es) on %s", len(found.emails), url)
            self.finding.enrichment.setdefault("instagramUrl" if app == "instagram" else "facebookUrl", url)
        if found.phones:
            self.finding.enrichment.setdefault("phoneNumber", found.phones[0])

    async def _follow_profile_links(self, links: list[str]) -> None:
        """The school's website and link-in-bio pages, as its Instagram profile lists them."""
        for link in links[:3]:
            host = _host(link)
            self.discovered_by.setdefault(_origin_key(link), "instagram")
            if host_matches(host, LINK_IN_BIO_HOSTS):
                await self._crawl_link_page(link)
            elif host_matches(host, SOCIAL_HOSTS):
                self.social.add(link)
            elif not self.site_host and not host_matches(host, SNIPPET_ONLY_HOSTS | VENDOR_HOSTS):
                # Listed by the school's own profile: no phone/town proof needed.
                await self._crawl_site(link)
            if not self.collect_all and await self._decide():
                return

    # ── search ────────────────────────────────────────────────────────────────

    async def _search_general(self) -> None:
        where = self.town or self.street or ""
        results = await self._query(f'"{self.row.title}" {where} email'.strip())
        if not results and where:
            results = await self._query(f"{self.row.title} {where}")
        await self._use_results(results, find_site=not self.site_host)

    async def _search_social(self) -> None:
        where = self.town or ""
        results = await self._query(
            f'"{self.row.title}" {where} (site:facebook.com OR site:instagram.com)'.strip()
        )
        await self._use_results(results, find_site=False)

    async def _search_cse(self) -> None:
        """The user's Programmable Search Engine: the curated directories,
        federations and listings (annotations.xml) in one free query."""
        google = self.e.google
        if self._cse_answered or google is None or not getattr(google, "cse_id", None) or self._google_blocked:
            return
        where = self.town or self.street or ""
        for query in (f'"{self.row.title}" {where}'.strip(), f"{self.row.title} {where}".strip()):
            try:
                results = await google.cse_search(query)
            except GoogleBlocked as err:
                log.info("Programmable Search Engine skipped (%s)", err)
                return
            except GoogleUnavailable as err:
                log.info("Programmable Search Engine failed (%s)", err)
                return
            if any(self._search_identity(r.text + " " + r.url) for r in results):
                # It covers the directory and federation sites: no paid queries for them.
                self._cse_answered = True
                await self._use_results(results, find_site=not self.site_host, read_pages=3)
                return

    async def _search_directories(self) -> None:
        if self._cse_answered and not self._free_only:
            return  # the Programmable Search Engine already covered these sites for free
        # Visit every configured source group instead of permanently truncating to eight domains.
        sites = directory_sites(self.country, self.row.category, self.row.title)
        for offset in range(0, len(sites), 6):
            scope = " OR ".join(f"site:{s}" for s in sites[offset:offset + 6])
            results = await self._query(f'"{self.row.title}" {self.town or ""} ({scope})')
            await self._use_results(results, find_site=not self.site_host, read_pages=3)
            best = await self._decide()
            if best and best.kind == "decision-maker" and best.score >= 85:
                break

    async def _search_federations(self) -> None:
        if self._cse_answered and not self._free_only:
            return
        # Directories already include style federations. Search additional owner/media/event evidence.
        where = self.town or self.street or ""
        for suffix in ('owner head instructor email', 'team contact (site:smoothcomp.com OR site:kihapp.com OR site:usamartialartists.org)'):
            results = await self._query(f'"{self.row.title}" {where} {suffix}')
            await self._use_results(results, find_site=not self.site_host, read_pages=3)

    async def _search_no_website_fallback(self) -> None:
        """Targeted search for schools that have no website or only a Facebook page.

        Handles three cases:
          A. School has a Facebook/Instagram URL but no own website.
          B. School has no website AND no social URL — address-only row.
          C. School URL pointed to a listing or was a social link.

        Query priority (cheapest first):
          1. Facebook profile — mobile-first scrape via fetch_fb_profile
          2. Instagram profile — mobile-first scrape via fetch_ig_profile
          3. Business listings: Yelp, Yell, YP
          4. Martial arts directories: USADOJO, MATA, BMABA
          5. Address-only fallback: combine street + city with school name
        """
        where = self.town or self.street or ""
        title = self.row.title

        # ── social-first queries (FB/IG profile pages scraped after finding URL) ──
        social_queries = [
            f'"{title}" {where} site:facebook.com',
            f'"{title}" {where} site:instagram.com',
        ]
        for q in social_queries:
            results = await self._query(q)
            # Collect any social profile URLs returned and queue them for scraping.
            for r in results:
                h = _host(r.url)
                if host_matches(h, SOCIAL_HOSTS) and _is_profile(r.url):
                    self.social.add(r.url.split("?")[0])
            await self._use_results(results, find_site=False, read_pages=1)
            best = await self._decide()
            if best and best.kind == "decision-maker" and best.score >= 80 and not self.collect_all:
                return

        # ── business listing queries ──────────────────────────────────────────
        listing_q = f'"{title}" {where} (site:yelp.com OR site:yell.com OR site:yellowpages.com)'
        results = await self._query(listing_q)
        await self._use_results(results, find_site=not self.site_host, read_pages=2)
        best = await self._decide()
        if best and best.kind == "decision-maker" and best.score >= 80 and not self.collect_all:
            return

        # ── martial arts directory queries ────────────────────────────────────
        if self.country == "GB":
            dir_q = f'"{title}" {where} (site:yell.com OR site:freeindex.co.uk OR site:bmaba.org.uk OR site:usadojo.com)'
        else:
            dir_q = f'"{title}" {where} (site:usadojo.com OR site:bestmartialartsschools.com OR site:usmaf.org OR site:usamartialartists.org)'
        results = await self._query(dir_q)
        await self._use_results(results, find_site=not self.site_host, read_pages=3)
        best = await self._decide()
        if best and best.kind == "decision-maker" and best.score >= 80 and not self.collect_all:
            return

        # ── address-only fallback: school has only a name + street address ────
        # When title alone gave no results, rebuild queries from the street address
        # components.  This covers rows where the sheet column "websiteUrl" is empty
        # and there is no Facebook/Instagram URL.
        if not self.candidates and self.row.address:
            address_queries = self._address_fallback_queries()
            for q in address_queries:
                results = await self._query(q)
                await self._use_results(results, find_site=not self.site_host, read_pages=2)
                best = await self._decide()
                if best and best.score >= 60 and not self.collect_all:
                    return

    def _address_fallback_queries(self) -> list[str]:
        """Build search queries for a name+address only row (no website, no social)."""
        title = self.row.title
        town = self.town or ""
        street = self.street or ""
        # Extract a short numeric street address prefix (e.g. "1921 W Houston St")
        street_short = re.sub(r",.*", "", street).strip()[:60]

        queries: list[str] = []
        # Combine school name with street address — very specific, highest precision
        if street_short and town:
            queries.append(f'"{title}" "{street_short}" {town}')
        elif street_short:
            queries.append(f'"{title}" "{street_short}"')
        # Broader: name + town across FB/IG/Yelp
        if town:
            queries.append(f'"{title}" {town} (site:facebook.com OR site:instagram.com OR site:yelp.com)')
            queries.append(f'"{title}" {town} martial arts email contact')
        # UK-specific: try postcode area
        if self.country == "GB":
            postcode = UK_POSTCODE.search(self.row.address)
            if postcode:
                area = postcode.group(1)  # e.g. "NN3"
                queries.append(f'"{title}" {area} (site:yell.com OR site:bmaba.org.uk OR site:facebook.com)')
        return queries

    async def _query(self, q: str) -> list[Result]:
        if self._free_only:
            if self._google_blocked or self._google_stalled:
                return []  # Google already said no for this row; don't ask per query
            try:
                results = await self.e.google.search(q, country=self.country)
            except GoogleBlocked as err:
                # Google itself refused (CAPTCHA/429): every later Google query
                # in this row would hit the same wall, so Brave takes over.
                self._google_blocked = True
                log.info("Free Google search unavailable (%s); Brave takes over for this row", err)
                return []
            except GoogleUnavailable as err:
                # Our side failed (a slow load, a torn-down browser), or free
                # search is paused for a while after a block. Either way Google
                # answered nothing, so the rest of this row's queries are not
                # sent to it one wasted call at a time. This is deliberately not
                # _google_blocked: only Google refusing defers the row to Brave.
                self._google_stalled = True
                if not self._google_stall_logged:
                    self._google_stall_logged = True
                    if PAUSED.search(str(err)):
                        log.info("Free Google is paused for this row (%s)", err)
                    else:
                        log.info("Free Google search failed on this query (%s); trying the next one", err)
                return []
            self._google_answered = True
            return results
        self.finding.searches += 1
        return await self.e.search.search(q, country=self.country)

    async def _search_google_strategies(self) -> None:
        """Queries only worth running on free Google (each would cost a Brave
        credit): free-mail addresses next to the name, the phone number on its
        own, owner/instructor mentions and the street address."""
        for q in self._google_queries():
            results = await self._query(q)
            await self._use_results(results, find_site=not self.site_host, read_pages=2)
            best = await self._decide()
            if self._google_blocked:
                return
            # Collecting every address, a strong owner address is no reason to
            # skip the remaining free queries: they are where the others turn up.
            if best and best.kind == "decision-maker" and best.score >= 85 and not self.collect_all:
                return

    def _google_queries(self) -> list[str]:
        title, town = self.row.title, self.town or ""
        queries = [f'"{title}" {town} "@gmail.com" OR "@yahoo.com" OR "@hotmail.com" OR "@outlook.com" OR "@aol.com"']
        if self.known:
            # Pages that publish an address the school is known by tend to list
            # its other inboxes too: the best Deepen query, so it goes first.
            queries.insert(0, " OR ".join(f'"{e}"' for e in sorted(self.known)[:3]))
        phones = _phone_variants(self.phone_digits, self.country)
        if phones:
            queries.append(" OR ".join(f'"{p}"' for p in phones))
        queries.append(f'"{title}" {town} owner OR founder OR "head instructor" OR "chief instructor" OR sensei')
        street = re.sub(r",.*", "", self.street or "").strip()[:60]
        if street and re.search(r"\d", street):
            queries.append(f'"{street}" {town} email')
        return [re.sub(r"\s+", " ", q).strip() for q in queries]

    async def _use_results(self, results: list[Result], find_site: bool, read_pages: int = 2) -> None:
        to_read: list[str] = []
        for r in results:
            host = _host(r.url)
            relevant = self._search_identity(r.text + " " + r.url)
            if not relevant:
                continue
            self.discovered_by.setdefault(_origin_key(r.url), r.provider)
            if not host_matches(host, NO_EMAIL_HOSTS) or _team_page(r.url):
                for c in emails_in_text(r.text, r.url, source="snippet"):
                    c.source = "snippet"
                    c.found_by = r.provider
                    self.candidates.append(c)
            self.snippet_texts.append(r.text)
            if host_matches(host, SOCIAL_HOSTS):
                self.social.add(r.url)
                continue
            if host_matches(host, SNIPPET_ONLY_HOSTS):
                continue
            if find_site and not self.site_host and self._looks_official(r, host):
                await self._crawl_found_site(r.url)
                continue
            if self.site_host and host_matches(host, {self.site_host}):
                continue
            if len(to_read) < read_pages:
                to_read.append(r.url)
        for url in to_read:
            await self._read_directory_page(url)

    async def _read_directory_page(self, url: str) -> None:
        page = await self.e.fetcher.get(url)
        if not page or page.blocked:
            return
        info = parse_page(page.final_url, page.html)
        if not self.site_host:
            for link, anchor in info.links:
                h = _host(link)
                if (
                    anchor
                    and fuzz.token_set_ratio(anchor.lower(), self.row.title.lower()) >= 90
                    and h != _host(page.final_url)
                    and not _is_listing(link)
                    and not host_matches(h, SNIPPET_ONLY_HOSTS | VENDOR_HOSTS | LINK_IN_BIO_HOSTS)
                ):
                    await self._crawl_found_site(link)
                    break
        if host_matches(_host(page.final_url), NO_EMAIL_HOSTS) and not _team_page(page.final_url):
            return
        found_by = self.discovered_by.get(_origin_key(url), "")
        for c in info.candidates:
            if self._relevant(_around(c.context, c.email, 220)) and not _is_listing_email(c.email, page.final_url):
                c.source = "directory"
                c.found_by = found_by
                self.candidates.append(c)

    def _relevant(self, text: str) -> bool:
        low = text.lower()
        if self.phone_digits and self.phone_digits in re.sub(r"\D", "", text):
            return True
        if self.tokens and sum(t in low for t in self.tokens) >= max(1, (len(self.tokens) + 1) // 2):
            return True
        return fuzz.partial_ratio(self.row.title.lower(), low) >= 90

    def _search_identity(self, text: str) -> bool:
        if self.phone_digits and self.phone_digits in re.sub(r"\D", "", text):
            return True
        # A page that publishes one of the school's known addresses is about it.
        if self.known and any(e in text.lower() for e in self.known):
            return True
        if not self._relevant(text):
            return False
        low = text.lower()
        postcode = UK_POSTCODE.search(self.row.address)
        if postcode and re.sub(r"\s", "", postcode.group()).lower() in re.sub(r"\s", "", low):
            return True
        if self.town and self.town.lower() in low:
            return True
        if self.site_domain and self.site_domain in low:
            return True
        return not self.row.address and fuzz.token_set_ratio(self.row.title.lower(), low) >= 95

    def _looks_official(self, r: Result, host: str) -> bool:
        if host_matches(host, SNIPPET_ONLY_HOSTS | LINK_IN_BIO_HOSTS | VENDOR_HOSTS) or any(
            d in _registered(host) for d in LISTING_WORDS
        ):
            return False
        if self._domain_matches_name(host):
            return True
        phone_hit = bool(self.phone_digits) and self.phone_digits in re.sub(r"\D", "", r.text)
        return phone_hit and not urlsplit(r.url).path.strip("/")

    def _header_names_school(self, html: str) -> bool:
        head = re.sub(r"<[^>]+>", " ", html[:6000]).lower()
        hits = sum(t in head for t in self.tokens)
        town = (self.town or "").lower()
        return hits >= max(1, (len(self.tokens) + 1) // 2) or bool(town and town in head)

    def _domain_matches_name(self, host: str) -> bool:
        name = re.sub(r"[^a-z0-9]", "", _registered(host).split(".")[0])
        squashed = re.sub(r"[^a-z0-9]", "", self.row.title.lower())
        tokens = [t for t in self.tokens if len(t) >= 4]
        return (len(name) >= 4 and fuzz.partial_ratio(name, squashed) >= 80) or any(t in name for t in tokens)

    # ── scoring ───────────────────────────────────────────────────────────────

    async def _decide(self) -> _Scored | None:
        unique: dict[str, list[Candidate]] = {}
        for c in self.candidates:
            if plausible(c.email):
                unique.setdefault(c.email, []).append(c)
        if not unique:
            return None

        persons = await self._people()
        self._persons_cache = persons
        own_emails = [e for e in unique if _registered(e.split("@")[1]) in self.own_domains]
        scored: list[_Scored] = []
        for email, seen in unique.items():
            s = self._score(email, seen, persons, bool(own_emails))
            if s:
                scored.append(s)
        scored.sort(key=lambda s: -s.score)

        best: _Scored | None = None
        validated: list[str] = []
        for s in scored:
            if s.score < self.e.scoring.minimum_score:
                break
            try:
                deliverable = await self.e.domains.accepts_mail(s.email.split("@")[1])
            except DnsUnavailable:
                self.finding.retry_after = 1800
                self.finding.research_complete = False
                self.finding.notes.append("Mail-domain DNS lookup pending; no validation assumed")
                continue
            if deliverable:
                if best is None:
                    best = s
                if s.email not in validated:
                    validated.append(s.email)
        # Persist all validated addresses on the Finding so _finish() can use them.
        self._all_validated = validated
        return best

    def _score(self, email: str, seen: list[Candidate], persons: list[nlp.Person], has_own: bool) -> _Scored | None:
        local, domain = email.split("@")
        reg = _registered(domain)
        best_src = max(seen, key=lambda c: SOURCE_BASE.get(c.source, 20))
        score = SOURCE_BASE.get(best_src.source, 20)
        contexts = " ".join(c.context for c in seen)
        offsite = best_src.source in ("snippet", "directory")

        # An address the school put behind its own profile's Contact button is
        # its own, even when its website wasn't read.
        published = any(c.source == "app-contact" for c in seen) and domain not in FREE_MAIL_DOMAINS
        if reg in self.own_domains or published:
            affinity = "own"
            score += self.e.scoring.own_domain_bonus
        elif domain in FREE_MAIL_DOMAINS:
            affinity = "free"
            # A free-mail inbox the school publishes behind its own Contact button is
            # its inbox even when its website shows a domain address too.
            from_contact = any(c.source == "app-contact" for c in seen)
            score += 12 if not has_own or from_contact else self.e.scoring.free_mail_with_own_bonus
            # thegrindbjj54@gmail.com published on thegrindbjj.com: the school's own inbox.
            label = re.sub(r"[^a-z0-9]", "", (self.site_domain or "").split(".")[0])
            if len(label) >= 5 and label in re.sub(r"[^a-z0-9]", "", local) and not offsite:
                score += 10
        else:
            affinity = "foreign"
            if DESIGNER_CONTEXT.search(contexts) and not offsite:
                return None
            if self.site_host and host_matches(self.site_host, PLATFORM_HOSTS):
                score += 5
            elif not self.site_domain and offsite and self._looks_like_school_domain(domain):
                score += 15
            elif self.site_is_schools and not offsite:
                score -= 8
            else:
                score -= 25

        relevant = any(self._relevant(c.context) for c in seen)
        if offsite:
            score += 10 if relevant else -30
        elif relevant:
            score += 5
        elif not self.site_is_schools and best_src.source != "jsonld":
            score -= 25
        if len({c.url for c in seen}) > 1:
            score += 5

        kind_local = nlp.classify_local(local)
        squashed_title = re.sub(r"[^a-z0-9]", "", self.row.title.lower())
        if kind_local in ("personal", "other") and fuzz.partial_ratio(re.sub(r"[^a-z0-9]", "", local), squashed_title) >= 85:
            kind_local = "generic"
        owner = nlp.local_part_owner(local, persons)
        near_role = self._role_near(email, seen, persons)
        named = owner if (owner and owner.weight >= 0.8) else None
        nearby = near_role if (near_role and near_role.weight >= 0.8 and owner is None and kind_local in ("personal", "other")) else None
        if kind_local == "decision" or named or nearby:
            kind = "decision-maker"
            score += self.e.scoring.decision_bonus + int(10 * max(owner.weight if owner else 0, near_role.weight if near_role else 0))
        elif kind_local == "generic":
            kind = "business"
            score += 5
        elif kind_local == "personal" and affinity == "free" and not owner and not near_role:
            kind = "business"
            score += 5
        elif owner and self._only_named_lead(owner):
            kind = "staff"
            score += 8
        elif owner or near_role or kind_local == "personal":
            kind = "staff"
            score += 6
        else:
            kind = "business"

        # ── spaCy context classification boost ────────────────────────────────
        # Apply a score delta based on language surrounding the email address.
        # This is the key anti-confusion layer: "info@" in a "founded by John Smith"
        # paragraph still gets a boost; "owner@" on a generic "contact us" page gets penalised.
        ctx_delta = context_score_delta(contexts)
        score += ctx_delta
        if ctx_delta > 0 and kind == "business":
            kind = "decision-maker"  # context strongly suggests a decision-maker inbox

        place_words = [t for t in self.tokens if len(t) >= 4] + (
            [re.sub(r"[^a-z]", "", self.town.lower())] if self.town else []
        )
        if affinity == "own" and any(w and w in local for w in place_words):
            score += 8
        if self.row.shared_domain_count >= 3 and affinity == "own" and kind == "business":
            town = (self.town or "").lower().replace(" ", "")
            score += 10 if town and town in local else -20

        return _Scored(email=email, score=min(score, 99), kind=kind, url=best_src.url, person=named or nearby,
                       source=best_src)

    def _only_named_lead(self, owner: nlp.Person | None) -> bool:
        if not self.site_is_schools or self.row.shared_domain_count >= 3 or not owner:
            return False
        others = [p for p in self._persons_cache if p.weight >= 0.8 and p.name != owner.name]
        return owner.weight >= 0.35 and not others

    def _role_near(self, email: str, seen: list[Candidate], persons: list[nlp.Person]) -> nlp.Person | None:
        nearest: tuple[int, nlp.Person] | None = None
        for c in seen:
            ctx = c.context.lower()
            pos = ctx.find(email)
            if pos < 0:
                continue
            for person in persons:
                at = ctx.find(person.name.lower())
                distance = abs(at - pos)
                if at >= 0 and distance <= 100 and (nearest is None or distance < nearest[0]):
                    nearest = (distance, person)
        return nearest[1] if nearest else None

    async def _people(self) -> list[nlp.Person]:
        texts = [
            p.text
            for p in self.pages
            if re.search(r"about|team|instructor|coach|staff|owner|founder|meet|story|contact", p.url, re.I)
        ]
        texts += [p.text[:8000] for p in self.pages[:1]]
        texts += self.snippet_texts
        texts += [c.context for c in self.candidates]
        blob = "\n".join(dict.fromkeys(texts))[:60_000]
        if not blob.strip():
            return []
        if blob == self._people_blob:
            return self._persons_cache
        if self.e.people_executor is not None:
            found = await asyncio.get_running_loop().run_in_executor(self.e.people_executor, nlp.people, blob)
        else:
            async with _nlp_lock:
                found = await asyncio.to_thread(nlp.people, blob)
        title_words = set(re.findall(r"[a-z]+", self.row.title.lower()))
        self._people_blob = blob
        self._persons_cache = [p for p in found if not set(p.name.lower().split()) & title_words]
        return self._persons_cache

    def _looks_like_school_domain(self, domain: str) -> bool:
        name = _registered(domain).split(".")[0]
        squashed = re.sub(r"[^a-z0-9]", "", self.row.title.lower())
        return fuzz.partial_ratio(name, squashed) >= 80

    # ── result ────────────────────────────────────────────────────────────────

    async def _finish(self, best: _Scored | None) -> None:
        f = self.finding
        f.notes = list(dict.fromkeys(f.notes))
        persons = await self._people()
        lead = best.person if best else next((p for p in persons if p.weight >= 0.8), None)
        if lead:
            f.decision_maker = f"{lead.name} ({lead.role})"
        if best:
            f.email, f.email_type, f.confidence, f.source_url = best.email, best.kind, best.score, best.url
            if best.source:
                f.method = describe_method(best.source, self.site_host, self.own_domains)
            # Search being down only defers rows with nothing to show; an address
            # from the school's own site is written now (research_complete stays False).
            f.retry_after = None
            # Collect every validated address, best first, deduplicated.
            seen_emails: list[str] = []
            # Start with the primary winner so it is always first.
            if f.email and f.email not in seen_emails:
                seen_emails.append(f.email)
            for addr in getattr(self, "_all_validated", []):
                if addr not in seen_emails:
                    seen_emails.append(addr)
            f.emails = seen_emails
        if self.forms and not best and f.research_complete:
            f.contact_form_url = _best_form(self.forms)


# ── helpers ────────────────────────────────────────────────────────────────────

AFFILIATION_HOSTS = set(FEDERATION_SITES_GENERAL) | {
    domain for _, domains in FEDERATION_SITES_BY_STYLE for domain in domains
}
SOURCE_WORDS = {
    "mailto": "mailto link",
    "jsonld": "structured data (JSON-LD)",
    "cf_decode": "Cloudflare-protected address (decoded)",
    "spelled": "spelled-out address",
    "text": "page text",
}
VIA_WORDS = {
    "galaxy": " in the app on the Galaxy A20e",
    "iphone": " via iPhone emulation",
    "desktop": " via desktop browser",
    "browser": " (rendered in a browser)",
}
SEARCH_WORDS = {
    "google-business-profile": "the school's Google Business Profile",
    "google-cse": "your Programmable Search Engine",
    "instagram": "the school's Instagram profile",
    "google-web": "free Google search",
    "brave": "Brave search",
    "vertex": "Vertex AI search",
}


def describe_method(c: Candidate, site_host: str | None, own_domains: set[str]) -> str:
    """How an address was found, e.g. "Mailto link in the footer of the school's
    homepage" or "Facebook contact info via iPhone emulation (found via free
    Google search)"."""
    search = SEARCH_WORDS.get(c.found_by, "")
    if c.source == "snippet":
        return f"{search[0].upper()}{search[1:]} snippet from {_host(c.url)}" if search \
            else f"Search result snippet from {_host(c.url)}"
    spot = _describe_spot(c, site_host, own_domains)
    return f"{spot} (found via {search})" if search else spot


def _describe_spot(c: Candidate, site_host: str | None, own_domains: set[str]) -> str:
    host = _host(c.url)
    path = urlsplit(c.url).path.lower()
    via = VIA_WORDS.get(c.via, "")
    if host_matches(host, {"facebook.com", "fb.com", "m.facebook.com"}):
        return f"Facebook {'contact info' if 'about' in path else 'page'}{via}"
    if host_matches(host, {"instagram.com"}):
        return f"Instagram {'Contact button' if c.source == 'app-contact' else 'bio text'}{via}"
    if c.source == "directory":
        kind = "Affiliation listing" if host_matches(host, AFFILIATION_HOSTS) else "Directory listing"
        return f"{kind} on {host}"
    if host_matches(host, LINK_IN_BIO_HOSTS):
        return f"Link-in-bio page on {host}"
    first = path.strip("/").split("/")[0]
    page = f"/{first} page" if first else "homepage"
    own = (site_host and host == site_host) or _registered(host) in own_domains
    owner = "the school's" if own else f"{host}'s"
    spot = f"in the footer of {owner} {page}" if c.where == "footer" else f"on {owner} {page}"
    how = SOURCE_WORDS.get(c.source, c.source)
    return f"{how[0].upper()}{how[1:]} {spot}{via}"


# Google Business Profile "Profiles" -> the sheet's column for them.
PROFILE_COLUMNS = {"facebook": "facebookUrl", "instagram": "instagramUrl", "youtube": "youtubeUrl",
                   "twitter": "twitterUrl", "x": "twitterUrl", "linkedin": "linkedinUrl", "tiktok": "tiktokUrl"}
# Enrichment mode asks for the platforms in this order: the two nearly every
# school has first, so the row can stop before spending four more searches.
ENRICH_QUERY_ORDER = ("facebook", "instagram", "youtube", "tiktok", "twitter", "linkedin")
FACEBOOK_NOT_HANDLES = {"profile.php", "pages", "p", "people", "groups", "share", "sharer.php", "watch",
                        "events", "pg", "home.php", "story.php", "permalink.php", "photo.php", "reel",
                        "policy.php", "privacy", "terms", "legal", "help"}
# Instagram's own pages and Meta's: never a school's website.
META_HOSTS = {"instagram.com", "facebook.com", "fb.com", "fb.me", "threads.net", "threads.com", "meta.com",
              "meta.ai", "whatsapp.com", "apple.com", "play.google.com"}


def _same_address(a: str, b: str) -> bool:
    """Whether two addresses are the same place: same ZIP/postcode and the same
    street number or street name ("2025 Gellert Blvd Ste 203, Daly City, CA
    94015" vs "...CA 94015, United States")."""
    if not a or not b:
        return False
    def code(s: str) -> str:
        uk = UK_POSTCODE.search(s)
        if uk:
            return re.sub(r"\s", "", uk.group()).upper()
        us = re.findall(r"\b(\d{5})(?:-\d{4})?\b", s)
        return us[-1] if us else ""
    def street(s: str) -> tuple[str, str]:
        first = s.split(",")[0].lower()
        number = re.match(r"\s*(\d+[a-z]?)\b", first)
        return (number.group(1) if number else ""), re.sub(r"^\s*\d+[a-z]?\s*", "", first)
    (num_a, name_a), (num_b, name_b) = street(a), street(b)
    same_street = (num_a and num_a == num_b) or fuzz.token_set_ratio(name_a, name_b) >= 85
    code_a, code_b = code(a), code(b)
    if code_a and code_b:
        return code_a == code_b and bool(same_street)
    return bool(num_a and num_a == num_b and fuzz.token_set_ratio(name_a, name_b) >= 85)


def _phone_wait_seconds(galaxy, app: str) -> int | None:
    """Seconds until the phone will take this app's lookups again, if it says so.

    A pause is the phone deliberately left alone (a login wall, a checkpoint), and
    a spent daily limit only comes back with the counter's next day, so a row
    waiting on either should wait about that long rather than being researched
    again every half hour into the same refusal. Whole seconds, rounded up: the
    API takes an integer (a float in retryAfter got the whole result rejected)
    and erring long only leaves the phone alone a moment more.
    """
    try:
        ready_in = getattr(galaxy, "ready_in", None)
        paused = float(ready_in(app) if ready_in else (galaxy.paused_for(app) or 0))
    except Exception:  # noqa: BLE001 - a stand-in without the method, or a bad state
        return None
    return math.ceil(paused) if paused > 0 else None


def _facebook_handle(url: str) -> str | None:
    """The page name in facebook.com/<name>, the likeliest Instagram handle."""
    first = urlsplit(url if "//" in url else "https://" + url).path.strip("/").split("/")[0]
    if first.lower() in FACEBOOK_NOT_HANDLES or not re.fullmatch(r"[A-Za-z0-9._]{3,30}", first):
        return None
    # facebook.com/<digits> is a page ID, not a vanity name, so the same string
    # is not an Instagram handle. Guessing one wastes a profile load and can
    # hand the phone an unrelated account.
    if re.fullmatch(r"[0-9.]+", first):
        return None
    return first.lower()


def _profile_links(info: PageInfo) -> list[str]:
    """Websites an Instagram profile links to. Instagram wraps them in
    l.instagram.com/?u=<address>; its own and Meta's pages are skipped."""
    found: list[str] = []
    for link, _ in info.links:
        host = _host(link)
        if host == "l.instagram.com":
            link = parse_qs(urlsplit(link).query).get("u", [""])[0]
            host = _host(link)
        if not link.startswith(("http://", "https://")) or host_matches(host, META_HOSTS):
            continue
        if link not in found:
            found.append(link)
    return found


def _origin_key(url: str) -> str:
    """What a search result introduced: a site (its host) or, on Facebook and
    Instagram, one profile."""
    host = _host(url).removeprefix("m.")
    if host_matches(host, {"facebook.com", "fb.com", "instagram.com"}):
        first = urlsplit(url if "//" in url else "https://" + url).path.strip("/").split("/")[0]
        return f"{host}/{first.lower()}"
    return host


def _phone_variants(digits: str, country: str) -> list[str]:
    """The ways a sheet's number is usually written, for an exact-phrase search.

    Accepts the national form with or without its trunk 0, because the engine
    hands over what the API stored and older callers strip it.
    """
    if country == "AT":
        rest = digits[1:] if digits.startswith("0") else digits
        if 6 <= len(rest) <= 12:
            # A Vienna number splits after its 1; elsewhere after the area code.
            if rest.startswith("1"):
                return [f"01 {rest[1:4]} {rest[4:]}", f"+43 1 {rest[1:4]} {rest[4:]}"]
            return [f"0{rest[:3]} {rest[3:]}", f"+43 {rest[:3]} {rest[3:]}"]
        return []
    if country == "GB":
        national = digits[1:] if digits.startswith("0") and len(digits) == 11 else digits
        if len(national) == 10:
            return [f"0{national}", f"0{national[:4]} {national[4:]}"]
        return []
    if len(digits) != 10:
        return []
    a, b, c = digits[:3], digits[3:6], digits[6:]
    return [f"({a}) {b}-{c}", f"{a}-{b}-{c}", f"{a}.{b}.{c}"]


def _team_page(url: str) -> bool:
    return bool(re.search(r"/(?:clubs?|teams?|academ(?:y|ies)|gyms?|schools?)/", urlsplit(url).path, re.I))


def _is_listing(url: str) -> bool:
    host = _host(url)
    if host_matches(host, VENDOR_HOSTS):
        return True
    return any(w in _registered(host) for w in LISTING_WORDS) or bool(LISTING_PATH.search(urlsplit(url).path))


def _is_listing_email(email: str, page_url: str) -> bool:
    local, domain = email.split("@")
    site = re.sub(r"[^a-z]", "", _registered(_host(page_url)).split(".")[0])
    return _registered(domain) == _registered(_host(page_url)) or (
        len(site) >= 4 and fuzz.partial_ratio(site, re.sub(r"[^a-z]", "", local)) >= 70
    ) or any(w in local for w in ("map", "directory", "listing", "details"))


def _around(text: str, needle: str, width: int) -> str:
    pos = text.lower().find(needle.lower())
    if pos < 0:
        return text[: 2 * width]
    return text[max(0, pos - width) : pos + len(needle) + width]


def _host(url: str) -> str:
    try:
        return urlsplit(url if "//" in url else "https://" + url).netloc.lower().removeprefix("www.")
    except ValueError:
        return ""


def _registered(host: str) -> str:
    ext = _extract(host)
    return f"{ext.domain}.{ext.suffix}" if ext.suffix else ext.domain


def _title_tokens(title: str) -> list[str]:
    words = [w for w in re.findall(r"[a-z0-9']+", title.lower()) if len(w) >= 3]
    distinct = [w for w in words if w not in GENERIC_TITLE_WORDS]
    return distinct or words


def _locality(address: str, country: str) -> tuple[str | None, str | None]:
    parts = [p.strip() for p in address.split(",") if p.strip()]
    if not parts:
        return None, None
    street = next((p for p in parts if re.search(r"\d", p) and re.search(r"[A-Za-z]{3,}", p)), parts[0])
    if country == "AT":
        # "Breitenfurter Str. 213, 1230 Wien, Austria": the postcode sits before
        # the town, and the country name is the last part.
        tail = parts[-2] if len(parts) >= 3 else parts[-1]
        town = re.sub(r"^\d{4}\s+", "", tail).strip() or None
    elif country == "GB":
        last = UK_POSTCODE.sub("", parts[-1]).strip()
        town = last or (parts[-2] if len(parts) > 1 else None)
    else:
        if US_STATE_ZIP.search(parts[-1]) and len(parts) >= 2:
            town = parts[-2]
        else:
            town = US_STATE_ZIP.sub("", parts[-1]).strip() or None
    return town, street


def _best_form(forms: list[str]) -> str:
    # Prefer Google Forms
    for f in forms:
        if any(h in f for h in GOOGLE_FORMS_HOSTS):
            return f
    return forms[0]
