"""Google searches on the Galaxy A20e: the home-screen widget and Chrome.

Why this exists (operator's rule, 2026-12-10, repeated since): the worker asked
Google through a headless browser with an exported cookies file — which Google
answers with "unusual traffic" and CAPTCHAs — and, when *that* found nothing,
through Brave, at one credit per query. Both are avoidable, because the A20e
already has Google signed in twice.

Two surfaces, deliberately on two different Google accounts:

  * ``widget`` — the Google app behind the home-screen search widget
    (com.google.android.googlequicksearchbox). The query is typed into the
    widget's own search box and the results are read from the accessibility
    tree; the account in use is the one on the app's account disc.
  * ``chrome`` — the Chrome app, read over the DevTools protocol (the
    ``chrome_devtools_remote`` socket on adb), so result titles and hrefs are
    exact rather than scraped from the screen.

Searches alternate between the surfaces, so each account sees half the queries:
that is what keeps either of them from looking like a scraper, and it is why one
surface being refused (a CAPTCHA) costs nothing — the next query goes to the
other. Only when the phone cannot answer at all does the worker fall back to the
old headless pass, and only after that to Brave.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from urllib.parse import quote_plus

import httpx
import websockets

from .android import Galaxy, Node, PhoneUnavailable
from .cache import Cache
from .search import Result

log = logging.getLogger(__name__)

GOOGLE_APP = "com.google.android.googlequicksearchbox"
CHROME = "com.android.chrome"
CHROME_MAIN = "com.android.chrome/com.google.android.apps.chrome.Main"
SURFACES = ("widget", "chrome")

# A port of our own: the operator may have a chrome://inspect session open on 9222.
CDP_PORT = 9223
CDP_TIMEOUT_S = 25
PAGE_TIMEOUT_S = 20
# One refused surface rests this long before it is tried again.
BLOCK_PAUSE_S = 30 * 60

STATE_NS = "phone-google"
ACCOUNT_TTL_S = 24 * 3600

URL_TEXT = re.compile(r"^https?://[^\s]+$")
EMAIL_IN_TEXT = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
# Google's own pages, and the redirect wrapper it uses for results.
NOT_A_RESULT = re.compile(
    r"(?:^|\.)(?:google\.[a-z.]+|gstatic\.com|googleusercontent\.com|youtube\.com/redirect|"
    r"policies\.google\.com|support\.google\.com|accounts\.google\.com)$",
    re.I,
)
BLOCK_WORDS = (
    "unusual traffic",
    "not a robot",
    "captcha",
    "before you continue to google",
    "our systems have detected",
)
# Chrome's Google page names the signed-in account in the avatar's aria-label.
CHROME_ACCOUNT_JS = (
    "(() => { const a = document.querySelector('a[aria-label*=\"@\"]')"
    " || document.querySelector('[aria-label^=\"Google Account\"]');"
    " return a ? (a.getAttribute('aria-label') || '') : ''; })()"
)

RESULTS_JS = r"""
(() => {
  const out = [], seen = new Set();
  for (const a of document.querySelectorAll('a[href]')) {
    const href = a.href || '';
    if (!/^https?:\/\//i.test(href)) continue;
    const title = ((a.querySelector('h3') || a).innerText || '').trim().replace(/\s+/g, ' ');
    if (!title || title.length < 3) continue;
    const key = href.split('#')[0];
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ title: title.slice(0, 200), url: href, snippet: '' });
  }
  return JSON.stringify({ results: out.slice(0, 20), text: document.body.innerText.slice(0, 1200) });
})()
"""


class PhoneGoogleUnavailable(RuntimeError):
    """The phone (or its Chrome) cannot answer right now; use another provider."""


class PhoneGoogleBlocked(PhoneGoogleUnavailable):
    """Google refused this surface: rest it, and use the other one."""


def is_result_url(url: str) -> bool:
    """A real result link: not Google's own pages, not its redirect wrapper."""
    if not url or not url.lower().startswith(("http://", "https://")):
        return False
    if "youtube.com/redirect" in url.lower():
        return False
    try:
        host = re.sub(r"^https?://", "", url).split("/")[0].split(":")[0]
    except (AttributeError, IndexError):
        return False
    return bool(host) and not NOT_A_RESULT.search(host)


def email_in(value: str) -> str | None:
    match = EMAIL_IN_TEXT.search(value or "")
    return match[0].lower() if match else None


def blocked(nodes: list[Node]) -> bool:
    text = " ".join(n.label for n in nodes).lower()
    return any(word in text for word in BLOCK_WORDS)


