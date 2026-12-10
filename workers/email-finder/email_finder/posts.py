"""One of the school's own social posts for its emails, read on the Galaxy A20e.

User's rule (2026-12-10): one unique social media post must be mentioned, with
its date and a charming online story, in at least one email of every
sequence, whatever the sequence or tag. The API decides which email carries it
(apps/api/src/sheets/social-post.ts); this loop finds the post:

  1. POST /api/social-posts/worker/claim: profiles to read, soonest-needed first.
  2. The Instagram handle: the sheet's, or the one the school's website links to.
  3. The Galaxy opens the profile in the Instagram app (or the page in the
     Facebook app, for a school with no Instagram) and reads the dates and
     captions of its first posts; the newest one with a caption is used.
  4. DeepSeek writes the paragraph: the post, its date, and a short story about
     coming across it online. One that fails the checks below is sent empty
     and the API writes its own from the caption.
  5. POST /api/social-posts/worker/results.

Every lookup costs one of the phone's daily lookups, like an address lookup.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from datetime import date

import httpx

from .android import FeedPost, Galaxy
from .config import load_settings

log = logging.getLogger(__name__)

CLAIM_EVERY_SECONDS = 120
IDLE_SECONDS = 600
CLAIM_MAX = 2

MONTHS = ("January", "February", "March", "April", "May", "June", "July", "August",
          "September", "October", "November", "December")

URL_LIKE = re.compile(r"https?://|www\.|\.com\b", re.I)
OFF_TOPIC = re.compile(r"\b(ai|a\.i\.|agent|receptionist|demo|voicemail|answering)\b", re.I)
EMOJI = re.compile("[\U0001F000-\U0001FAFF☀-➿]")


def date_text(day: date, today: date | None = None) -> str:
    """"October 12" this year, "October 12, 2024" before it: as the API writes it."""
    today = today or date.today()
    text = f"{MONTHS[day.month - 1]} {day.day}"
    return text if day.year == today.year else f"{text}, {day.year}"


SYSTEM_PROMPT = """You write one paragraph for a cold email from Ammar to the owner of a martial arts school. Ammar builds phone agents for martial arts schools, but this paragraph is not about that: it mentions one of the school's own social media posts and tells a short, charming story about coming across it online.

Rules:
- Name the platform and the post's date exactly as given, early on, like "Saw your Instagram post from October 12".
- Say what the post was about using only what the caption says. Never invent names, numbers, events, results, photos or details the caption does not state. With no caption, do not guess what the post shows.
- The story is Ammar's side of it: scrolling through martial arts school pages online, and the small human moment the post gave him (a smile, a laugh, a thought). Warm and light, a little funny is good.
- If the post is about illness, loss, a fundraiser or other hardship, be kind and respectful, never funny.
- Never claim personal facts about Ammar (family, kids, his own training, visiting the school, living nearby).
- 2 to 4 short sentences, 35 to 75 words, first person, casual everyday words, like a real person typing.
- No emojis, no hashtags, no links, no dashes of any kind between words, at most one exclamation mark, no quote longer than 12 words.
- Do not mention phones, calls, voicemail, AI, agents, receptionists, demos, booking or anything Ammar sells.

Reply with JSON only: {"paragraph": "..."}"""


def user_prompt(school: str, post: FeedPost, when: str, platform: str = "Instagram") -> str:
    caption = post.caption.strip()[:900] or "(no caption)"
    return (f"School: {school or 'the school'}\nPlatform: {platform}\nPost type: {post.kind}\n"
            f"Post date (write it exactly like this): {when}\nCaption: \"\"\"{caption}\"\"\"")


def paragraph_problems(paragraph: str, when: str, platform: str = "Instagram") -> list[str]:
    """The API's own checks (social-post.ts paragraphOk), plus emoji."""
    problems = []
    words = len(paragraph.split())
    if not 20 <= words <= 110:
        problems.append(f"it has {words} words; write 35 to 75")
    if platform.lower() not in paragraph.lower():
        problems.append(f"it must name the platform ({platform})")
    if when.split(",")[0] not in paragraph:
        problems.append(f"it must give the date exactly as: {when}")
    if URL_LIKE.search(paragraph):
        problems.append("no links")
    if OFF_TOPIC.search(paragraph):
        problems.append("nothing about AI, agents, receptionists, demos, voicemail or answering")
    if re.search("[—–]", paragraph):
        problems.append("no dashes")
    if EMOJI.search(paragraph):
        problems.append("no emojis")
    return problems


