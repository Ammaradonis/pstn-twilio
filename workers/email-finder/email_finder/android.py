"""The user's Samsung Galaxy A20e over USB debugging (adb): the real Instagram
and Facebook apps, as the backup to the browser's iPhone emulation, not a
replacement for it. It is used when Meta resists the browser (a login wall,
checkpoint or CAPTCHA, a paused platform, the day's page limit) or the browser
found no address. Unlike Instagram's website, the Instagram app shows a
business's Contact button.

Between lookups the phone would otherwise sit outside Instagram, which is itself
a pattern worth avoiding, so the worker keeps an ordinary Reels session going:
it scrolls with the randomised gestures of ambient.py, watches for a drawn
time, and occasionally engages. Lookups and Reels take turns using the phone,
so neither can starve the other when research is busy.

House rules
* Only reads the screen (UiAutomator hierarchy) and taps the profile's own buttons.
  Never types and never sends anything.
* Ambient activity is limited to what `ambient.AmbientSettings` allows and is
  capped per hour and per day. No comments, no messages, no shares, no saving,
  and it never unfollows. In any menu it taps only an exact label it knows
  (Interested / Not interested) and presses Back otherwise, so it can never land
  on Report, Hide or Unfollow by accident.
* Every action that changes something on the account is taken only after a
  freshly dumped, verified screen says the expected button is there. A screen
  that cannot be read is never guessed at.
* Never touches a security challenge or a login screen: it stops, pauses that
  app for 12 hours and logs it, and the user clears it on the phone. A challenge
  also silences the phone for the worker's lookups unless that is turned off.
* Input commands are never retried: a tap that may or may not have landed is
  reported as an unreadable phone rather than fired twice.
* Contact -> Email opens a draft in the phone's email app; the address is read
  from it and the draft is discarded.
* Instagram profiles get 3 seconds, once loaded, to show Contact, then one
  more read after 3 seconds without pulling down to refresh.
* One process at a time drives the phone (a lock file shared by the worker and
  any probe script), so nobody presses Home in the middle of someone else's wait.
* 10-20 s between profiles, EMAIL_FINDER_GALAXY_DAILY_LIMIT lookups a day.
"""

from __future__ import annotations

import asyncio
from contextlib import suppress
import json
import logging
import os
import random
import re
import shutil
import subprocess
import time
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from datetime import date as date_t, datetime as datetime_t, timedelta
from pathlib import Path

from .ambient import (AmbientSettings, Gesture, ReelSession, ambient_settings, hour_bucket,
                      in_quiet_hours)
from .cache import Cache
from .config import CACHE_DIR
from .phone_links import digits_for

log = logging.getLogger(__name__)

DEVICE_NAME = "Galaxy A20e"
INSTAGRAM = "com.instagram.android"
FACEBOOK = "com.facebook.katana"
# WhatsApp and WhatsApp Business render the same screens; either may be installed.
WHATSAPP = "com.whatsapp"
WHATSAPP_BUSINESS = "com.whatsapp.w4b"
WHATSAPP_PACKAGES = (WHATSAPP, WHATSAPP_BUSINESS)
EMAIL_APPS = ("com.google.android.gm", "com.samsung.android.email.provider")
SETTLE_S = 3.0  # how long a loaded profile gets to show its Contact button
LOAD_S = 10  # how long the app gets to put the profile on screen at all
# WhatsApp needs a moment longer than a profile: the browser has to hand the
# link over before the chat exists.
WA_LOAD_TRIES = 12
# The API paces a run; this is only the floor that keeps two taps from looking
# like a script when the worker retries something by hand.
WA_GAP = (20.0, 45.0)
WA_SCREENS = CACHE_DIR / "whatsapp-screens"
LOCK_STALE_S = 600  # a lock older than this was left by a process that died
QUEUE_STALE_S = 120  # a queue note older than this is from a process that gave up or died
# Instagram's answer for a handle it can't show. Golden rule: open it twice
# before moving on (it is sometimes a passing hiccup).
NOT_FOUND = re.compile(r"user not found|page isn.t available|link you followed may be broken", re.I)
GAP = (10.0, 20.0)
STATE_NS = "social-state"
APP_PAUSE = 12 * 3600
# Screens that need the user, never the worker.
STOP_SCREEN = re.compile(r"challenge|checkpoint|login|signup|nux|twofac|captcha|confirm", re.I)
# Of those, the ones that mean the account itself was challenged. A plain login
# or signup screen only means the app is not signed in, which is the user's job
# to fix but is not an incident: it pauses that app, it does not stop the phone.
CHALLENGE_SCREEN = re.compile(r"challenge|checkpoint|twofac|captcha|confirm", re.I)
EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}")
BOUNDS = re.compile(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]")
PHONE = re.compile(r"^\+?[\d\s().-]{7,20}$")
# ambient: what a Reel shows, what the overflow menu may be tapped for, and how
# a profile's handle looks. The menu is the dangerous one -- it holds Report and
# Unfollow -- so only these two labels are ever tapped.
REEL_ANCHORS = ("Like", "Unlike", "Comment", "Share")
MENU_INTEREST = ("Interested", "Not interested")
HANDLE = re.compile(r"^[a-z0-9._]{3,30}$")
HANDLE_RIDS = ("username", "profile_name", "title", "name")
AD_ACTIVITY = re.compile(r"leadads|browserlite|inappbrowser", re.I)
AD_LABELS = {"sponsored", "gesponsert", "werbung", "anzeige", "ad", "learn more", "mehr dazu",
             "jetzt bewerben", "apply now", "sign up", "registrieren", "shop now", "jetzt kaufen"}
# A failed adb command reads like this; the device dropping off USB is common
# enough that every read-only command is retried, and no input command is.
TRANSPORT_ERRORS = ("device not found", "device offline", "no devices/emulators",
                    "device unauthorized", "error: closed", "cannot connect")
DUMP_TAIL = "</hierarchy>"


class PhoneUnavailable(RuntimeError):
    """The phone could not be read, or an input command may not have landed."""


@dataclass
class Node:
    text: str
    desc: str
    rid: str
    package: str
    clickable: bool
    center: tuple[int, int]
    bounds: tuple[int, int, int, int] = (0, 0, 0, 0)
    selected: bool = False
    cls: str = ""  # the widget class, e.g. android.widget.EditText

    @property
    def label(self) -> str:
        return (self.text or self.desc).strip()

    def holds(self, x: int, y: int) -> bool:
        left, top, right, bottom = self.bounds
        return left <= x <= right and top <= y <= bottom


# ── a school's newest post (posts.py) ───────────────────────────────────────
#
# The Instagram app labels every post in a profile's feed with its header,
# "<handle> posted a photo [in <place>] October 12" (the year only when it is
# not this one; "3 days ago" for the last week), and its caption as one text
# view that starts with the handle and ends in "… more" until expanded.

_MONTHS = ("january", "february", "march", "april", "may", "june", "july", "august",
           "september", "october", "november", "december")
_HEADER_DATE = re.compile(r"\b(" + "|".join(_MONTHS) + r") (\d{1,2})(?:, (\d{4}))?\s*$", re.I)
_RELATIVE = re.compile(r"\b(\d+|an?|one) (second|minute|hour|day|week)s? ago\s*$", re.I)
_POSTED = re.compile(r"\bposted (?:a |an )?([a-z]+)", re.I)
_MORE_TAIL = re.compile(r"\s*(?:…|\.\.\.?|\.\.…)?\s*more\s*$", re.I)


def post_date(text: str, now: datetime_t) -> date_t | None:
    """The date at the end of a post header, as a calendar date."""
    today = now.date()
    m = _HEADER_DATE.search(text)
    if m:
        month, day = _MONTHS.index(m[1].lower()) + 1, int(m[2])
        year = int(m[3]) if m[3] else today.year
        try:
            when = date_t(year, month, day)
        except ValueError:
            return None
        if not m[3] and when > today + timedelta(days=1):
            when = date_t(year - 1, month, day)  # "December 30" read in January
        return when
    m = _RELATIVE.search(text)
    if m:
        n = 1 if m[1].lower() in {"a", "an", "one"} else int(m[1])
        unit = m[2].lower()
        delta = {"second": timedelta(seconds=n), "minute": timedelta(minutes=n),
                 "hour": timedelta(hours=n), "day": timedelta(days=n),
                 "week": timedelta(weeks=n)}[unit]
        return (now - delta).date()
    if re.search(r"\byesterday\s*$", text, re.I):
        return today - timedelta(days=1)
    if re.search(r"\b(?:just now|today)\s*$", text, re.I):
        return today
    return None


def post_kind(header: str) -> str:
    m = _POSTED.search(header)
    kind = (m[1].lower() if m else "post").rstrip("s")
    return kind if kind in {"photo", "video", "reel", "carousel"} else "post"


def caption_text(label: str, handle: str) -> str:
    """The caption from "<handle> <caption>… more"."""
    text = label.strip()
    if text.lower().startswith(handle.lower()):
        text = text[len(handle):]
    return _MORE_TAIL.sub("", text).strip()


@dataclass
class FeedPost:
    header: str
    kind: str
    posted_on: date_t
    caption: str = ""
    expanded: bool = False


def newest_post(posts: list[FeedPost]) -> FeedPost | None:
    """The newest post with a caption worth quoting, else the newest one.
    A pinned post sits first in the grid however old it is, so the dates decide."""
    worded = [p for p in posts if len(p.caption.split()) >= 3]
    pool = worded or posts
    if not pool:
        return None
    return max(pool, key=lambda p: p.posted_on)  # max keeps the first of equals


_FB_SHORT = re.compile(r"^(\d+)\s*(m|min|mins|h|hr|hrs|d|w|wk|y|yr)$", re.I)
_FB_DATE = re.compile(r"^(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.? (\d{1,2})"
                      r"(?:, (\d{4}))?", re.I)
_FB_FOLLOWERS = re.compile(r"\b[\d.,]+\s*(?:thousand|million|[KM])?\s*(?:followers|likes|friends)\b", re.I)
_FB_UNAVAILABLE = re.compile(r"(?:content|page) isn['\u2019]?t available|page not found|"
                             r"content is no longer available", re.I)
_FB_NOT_PAGES = {"sharer", "sharer.php", "share", "groups", "events", "watch", "login", "login.php",
                 "hashtag", "story.php", "permalink.php", "photo.php", "photo", "reel", "plugins",
                 "tr", "dialog", "privacy", "policies", "help", "business", "ads", "marketplace",
                 "home.php", "search", "gaming", "stories", "notes", "media", "l.php"}