def google_results(nodes: list[Node], limit: int = 20) -> list[Result]:
    """Result titles and links out of the Google app's results screen.

    The app renders each result as its title, then the site's URL as its own
    text node, so the nearest preceding title belongs to the URL that follows it.
    Any address the results show (the business panel carries one, so the finder
    has it without opening a page) rides along in ``extra``; when the panel is all
    there is — no organic link on screen — the email's own domain becomes the
    candidate site.
    """
    out: list[Result] = []
    seen: set[str] = set()
    title = ""
    emails: list[str] = []
    phones: list[str] = []
    for node in nodes:
        text = (node.label or "").strip()
        if not text:
            continue
        # "Signed in as … x@gmail.com" is the search account, never a lead's.
        if text.lower().startswith(("signed in as", "account and settings")):
            continue
        found = email_in(text)
        if found and found not in emails:
            emails.append(found)
        for phone in re.findall(r"(?:\+43|0)[\d\s/().-]{6,18}\d", text):
            digits = re.sub(r"\D", "", phone)
            if 6 <= len(digits) <= 14 and digits not in phones:
                phones.append(digits)
        if URL_TEXT.match(text) and is_result_url(text):
            url = text.split("?")[0].rstrip("/")
            if url in seen:
                continue
            seen.add(url)
            out.append(Result(url=text, title=title or text, snippet="", extra=[],
                              provider="google-phone-widget"))
            title = ""
            continue
        # A line of the page, not a URL: it may be the next result's title.
        if len(text) >= 6 and not EMAIL_IN_TEXT.search(text):
            title = text[:200]
    if out:
        if emails:
            out[0].extra = emails[:3]
        if phones:
            out[0].extra = list(dict.fromkeys([*out[0].extra, *phones[:4]]))
        return out[:limit]
    # Only the business panel: its email names the business's own site.
    for email in emails[:2]:
        domain = email.split("@")[1]
        if domain in ("gmail.com", "googlemail.com", "hotmail.com", "outlook.com", "yahoo.com",
                      "gmx.at", "gmx.net", "a1.net", "chello.at", "aon.at", "icloud.com"):
            continue
        out.append(Result(url=f"https://{domain}/", title=domain, snippet="",
                          extra=[email, *phones[:3]], provider="google-phone-widget"))
    return out[:limit]


def account_in(nodes: list[Node]) -> str | None:
    """The account the Google app is signed in as ("Signed in as … x@gmail.com")."""
    for node in nodes:
        label = node.label or ""
        if label.lower().startswith("signed in as"):
            found = email_in(label)
            if found:
                return found
    return None


PHONE_LINE = re.compile(r"^\+?\d[\d\s/().-]{5,20}$")
UI_WORDS = {
    "ai mode", "all", "images", "news", "videos", "short videos", "places", "maps",
    "search results", "choose area", "directions", "website", "call", "save", "share",
    "sponsored result", "hide sponsored result", "more about", "overview", "home",
    "search", "notifications", "activity", "account and settings", "feedback",
}
# Delivery and social platforms are not the business's own site.
NOT_THEIR_SITE = re.compile(
    r"(?:^|\.)(?:lieferando\.[a-z.]+|mjam\.[a-z.]+|uber\.[a-z.]+|facebook\.com|instagram\.com|"
    r"tripadvisor\.[a-z.]+|yelp\.[a-z.]+|herold\.at|google\.[a-z.]+)$",
    re.I,
)