def write_paragraph(school: str, post: FeedPost, when: str, platform: str = "Instagram") -> str:
    """DeepSeek's paragraph, or "" (the API then writes its own) when it can't pass."""
    from .fb_prompts import PromptError, _post  # the DeepSeek call the FB comments use

    messages = [{"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": user_prompt(school, post, when, platform)}]
    for _ in range(2):
        try:
            raw = _post(messages, timeout=60.0)
            paragraph = str(json.loads(raw).get("paragraph", "")).strip()
        except (PromptError, OSError, ValueError, AttributeError) as err:
            log.info("Post paragraph: DeepSeek failed (%s)", err)
            return ""
        paragraph = re.sub(r"\s+", " ", paragraph)
        problems = paragraph_problems(paragraph, when, platform)
        if not problems:
            return paragraph
        messages += [{"role": "assistant", "content": raw},
                     {"role": "user", "content": "Fix it: " + "; ".join(problems)
                      + ". Reply with JSON only."}]
    log.info("Post paragraph for %s failed the checks twice; the API writes its own", school)
    return ""


_IG_LINK = re.compile(r"instagram\.com/([A-Za-z0-9._]{1,30})", re.I)
_NOT_HANDLES = {"p", "reel", "reels", "explore", "stories", "accounts", "tv", "direct", "about",
                "instagram", "share", "sharer"}


def instagram_handle(text: str) -> str | None:
    for m in _IG_LINK.finditer(text or ""):
        handle = m[1].lower().rstrip(".")
        if handle not in _NOT_HANDLES:
            return handle
    return None


_FB_LINK = re.compile(r"facebook\.com/(profile\.php\?(?:[^\"'#\s]*&)?id=\d+|[A-Za-z0-9.\-]{2,80})", re.I)
_NOT_PAGES = {"sharer", "sharer.php", "share", "groups", "events", "watch", "login", "login.php",
              "pages", "people", "hashtag", "story.php", "permalink.php", "photo.php", "reel",
              "plugins", "tr", "dialog", "privacy", "policies", "help", "business", "ads"}


def facebook_url(text: str) -> str | None:
    """A Facebook page or profile -> https://www.facebook.com/<page> (as the API keys it)."""
    for m in _FB_LINK.finditer(text or ""):
        found = m[1]
        ident = re.search(r"id=(\d+)", found)
        if found.lower().startswith("profile.php"):
            if ident:
                return f"https://www.facebook.com/profile.php?id={ident[1]}"
            continue
        if found.lower() in _NOT_PAGES or found.lower().endswith(".php"):
            continue
        return f"https://www.facebook.com/{found.lower()}"
    return None


async def links_from_site(url: str) -> tuple[str | None, str | None]:
    """The Instagram handle and Facebook page the school's website links to."""
    if not url:
        return None, None
    try:
        async with httpx.AsyncClient(follow_redirects=True, timeout=20.0, headers={
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                              "(KHTML, like Gecko) Chrome/131.0 Safari/537.36"}) as client:
            res = await client.get(url)
        html = res.text[:2_000_000]
        return instagram_handle(html), facebook_url(html)
    except (httpx.HTTPError, ValueError) as err:
        log.info("Post lookup: could not read %s (%s)", url, type(err).__name__)
        return None, None


class PostsRemote:
    def __init__(self, base: str, token: str) -> None:
        self._client = httpx.AsyncClient(base_url=f"{base}/api/social-posts/worker",
                                         headers={"x-worker-token": token}, timeout=30.0)

    async def close(self) -> None:
        await self._client.aclose()

    async def claim(self, max_items: int = CLAIM_MAX) -> list[dict]:
        res = await self._client.post("/claim", json={"max": max_items})
        res.raise_for_status()
        return res.json()

    async def results(self, results: list[dict]) -> None:
        (await self._client.post("/results", json={"results": results})).raise_for_status()


