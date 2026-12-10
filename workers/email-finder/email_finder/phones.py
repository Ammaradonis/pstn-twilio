"""Phone Hunter: the numbers a school publishes besides the one on its listing.

The sheet's phoneNumber column holds the number Google's Business Profile
carries. Schools publish more: a front-desk line, the owner's mobile, a second
branch, a WhatsApp number, the number on the federation's member page. This
module finds those and hands them back best first, at most one morePhoneNumbers
cell's worth (10) per school.

Where the numbers come from, cheapest and most reliable first — the same
sources the email hunt reads:

  1. The school's Google Business Profile panel (Google's own record of the
     business, including the number it lists).
  2. The school's own website: `tel:` links and schema.org `telephone` fields on
     the home and contact/about/team pages are the school's own words about
     itself. JavaScript-only pages are rendered in the browser.
  3. Its Facebook and Instagram profiles (logged-in read, rate-limited like the
     email hunt's): the About/Contact panel and the bio carry a number often
     enough to be worth the one visit.
  4. Google free searches (and Brave when free Google cannot answer): snippets
     quote the number straight out of a listing, and the pages themselves are
     read when the school's site never mentioned it.
  5. Directories, business listings, then the style federations and
     associations (sources.py): a member page lists the school's number and
     often the instructor's as well.

Every candidate is normalised the way the API stores it (national digits, then
E.164), checked against the number the row already has, and scored by where it
was found and what surrounds it. A fax line, a platform's support number, a
number in a web designer's footer and anything that isn't a whole phone number
are dropped rather than written into the sheet.
"""

from __future__ import annotations

import json
import logging
import re
from dataclasses import dataclass, field
from urllib.parse import unquote, urlsplit

from bs4 import BeautifulSoup
from rapidfuzz import fuzz

from .extract import contact_like_links, parse_page
from .google_free import GoogleBlocked, GoogleUnavailable
from .search import SearchUnavailable
from .sources import (
    BY_STYLE,
    FEDERATION_SITES_GENERAL,
    LINK_IN_BIO_HOSTS,
    SOCIAL_HOSTS,
    SNIPPET_ONLY_HOSTS,
    VENDOR_HOSTS,
    directory_sites,
    host_matches,
)

log = logging.getLogger(__name__)

# One morePhoneNumbers cell holds ten numbers (shared.MORE_PHONE_NUMBERS_LIMIT).
MAX_NUMBERS = 10
# Contact/about pages read on the school's own site, home page included.
MAX_SITE_PAGES = 5
# Searches per row: free Google answers for nothing, Brave costs a credit.
MAX_SEARCHES = 6
# Result pages read per search (a listing is what carries the number).
MAX_RESULT_PAGES = 3

# A phone number written the way people write them, per country. The shapes are
# explicit (a country code, then 3-4 groups of 2-4 digits) because a greedy
# "digits and separators" run swallows a list of two numbers into one, and
# because the strict shape is what keeps dates, ZIP+4s, prices and long
# identifiers out without a second pass.
NANP = re.compile(
    r"(?<![\d])(?:\+?1[\s.\-]?)?\(?([2-9]\d{2})\)?[\s.\-]?([2-9]\d{2})[\s.\-]?(\d{4})(?![\d])"
)
UK_NUMBER = re.compile(
    r"(?<![\d])(?:\+44[\s.\-]?|0)(\d{2,4})[\s.\-]?(\d{3,4})[\s.\-]?(\d{3,4})(?![\d])"
)
# Austria keeps the trunk 0 and its numbers are shorter than UK/US ones: a
# Vienna landline is "01 531 13" (7 digits), a mobile "0664 123 45 67". No UK or
# NANP shape matches those, which is why this pattern exists separately. The
# digit run is allowed to cross separators rather than being cut into fixed
# groups, because "0664 123 45 67" and "0153113" are both ordinary: the digits
# are checked by national_digits and plausible afterwards, not by the shape.
AT_NUMBER = re.compile(
    r"(?<![\d])(?:\+43[\s.\-/]?(?:\(0\)[\s.\-/]?)?|0)\d(?:[\s.\-/]?\d){5,12}(?![\d])"
)
# Words that make a nearby number the school's to call.
CALL_WORDS = re.compile(
    r"call|phone|telephone|tel\b|mobile|cell|text\s+us|whatsapp|contact|hotline|"
    r"front\s+desk|office|reception|enquir|inquir|booking",
    re.I,
)
# "Fax: 205-555-0000" — the label sits immediately before the number, and a fax
# is never a number to call. Only the label right before it counts: a "Fax:"
# line further down the same block must not disqualify the front desk's number.
FAX_LABEL = re.compile(r"\bfax\b[^0-9]{0,8}$", re.I)
# A block that starts with "Fax" is a fax line's own row or anchor.
FAX_BLOCK = re.compile(r"\s*fax\b", re.I)
# A number next to one of these is the person the sheet already knows about.
OWNER_WORDS = re.compile(r"owner|founder|head\s+instructor|chief\s+instructor|sensei|coach|"
                         r"instructor|manager|director|master", re.I)