def panel_findings(nodes: list[Node]) -> dict:
    """The Business Profile panel the Google app shows above the results.

    Shaped like the panel the headless pass returns ({name, address, phone,
    website, category, profiles}), because the Phone Hunter reads both the same
    way and then checks the name and number against the row before believing it.
    """
    labels = [text for text in ((n.label or "").strip() for n in nodes) if text]
    phone = ""
    for index, text in enumerate(labels):
        if "primary phone number" in text.lower() and index > 0:
            phone = labels[index - 1]
            break
    if not phone:
        phone = next((text for text in labels if PHONE_LINE.match(text) and len(re.sub(r"\D", "", text)) >= 6), "")
    address = ""
    for text in labels:
        found = re.match(r"(?:address|adresse)\s*:\s*(.+)", text, re.I)
        if found:
            address = found.group(1).strip()
            break
    if not address:
        address = next((text for text in labels
                        if re.search(r"\b\d{4,5}\s+[A-ZÄÖÜ][\wäöüß.-]+", text) and len(text) < 120), "")
    name = ""
    for text in labels[:14]:
        low = text.lower()
        if (URL_TEXT.match(text) or PHONE_LINE.match(text) or EMAIL_IN_TEXT.search(text)
                or re.fullmatch(r"\d{1,2}:\d{2}", text)
                or low.startswith(("rated", "open", "closed", "sponsored", "more about"))
                or low in UI_WORDS):
            continue
        if 3 <= len(text) <= 90:
            # "… Rated" is the panel's own label for the star row, not the name.
            name = re.sub(r"\s+(?:Rated|Bewertet)$", "", text, flags=re.I)
            break
    website = ""
    for text in labels:
        if URL_TEXT.match(text) and is_result_url(text) and not NOT_THEIR_SITE.search(
                re.sub(r"^https?://", "", text).split("/")[0]):
            website = text
            break
    emails = [text for text in (email_in(label) for label in labels) if text]
    return {"name": name, "address": address, "phone": phone, "website": website,
            "category": "", "profiles": {}, "emails": list(dict.fromkeys(emails))[:3]}