def fb_page_url(url: str) -> str | None:
    """Any link to a Facebook page -> the page itself, as the app opens it:
    https://www.facebook.com/<page>, or .../profile.php?id=<n>. A post, video
    or reviews link names the page first ("/IMAASV/videos/"); the app is only
    ever asked for the page, never for a post or someone's share link."""
    m = re.match(r"^(?:https?://)?(?:[a-z0-9-]+\.)?(?:facebook|fb)\.com/([^#]*)$", (url or "").strip(), re.I)
    if not m:
        return None
    rest = m[1]
    ident = re.search(r"(?:^|[?&])id=(\d{5,})", rest)
    path = [p for p in rest.split("?")[0].split("/") if p]
    if path and path[0].lower() in {"profile.php", "people", "p"}:
        number = ident[1] if ident else next((re.sub(r"^.*-", "", p) for p in reversed(path)
                                              if re.search(r"\d{6,}$", p)), None)
        if number and number.isdigit():
            return f"https://www.facebook.com/profile.php?id={number}"
        return None
    if path and path[0].lower() == "pg" and len(path) > 1:
        path = path[1:]
    if not path:
        return None
    page = path[0]
    if page.lower() in _FB_NOT_PAGES or not re.fullmatch(r"[A-Za-z0-9.\-]{2,80}", page):
        return None
    return f"https://www.facebook.com/{page.lower()}"


def fb_post_date(meta: str, now: datetime_t) -> date_t | None:
    """The date in a Facebook post's meta line, "Pinned•Aug 19, 2022•Shared with: Public"
    or "14h•Shared with: Public"."""
    today = now.date()
    for token in (t.strip() for t in meta.split("\u2022")):
        token = re.sub(r"^pinned post\s*pinned$", "", token, flags=re.I).strip()
        m = _FB_SHORT.match(token)
        if m:
            n, unit = int(m[1]), m[2].lower()[0]
            if unit == "y":
                return None  # "1y": too vague to write a date
            delta = {"m": timedelta(minutes=n), "h": timedelta(hours=n), "d": timedelta(days=n),
                     "w": timedelta(weeks=n)}[unit]
            return (now - delta).date()
        if re.match(r"^yesterday\b", token, re.I):
            return today - timedelta(days=1)
        if re.match(r"^(?:just now|today)\b", token, re.I):
            return today
        m = _FB_DATE.match(token)
        if m:
            month = _MONTHS.index(next(x for x in _MONTHS if x.startswith(m[1].lower()[:3]))) + 1
            year = int(m[3]) if m[3] else today.year
            try:
                when = date_t(year, month, int(m[2]))
            except ValueError:
                return None
            if not m[3] and when > today + timedelta(days=1):
                when = date_t(year - 1, month, int(m[2]))
            return when
    return None


def fb_page_name(nodes: list[Node]) -> str | None:
    """The page's name, read from its header: the button just above "1.5K followers".
    None when the page did not open (the app falls back to the News Feed)."""
    followers = next((n for n in nodes if len(n.label) <= 60 and _FB_FOLLOWERS.search(n.label)
                      and "\u2022" not in n.label), None)
    if followers is None:
        return None
    above = [n for n in nodes if n.clickable and n.label and n.bounds[3] <= followers.bounds[1] + 4
             and n.label.lower() not in {"cover photo", "profile picture", "back", "search"}]
    if not above:
        return None
    return max(above, key=lambda n: n.bounds[3]).label.strip()


@dataclass
class PostsLookup:
    """What the phone showed of one profile's newest posts."""
    post: FeedPost | None = None
    seen: int = 0
    blocked: str | None = None
    missing: bool = False
    note: str = ""


@dataclass
class AppLookup:
    """What the phone showed for one profile."""
    emails: dict[str, str] = field(default_factory=dict)  # address -> "contact" | "page"
    phones: list[str] = field(default_factory=list)  # from the Contact sheet
    context: str = ""
    blocked: str | None = None  # why the app wasn't usable
    missing: bool = False  # Instagram said "User not found" on both tries