# Numbers that belong to a platform, never to a school.
SUPPORT_NUMBERS = {
    "6502530000",  # Google
    "6505434800",  # Meta / Facebook
    "8773922430",  # Yelp
    "4805058877",  # GoDaddy
    "8774533866",  # Squarespace
}
TOLL_FREE = {"800", "833", "844", "855", "866", "877", "888"}
# Where a candidate was found decides its baseline: the school's own markup
# beats a search snippet that quotes somebody else's directory.
SOURCE_SCORE = {
    "tel": 44,        # <a href="tel:..."> on the school's own page
    "jsonld": 42,     # schema.org telephone in its structured data
    "microdata": 40,  # itemprop="telephone"
    "panel": 40,      # the Google Business Profile panel
    "social": 34,     # Facebook About / Instagram bio
    "text": 30,       # visible text of the school's own page
    "affiliation": 28,  # federation / association member page
    "directory": 26,  # business listing
    "snippet": 20,    # a search result's own text
}
MIN_SCORE = 20


# A trailing extension ("… ext 12", ";ext=12", "x12") is not part of the number.
EXTENSION = re.compile(r"[\s;,]*(?:ext\.?|extension|x)\s*=?\s*\d{1,6}\s*$", re.I)

# A date ("01.03.2026") is not a phone number, even when its digits start with 0.
DATE_IN_TEXT = re.compile(r"^\s*\d{1,2}\s*[./]\s*\d{1,2}\s*[./]\s*\d{2,4}\s*$")

E164_PREFIX = {"US": "+1", "GB": "+44", "AT": "+43"}


def national_digits(raw: str, country: str | None = None) -> str | None:
    """The number as national digits, or None when it isn't a whole phone number.

    Mirrors the API's rule (apps/api/src/sheets/sheets.util.ts): a US number is
    10 digits, a UK one 11 starting with 0, an Austrian one its trunk 0 plus the
    digits after +43 ("+43 1 53113" → "0153113"). Both a country code and the
    ways people write separators are accepted. A trailing extension is dropped
    first: schema.org's "telephone" fields are written "+1-205-555-1234;ext=12".

    `country` is only needed for a number written the national way, with no
    country code to read: "01 531 13" and "0664 1234567" are Austrian, and only
    the row knows that. Without it the US and UK rules decide, as before.
    """
    spelled_out = (raw or "").strip().startswith(("+", "00"))
    digits = re.sub(r"\D", "", EXTENSION.sub("", raw or ""))
    if digits.startswith("00"):
        digits = digits[2:]
    # Austria spelled with its country code. Unambiguous, so no hint is needed:
    # a bare "431…" is a NANP area code, not Vienna.
    if spelled_out and digits.startswith("43"):
        rest = digits[2:]
        # The trunk 0 written in brackets after the country code is not part of it.
        if rest.startswith("0"):
            rest = rest[1:]
        if 4 <= len(rest) <= 12:
            return "0" + rest
    # UK written as "+44 (0)20 …".
    if digits.startswith("440") and len(digits) == 13:
        return "0" + digits[3:]
    # UK with country code: 44 + 10 digits (the trunk 0 is dropped).
    if digits.startswith("44") and len(digits) == 12:
        return "0" + digits[2:]
    # UK national: 0 + 10 digits.
    if digits.startswith("0") and len(digits) == 11:
        return digits
    # NANP with country code.
    if digits.startswith("1") and len(digits) == 11:
        return digits[1:]
    # NANP national.
    if len(digits) == 10:
        return digits
    # A national Austrian number, only when the row says the number is Austrian.
    # Vienna landlines are short, which is why this runs after the US/UK rules.
    if country == "AT" and digits.startswith("0") and 7 <= len(digits) <= 13:
        return None if DATE_IN_TEXT.match(raw or "") else digits
    return None