class PhoneGoogle:
    """Google on the A20e, alternating its two signed-in surfaces."""

    def __init__(
        self,
        galaxy: Galaxy | None,
        cache: Cache | None = None,
        daily_limit: int = 120,
        surfaces: tuple[str, ...] = SURFACES,
    ) -> None:
        self.galaxy = galaxy
        self.cache = cache
        self.daily_limit = max(1, daily_limit)
        self.surfaces = tuple(s for s in surfaces if s in SURFACES) or SURFACES
        self._next = 0
        self._accounts: dict[str, str | None] = {}

    # ── availability and pacing ──────────────────────────────────────────────
    @property
    def enabled(self) -> bool:
        return self.galaxy is not None

    async def available(self) -> bool:
        if self.galaxy is None:
            return False
        try:
            return await self.galaxy.available()
        except (PhoneUnavailable, OSError):
            return False

    def used(self, surface: str) -> int:
        return self.cache.count(f"phone-google-{surface}") if self.cache else 0

    def has_spare(self, keep: float = 0.2) -> bool:
        return any(
            self.used(s) < self.daily_limit * (1 - keep) and self.paused_for(s) <= 0
            for s in self.surfaces
        )

    def paused_for(self, surface: str | None = None) -> float:
        """Seconds a surface (or the phone's Google as a whole) is resting."""
        if not self.cache:
            return 0.0
        names = [surface] if surface else list(self.surfaces)
        waits = []
        for name in names:
            state = self.cache.get(STATE_NS, f"{name}-pause") or {}
            waits.append(max(0.0, float(state.get("until", 0)) - time.time()))
        return max(waits) if waits else 0.0

    def _pause(self, surface: str, why: str, seconds: float = BLOCK_PAUSE_S) -> None:
        if self.cache:
            self.cache.set(STATE_NS, f"{surface}-pause",
                           {"why": why[:200], "until": time.time() + seconds}, seconds)
        log.warning("Phone Google (%s) rests %d min: %s", surface, seconds // 60, why)

    def account(self, surface: str) -> str | None:
        if surface in self._accounts:
            return self._accounts[surface]
        if self.cache:
            stored = self.cache.get(STATE_NS, f"{surface}-account")
            if stored:
                return stored.get("email")
        return None

    def _remember_account(self, surface: str, email: str | None) -> None:
        if not email or self._accounts.get(surface) == email:
            return
        self._accounts[surface] = email
        if self.cache:
            self.cache.set(STATE_NS, f"{surface}-account", {"email": email}, ACCOUNT_TTL_S)
        log.info("Phone Google (%s) is signed in as %s", surface, email)

    # ── searching ────────────────────────────────────────────────────────────
    async def search(self, query: str, country: str = "US", count: int = 10,
                     surface: str | None = None) -> list[Result]:
        self._ready()
        order = [surface] if surface in SURFACES else self._order()
        last: Exception | None = None
        for name in order:
            if self.paused_for(name) > 0:
                last = PhoneGoogleUnavailable(f"{name} is resting after a refusal")
                continue
            if self.used(name) >= self.daily_limit:
                last = PhoneGoogleUnavailable(f"{name} reached {self.daily_limit} searches today")
                continue
            try:
                results = (await self._widget(query) if name == "widget"
                           else await self._chrome(query))
            except PhoneGoogleBlocked as err:
                self._pause(name, str(err))
                last = err
                continue
            except PhoneUnavailable as err:
                last = err
                continue
            except (OSError, httpx.HTTPError, asyncio.TimeoutError, ValueError) as err:
                log.info("Phone Google (%s) failed: %s", name, err)
                last = err
                continue
            if self.cache:
                self.cache.bump(f"phone-google-{name}")
            if results:
                log.info("Phone Google (%s): %d result(s) for %r", name, len(results), query[:70])
                return results[:count]
            last = PhoneGoogleUnavailable(f"{name} returned no results")
        raise PhoneGoogleUnavailable(str(last or "no surface available"))

    def _order(self) -> list[str]:
        """Alternate, so neither account sees more than half the queries."""
        names = [self.surfaces[(self._next + i) % len(self.surfaces)] for i in range(len(self.surfaces))]
        self._next = (self._next + 1) % len(self.surfaces)
        return names

    def _ready(self) -> None:
        """Refuse to touch the phone when it is unpresent or paused.

        `Galaxy` pauses the whole device after an Instagram security check; a
        Google search through the same phone while it is flagged would undo the
        rest, so every entry point goes through here.
        """
        if self.galaxy is None:
            raise PhoneGoogleUnavailable("no Galaxy A20e configured")
        switch = getattr(self.galaxy, "phone_switch", None)
        if switch is not None and not switch.allowed("phone-google"):
            raise PhoneGoogleUnavailable("Google searches are switched off on the Jobs dashboard")
        try:
            if self.galaxy.phone_paused_for() > 0:
                raise PhoneGoogleUnavailable("the phone is paused after a security check")
        except AttributeError:
            pass

    # ── surface 1: the home-screen widget (Google app) ────────────────────────
    async def business_profile(self, query: str, country: str = "US") -> dict | None:
        """Google's own record of the business, off the widget's results page.

        The panel the Google app pins above the results is the same record the
        headless pass reads, and it costs the free-Google quota nothing.
        """
        self._ready()
        nodes = await self._widget_screen(query)
        panel = panel_findings(nodes)
        # A panel without a phone or an address is a screen that is not a panel.
        return panel if panel.get("phone") or panel.get("address") else None

    async def _widget(self, query: str) -> list[Result]:
        self._ready()
        nodes = await self._widget_screen(query)
        return google_results(nodes)

    async def _widget_screen(self, query: str) -> list[Node]:
        """The Google app's results page for one query, read in slices."""
        galaxy = self.galaxy
        if not await galaxy._hold_phone(60, queue=True):
            raise PhoneGoogleUnavailable("the phone is busy with another app")
        try:
            # Each search starts from the launcher with the Google app closed:
            # a stale results screen or an open sheet would be misread as this
            # query's answer.
            await galaxy._shell(f"am force-stop {GOOGLE_APP}")
            await galaxy._home()
            nodes = await self._until(lambda ns: _find(ns, "googleapp_search_plate") is not None, 8)
            plate = _find(nodes, "googleapp_search_plate")
            if plate is None:
                raise PhoneGoogleUnavailable("no Google search widget on the home screen")
            await galaxy._tap(plate)
            nodes = await self._until(
                lambda ns: _find(ns, "googleapp_search_box", "android.widget.EditText") is not None, 15)
            box = _find(nodes, "googleapp_search_box", "android.widget.EditText")
            if box is None:
                raise PhoneGoogleUnavailable("the Google app's search box did not open")
            self._remember_account("widget", account_in(nodes))
            await galaxy._tap(box)
            # set_text goes through accessibility, so umlauts survive; the IME is
            # not involved, which is why the search is submitted by tapping the
            # query's own suggestion row rather than by a key event.
            await galaxy._we_type(box, query)
            nodes = await self._until(
                lambda ns: blocked(ns) or bool(_suggestions(ns, box)), 12)
            if blocked(nodes):
                raise PhoneGoogleBlocked("Google refused the search on the widget")
            row = _best_suggestion(nodes, box, query)
            if row is not None:
                x = (row.bounds[0] + row.bounds[2]) // 2
                y = (row.bounds[1] + row.bounds[3]) // 2
                await galaxy._tap_point(x, y)
            else:
                await galaxy._key("ENTER")
            nodes = await self._until(
                lambda ns: blocked(ns) or any(URL_TEXT.match(n.label or "") for n in ns), 30)
            if blocked(nodes):
                raise PhoneGoogleBlocked("Google refused the search on the widget")
            self._remember_account("widget", account_in(nodes))
            # The business panel sits above the organic links, so the page is read
            # in slices: one screen rarely holds both, and the first screen often
            # carries only the panel and a delivery-platform ad.
            slices = list(nodes)
            for _ in range(3):
                if sum(1 for n in slices if URL_TEXT.match(n.label or "")) >= 3:
                    break
                await galaxy._input("swipe 540 1650 540 500 350")
                await asyncio.sleep(2)
                slices.extend(await galaxy._screen())
            if blocked(slices):
                raise PhoneGoogleBlocked("Google refused the search on the widget")
            return slices
        finally:
            galaxy._release_phone()

    # ── surface 2: Chrome, over the DevTools protocol ────────────────────────
    async def _chrome(self, query: str) -> list[Result]:
        self._ready()
        galaxy = self.galaxy
        url = f"https://www.google.com/search?q={quote_plus(query)}&hl=de&gl=at"
        if not await galaxy._hold_phone(60, queue=True):
            raise PhoneGoogleUnavailable("the phone is busy with another app")
        try:
            # A fresh Chrome: an old tab on the same results URL would be read
            # instead of this query's page.
            await galaxy._shell(f"am force-stop {CHROME}")
            await asyncio.sleep(1)
            await galaxy._shell(f"am start -a android.intent.action.VIEW -d '{url}' {CHROME} "
                                f">/dev/null 2>&1")
            await galaxy._run("forward", f"tcp:{CDP_PORT}", "localabstract:chrome_devtools_remote")
            target = await self._cdp_target(15, want="google.com/search")
            if target is None:
                raise PhoneGoogleUnavailable("Chrome's DevTools socket did not answer")
            await self._cdp_send(target, "Page.bringToFront")
            payload = await self._cdp_results(target)
            text = (payload.get("text") or "").lower()
            if any(word in text for word in BLOCK_WORDS):
                raise PhoneGoogleBlocked("Google refused the search in Chrome")
            self._remember_account("chrome", email_in(
                await self._cdp_value(target, CHROME_ACCOUNT_JS) or "") or None)
            out: list[Result] = []
            for item in payload.get("results") or []:
                href, title = str(item.get("url") or ""), str(item.get("title") or "")
                if not href.startswith("http") or not is_result_url(href):
                    continue
                out.append(Result(url=href, title=title or href, snippet="", extra=[],
                                  provider="google-phone-chrome"))
            return out
        except (PhoneUnavailable,) as err:
            raise PhoneGoogleUnavailable(str(err)) from err
        finally:
            galaxy._release_phone()

    async def _until(self, predicate, seconds: float) -> list[Node]:
        deadline = time.monotonic() + seconds
        nodes: list[Node] = []
        while time.monotonic() < deadline:
            nodes = await self.galaxy._screen()
            if predicate(nodes):
                return nodes
            await asyncio.sleep(1.0)
        return nodes

    # ── CDP plumbing ─────────────────────────────────────────────────────────
    async def _cdp_target(self, seconds: float, want: str = "") -> str | None:
        """The page target to read, preferring the tab that holds `want`."""
        deadline = time.monotonic() + seconds
        fallback: str | None = None
        while time.monotonic() < deadline:
            try:
                async with httpx.AsyncClient(timeout=4.0) as client:
                    res = await client.get(f"http://127.0.0.1:{CDP_PORT}/json/list")
                pages = [t for t in res.json() if t.get("type") == "page"]
                if pages:
                    exact = [t for t in pages if want and want in str(t.get("url") or "")]
                    picked = (exact or pages)[0]
                    if exact:
                        return str(picked["webSocketDebuggerUrl"])
                    fallback = fallback or str(picked.get("webSocketDebuggerUrl") or "") or None
                    # The tab we asked for may still be opening.
            except (httpx.HTTPError, ValueError, KeyError):
                pass
            await asyncio.sleep(1.0)
        return fallback

    async def _cdp(self, ws_url: str, method: str, params: dict | None = None) -> dict:
        async with websockets.connect(ws_url, open_timeout=8, close_timeout=2,
                                      max_size=4 * 1024 * 1024) as ws:
            await ws.send(json.dumps({"id": 1, "method": method, "params": params or {}}))
            while True:
                message = json.loads(await asyncio.wait_for(ws.recv(), CDP_TIMEOUT_S))
                if message.get("id") == 1:
                    return message
                # Events (Page.loadEventFired and friends) are simply skipped.

    async def _cdp_send(self, ws_url: str, method: str, params: dict | None = None) -> dict:
        return await self._cdp(ws_url, method, params)

    async def _cdp_value(self, ws_url: str, expression: str) -> str | None:
        reply = await self._cdp(ws_url, "Runtime.evaluate",
                                {"expression": expression, "returnByValue": True,
                                 "awaitPromise": True})
        value = reply.get("result", {}).get("result", {}).get("value")
        return value if isinstance(value, str) else None

    async def _cdp_results(self, ws_url: str) -> dict:
        """The results, once the page has finished rendering them."""
        deadline = time.monotonic() + PAGE_TIMEOUT_S
        while time.monotonic() < deadline:
            raw = await self._cdp_value(ws_url, RESULTS_JS)
            try:
                payload = json.loads(raw or "{}")
            except ValueError:
                payload = {}
            if payload.get("results"):
                return payload
            if any(word in (payload.get("text") or "").lower() for word in BLOCK_WORDS):
                return payload
            await asyncio.sleep(1.5)
        return {"results": [], "text": ""}


def _find(nodes: list[Node], rid_tail: str, cls: str | None = None) -> Node | None:
    for node in nodes:
        if not (node.rid or "").endswith(rid_tail):
            continue
        if cls and node.cls != cls:
            continue
        return node
    return None


def _fold(value: str) -> str:
    """Comparable text: lowercase, umlauts spelled out, punctuation dropped."""
    text = (value or "").lower().replace("ä", "ae").replace("ö", "oe").replace("ü", "ue")
    return re.sub(r"[^a-z0-9 ]", " ", text.replace("ß", "ss")).strip()


def _suggestions(nodes: list[Node], box: Node) -> list[Node]:
    """The rows under the search box: Google's completions for what was typed."""
    rows = []
    for node in nodes:
        text = (node.text or "").strip()
        if len(text) < 4 or (node.rid or "").endswith("googleapp_search_box"):
            continue
        if node.bounds[1] <= box.bounds[3] + 4:
            continue
        rows.append(node)
    return rows


def _best_suggestion(nodes: list[Node], box: Node, query: str) -> Node | None:
    """The completion closest to the query, or None when nothing matches it."""
    rows = _suggestions(nodes, box)
    if not rows:
        return None
    wanted = _fold(query)

    def rank(node: Node) -> tuple[int, int]:
        text = _fold(node.text or "")
        if text.startswith(wanted):
            return (0, len(text))
        if wanted[:12] and wanted[:12] in text:
            return (1, len(text))
        return (2, len(text))

    rows.sort(key=rank)
    return rows[0] if rank(rows[0])[0] < 2 else None


class PhoneFirstGoogle:
    """The engine's Google: the phone first, the old headless pass as fallback.

    Drop-in for :class:`GoogleFreeSearch` — everything it does not override is
    forwarded, so the engine's quotas, CSE path and business profile keep working.
    """

    def __init__(self, phone: PhoneGoogle, fallback) -> None:
        self.phone, self.fallback = phone, fallback

    @property
    def enabled(self) -> bool:
        return self.phone.enabled or bool(getattr(self.fallback, "enabled", False))

    def has_spare(self, keep: float = 0.4) -> bool:
        if self.phone.enabled and self.phone.has_spare(keep):
            return True
        return bool(getattr(self.fallback, "has_spare", lambda **_: False)(keep=keep))

    def paused_for(self) -> float:
        phone = self.phone.paused_for() if self.phone.enabled else 0.0
        try:
            return min(phone, float(self.fallback.paused_for()))
        except (AttributeError, TypeError):
            return phone

    async def search(self, query: str, country: str = "US", count: int = 10, **kwargs):
        if self.phone.enabled and self.phone.has_spare():
            try:
                results = await self.phone.search(query, country, count)
                if results:
                    return results
            except PhoneGoogleUnavailable as err:
                log.info("Phone Google not used for %r: %s", query[:60], err)
        return await self.fallback.search(query, country=country, count=count, **kwargs)

    async def business_profile(self, query: str, country: str = "US") -> dict | None:
        """The Business Profile panel, from the phone when it can answer."""
        if self.phone.enabled and self.phone.has_spare():
            try:
                panel = await self.phone.business_profile(query, country)
                if panel:
                    return panel
            except PhoneGoogleUnavailable as err:
                log.info("Phone Google panel not used for %r: %s", query[:60], err)
        # The headless pass raises GoogleBlocked/GoogleUnavailable itself, which
        # the Phone Hunter already understands.
        return await self.fallback.business_profile(query, country=country)

    def __getattr__(self, name: str):
        return getattr(self.fallback, name)