class PostsRunner:
    def __init__(self, galaxy: Galaxy, remote: PostsRemote) -> None:
        self.galaxy, self.remote = galaxy, remote

    async def lookup(self, item: dict) -> dict:
        """One claimed profile -> the result the API stores."""
        key, platform = item.get("lookupKey") or "", item.get("platform") or ""
        school = item.get("schoolTitle") or ""
        handle = instagram_handle(key) if platform == "instagram" else None
        page = facebook_url(key) if platform == "facebook" else None
        if handle is None:
            site = item.get("website") or (key if platform == "web" else "")
            site_handle, site_page = await links_from_site(site)
            handle, page = site_handle, page or site_page
        if handle is None and page is None:
            return {"id": item["id"], "outcome": "none",
                    "reason": "no Instagram or Facebook page found for it"}
        notes = []
        for app, target in (("instagram", handle), ("facebook", page)):
            if target is None:
                continue
            found = (await self.galaxy.instagram_posts(target) if app == "instagram"
                     else await self.galaxy.facebook_posts(target))
            if found.blocked:
                wait = 1800
                if "daily limit" in found.blocked:
                    wait = 6 * 3600
                elif "pause" in found.blocked:
                    wait = 4 * 3600
                return {"id": item["id"], "outcome": "retry", "reason": found.blocked[:300],
                        "retryAfterS": wait}
            if found.post is None:
                notes.append(f"{target}: {app.capitalize()} says it isn't there" if found.missing
                             else f"{target}: {found.note or 'no post could be read'}")
                continue
            return await self._found(item, school, app, target, found.post)
        return {"id": item["id"], "outcome": "none", "reason": "; ".join(notes)[:300]}

    async def _found(self, item: dict, school: str, app: str, target: str,
                     post: FeedPost) -> dict:
        name = "Instagram" if app == "instagram" else "Facebook"
        when = date_text(post.posted_on)
        paragraph = await asyncio.to_thread(write_paragraph, school, post, when, name)
        profile = f"https://www.instagram.com/{target}/" if app == "instagram" else target
        log.info("Post for %s: %s %s of %s%s", school or item.get("lookupKey"), profile, post.kind,
                 post.posted_on, "" if paragraph else " (the API writes the paragraph)")
        return {"id": item["id"], "outcome": "found", "post": {
            "platform": app,
            "profileUrl": profile,
            "postedOn": post.posted_on.isoformat(),
            "kind": post.kind,
            "caption": post.caption[:600],
            "paragraph": paragraph,
        }}

    async def loop(self, stop: asyncio.Event) -> None:
        log.info("Social posts loop started: the newest post of every lead with emails to come")
        while not stop.is_set():
            wait = CLAIM_EVERY_SECONDS
            try:
                items = await self.remote.claim()
                if not items:
                    wait = IDLE_SECONDS
                for item in items:
                    if stop.is_set():
                        break
                    result = await self.lookup(item)
                    await self.remote.results([result])
                    if result["outcome"] == "retry" and "daily limit" in result["reason"]:
                        wait = 3600
                        break
            except httpx.HTTPStatusError as err:
                log.warning("Social posts: the API said %s", err.response.status_code)
                wait = IDLE_SECONDS
            except (httpx.HTTPError, OSError) as err:
                log.warning("Social posts: %s", err)
                wait = IDLE_SECONDS
            try:
                await asyncio.wait_for(stop.wait(), timeout=wait)
            except asyncio.TimeoutError:
                pass
        await self.remote.close()


def build_runner(galaxy: Galaxy | None) -> PostsRunner | None:
    settings = load_settings()
    if galaxy is None or not settings.worker_token:
        return None
    return PostsRunner(galaxy, PostsRemote(settings.api_base, settings.worker_token))