def parse_dump(xml: str) -> list[Node]:
    start, end = xml.find("<?xml"), xml.rfind(DUMP_TAIL)
    if start < 0 or end < 0:
        return []
    root = ET.fromstring(xml[start:end + len(DUMP_TAIL)])
    nodes = []
    for n in root.iter("node"):
        m = BOUNDS.match(n.get("bounds", ""))
        box = (int(m[1]), int(m[2]), int(m[3]), int(m[4])) if m else (0, 0, 0, 0)
        center = ((box[0] + box[2]) // 2, (box[1] + box[3]) // 2) if m else (0, 0)
        nodes.append(Node(n.get("text", ""), n.get("content-desc", ""), n.get("resource-id", ""),
                          n.get("package", ""), n.get("clickable") == "true", center, box,
                          n.get("selected") == "true", n.get("class", "")))
    return nodes


def emails_on_screen(nodes: list[Node]) -> list[str]:
    found: list[str] = []
    for n in nodes:
        for email in EMAIL.findall(f"{n.text} {n.desc}"):
            email = email.lower().rstrip(".")
            if email not in found:
                found.append(email)
    return found


def user_not_found(nodes: list[Node]) -> bool:
    return any(n.package == INSTAGRAM and NOT_FOUND.search(n.label) for n in nodes if n.label)


# Where a profile prints its username. The top bar's title held it until
# Instagram's 2026-11-26 layout; since then the top bar is empty and the
# username is a header line (under the display name, or the name itself).
PROFILE_HANDLE_RIDS = ("action_bar_title", "profile_header_full_name_above_vanity",
                       "profile_header_prominent_name", "profile_header_username")


def instagram_profile_shown(nodes: list[Node], handle: str) -> bool:
    """Verify the requested profile, not the old profile or a Reel's Message tab."""
    visible = [n for n in nodes if n.package == INSTAGRAM
               and n.bounds[2] > n.bounds[0] and n.bounds[3] > n.bounds[1]]
    return (any(n.rid.split("/")[-1] in PROFILE_HANDLE_RIDS
                and n.label.strip().lstrip("@").casefold() == handle.casefold() for n in visible)
            and any(n.rid.startswith(f"{INSTAGRAM}:id/profile_header_") for n in visible))


def find_button(nodes: list[Node], *names: str) -> Node | None:
    wanted = {n.lower() for n in names}
    for n in nodes:
        if n.label.lower() in wanted and n.center != (0, 0):
            return n
    return None


def reel_on_screen(nodes: list[Node]) -> bool:
    """Require the Reel's right-hand rail; feed posts also have Like buttons."""
    instagram = [n for n in nodes if n.package == INSTAGRAM]
    if any(n.rid == f"{INSTAGRAM}:id/background_dimmer" for n in instagram):
        return False  # a menu/dialog can include the Reel behind it in the tree
    width = max((n.bounds[2] for n in instagram), default=0)
    return width > 0 and any(
        n.label in REEL_ANCHORS and n.clickable and n.center[0] >= width * 0.8
        for n in instagram
    )


# ── WhatsApp screen readers ───────────────────────────────────────────────────
#
# WhatsApp is read the same way Instagram is: by resource id first, then by the
# label a person would read. Nothing here taps anything; the Galaxy methods do
# that, and only on a button this module has identified.

WA_COMPOSER_RIDS = ("com.whatsapp:id/entry", "com.whatsapp:id/message_text",
                    "com.whatsapp:id/input")
WA_SEND_RIDS = ("com.whatsapp:id/send", "com.whatsapp:id/send_button")
WA_SEND_LABELS = ("Send", "Senden", "Enviar", "Envoyer", "Invia", "Verzenden")
WA_TITLE_RIDS = ("com.whatsapp:id/conversation_contact_name", "com.whatsapp:id/contact_name",
                 "com.whatsapp:id/title", "com.whatsapp:id/conversation_title")
WA_MESSAGE_RIDS = ("com.whatsapp:id/message_text",)
# The composer's placeholder, which is not a typed message.
WA_HINT = re.compile(r"^(?:type a message|nachricht schreiben|message|mensaje|message\.\.\.|"
                     r"type a message\.\.\.)\s*$", re.I)
# Buttons that move a wa.me link from the browser into the app.
WA_CONTINUE = ("Continue to chat", "Continue", "Continue to Chat", "Weiter", "Continuar",
               "Continuer", "Continuar al chat")
# Android's chooser: the app is picked by name, then one of these.
WA_OPEN_APP = ("Just once", "Nur einmal", "Solo una vez", "Une seule fois", "Einmal",
               "Always", "Immer", "Siempre", "Toujours")
# WhatsApp's own words for a number it will not talk to.
WA_INVALID_TEXT = re.compile(
    r"phone number shared via url is invalid|invalid phone number|phone number is not valid|"
    r"this phone number is invalid|check the phone number and try again", re.I)
WA_INVITE_TEXT = re.compile(r"invite to whatsapp|isn.t on whatsapp|is not on whatsapp", re.I)
WA_NOT_INSTALLED = re.compile(r"no app (?:was )?found|whatsapp.*not installed", re.I)
# "Try again later", a ban notice or a rate limit: stop, do not retry through it.
WA_PUSHBACK = re.compile(
    r"try again later|too many (?:messages|attempts)|you.re (?:temporarily )?blocked|"
    r"temporarily banned|account is being reviewed|unusual activity", re.I)


@dataclass
class WaLookup:
    """What the phone saw for one WhatsApp DM."""
    sent: bool = False
    unverified: bool = False
    replied: bool = False
    invalid: bool = False
    not_on_whatsapp: bool = False
    blocked: str | None = None  # why the phone could not do it
    via: str = ""  # "wa.me link" or "send scheme"
    note: str = ""


def wa_digits(link: str) -> str:
    """The international digits of a wa.me link ("" when it is not one)."""
    return digits_for(link)


def wa_nodes(nodes: list[Node]) -> list[Node]:
    return [n for n in nodes if n.package in WHATSAPP_PACKAGES]


def wa_composer(nodes: list[Node]) -> Node | None:
    """The message box, which only exists inside a chat."""
    for node in wa_nodes(nodes):
        if node.rid in WA_COMPOSER_RIDS and node.bounds[2] > node.bounds[0]:
            return node
    for node in wa_nodes(nodes):
        if node.cls == "android.widget.EditText" and node.bounds[2] > node.bounds[0]:
            return node
    return None


def wa_send_button(nodes: list[Node]) -> Node | None:
    """The Send button, only ever one that is clearly the composer's own."""
    composer = wa_composer(nodes)
    for node in wa_nodes(nodes):
        if node.rid in WA_SEND_RIDS and node.clickable:
            return node
    for node in wa_nodes(nodes):
        if node.label in WA_SEND_LABELS and node.clickable:
            # Beside the composer, not floating anywhere else on the screen.
            if composer is None or abs(node.center[1] - composer.center[1]) < 220:
                return node
    return None


def wa_chat_is(nodes: list[Node], number: str) -> bool:
    """Whether the chat on screen is the one the link named.

    A number WhatsApp does not have as a contact titles the chat with the number
    itself ("+1 512-719-0123"), which is the check here. A number the phone has
    saved under a contact name cannot be checked that way; the link opened it,
    so it is accepted, and the caller notes that the title was a name.
    """
    titles = [n.label for n in wa_nodes(nodes) if n.rid in WA_TITLE_RIDS and n.label]
    digits = [re.sub(r"\D", "", t) for t in titles]
    ndigits = re.sub(r"\D", "", number)
    if any(d and (ndigits.endswith(d) or d.endswith(ndigits[-9:])) for d in digits):
        return True
    # WhatsApp names a non-contact chat after the number; when the title is a
    # name instead there is nothing to compare, and the link is the evidence.
    return bool(titles) and not any(d for d in digits if len(d) > 6)


def wa_invalid(nodes: list[Node]) -> bool:
    return any(WA_INVALID_TEXT.search(n.label) for n in nodes if n.label)


def wa_invite(nodes: list[Node]) -> bool:
    return any(WA_INVITE_TEXT.search(n.label) for n in nodes if n.label)


def wa_pushback(nodes: list[Node]) -> str:
    for node in nodes:
        if node.label and WA_PUSHBACK.search(node.label):
            return node.label[:200]
    return ""


def wa_not_installed(nodes: list[Node]) -> bool:
    return any(WA_NOT_INSTALLED.search(n.label) for n in nodes if n.label)


def wa_incoming(nodes: list[Node]) -> bool:
    """Whether the thread already holds a message from them.

    WhatsApp puts their bubbles on the left and ours on the right, so a message
    whose centre is in the left half of the screen is an incoming one. Only used
    before a later step: a reply means the sequence stops here.
    """
    messages = [n for n in wa_nodes(nodes) if n.rid in WA_MESSAGE_RIDS and n.bounds[2] > n.bounds[0]]
    if not messages:
        return False
    width = max((n.bounds[2] for n in wa_nodes(nodes)), default=0)
    if width <= 0:
        return False
    return any(n.center[0] < width * 0.45 for n in messages)


def wa_same_text(have: str, want: str) -> bool:
    """The box holds exactly the message (whitespace and emoji left alone)."""
    def fold(text: str) -> str:
        return re.sub(r"\s+", " ", (text or "").replace("\u200b", "")).strip()
    return fold(have) == fold(want)


def wa_chooser_target(nodes: list[Node]) -> Node | None:
    """The one node worth tapping between a wa.me link and the chat.

    In order: WhatsApp itself in Android's "open with" chooser (matched by the
    app's name, never a generic "Open"), then a "Just once" style choice, then
    the wa.me page's own "Continue to chat". Nothing else is ever tapped.
    """
    candidates = [n for n in nodes if n.center != (0, 0) and n.label]
    for node in candidates:
        if WHATSAPP.lower() in node.label.lower() or "whatsapp business" in node.label.lower():
            return node
    for want in WA_OPEN_APP:
        for node in candidates:
            if node.label.lower() == want.lower():
                return node
    for want in WA_CONTINUE:
        for node in candidates:
            if node.label.lower() == want.lower():
                return node
    return None


def wa_message_shown(nodes: list[Node], text: str) -> bool:
    """The message is in the thread and the box is empty again."""
    box = wa_composer(nodes)
    if box is not None and wa_same_text(box.label, text):
        return False  # still in the box: Send did not take it
    for node in wa_nodes(nodes):
        if node.rid in WA_MESSAGE_RIDS and wa_same_text(node.label, text):
            return True
    return False


def reel_is_liked(nodes: list[Node]) -> bool:
    button = find_button(nodes, "Like", "Unlike")
    return button is not None and (button.label == "Unlike" or button.selected)


def sponsored_reel(nodes: list[Node]) -> bool:
    return any(n.package == INSTAGRAM and (
        n.label.casefold() in AD_LABELS or any(part in n.rid.lower() for part in
        ("sponsored", "lead_gen", "leadgen", "lead_ads", "ad_cta", "ad_action", "cta_button",
         "static_header_business_name", "bb_primary_action_container"))) for n in nodes)


def node_at(nodes: list[Node], x: int, y: int) -> Node | None:
    """The clickable node covering a point, if any -- what a tap would hit."""
    for n in nodes:
        if n.clickable and n.center != (0, 0) and (n.bounds != (0, 0, 0, 0)) and n.holds(x, y):
            return n
    return None


def safe_centre(nodes: list[Node], width: int, height: int) -> tuple[int, int] | None:
    """A point in the middle of the Reel that no button covers, so a double tap
    lands on the video (a like) rather than on a sticker, poll or profile."""
    for x, y in ((width // 2, int(height * 0.45)), (width // 2, int(height * 0.55)),
                 (int(width * 0.35), int(height * 0.50))):
        if node_at(nodes, x, y) is None:
            return x, y
    return None


def author_handle(nodes: list[Node], width: int = 0, height: int = 0) -> tuple[str, Node] | None:
    """The Reel author's handle and the node to tap to open their profile.

    Only Instagram's explicit Reel-author resource IDs count. Generic title,
    name and handle-shaped ad text are never treated as author controls.
    """
    for n in nodes:
        if n.package != INSTAGRAM or n.rid not in (
            f"{INSTAGRAM}:id/clips_author_username", f"{INSTAGRAM}:id/clips_username"
        ) or not n.clickable or n.center == (0, 0):
            continue
        text = (n.text or "").strip().lstrip("@")
        if not HANDLE.match(text):
            continue
        return text, n
    return None


def find_adb() -> str | None:
    local = Path(os.environ.get("LOCALAPPDATA", "")) / "Android" / "platform-tools" / "adb.exe"
    sdk = Path(os.environ.get("LOCALAPPDATA", "")) / "Android" / "Sdk" / "platform-tools" / "adb.exe"
    for candidate in (os.environ.get("EMAIL_FINDER_ADB"), shutil.which("adb"), str(local), str(sdk)):
        if candidate and Path(candidate).is_file():
            return candidate
    return None


class Galaxy:
    def __init__(self, cache: Cache, adb: str, serial: str | None = None, daily_limit: int = 150,
                 lock_path: Path | None = None, ambient: AmbientSettings | None = None) -> None:
        self.cache, self.adb, self.serial, self.daily_limit = cache, adb, serial, daily_limit
        self.lock_path = lock_path or CACHE_DIR / "galaxy.lock"
        self.ambient = ambient if ambient is not None else ambient_settings()
        self._lock = asyncio.Lock()
        self._last = 0.0
        self._size: tuple[int, int] | None = None
        self._activity = ""  # the app's launcher component, resolved once
        self._ui = None  # persistent hierarchy reader; can read a playing video
        self._session: ReelSession | None = None
        self._ambient_task: asyncio.Task | None = None
        self._stop_ambient = asyncio.Event()
        self._wanted = 0  # lookups waiting for the phone right now
        self._ambient_note = ""  # why the last slice did nothing, for the log
        self._ambient_has_turn = False
        self._fb_last_page: str | None = None  # the page the Facebook app was left on

    # ── adb plumbing ─────────────────────────────────────────────────────────

    async def _run(self, *args: str, timeout: float = 25, tries: int = 3) -> str:
        """One adb command. Read-only commands are retried: the phone drops off
        USB often enough (measured: 2 of 10 calls) that a single failure would
        otherwise be read as an empty screen. Input commands never come here."""
        text = ""
        for attempt in range(max(1, tries)):
            cmd = [self.adb] + (["-s", self.serial] if self.serial else []) + list(args)
            # pythonw hides the worker, but console children such as adb still
            # open a terminal unless each launch explicitly disables its console.
            proc = await asyncio.create_subprocess_exec(
                *cmd, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
            )
            try:
                out, _ = await asyncio.wait_for(proc.communicate(), timeout)
            except (asyncio.TimeoutError, asyncio.CancelledError) as err:
                with suppress(ProcessLookupError):
                    proc.kill()
                await proc.wait()
                if isinstance(err, asyncio.TimeoutError):
                    raise PhoneUnavailable("the phone command timed out") from err
                raise
            text = out.decode("utf-8", errors="replace")
            if not any(err in text.lower() for err in TRANSPORT_ERRORS):
                return text
            if attempt + 1 < tries:
                log.info("%s dropped off USB (%s); retrying", DEVICE_NAME, text.strip()[:80])
                await asyncio.sleep(0.6 * (attempt + 1))
        return text

    async def _shell(self, command: str, timeout: float = 25) -> str:
        return await self._run("shell", command, timeout=timeout)

    async def _input(self, command: str, timeout: float = 15) -> str:
        """A command that changes the phone (tap, swipe, key). It is never
        retried: a tap that may have landed twice is worse than a missed one."""
        out = await self._run("shell", command, timeout=timeout, tries=1)
        if any(err in out.lower() for err in TRANSPORT_ERRORS):
            raise PhoneUnavailable(f"{DEVICE_NAME} did not accept: {command}")
        return out

    def _read_live_xml(self) -> str:
        # The shell dumper waits for idle and fails on playing Reels. The
        # persistent reader returns the current tree without pausing the video.
        import uiautomator2 as u2

        if self._ui is None:
            self._ui = u2.connect(self.serial)
        self._ui.jsonrpc.setConfigurator(
            {"waitForIdleTimeout": 0, "waitForSelectorTimeout": 0}, http_timeout=12)
        return self._ui.jsonrpc.dumpWindowHierarchy(True, 50, http_timeout=12)

    async def _dump_xml(self) -> str:
        # Read directly: no on-device XML file that can outlive a failed dump.
        # Shield the read on cancellation and wait for it before releasing the
        # phone lock, so a background thread cannot overlap the next driver.
        task = asyncio.create_task(asyncio.to_thread(self._read_live_xml))
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            with suppress(Exception):
                await task
            raise
        except Exception as err:
            self._ui = None
            raise PhoneUnavailable("the live screen could not be read") from err

    async def _screen(self) -> list[Node]:
        """The screen's nodes. Raises rather than returning [] when the phone
        can't be read: an empty list would be taken for "no Contact button"."""
        for _ in range(2):
            text = await self._dump_xml()
            if DUMP_TAIL in text:
                try:
                    return parse_dump(text)
                except ET.ParseError:
                    log.info("%s returned a truncated screen dump", DEVICE_NAME)
            await asyncio.sleep(1)
        raise PhoneUnavailable("the screen could not be read")

    async def _foreground(self) -> str:
        out = await self._shell("dumpsys activity activities | grep -m1 mResumedActivity")
        m = re.search(r"u0 (\S+?)/(\S+?)[ }]", out)
        return f"{m[1]}/{m[2]}" if m else ""

    async def _geometry(self) -> tuple[int, int]:
        """The screen size in pixels, so gestures are not hard-coded to one
        phone (the A20e is 720x1560)."""
        if self._size is None:
            m = re.search(r"(\d+)x(\d+)", await self._shell("wm size"))
            self._size = (int(m[1]), int(m[2])) if m else (720, 1560)
        return self._size

    async def _tap(self, node: Node) -> None:
        await self._input(f"input tap {node.center[0]} {node.center[1]}")

    async def _tap_point(self, x: int, y: int) -> None:
        await self._input(f"input tap {x} {y}")

    async def _double_tap(self, x: int, y: int, gap: float) -> None:
        await self._input(f"input tap {x} {y}")
        await asyncio.sleep(gap)
        await self._input(f"input tap {x} {y}")

    async def _swipe(self, g: Gesture) -> None:
        await self._input(g.as_command())

    async def _key(self, name: str) -> None:
        await self._input(f"input keyevent {name}")

    async def _home(self) -> None:
        """Idempotent, so it may be retried when the link hiccups."""
        await self._shell("input keyevent KEYCODE_HOME")

    async def available(self) -> bool:
        """Is the phone usable now? Also honours the dashboard's A20e switch.

        `phone_switch` is set by the worker to what the owner set on the Jobs
        dashboard; when the phone jobs are switched off there, this process must
        leave the phone alone (ambient Reels, posts, WhatsApp, FB groups).
        """
        switch = getattr(self, "phone_switch", None)
        if switch is not None and not switch.allowed("phone-jobs"):
            log.info("%s is switched off on the Jobs dashboard; leaving it alone", DEVICE_NAME)
            return False
        try:
            if (await self._run("get-state", timeout=8)).strip() != "device":
                return False
            window = await self._shell("dumpsys window | grep -m1 isKeyguardShowing")
            if "isKeyguardShowing=true" in window:
                log.info("%s is locked; unlock it to let the worker use it", DEVICE_NAME)
                return False
            await self._shell("input keyevent KEYCODE_WAKEUP")
            return True
        except (PhoneUnavailable, OSError, asyncio.TimeoutError):
            return False

    # ── one driver at a time ─────────────────────────────────────────────────

    @property
    def _queue_path(self) -> Path:
        return self.lock_path.with_name(self.lock_path.name + ".queue")

    def _other_process_queued(self) -> bool:
        """Another process (the Instagram DM sender) is waiting for the phone.

        Without this the lock went to whoever polled first, and the worker's
        lookups and minutes-long Reel slices kept the DM sender out (2026-11-23).
        """
        try:
            owner = self._queue_path.read_text().strip()
            fresh = time.time() - self._queue_path.stat().st_mtime < QUEUE_STALE_S
        except OSError:
            return False
        return fresh and owner != str(os.getpid())

    async def _hold_phone(self, wait_s: float = 150, queue: bool = False) -> bool:
        """Take the phone, waiting up to `wait_s`. With `queue` this process
        says it is waiting, and every other driver lets it go first: lookups
        don't start and a Reel slice stops after the current Reel."""
        deadline = time.monotonic() + wait_s
        try:
            while True:
                if queue:
                    self._queue_path.write_text(str(os.getpid()))  # rewritten each poll: stays fresh
                if queue or not self._other_process_queued():
                    try:
                        fd = os.open(self.lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                        os.write(fd, str(os.getpid()).encode())
                        os.close(fd)
                        return True
                    except FileExistsError:
                        try:
                            if time.time() - self.lock_path.stat().st_mtime > LOCK_STALE_S:
                                self.lock_path.unlink(missing_ok=True)
                                continue
                        except FileNotFoundError:
                            continue
                if time.monotonic() > deadline:
                    return False
                await asyncio.sleep(2)
        finally:
            if queue:
                try:
                    if self._queue_path.read_text().strip() == str(os.getpid()):
                        self._queue_path.unlink(missing_ok=True)
                except OSError:
                    pass

    def _release_phone(self) -> None:
        """Remove the lock only while it is still ours: a hold that ran long
        enough to be taken over must not delete the new owner's lock."""
        try:
            if self.lock_path.read_text().strip() == str(os.getpid()):
                self.lock_path.unlink(missing_ok=True)
        except (FileNotFoundError, OSError):
            pass

    async def _until_profile_shown(self, handle: str) -> list[Node]:
        """Wait for this account's header; old screens are not lookup results."""
        nodes: list[Node] = []
        for _ in range(LOAD_S):
            nodes = await self._screen()
            if instagram_profile_shown(nodes, handle) or user_not_found(nodes):
                return nodes
            await asyncio.sleep(1)
        return nodes

    # ── pacing and pauses ────────────────────────────────────────────────────

    def paused_for(self, app: str) -> float:
        state = self.cache.get(STATE_NS, f"{app}-app-pause") or {}
        return max(0.0, float(state.get("until", 0)) - time.time())

    def phone_paused_for(self) -> float:
        """Seconds until the whole phone may be used again (a challenge stops
        lookups too, not just the app the challenge appeared in)."""
        state = self.cache.get(STATE_NS, "galaxy-pause") or {}
        return max(0.0, float(state.get("until", 0)) - time.time())

    def has_spare(self, keep: float = 0.4) -> bool:
        """Whether today's lookups leave room for one that is only nice to have:
        `keep` of the daily limit stays free for rows that have no address yet."""
        return self.cache.count("galaxy") < self.daily_limit * (1 - keep)

    def ready_in(self, app: str) -> float:
        """Seconds until a lookup in this app could run, 0 when it could now.

        The longest wait that applies: the whole phone's pause (a challenge in
        either app stops both), this app's own pause, and, once the day's
        lookups are spent, the counter's next day (UTC, as `Cache.reserve`
        counts it). A row that waits on the phone is deferred by this; the half
        hour it used to get meant researching it again ~30 times while a 12 h
        pause or a spent limit could not have let it through anyway.
        """
        wait = max(self.phone_paused_for(), self.paused_for(app))
        if self.cache.count("galaxy") >= self.daily_limit:
            wait = max(wait, 86400 - time.time() % 86400)
        return wait

    def _pause(self, app: str, why: str) -> None:
        self.cache.set(STATE_NS, f"{app}-app-pause", {"until": time.time() + APP_PAUSE, "why": why}, 30 * 86400)
        log.warning("%s: the %s app shows %s. It needs you on the phone; the worker leaves it alone for "
                    "%d h.", DEVICE_NAME, app.title(), why, APP_PAUSE // 3600)

    def _stop_everything(self, why: str) -> None:
        """A challenge is the loudest "we noticed you" the account gets, so go
        quiet: no lookups and no ambient activity on the phone for a while."""
        hours = self.ambient.cap_hours
        self.cache.set(STATE_NS, "galaxy-pause", {"until": time.time() + hours * 3600, "why": why},
                       30 * 86400)
        log.warning("%s showed %s. The phone is left alone entirely for %d h; clear it on the phone.",
                    DEVICE_NAME, why, hours)

    async def _turn(self, app: str) -> str | None:
        """None when the phone may be used now (after the gap), else why not."""
        if self.phone_paused_for():
            return "the phone is paused after a security check"
        if self.paused_for(app):
            return "paused"
        if not await self.available():
            return "unavailable"
        if not self.cache.reserve("galaxy", self.daily_limit):
            return "daily limit"
        wait = self._last + random.uniform(*GAP) - time.monotonic()
        if wait > 0:
            await asyncio.sleep(wait)
        self._last = time.monotonic()
        return None

    async def _stopped(self, app: str) -> str | None:
        """Why the app can't be used right now (a challenge/login screen), if so."""
        activity = await self._foreground()
        package, _, name = activity.partition("/")
        whatsapp = package in WHATSAPP_PACKAGES
        if package.startswith(("com.instagram", "com.facebook")) or whatsapp:
            # WhatsApp's registration/verification screens only appear when the
            # account is signed out or being checked; a chat screen never matches.
            if STOP_SCREEN.search(name):
                self._pause(app, f"a {name.rsplit('.', 1)[-1]} screen")
                if CHALLENGE_SCREEN.search(name) and self.ambient.stop_lookups_on_challenge:
                    # A challenge is about the account, so the phone stops entirely.
                    self._stop_everything(f"a {name.rsplit('.', 1)[-1]} screen")
                return name
        return None

    # ── leaving the app ──────────────────────────────────────────────────────

    @property
    def ambient_running(self) -> bool:
        return self._ambient_task is not None and not self._ambient_task.done()

    async def _leave(self, mode: str) -> None:
        """`home` (the default, what a lookup always did) or `reels`, which hands
        the phone back to the running ambient session instead of putting the app
        away in the middle of what looks like one continuous session."""
        try:
            if mode == "reels":
                await self._key("KEYCODE_BACK")
            else:
                await self._home()
        except (PhoneUnavailable, OSError, asyncio.TimeoutError):
            log.info("%s: could not leave the app cleanly", DEVICE_NAME)

    # ── Instagram ────────────────────────────────────────────────────────────

    async def instagram(self, handle: str, return_to: str | None = None) -> AppLookup:
        if not re.fullmatch(r"[A-Za-z0-9._]{1,30}", handle):
            return AppLookup(blocked="invalid Instagram handle")
        leave = return_to or ("reels" if self.ambient_running else "home")
        self._wanted += 1  # an ambient slice yields after at most one Reel
        try:
            async with self._lock:
                if not await self._hold_phone():
                    return AppLookup(blocked="busy (another process is using the phone)")
                try:
                    why = await self._turn("instagram")
                    if why:
                        return AppLookup(blocked=why)
                    try:
                        log.info("%s Instagram: opening @%s", DEVICE_NAME, handle)
                        found = await self._instagram(handle)
                        log.info("%s Instagram @%s: %s", DEVICE_NAME, handle,
                                 found.blocked or ("profile missing" if found.missing else
                                 f"profile verified; {len(found.emails)} address(es)"))
                        return found
                    except PhoneUnavailable as err:
                        log.info("%s: %s", DEVICE_NAME, err)
                        return AppLookup(blocked="the phone stopped answering")
                    finally:
                        await self._leave(leave)
                finally:
                    self._release_phone()
        finally:
            self._wanted -= 1

    async def _instagram(self, handle: str) -> AppLookup:
        result = AppLookup()
        missing = False
        for visit in range(2):
            stop = await self._stopped("instagram")
            if stop:
                result.blocked = stop
                return result
            await self._input(f"am start -a android.intent.action.VIEW -d https://www.instagram.com/{handle}/ -p {INSTAGRAM}")
            nodes = await self._until_profile_shown(handle)
            stop = await self._stopped("instagram")
            if stop:
                result.blocked = stop
                return result
            missing = user_not_found(nodes)
            if not missing and instagram_profile_shown(nodes, handle):
                break
            log.info("Instagram @%s: %s (try %d of 2)", handle,
                     "user not found" if missing else "requested profile did not open", visit + 1)
            await asyncio.sleep(2)
        else:
            result.missing = missing
            result.blocked = None if missing else "requested Instagram profile did not open"
            return result
        contact = None
        for attempt in range(2):
            if attempt:
                await self._until_profile_shown(handle)  # allow delayed profile controls to load
            await asyncio.sleep(SETTLE_S)
            stop = await self._stopped("instagram")
            if stop:
                result.blocked = stop
                return result
            nodes = await self._screen()
            if not instagram_profile_shown(nodes, handle):
                return AppLookup(blocked="Instagram left the requested profile before contact lookup")
            nodes = [n for n in nodes if n.package == INSTAGRAM]
            result.context = " ".join(n.label for n in nodes if n.label)[:2000]
            for email in emails_on_screen(nodes):
                result.emails.setdefault(email, "page")
            contact = find_button(nodes, "Contact", "Email")
            if contact or attempt:
                break
        if contact:
            emails, result.phones = await self._open_contact(contact)
            for email in emails:
                result.emails[email] = "contact"
        return result

    async def instagram_posts(self, handle: str, return_to: str | None = None,
                              max_posts: int = 4) -> PostsLookup:
        """The newest of a profile's first posts, read in the Instagram app."""
        if not re.fullmatch(r"[A-Za-z0-9._]{1,30}", handle):
            return PostsLookup(blocked="invalid Instagram handle")
        leave = return_to or ("reels" if self.ambient_running else "home")
        self._wanted += 1
        try:
            async with self._lock:
                if not await self._hold_phone():
                    return PostsLookup(blocked="busy (another process is using the phone)")
                try:
                    why = await self._turn("instagram")
                    if why:
                        return PostsLookup(blocked=why)
                    try:
                        log.info("%s Instagram: reading the newest posts of @%s", DEVICE_NAME, handle)
                        found = await self._instagram_posts(handle, max_posts)
                        log.info("%s Instagram @%s posts: %s", DEVICE_NAME, handle,
                                 found.blocked or ("profile missing" if found.missing else
                                 f"{found.seen} read; newest {found.post.posted_on} "
                                 f"({len(found.post.caption)} caption chars)" if found.post else
                                 found.note or "none readable"))
                        return found
                    except PhoneUnavailable as err:
                        log.info("%s: %s", DEVICE_NAME, err)
                        return PostsLookup(blocked="the phone stopped answering")
                    finally:
                        await self._leave(leave)
                finally:
                    self._release_phone()
        finally:
            self._wanted -= 1

    async def _instagram_posts(self, handle: str, max_posts: int) -> PostsLookup:
        result = PostsLookup()
        for visit in range(2):
            stop = await self._stopped("instagram")
            if stop:
                result.blocked = stop
                return result
            await self._input(f"am start -a android.intent.action.VIEW -d https://www.instagram.com/{handle}/ -p {INSTAGRAM}")
            nodes = await self._until_profile_shown(handle)
            if user_not_found(nodes):
                result.missing = True
                return result
            if instagram_profile_shown(nodes, handle):
                break
            await asyncio.sleep(2)
        else:
            result.blocked = "requested Instagram profile did not open"
            return result
        await asyncio.sleep(SETTLE_S)
        width, height = await self._geometry()
        tiles: list[Node] = []
        for _ in range(3):
            nodes = [n for n in await self._screen() if n.package == INSTAGRAM]
            if any("this account is private" in n.label.lower() for n in nodes):
                result.note = "the account is private"
                return result
            tiles = [n for n in nodes if n.clickable and " at row " in n.label.lower()]
            if tiles:
                break
            await self._input(f"input swipe {width // 2} {int(height * 0.75)} {width // 2} {int(height * 0.35)} 400")
            await asyncio.sleep(1.5)
        if not tiles:
            result.note = "no posts on the profile"
            return result
        # A Reel tile opens the Reels viewer, which shows no date: start the
        # feed at the first photo or carousel instead.
        tiles.sort(key=lambda n: (n.bounds[1], n.bounds[0]))
        start = next((t for t in tiles if not t.label.lower().startswith("reel")), tiles[0])
        await self._tap(start)
        await asyncio.sleep(2.5)
        now = datetime_t.now()
        posts: dict[str, FeedPost] = {}
        last: FeedPost | None = None
        previous: set[str] = set()
        for _ in range(10):
            stop = await self._stopped("instagram")
            if stop:
                result.blocked = stop
                return result
            nodes = [n for n in await self._screen() if n.package == INSTAGRAM]
            labels = {f"{n.rid}|{n.label}|{n.bounds}" for n in nodes}
            expanded = False
            for n in sorted(nodes, key=lambda n: n.bounds[1]):
                if n.rid.endswith("row_feed_profile_header") and n.label:
                    when = post_date(n.label, now)
                    if when is None:
                        continue
                    if n.label not in posts:
                        if len(posts) >= max_posts:
                            break
                        posts[n.label] = FeedPost(n.label, post_kind(n.label), when)
                    last = posts[n.label]
                elif (last is not None and n.cls.endswith("IgTextLayoutView")
                      and n.label.lower().startswith(handle.lower() + " ")):
                    text = caption_text(n.label, handle)
                    if len(text) > len(last.caption):
                        last.caption = text
                    if not last.expanded and _MORE_TAIL.search(n.label):
                        last.expanded = True
                        more = next((b for b in nodes if b.clickable and b.label.lower() == "more"
                                     and n.bounds[1] - 5 <= b.bounds[1] <= n.bounds[3] + 5), None)
                        if more is not None:
                            await self._tap(more)
                            await asyncio.sleep(1.2)
                            expanded = True
                            break
            if expanded:
                continue
            if len(posts) >= max_posts or labels == previous:
                break
            previous = labels
            await self._input(f"input swipe {width // 2} {int(height * 0.8)} {width // 2} {int(height * 0.3)} 500")
            await asyncio.sleep(1.5)
        result.seen = len(posts)
        result.post = newest_post(list(posts.values()))
        if result.post is None:
            result.note = "no post date could be read"
        await self._key("KEYCODE_BACK")  # the feed, back to the profile
        return result

    async def facebook_posts(self, url: str, return_to: str | None = None,
                             max_posts: int = 4) -> PostsLookup:
        """The newest of a Facebook page's first posts, read in the Facebook app."""
        leave = return_to or ("reels" if self.ambient_running else "home")
        self._wanted += 1
        try:
            async with self._lock:
                if not await self._hold_phone():
                    return PostsLookup(blocked="busy (another process is using the phone)")
                try:
                    why = await self._turn("facebook")
                    if why:
                        return PostsLookup(blocked=why)
                    try:
                        log.info("%s Facebook: reading the newest posts of %s", DEVICE_NAME, url)
                        found = await self._facebook_posts(url, max_posts)
                        log.info("%s Facebook %s posts: %s", DEVICE_NAME, url,
                                 found.blocked or (f"{found.seen} read; newest {found.post.posted_on} "
                                 f"({len(found.post.caption)} caption chars)" if found.post else
                                 found.note or "none readable"))
                        return found
                    except PhoneUnavailable as err:
                        log.info("%s: %s", DEVICE_NAME, err)
                        return PostsLookup(blocked="the phone stopped answering")
                    finally:
                        await self._leave("home" if leave == "reels" else leave)
                finally:
                    self._release_phone()
        finally:
            self._wanted -= 1

    async def _facebook_posts(self, url: str, max_posts: int) -> PostsLookup:
        result = PostsLookup()
        page_url = fb_page_url(url)
        if page_url is None:
            result.note = "not a Facebook page link"
            return result
        page, problem = await self._open_fb_page(page_url)
        if problem == "missing":
            result.missing = True
            return result
        if page is None:
            if problem == "the Facebook page did not open":
                result.note = problem
            else:
                result.blocked = problem
            return result
        width, height = await self._geometry()
        now = datetime_t.now()
        posts: dict[str, FeedPost] = {}
        author: str | None = None
        last: FeedPost | None = None
        previous: set[str] = set()
        for _ in range(12):
            nodes = [n for n in await self._screen() if n.package == FACEBOOK]
            labels = {f"{n.label}|{n.bounds}" for n in nodes}
            expanded = False
            for n in sorted(nodes, key=lambda n: n.bounds[1]):
                label = n.label.strip()
                if label.endswith(" profile picture"):
                    author, last = label[: -len(" profile picture")].strip(), None
                elif "\u2022" in label and "shared with" in label.lower():
                    if author != page or re.match(r"^ad\b", label, re.I):
                        last = None
                        continue
                    when = fb_post_date(label, now)
                    if when is None:
                        continue
                    key = f"{label}|{when}"
                    if key not in posts:
                        if len(posts) >= max_posts:
                            break
                        posts[key] = FeedPost(key, "post", when)
                    last = posts[key]
                elif (last is not None and n.clickable and n.cls.endswith("ViewGroup")
                      and len(label) >= 12 and not label.lower().startswith("shared link")
                      and n.bounds[2] - n.bounds[0] > width // 2):
                    text = _MORE_TAIL.sub("", re.sub(r"\u2026\s*mor$", "", label)).strip()
                    if len(text) > len(last.caption):
                        last.caption = text
                    if not last.expanded and re.search(r"\u2026\s*mor(?:e)?$", label):
                        last.expanded = True
                        more = next((b for b in nodes if b.clickable and b.label.lower() == "more"
                                     and n.bounds[1] - 5 <= b.bounds[1] <= n.bounds[3] + 5), None)
                        if more is not None:
                            await self._tap(more)
                            await asyncio.sleep(1.2)
                            expanded = True
                            break
            if expanded:
                continue
            if len(posts) >= max_posts or labels == previous:
                break
            previous = labels
            await self._input(f"input swipe {width // 2} {int(height * 0.8)} {width // 2} {int(height * 0.3)} 500")
            await asyncio.sleep(1.8)
        result.seen = len(posts)
        result.post = newest_post(list(posts.values()))
        if result.post is None:
            result.note = "no post on the page could be read"
        return result

    async def _open_contact(self, button: Node) -> tuple[list[str], list[str]]:
        """Contact (or Email) button -> the addresses (and phone numbers) it holds.
        The Instagram app lists them on its Contact sheet ("Call ...", "Email ...")."""
        await self._tap(button)
        await asyncio.sleep(1.5)
        for attempt in range(4):
            sheet = await self._screen()
            if any(n.package in EMAIL_APPS or (n.package == INSTAGRAM and
                   ("contact_option" in n.rid or n.label.lower() in {"call", "send email", "directions"}))
                   for n in sheet):
                break
            if attempt < 3:
                await asyncio.sleep(0.5)
        else:
            raise PhoneUnavailable("Instagram Contact did not open its sheet or email app")
        if any(n.package in EMAIL_APPS for n in sheet):
            found = emails_on_screen([n for n in sheet if n.package in EMAIL_APPS])
            await self._discard_draft(sheet)
            return found, []
        sheet = [n for n in sheet if n.package == INSTAGRAM]
        found = emails_on_screen(sheet)
        phones = [n.label for n in sheet if n.rid.endswith("contact_option_sub_text") and PHONE.match(n.label)]
        if found:
            await self._shell("input keyevent KEYCODE_BACK")  # close the sheet
            return found, phones
        email_option = find_button(sheet, "Email", "Send email", "Email address")
        if email_option is None and button.label.lower() != "email":
            await self._shell("input keyevent KEYCODE_BACK")
            return [], phones
        if email_option is not None:
            await self._tap(email_option)
        await asyncio.sleep(2.5)
        draft = await self._screen()
        found = emails_on_screen([n for n in draft if n.package in EMAIL_APPS])
        await self._discard_draft(draft)
        return found, phones

    async def _discard_draft(self, nodes: list[Node]) -> None:
        """Leave the email app without sending: overflow menu -> Discard, then close it."""
        if not any(n.package in EMAIL_APPS for n in nodes):
            await self._shell("input keyevent KEYCODE_BACK")
            return
        menu = find_button(nodes, "More options")
        if menu:
            await self._tap(menu)
            await asyncio.sleep(1)
            discard = find_button(await self._screen(), "Discard")
            if discard:
                await self._tap(discard)
                await asyncio.sleep(1)
                confirm = find_button(await self._screen(), "Discard")
                if confirm:
                    await self._tap(confirm)
        for package in EMAIL_APPS:
            await self._shell(f"am force-stop {package}")

    # ── Facebook ─────────────────────────────────────────────────────────────

    async def facebook(self, url: str, return_to: str | None = None) -> AppLookup:
        leave = return_to or ("reels" if self.ambient_running else "home")
        self._wanted += 1
        try:
            async with self._lock:
                if not await self._hold_phone():
                    return AppLookup(blocked="busy (another process is using the phone)")
                try:
                    why = await self._turn("facebook")
                    if why:
                        return AppLookup(blocked=why)
                    try:
                        return await self._facebook(url)
                    except PhoneUnavailable as err:
                        log.info("%s: %s", DEVICE_NAME, err)
                        return AppLookup(blocked="the phone stopped answering")
                    finally:
                        await self._leave(leave)
                finally:
                    self._release_phone()
        finally:
            self._wanted -= 1

    async def _open_fb_page(self, url: str) -> tuple[str | None, str]:
        """Open a page in the Facebook app: (its name, "") once its header is on
        screen, else (None, why), with why == "missing" for a page Facebook says
        is gone. The app refuses https links ("unable to resolve Intent": the old
        lookup then read whatever screen was up), but takes fb://facewebmodal.
        Only the app's own nodes count, and only a page header: the app falls
        back to the News Feed for a link it can't show, and that is never read."""
        out = await self._shell(f"am start -a android.intent.action.VIEW -d 'fb://facewebmodal/f?href={url}'")
        if "unable to resolve" in out.lower() or out.lower().lstrip().startswith("error"):
            return None, "the Facebook app did not take the page link"
        stale = self._fb_last_page
        feed = False
        for second in range(LOAD_S):
            await asyncio.sleep(1)
            stop = await self._stopped("facebook")
            if stop:
                return None, stop
            nodes = [n for n in await self._screen() if n.package == FACEBOOK]
            if any(_FB_UNAVAILABLE.search(n.label) for n in nodes):
                return None, "missing"
            # Other people's posts with no page header: the app is up and showed
            # its News Feed, which is what it does for a page it won't show.
            feed = any("shared with" in n.label.lower() for n in nodes) and not fb_page_name(nodes)
            name = fb_page_name(nodes)
            # The last page this phone opened can show for a moment before the
            # new one: the same name only counts once it has stayed a while.
            if name and (name != stale or second >= 4):
                self._fb_last_page = name
                return name, ""
        return None, ("missing" if feed else "the Facebook page did not open")

    async def _facebook(self, url: str) -> AppLookup:
        result = AppLookup()
        page_url = fb_page_url(url)
        if page_url is None:
            log.info("%s Facebook: %s is not a page link; not opened", DEVICE_NAME, url)
            result.missing = True
            return result
        name, problem = await self._open_fb_page(page_url)
        if problem == "missing":
            log.info("%s Facebook: %s isn't available to the app (gone, or it showed the News Feed)",
                     DEVICE_NAME, page_url)
            result.missing = True
            return result
        if name is None:
            result.blocked = problem
            return result
        log.info("%s Facebook: opened %s (%s)", DEVICE_NAME, page_url, name)
        width, height = await self._geometry()
        nodes: list[Node] = []
        # The address sits in the page's Details (Contact info), between the
        # header and the posts; posts carry other people's addresses, so the
        # reading stops where they begin.
        for _ in range(4):
            stop = await self._stopped("facebook")
            if stop:
                result.blocked = stop
                return result
            nodes = [n for n in await self._screen() if n.package == FACEBOOK]
            posts_top = next((n.bounds[1] for n in nodes if not n.clickable
                              and n.label.strip().lower() in {"all posts", "posts"}), None)
            details = [n for n in nodes if posts_top is None or n.bounds[1] < posts_top]
            result.context = (result.context + " " + " ".join(n.label for n in details if n.label))[:4000]
            for email in emails_on_screen(details):
                result.emails.setdefault(email, "page")
            if result.emails or posts_top is not None:
                break
            await self._input(f"input swipe {width // 2} {int(height * 0.8)} {width // 2} {int(height * 0.3)} 500")
            await asyncio.sleep(1.5)
        if not result.emails:
            about = find_button(nodes, "About", "See About info", "Contact info", "See all details")
            if about:
                await self._tap(about)
                await asyncio.sleep(SETTLE_S)
                about_nodes = [n for n in await self._screen() if n.package == FACEBOOK]
                result.context = (result.context + " " + " ".join(n.label for n in about_nodes if n.label))[:4000]
                for email in emails_on_screen(about_nodes):
                    result.emails.setdefault(email, "page")
        log.info("%s Facebook %s: %d address(es)", DEVICE_NAME, page_url, len(result.emails))
        return result

    # ── WhatsApp ─────────────────────────────────────────────────────────────
    #
    # Outreach by click-to-chat link: the worker gives this method a
    # https://wa.me/<digits> link (never a "+") and the text, and it opens the
    # chat, checks what WhatsApp says, types and sends, then verifies the
    # message on screen. Everything it needs is read from the screen first; a
    # screen it cannot read is reported, never guessed at. It never opens
    # WhatsApp's own menus, never touches a group and never sends to a chat it
    # could not open from the link.

    async def whatsapp(self, link: str, text: str, *, dry_run: bool = False,
                       check_reply: bool = True) -> WaLookup:
        number = wa_digits(link)
        if not number:
            return WaLookup(blocked="not a wa.me link", invalid=True)
        if not text.strip():
            return WaLookup(blocked="no message text")
        self._wanted += 1
        try:
            async with self._lock:
                if not await self._hold_phone(wait_s=120, queue=True):
                    return WaLookup(blocked="busy (another process is using the phone)")
                try:
                    why = await self._wa_turn()
                    if why:
                        return WaLookup(blocked=why)
                    try:
                        found = await self._whatsapp(link, number, text, dry_run=dry_run,
                                                     check_reply=check_reply)
                        log.info("%s WhatsApp +%s: %s", DEVICE_NAME, number,
                                 found.blocked or ("dry run" if dry_run else
                                                   "replied" if found.replied else
                                                   "sent" if found.sent else
                                                   "invalid" if found.invalid else "unverified"))
                        return found
                    except PhoneUnavailable as err:
                        log.info("%s: %s", DEVICE_NAME, err)
                        return WaLookup(blocked="the phone stopped answering")
                    finally:
                        await self._leave("home")
                finally:
                    self._release_phone()
        finally:
            self._wanted -= 1

    async def _wa_turn(self) -> str | None:
        """None when a WhatsApp send may run now, else why not.

        It has its own daily counter and its own pause: a WhatsApp block must
        never stop the email finder's lookups (or the other way round), and the
        API owns the real pacing — this is only the phone's own safety net.
        """
        if self.phone_paused_for():
            return "the phone is paused after a security check"
        if self.paused_for("whatsapp"):
            return "paused"
        if not await self.available():
            return "unavailable"
        if not self.cache.reserve("whatsapp", self.daily_limit):
            return "daily limit"
        wait = self._last + random.uniform(*WA_GAP) - time.monotonic()
        if wait > 0:
            await asyncio.sleep(wait)
        self._last = time.monotonic()
        return None

    async def _whatsapp(self, link: str, number: str, text: str, dry_run: bool = False,
                        check_reply: bool = True) -> WaLookup:
        result = WaLookup()
        nodes = await self._open_wa_chat(link, number, result)
        if result.blocked or result.invalid or result.not_on_whatsapp:
            return result
        stop = await self._stopped("whatsapp")
        if stop:
            result.blocked = stop
            return result
        box = wa_composer(nodes)
        if box is None:
            if wa_invalid(nodes):
                result.invalid = True
                return result
            self.save_screen("wa-no-chat", nodes)
            result.blocked = "the chat did not open (no message box)"
            return result
        # A chat that already holds their answer means the sequence must stop:
        # sending step 2 into a conversation they started reads as a machine.
        # Checked from step 2 on; the first DM may open a chat with old history.
        if check_reply and wa_incoming(nodes):
            result.replied = True
            return result
        if dry_run:
            result.note = "dry run: chat open, nothing typed"
            return result
        # wa.me prefills the composer; anything else in there is ours to fix.
        current = await self._wa_box_text(box)
        if not wa_same_text(current, text):
            await self._tap(box)
            await asyncio.sleep(0.6)
            await self._we_type(box, text)
        nodes = await self._screen()
        box = wa_composer(nodes)
        if box is None:
            self.save_screen("wa-box-gone", nodes)
            result.blocked = "the message box closed before sending"
            return result
        current = await self._wa_box_text(box)
        if not wa_same_text(current, text):
            self.save_screen("wa-typed", nodes)
            result.blocked = "the message box does not hold exactly the message"
            await self._we_type(box, "")
            return result
        button = wa_send_button(nodes)
        if button is None:
            self.save_screen("wa-no-send", nodes)
            result.blocked = "no Send button next to the message box"
            await self._we_type(box, "")
            return result
        await self._tap(button)
        await asyncio.sleep(2.5)
        nodes = await self._screen()
        why = wa_pushback(nodes)
        if why:
            self.save_screen("wa-pushback", nodes)
            self._pause("whatsapp", f"a notice: {why[:60]}")
            result.blocked = f"WhatsApp said: {why}"
            return result
        if wa_message_shown(nodes, text):
            result.sent = True
            return result
        self.save_screen("wa-after-send", nodes)
        result.unverified = True
        result.note = "Send was tapped; the message was not seen afterwards"
        return result

    async def _open_wa_chat(self, link: str, number: str, result: "WaLookup") -> list[Node]:
        """Open the link's chat, handling the browser interstitial and the app chooser.

        Primary path is the link itself (that is the whole mechanism); when the
        browser path cannot reach the chat, the same chat is opened with
        WhatsApp's own send scheme, and `via` records which one worked.

        Neither path taps anything generic: WhatsApp is picked by its own name in
        Android's chooser, and the only other buttons tapped are the ones a
        wa.me page and that chooser put there ("Continue to chat", "Just once").
        """
        for attempt in range(2):
            url = link if attempt == 0 else f"whatsapp://send?phone={number}"
            out = await self._shell(f"am start -a android.intent.action.VIEW -d '{url}'")
            if WA_NOT_INSTALLED.search(out or "") or (attempt == 0 and
                                                      re.search(r"Error: Activity not started|"
                                                                r"No Activity found", out or "")):
                result.blocked = "WhatsApp is not installed on the phone, or cannot open links"
                return []
            await asyncio.sleep(2.0)
            for _ in range(WA_LOAD_TRIES):
                nodes = await self._screen()
                stop = await self._stopped("whatsapp")
                if stop:
                    result.blocked = stop
                    return nodes
                if wa_not_installed(nodes):
                    result.blocked = "WhatsApp is not installed on the phone"
                    return nodes
                if wa_invalid(nodes):
                    result.invalid = True
                    return nodes
                if wa_invite(nodes):
                    result.not_on_whatsapp = True
                    return nodes
                if wa_composer(nodes) is not None:
                    result.via = "wa.me link" if attempt == 0 else "send scheme"
                    # We must be in the chat the link named, not the last one
                    # still on screen from an earlier send.
                    if wa_chat_is(nodes, number):
                        return nodes
                    self.save_screen("wa-other-chat", nodes)
                    break
                nudge = wa_chooser_target(nodes)
                if nudge is not None:
                    await self._tap(nudge)
                await asyncio.sleep(1.5)
            else:
                self.save_screen("wa-no-open", nodes)
        result.blocked = "WhatsApp did not open the chat for that link"
        return []

    async def _we_type(self, box: Node, text: str) -> None:
        """Type into WhatsApp's box through UiAutomator, exactly like the IG sender."""
        ui = self._ui
        if ui is None:
            raise PhoneUnavailable("no UiAutomator connection to type with")
        selector = {"resourceId": box.rid} if box.rid else {"className": "android.widget.EditText",
                                                           "packageName": WHATSAPP}
        await asyncio.to_thread(lambda: ui(**selector).set_text(text))

    async def _wa_box_text(self, box: Node) -> str:
        ui = self._ui
        if ui is None:
            return box.label
        selector = {"resourceId": box.rid} if box.rid else {"className": "android.widget.EditText",
                                                           "packageName": WHATSAPP}
        try:
            value = await asyncio.to_thread(lambda: ui(**selector).get_text())
        except Exception:  # noqa: BLE001 - the dump's own text is the fallback
            return box.label
        return "" if WA_HINT.match((value or "").strip()) else (value or "")

    # ── the ambient Reels session ────────────────────────────────────────────
    #
    # Between lookups the phone watches Reels, so the account looks like what it
    # is logged in as rather than like something that only ever opens profiles.
    # A lookup preempts the session at the next gesture.

    AMBIENT_NS = "ambient-state"
    # action -> (counter name, per-hour setting, per-day setting)
    CAPS = {"like": ("ambient-like", "likes_per_hour", "likes_per_day"),
            "interest": ("ambient-interest", "interests_per_hour", "interests_per_day"),
            "follow": ("ambient-follow", "follows_per_hour", "follows_per_day")}

    def save_screen(self, step: str, nodes: list[Node]) -> None:
        """Keep what the phone showed, for the WhatsApp screens the user reviews."""
        try:
            WA_SCREENS.mkdir(parents=True, exist_ok=True)
            stamp = time.strftime("%Y%m%dT%H%M%S")
            rows = [{"label": n.label[:600], "rid": n.rid.split("/")[-1], "cls": n.cls.split(".")[-1],
                     "click": n.clickable, "bounds": n.bounds}
                    for n in nodes if n.package in (WHATSAPP, WHATSAPP_BUSINESS)]
            (WA_SCREENS / f"{stamp}-{step}.json").write_text(
                json.dumps(rows, indent=0, ensure_ascii=False), encoding="utf-8")
            for old in sorted(WA_SCREENS.glob("*.json"))[:-80]:
                old.unlink(missing_ok=True)
        except OSError:
            pass

    def _followed(self) -> set[str]:
        return set(self.cache.get(self.AMBIENT_NS, "followed") or [])

    def _remember_follow(self, handle: str) -> None:
        self.cache.set(self.AMBIENT_NS, "followed", sorted(self._followed() | {handle})[-500:],
                       180 * 86400)

    def followed_handles(self) -> list[str]:
        """Handles the ambient session has followed, for the user to review."""
        return sorted(self._followed())

    async def _launcher_component(self) -> str:
        """The component a launcher tap would start, resolved once."""
        if not self._activity:
            out = await self._shell(f"cmd package resolve-activity --brief {INSTAGRAM}")
            line = out.strip().splitlines()[-1].strip() if out.strip() else ""
            self._activity = line if "/" in line and " " not in line \
                else f"{INSTAGRAM}/.activity.MainTabActivity"
        return self._activity

    async def _resync(self) -> bool:
        """One Back, then check: an action may have left a dialog or a profile
        up. True when a Reel is showing again."""
        await self._key("KEYCODE_BACK")
        await asyncio.sleep(1.5)
        return reel_on_screen(await self._screen())

    async def _ensure_reels(self) -> bool:
        """Get to a Reel, tapping only verified labels; False says why not."""
        stop = await self._stopped("instagram")
        if stop:
            self._ambient_note = f"stopped on a {stop.rsplit('.', 1)[-1]} screen"
            return False
        activity = await self._foreground()
        if activity.startswith(INSTAGRAM + "/") and AD_ACTIVITY.search(activity):
            log.warning("%s ambient: leaving ad/lead form without interacting with it", DEVICE_NAME)
            await self._shell(f"am start --activity-clear-top -n {await self._launcher_component()}")
            await asyncio.sleep(2.0)
            if AD_ACTIVITY.search(await self._foreground()):
                self._ambient_note = "could not leave the ad screen; no controls touched"
                return False
        if not (await self._foreground()).startswith(INSTAGRAM + "/"):
            await self._shell(f"am start -n {await self._launcher_component()}")
            await asyncio.sleep(4.0)
        stop = await self._stopped("instagram")
        if stop:
            self._ambient_note = f"stopped on a {stop.rsplit('.', 1)[-1]} screen"
            return False
        nodes = await self._screen()
        if reel_on_screen(nodes):
            return True
        tab = find_button(nodes, "Reels", "Clips")
        if tab is None:
            self._ambient_note = "no Reels tab on screen; " + self._describe_screen(nodes)
            return False
        await self._tap(tab)
        await asyncio.sleep(3.5)
        if reel_on_screen(await self._screen()):
            return True
        self._ambient_note = "Reels did not open"
        return False

    async def _watch_one(self, session: ReelSession) -> bool:
        """One Reel: verify the screen, watch it, maybe act, page on."""
        nodes = await self._screen()
        if not reel_on_screen(nodes):
            if not await self._resync():
                self._ambient_note = self._describe_screen(nodes)
                return False
            nodes = await self._screen()
        stop = await self._stopped("instagram")
        if stop:
            self._ambient_note = f"stopped on a {stop.rsplit('.', 1)[-1]} screen"
            return False
        dwell = session.dwell()
        if self._wanted and self._ambient_has_turn:
            dwell = min(dwell, 5.0)  # one bounded Reel between queued lookups
        if not await self._wait(dwell):
            return False  # a lookup wants the phone: stop before acting
        action = session.action()
        if action != "none" and await self._act(action, session):
            session.record(action)
        # Menus, ad forms and browser activities must never receive the next
        # swipe (or a tap interpreted from it) using the old Reel's coordinates.
        if AD_ACTIVITY.search(await self._foreground()) or not reel_on_screen(await self._screen()):
            self._ambient_note = "left Reels after an action; recovering before scrolling"
            return False
        session.watched()
        width, height = await self._geometry()
        await self._swipe(session.scroll(width, height))
        await self._wait(random.uniform(0.4, 1.2))
        if session.paging_fast():  # two reels in a row, the way a thumb does it
            await self._swipe(session.scroll(width, height))
            await self._wait(random.uniform(0.3, 0.9))
        log.info("%s ambient: %s", DEVICE_NAME, session.describe())
        return True

    async def _wait(self, seconds: float, step: float = 0.5) -> bool:
        """Wait, but come back at once when a lookup wants the phone.

        Sleeping the whole dwell in one go would hold a queued lookup for up to
        45 s, which is longer than the gap a lookup would have waited anyway.
        False means the wait was cut short and nothing should be done.
        """
        def yield_now() -> bool:
            return ((self._wanted and not self._ambient_has_turn) or self._stop_ambient.is_set()
                    or self._other_process_queued())

        left = seconds
        while left > 0:
            if yield_now():
                return False
            await asyncio.sleep(min(step, left))
            left -= step
        return not yield_now()

    def _describe_screen(self, nodes: list[Node]) -> str:
        """What was on screen, for when the Reels labels don't match: without
        this the session just quietly does nothing."""
        seen = [n.label for n in nodes if n.label][:4]
        return "not a Reels screen (saw: " + (", ".join(seen) if seen else "nothing") + ")"

    async def _act(self, action: str, session: ReelSession) -> bool:
        """Do one engagement action. False when a cap or the screen says no.

        The caps are checked first and consume their slot, so a day's worth of
        likes, follows and interest marks is bounded no matter what the random
        draw asks for.
        """
        if not getattr(self.ambient, action, False):
            return False
        if await self._stopped("instagram") or AD_ACTIVITY.search(await self._foreground()):
            return False
        nodes = await self._screen()
        if not reel_on_screen(nodes) or sponsored_reel(nodes):
            if sponsored_reel(nodes):
                log.info("%s ambient: sponsored Reel; skipping engagement", DEVICE_NAME)
            return False
        if action in self.CAPS:
            name, per_hour, per_day = self.CAPS[action]
            if not self.cache.reserve(hour_bucket(name), int(getattr(self.ambient, per_hour))):
                log.info("%s ambient: hourly %s cap reached; not acting", DEVICE_NAME, action)
                return False
            if not self.cache.reserve(name, int(getattr(self.ambient, per_day))):
                log.info("%s ambient: daily %s cap reached; not acting", DEVICE_NAME, action)
                return False
        if action == "like":
            return await self._like(nodes, session)
        if action == "follow":
            return await self._follow(nodes)
        if action == "interest":
            return await self._interest(nodes, session)
        if action == "pause":
            return await self._pause_reel(nodes)
        return False

    async def _like(self, nodes: list[Node], session: ReelSession) -> bool:
        """Tap Like once and verify the selected state (IG 449 keeps its label)."""
        if reel_is_liked(nodes):
            return False  # already liked
        button = find_button(nodes, "Like")
        if button is None:
            return False
        await self._tap(button)
        await asyncio.sleep(1.2)
        if not reel_is_liked(await self._screen()):
            log.info("%s ambient: the like did not register", DEVICE_NAME)
            return False
        log.info("%s ambient: liked Reel (selected Like control confirmed)", DEVICE_NAME)
        return True

    async def _follow(self, nodes: list[Node]) -> bool:
        """Follow only through the Reel's explicit inline Follow control."""
        if sponsored_reel(nodes) or not reel_on_screen(nodes):
            return False
        found = author_handle(nodes)
        if found is None:
            return False
        handle, _ = found
        if handle in self._followed():
            return False
        follow = next((n for n in nodes if n.package == INSTAGRAM
                       and n.rid == f"{INSTAGRAM}:id/inline_follow_button" and n.clickable
                       and n.label in ("Follow", "Folgen")), None)
        if follow is None:
            return False
        await self._tap(follow)
        await asyncio.sleep(1.5)
        if AD_ACTIVITY.search(await self._foreground()):
            log.warning("%s ambient: unexpected ad screen after Follow; stopping this action", DEVICE_NAME)
            return False
        after = await self._screen()
        if not any(n.rid == follow.rid and (n.selected or n.label in
                   ("Following", "Requested", "Abonniert", "Angefragt")) for n in after):
            log.info("%s ambient: Follow tapped for %s; result unconfirmed", DEVICE_NAME, handle)
            return False
        self._remember_follow(handle)
        log.info("%s ambient: followed %s", DEVICE_NAME, handle)
        return True

    async def _interest(self, nodes: list[Node], session: ReelSession) -> bool:
        """Overflow menu -> Interested / Not interested, and nothing else.

        That menu also holds Report, Hide and Unfollow, so only an exact label
        match is ever tapped; anything unexpected gets a Back."""
        want = MENU_INTEREST[0] if session.picks_interested() else MENU_INTEREST[1]
        target = find_button(nodes, want)
        if target is None:
            menu = find_button(nodes, "More options", "More")
            if menu is None:
                log.info("%s ambient: no Reel overflow control", DEVICE_NAME)
                return False
            await self._tap(menu)
            await asyncio.sleep(1.3)
            items = await self._screen()
            target = find_button(items, want)
        if target is None:
            await self._key("KEYCODE_BACK")
            log.info("%s ambient: %r is not offered for this Reel", DEVICE_NAME, want)
            return False
        await self._tap(target)
        await asyncio.sleep(0.3)
        # Instagram dismisses this sheet itself. An unconditional Back here
        # used to exit Reels, interrupting the very next scroll.
        confirmed = False
        for _ in range(3):
            after = await self._screen()
            confirmed = any(re.search(r"thanks for (?:your |the )?feedback|we.ll (?:show|suggest|recommend) (?:you )?(?:more|fewer)|"
                                      r"you.ll see (?:more|fewer)|(?:marked|mark) as (?:not )?interested",
                                      n.label, re.I) for n in after)
            if confirmed:
                break
            await asyncio.sleep(0.6)  # the acknowledgement may arrive after the sheet closes
        if confirmed:
            log.info("%s ambient: marked %r (feedback confirmed)", DEVICE_NAME, want)
        else:
            log.info("%s ambient: tapped %r; feedback not confirmed", DEVICE_NAME, want)
        if not reel_on_screen(after):
            await self._key("KEYCODE_BACK")
        return confirmed

    async def _pause_reel(self, nodes: list[Node]) -> bool:
        """Use a labelled video control only; video-centre taps can open ads."""
        if sponsored_reel(nodes):
            return False
        pause = find_button(nodes, "Pause video", "Video pausieren")
        if pause is None:
            return False
        await self._tap(pause)
        await self._wait(random.uniform(2.0, 6.0))
        play = find_button(await self._screen(), "Play video", "Video abspielen")
        if play is None:
            return False
        await self._tap(play)
        return True

    # ── driving the session ──────────────────────────────────────────────────

    async def _ambient_turn(self) -> str | None:
        """None when ambient activity may run now, else why not."""
        if not self.ambient.enabled:
            return "turned off"
        if self.phone_paused_for():
            return "the phone is paused after a security check"
        if self.paused_for("instagram"):
            return "the Instagram app is paused"
        if in_quiet_hours(self.ambient.quiet_hours):
            return "quiet hours"
        if not await self.available():
            return "the phone is unavailable"
        if self.cache.count("ambient-slice") >= self.ambient.slices_per_day:
            return "the daily session limit is reached"
        return None

    async def _ambient_slice(self, session: ReelSession) -> int:
        """Queue fairly with profile lookups instead of starving behind them."""
        async with self._lock:
            return await self._ambient_slice_locked(session)

    async def _ambient_slice_locked(self, session: ReelSession) -> int:
        if not await self._hold_phone(wait_s=5):
            return 0
        watched = 0
        try:
            why = await self._ambient_turn()
            if why:
                self._ambient_note = why
                return 0
            if not await self._ensure_reels():
                return 0
            if not self.cache.reserve("ambient-slice", self.ambient.slices_per_day):
                self._ambient_note = "the daily session limit is reached"
                return 0
            self._ambient_has_turn = True
            for _ in range(session.slice_length()):
                if (self._wanted and watched) or session.finished or self._stop_ambient.is_set():
                    break
                if not self.cache.reserve("ambient-gesture", self.ambient.gestures_per_day):
                    self._ambient_note = "the daily gesture limit is reached"
                    break
                if not await self._watch_one(session):
                    break
                watched += 1
        except PhoneUnavailable as err:
            self._ambient_note = str(err)
        finally:
            self._ambient_has_turn = False
            self._release_phone()
        return watched

    def _session_break(self) -> float:
        return random.uniform(2.0, 5.0)

    async def _ambient_loop(self) -> None:
        engaging = [n for n in ("like", "follow", "interest") if getattr(self.ambient, n)]
        log.info("%s ambient session: watching Reels between lookups (%s)", DEVICE_NAME,
                 "engaging with " + ", ".join(engaging) if engaging else "no engagement")
        said = ""
        while not self._stop_ambient.is_set():
            try:
                session = self._session
                if session is None:
                    session = self._session = ReelSession(self.ambient)
                    log.info("%s ambient: new session, %s", DEVICE_NAME, session.describe())
                if session.finished:
                    self._session = None
                    await asyncio.sleep(self._session_break())
                    continue
                if await self._ambient_slice(session) == 0:
                    if self._ambient_note and self._ambient_note != said:
                        said = self._ambient_note
                        log.info("%s ambient: %s", DEVICE_NAME, said)
                    await asyncio.sleep(30.0)
                    continue
                said = ""
                await asyncio.sleep(session.rest())
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - a transient error must not kill the loop
                log.exception("%s ambient: error; retrying in 5 seconds", DEVICE_NAME)
                await asyncio.sleep(5.0)

    def start_ambient(self) -> bool:
        """Watch Reels between lookups. False when it is off or already running."""
        if not self.ambient.enabled:
            log.info("Ambient Instagram sessions are off (EMAIL_FINDER_AMBIENT=off)")
            return False
        if self.ambient_running:
            return False
        self._stop_ambient.clear()
        self._ambient_task = asyncio.create_task(self._ambient_loop())
        return True

    async def stop_ambient(self) -> None:
        self._stop_ambient.set()
        task, self._ambient_task = self._ambient_task, None
        if task is not None:
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
            except Exception:  # noqa: BLE001
                log.exception("%s ambient session ended badly", DEVICE_NAME)