def e164(national: str, country: str) -> str:
    """The stored form: "+12055551234", "+442045726501", "+43153113"."""
    return E164_PREFIX.get(country, "+1") + national.lstrip("0")


def plausible(national: str, country: str) -> bool:
    """Whether these digits could be a real number.

    Rejects the shapes that produce false positives in a page of text: numbers
    that cannot exist (a NANP area code never starts with 0 or 1, nor does the
    exchange), the reserved fictional range, repeated-digit placeholders and the
    platform support lines.
    """
    if national in SUPPORT_NUMBERS:
        return False
    if len(set(national)) <= 2:  # 1111111111, 2222222222
        return False
    if country == "AT":
        # Austria: trunk 0, then an area code that never starts with 0. Vienna is
        # the shortest ("01 531 13", 7 digits), mobiles are 11.
        return national.startswith("0") and 7 <= len(national) <= 13 and national[1] != "0"
    if country == "GB":
        return len(national) == 11 and national.startswith("0") and national[1] != "0"
    if len(national) != 10:
        return False
    area, exchange, line = national[:3], national[3:6], national[6:]
    if area[0] in "01" or exchange[0] in "01":
        return False
    # 555-0100…0199 is reserved for fiction; the 555 exchange itself is a placeholder.
    if exchange == "555" or (area == "555"):
        return False
    return line != "0000"


@dataclass
class Candidate:
    """One sighting of a number, with what surrounded it."""

    number: str  # national digits
    raw: str  # as written on the page
    source: str  # see SOURCE_SCORE
    url: str
    context: str = ""
    where: str = ""  # "contact page", "footer", …

    @property
    def key(self) -> str:
        return self.number


@dataclass
class PhoneResult:
    """What the hunt came back with: numbers best first, and how."""

    phones: list[str] = field(default_factory=list)  # national digits, best first
    method: str | None = None
    source_url: str | None = None
    notes: list[str] = field(default_factory=list)
    research_complete: bool = True
    retry_after: int | None = None


def _context(text: str, start: int, end: int, width: int = 90) -> str:
    return re.sub(r"\s+", " ", text[max(0, start - width) : end + width]).strip()


def number_spans(text: str) -> list[tuple[int, int, str]]:
    """Where the phone numbers are in a piece of text: (start, end, as written).

    Both countries' shapes are searched and the earlier match wins, so a UK row's
    page is read for UK numbers and a US row's for NANP ones; a match wholly
    inside another is dropped.
    """
    found = [(m.start(), m.end(), m.group(0)) for m in NANP.finditer(text or "")]
    found += [(m.start(), m.end(), m.group(0)) for m in UK_NUMBER.finditer(text or "")]
    found += [(m.start(), m.end(), m.group(0)) for m in AT_NUMBER.finditer(text or "")]
    found.sort()
    out: list[tuple[int, int, str]] = []
    for start, end, raw in found:
        if out and start < out[-1][1] and end <= out[-1][1]:
            continue
        out.append((start, end, raw))
    return out


def phones_in_text(
    text: str, url: str, source: str = "text", where: str = "", country: str | None = None
) -> list[Candidate]:
    """Every plausible number in a piece of visible text, each once."""
    out: list[Candidate] = []
    seen: set[str] = set()
    text = text or ""
    for start, end, raw in number_spans(text):
        # A fax number is labelled as one right before it. Only the label's own
        # number is skipped: a "Fax:" line further down the block must not
        # disqualify the front desk's number above it.
        if FAX_LABEL.search(text[max(0, start - 24) : start]):
            continue
        number = national_digits(raw, country)
        if not number or number in seen:
            continue
        seen.add(number)
        out.append(Candidate(number, raw, source, url, _context(text, start, end), where))
    return out


def _jsonld_phones(block: str) -> list[str]:
    try:
        data = json.loads(block)
    except (ValueError, TypeError):
        return []
    out: list[str] = []

    def walk(node: object) -> None:
        if isinstance(node, dict):
            for key, value in node.items():
                if key.lower() in ("telephone", "phone", "faxnumber") and isinstance(value, str):
                    # A fax number in the school's own structured data is never one
                    # to call: schema.org's faxNumber is a separate key, and a
                    # "tel:+1-…;ext=…" value is trimmed by national_digits.
                    out.append(value)
                else:
                    walk(value)
        elif isinstance(node, list):
            for item in node:
                walk(item)

    walk(data)
    return out


def _block_text(node) -> str:
    """The text a number is written in: its row, or the block around it."""
    row = node.find_parent("tr")
    if row is not None:
        return re.sub(r"\s+", " ", row.get_text(" ", strip=True))[:400]
    current = node
    for _ in range(4):
        parent = current.parent
        if parent is None:
            break
        current = parent
        text = re.sub(r"\s+", " ", current.get_text(" ", strip=True))
        if len(text) >= 40:
            return text[:400]
    return re.sub(r"\s+", " ", current.get_text(" ", strip=True))[:400]


def _label_before(node) -> str:
    """The text immediately before an element inside its parent ("Fax:")."""
    parts: list[str] = []
    for sibling in node.previous_siblings:
        parts.append(sibling.get_text(" ", strip=True) if hasattr(sibling, "get_text") else str(sibling).strip())
    return re.sub(r"\s+", " ", " ".join(reversed(parts)))[-40:]


def phones_in_html(url: str, html: str, where: str = "", country: str | None = None) -> list[Candidate]:
    """Every number a page publishes, from its own markup before its prose.

    `tel:` links, schema.org `telephone` fields and `itemprop="telephone"` are
    the page saying what its numbers are; the visible text is read last, because
    that is where a fax line or a web designer's number hides.

    `country` is the row's plan: an Austrian page writes its numbers the national
    way, "01/531 13" with the slash, and only the row can say so.
    """
    soup = BeautifulSoup(html or "", "lxml")
    out: list[Candidate] = []
    seen: set[str] = set()

    def add(raw: str, source: str, context: str, node=None) -> None:
        number = national_digits(unquote(raw), country)
        if not number or number in seen:
            return
        if source in ("tel", "microdata"):
            # A fax line's own link or row: never a number to call.
            if FAX_BLOCK.match(context or "") or (node is not None and FAX_LABEL.search(_label_before(node))):
                return
        seen.add(number)
        out.append(Candidate(number, raw.strip(), source, url, context, where))

    # 1. The page's own tel: links.
    for a in soup.find_all("a", href=True):
        href = a["href"].strip()
        if not href.lower().startswith("tel:"):
            continue
        add(href[4:], "tel", _block_text(a), a)

    # 2. Structured business data (schema.org JSON-LD).
    for tag in soup.find_all("script", type="application/ld+json"):
        for value in _jsonld_phones(tag.get_text()):
            add(value, "jsonld", "structured business data")

    # 3. Microdata.
    for el in soup.find_all(attrs={"itemprop": "telephone"}):
        add(el.get("content") or el.get_text(" ", strip=True), "microdata", _block_text(el), el)

    # 4. Visible text.
    for tag in soup(["script", "style", "noscript", "svg", "template"]):
        tag.decompose()
    text = soup.get_text(" ", strip=True)
    for c in phones_in_text(text, url, "text", where, country):
        if c.number not in seen:
            seen.add(c.number)
            out.append(c)
    return out


@dataclass
class _Scored:
    number: str
    score: int
    candidate: Candidate
    hits: int = 1


class PhoneHunt:
    """The hunt for one row's extra numbers.

    Owns its own page and search budgets so one row can never turn into an
    afternoon of searching: what it must not spend is recorded as a note and,
    when it is a source that would normally answer, `research_complete` is left
    False so the row is picked up again later.
    """

    def __init__(self, engine, row) -> None:
        self.e = engine
        self.row = row
        # The country decides how a bare national number is read. The row's own
        # number is the most reliable sign: +44 or +43 (however the API handed it
        # over), a number written in a national plan, or the hint the API sends.
        own = national_digits(row.phone or "")
        raw_phone = str(row.phone or "").replace(" ", "")
        if getattr(row, "country", "") in ("GB", "AT"):
            self.country = getattr(row, "country", "")
        elif raw_phone.startswith("+44"):
            self.country = "GB"
        elif raw_phone.startswith("+43"):
            self.country = "AT"
        elif own is not None and own.startswith("0"):
            # Austria and the UK both keep the trunk 0 nationally; 05/06 is an
            # Austrian mobile, everything else that is 11 digits is British.
            self.country = "AT" if own[:2] in ("05", "06") else "GB"
        else:
            self.country = "US"
        self.known: set[str] = set()
        for number in getattr(row, "known_phones", None) or []:
            national = national_digits(number, self.country)
            if national:
                self.known.add(national)
        self.own_digits = national_digits(row.phone or "", self.country) or ""
        if self.own_digits:
            # The sheet's own number is never one of its "more" numbers, whether
            # or not the API listed it among knownPhones.
            self.known.add(self.own_digits)
        self.town = _locality(row.address or "")
        self.scored: dict[str, _Scored] = {}
        self.notes: list[str] = []
        self.searches = 0
        self.pages = 0
        self._google_blocked = False
        self._google_failed = False
        self._read: set[str] = set()
        self.result = PhoneResult()

    # ── orchestration ─────────────────────────────────────────────────────────

    async def run(self) -> PhoneResult:
        steps = (
            self._from_business_profile,
            self._from_own_site,
            self._from_social,
            self._from_search,
            self._from_directories,
            self._from_affiliations,
        )
        for step in steps:
            if len(self.scored) >= MAX_NUMBERS:
                break
            try:
                await step()
            except (GoogleBlocked, GoogleUnavailable) as err:
                log.info("Phone hunt step %s skipped (%s)", step.__name__, err)
                self.result.research_complete = False
            except Exception as err:  # noqa: BLE001 - one source must not sink the row
                log.warning("Phone hunt step %s failed: %s", step.__name__, err)
        self._finish()
        return self.result

    def _finish(self) -> None:
        ranked = sorted(self.scored.values(), key=lambda s: (-s.score, s.number))
        kept = ranked[:MAX_NUMBERS]
        dropped = ranked[MAX_NUMBERS:]
        self.result.phones = [s.number for s in kept]
        if kept:
            best = kept[0]
            self.result.method = describe(best.candidate)
            self.result.source_url = best.candidate.url or None
        if dropped:
            self.notes.append(
                f"{len(dropped)} more number(s) didn't fit the {MAX_NUMBERS}-number cell: "
                + ", ".join(e164(s.number, self.country) for s in dropped[:5])
            )
        if not self.result.phones:
            self.notes.append(
                f"No number beyond the {len(self.known)} already on the row"
                if self.known
                else "No number found"
            )
        elif len(self.result.phones) == 1:
            self.notes.append("1 more number found")
        else:
            self.notes.append(f"{len(self.result.phones)} more numbers found")
        self.result.notes = self.notes

    # ── collecting ────────────────────────────────────────────────────────────

    def _add(self, candidates: list[Candidate]) -> None:
        for c in candidates:
            if c.number in self.known:
                continue  # the sheet already has it
            if not plausible(c.number, self.country):
                continue
            score = self._score(c)
            if score < MIN_SCORE:
                continue
            existing = self.scored.get(c.key)
            if existing is None:
                self.scored[c.key] = _Scored(c.number, score, c)
                continue
            # The same number on two pages: keep the strongest sighting and
            # count the second as corroboration.
            existing.hits += 1
            if score > existing.score:
                existing.score, existing.candidate = score, c

    def _score(self, c: Candidate) -> int:
        score = SOURCE_SCORE.get(c.source, 20)
        context = c.context or ""
        if c.where == "contact":
            score += 6
        if c.where == "footer":
            # A footer number is often the web designer's, not the school's.
            score -= 4
        if CALL_WORDS.search(context):
            score += 5
        if re.search(r"mobile|cell\b|text\s+us|whatsapp", context, re.I):
            score += 4
        if OWNER_WORDS.search(context):
            score += 3
        if self.own_digits and c.number[:3] == self.own_digits[:3]:
            # Same area code as the number the sheet has: the business's own patch.
            score += 8
        if self.town and self.town.lower() in context.lower():
            score += 2
        if self.country == "US" and len(c.number) == 10 and c.number[:3] in TOLL_FREE:
            score -= 8  # a call centre line beats nothing, but not the front desk
        # A year or a price in the same block is text that happens to hold digits.
        if re.search(r"[$£€]\s*\d|\b(19|20)\d{2}\b", context):
            score -= 10
        return score

    # ── sources ───────────────────────────────────────────────────────────────

    async def _from_business_profile(self) -> None:
        """Google's own record of the business: its number and website."""
        google = self.e.google
        if google is None or not google.enabled or self.e.google_mode == "off":
            return
        for query in self._panel_queries():
            try:
                panel = await google.business_profile(query, country=self.country)
            except GoogleBlocked as err:
                self._google_blocked = True
                log.info("Phone hunt: Google Business Profile skipped (%s)", err)
                self.result.research_complete = False
                return
            except GoogleUnavailable as err:
                log.info("Phone hunt: Google Business Profile failed (%s)", err)
                return
            if not panel or not self._panel_matches(panel):
                continue
            phone = panel.get("phone") or ""
            number = national_digits(phone, self.country)
            if number:
                self._add([Candidate(number, phone, "panel", "", f"Google Business Profile: {phone}")])
            website = (panel.get("website") or "").strip()
            if website and not self.row.website:
                # The panel is the only place the school's site is named.
                await self._read_site(website)
            return

    def _panel_queries(self) -> list[str]:
        queries = [self.row.title]
        if self.row.address:
            queries.append(f"{self.row.title} {self.row.address}")
        return queries

    def _panel_matches(self, panel: dict) -> bool:
        if not (panel.get("name") or "").strip():
            return False
        name_ok = _same_name(self.row.title, panel.get("name") or "")
        phone = national_digits(panel.get("phone") or "", self.country)
        phone_ok = bool(self.own_digits) and phone == self.own_digits
        address_ok = _same_address(self.row.address, panel.get("address") or "")
        return (name_ok and (phone_ok or address_ok)) or (phone_ok and address_ok)

    async def _from_own_site(self) -> None:
        site = (self.row.website or "").strip()
        if not site:
            return
        if host_matches(_host(site), SOCIAL_HOSTS | LINK_IN_BIO_HOSTS):
            return
        await self._read_site(site)

    async def _read_site(self, site: str) -> None:
        """The school's home page and its contact/about/team pages."""
        if not site.startswith("http"):
            site = "https://" + site
        home = await self._page(site)
        if home is None:
            return
        final_url, html = home
        host = _host(final_url)
        self._add(phones_in_html(final_url, html, "home page", self.country))
        info = parse_page(final_url, html)
        links = contact_like_links(info, host, MAX_SITE_PAGES - 1)
        for guess in ("/contact", "/contact-us", "/about", "/kontakt", "/impressum"):
            url = f"{urlsplit(final_url).scheme}://{urlsplit(final_url).netloc}{guess}"
            if len(links) < MAX_SITE_PAGES - 1 and url not in links:
                links.append(url)
        for link in links[: MAX_SITE_PAGES - 1]:
            page = await self._page(link)
            if page is None:
                continue
            self._add(phones_in_html(page[0], page[1], "contact", self.country))

    async def _page(self, url: str) -> tuple[str, str] | None:
        """One page, cached, rendered when a plain request gets an empty shell."""
        if self.pages >= MAX_SITE_PAGES + MAX_SEARCHES * MAX_RESULT_PAGES:
            return None
        try:
            page = await self.e.fetcher.get(url)
            if page is None or page.blocked or not page.html:
                if page is not None and page.blocked:
                    return None
                page = await self.e.fetcher.render(url)
            if page is None or page.blocked or not page.html:
                return None
            self.pages += 1
            final = page.final_url or url
            self._read.add(final)
            return final, page.html
        except Exception as err:  # noqa: BLE001 - a dead page is not a failed row
            log.debug("Phone hunt: %s could not be read (%s)", url, err)
            return None

    async def _from_social(self) -> None:
        """Facebook's About panel and Instagram's bio/contact button.

        Both are rate-limited by their own daily budget and pause after
        pushback (fetch.py), so a busy or paused platform is a note, not an
        error: the number usually exists somewhere else too.
        """
        for url, platform in ((self.row.facebook, "facebook"), (self.row.instagram, "instagram")):
            url = (url or "").strip()
            if not url or len(self.scored) >= MAX_NUMBERS:
                continue
            fetcher = self.e.fetcher
            if getattr(fetcher, "social_paused", None) and fetcher.social_paused(platform):
                self.notes.append(f"{platform.title()} is paused after pushback; not read")
                continue
            try:
                page = (
                    await fetcher.fetch_fb_profile(url)
                    if platform == "facebook"
                    else await fetcher.fetch_ig_profile(url)
                )
            except Exception as err:  # noqa: BLE001 - the social path never sinks a row
                log.info("Phone hunt: %s profile not read (%s)", platform, err)
                continue
            if page is None or not page.html:
                continue
            if page.blocked:
                self.notes.append(f"{platform.title()} pushed back; profile not read")
                continue
            self.pages += 1
            self._add(phones_in_html(page.final_url or url, page.html, f"{platform} profile", self.country))

    async def _from_search(self) -> None:
        """Snippets and the pages behind them: where a listing quotes the number."""
        for query in self._queries():
            if len(self.scored) >= MAX_NUMBERS or self.searches >= MAX_SEARCHES:
                return
            results = await self._search(query)
            to_read: list[str] = []
            for r in results:
                self._add(phones_in_text(r.text, r.url, "snippet", "", self.country))
                host = _host(r.url)
                if not host or host_matches(host, SNIPPET_ONLY_HOSTS | VENDOR_HOSTS):
                    continue
                if host in self._read_hosts():
                    continue  # already read as the school's own site
                if len(to_read) < MAX_RESULT_PAGES:
                    to_read.append(r.url)
            for url in to_read:
                if len(self.scored) >= MAX_NUMBERS:
                    return
                page = await self._page(url)
                if page is None:
                    continue
                info = parse_page(page[0], page[1])
                # Only a page that is about this school: a directory index can
                # hold a thousand other schools' numbers.
                if not self._relevant(info.text[:4000]):
                    continue
                self._add(phones_in_html(page[0], page[1], "listing", self.country))

    def _own_hosts(self) -> set[str]:
        site = (self.row.website or "").strip()
        return {_host(site)} - {""} if site else set()

    def _read_hosts(self) -> set[str]:
        return self._own_hosts() | {_host(url) for url in self._read if _host(url)}

    def _queries(self) -> list[str]:
        title = self.row.title
        where = self.town or ""
        queries = [
            f'"{title}" {where} phone number contact',
            f'"{title}" {where} (site:facebook.com OR site:instagram.com OR site:yelp.com OR site:yellowpages.com)',
        ]
        street = re.sub(r",.*", "", self.row.address or "").strip()[:60]
        if street and re.search(r"\d", street):
            queries.append(f'"{title}" "{street}" phone')
        # The number the sheet has is the strongest query of all: pages that
        # quote it list the school's other lines too.
        if self.own_digits:
            variants = _phone_variants(self.own_digits, self.country)
            if variants:
                queries.append(" OR ".join(f'"{v}"' for v in variants[:3]))
        queries.append(f'"{title}" {where} "call us" OR "text us" OR whatsapp')
        return queries

    async def _search(self, query: str) -> list:
        """Free Google first (it costs nothing), then Brave (one credit a query)."""
        google = self.e.google
        if google is not None and google.enabled and not self._google_blocked and not self._google_failed:
            try:
                results = await google.search(query, country=self.country)
                if results:
                    return results
                # No results is an answer with nothing in it: Brave may still
                # know the school, and that is the only reason it is paid for.
            except GoogleBlocked as err:
                self._google_blocked = True
                log.info("Phone hunt: free Google refused (%s); Brave takes over", err)
            except GoogleUnavailable as err:
                self._google_failed = True
                log.info("Phone hunt: free Google failed (%s); Brave takes over", err)
        search = self.e.search
        if search is None or not search.enabled:
            return []
        if self.searches >= MAX_SEARCHES:
            return []
        self.searches += 1
        try:
            return await search.search(query, country=self.country)
        except SearchUnavailable as err:
            self.result.research_complete = False
            self.notes.append(f"Search unavailable: {err}")
            return []

    async def _from_directories(self) -> None:
        """Business listings and martial-arts directories."""
        if self.searches >= MAX_SEARCHES:
            return
        sites = directory_sites(self.country, self.row.category, self.row.title)
        if not sites:
            return
        scope = " OR ".join(f"site:{s}" for s in sites[:6])
        await self._search_pages(f'"{self.row.title}" {self.town or ""} ({scope})', "directory")

    async def _from_affiliations(self) -> None:
        """The school's federation or association: its member page lists a number."""
        if self.searches >= MAX_SEARCHES:
            return
        hosts: list[str] = []
        text = f"{self.row.category} {self.row.title}"
        for pattern, sites in BY_STYLE:
            if pattern.search(text):
                hosts.extend(sites)
        hosts.extend(FEDERATION_SITES_GENERAL)
        hosts = list(dict.fromkeys(hosts))[:6]
        if not hosts:
            return
        scope = " OR ".join(f"site:{h}" for h in hosts)
        await self._search_pages(f'"{self.row.title}" {self.town or ""} ({scope})', "affiliation")

    async def _search_pages(self, query: str, source: str) -> None:
        results = await self._search(query)
        for url in [r.url for r in results][:MAX_RESULT_PAGES]:
            if len(self.scored) >= MAX_NUMBERS:
                return
            page = await self._page(url)
            if page is None:
                continue
            info = parse_page(page[0], page[1])
            if not self._relevant(info.text[:4000]):
                continue
            candidates = phones_in_html(page[0], page[1], "listing", self.country)
            for c in candidates:
                # Re-baseline the page's own markup: the same `tel:` link counts
                # for what the page is, a listing or a federation member page.
                if c.source in ("text", "jsonld", "microdata"):
                    c.source = source
            self._add(candidates)

    # ── helpers ───────────────────────────────────────────────────────────────

    def _relevant(self, text: str) -> bool:
        low = (text or "").lower()
        if self.own_digits and self.own_digits in re.sub(r"\D", "", low):
            return True
        title = self.row.title.lower()
        if title and title in low:
            return True
        if self.town and self.town.lower() in low:
            return True
        words = [w for w in re.split(r"\W+", title) if len(w) > 3]
        return bool(words) and sum(w in low for w in words) >= max(1, len(words) // 2)


def describe(c: Candidate) -> str:
    """How the best number was found, in words for the Dial page."""
    where = {
        "tel": "the site's own tap-to-call link",
        "jsonld": "the site's structured business data",
        "microdata": "the site's microdata",
        "panel": "the Google Business Profile panel",
        "social": "its social profile",
        "text": "the site's own text",
        "affiliation": "its federation/association member page",
        "directory": "a business listing",
        "snippet": "a search result's text",
    }.get(c.source, "a public page")
    host = _host(c.url) if c.url else ""
    return f"Found on {where}" + (f" ({host})" if host else "")


def _host(url: str) -> str:
    try:
        return urlsplit(url).netloc.lower().removeprefix("www.").removeprefix("m.")
    except ValueError:
        return ""


def _same_name(a: str, b: str) -> bool:
    return fuzz.token_set_ratio((a or "").lower(), (b or "").lower()) >= 85


def _same_address(a: str, b: str) -> bool:
    """Whether two addresses name the same street and house number."""

    def code(value: str) -> str:
        return re.sub(r"[^a-z0-9 ]", "", (value or "").lower())

    left, right = code(a), code(b)
    if not left or not right:
        return False
    return left in right or right in left


def _locality(address: str) -> str:
    """The town in a "street, town, ST 12345" or a "street, 1230 Wien" address."""
    parts = [p.strip() for p in re.split(r",", address or "") if p.strip()]
    if not parts:
        return ""
    tail = parts[-2] if len(parts) >= 3 else parts[-1]
    # An Austrian address writes the postcode before the town: "1230 Wien".
    tail = re.sub(r"^\d{4,5}\s+", "", tail).strip()
    if len(parts) >= 3:
        return tail
    return tail.split()[0] if tail else ""


def _phone_variants(digits: str, country: str) -> list[str]:
    """The ways a sheet's number is written elsewhere, for a quoted search."""
    if country == "AT" and digits.startswith("0"):
        rest = digits[1:]
        if len(rest) >= 4:
            # A Vienna number splits after its 1; everywhere else after the area
            # code's usual three digits ("0664 123 45 67").
            if rest.startswith("1"):
                return [f"01 {rest[1:4]} {rest[4:]}", f"+43 1 {rest[1:4]} {rest[4:]}"]
            return [f"0{rest[:3]} {rest[3:]}", f"+43 {rest[:3]} {rest[3:]}"]
        return []
    if country == "GB" and digits.startswith("0") and len(digits) == 11:
        return [f"0{digits[1:5]} {digits[5:8]} {digits[8:]}", f"+44 {digits[1:3]} {digits[3:7]} {digits[7:]}"]
    if len(digits) == 10:
        return [
            f"({digits[:3]}) {digits[3:6]}-{digits[6:]}",
            f"{digits[:3]}-{digits[3:6]}-{digits[6:]}",
            f"+1 {digits[:3]} {digits[3:6]} {digits[6:]}",
        ]
    return []
