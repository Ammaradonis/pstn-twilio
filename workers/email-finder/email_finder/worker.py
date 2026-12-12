"""The email finder worker: runs on the user's PC, pulls rows from the API,
researches them a few at a time and posts results back. Safe to stop at any
time; unfinished rows return to the queue after 20 minutes.

  .venv/Scripts/python -m email_finder.worker
"""

from __future__ import annotations

import asyncio
import faulthandler
import logging
import logging.handlers
import signal
import os
import contextlib
import subprocess
import sys
import threading
import time
from pathlib import Path

PACKAGE_DIR = Path(__file__).resolve().parent


def code_stamp() -> tuple[tuple[str, int], ...]:
    """Names and modification times of the worker's code and scoring file."""
    files = [*PACKAGE_DIR.glob("*.py"), PACKAGE_DIR / "scoring-parameters.json"]
    return tuple(sorted((f.name, f.stat().st_mtime_ns) for f in files if f.exists()))


# Capture before slow imports/setup. Files edited during startup must not be
# mistaken for the version this process imported.
IMPORTED_CODE = code_stamp()

import httpx

from .cache import Cache
from .config import CACHE_DIR, TEMP_SWITCHED, load_settings
from .fb_runner import FbGroupsRunner, FbRemote
from .engine import Engine, Finding, Row
from .fetch import Fetcher
from .forms import FormSender
from .android import Galaxy, find_adb
from .google_free import GoogleFreeSearch
from .phone_google import PhoneFirstGoogle, PhoneGoogle
from .phone_switches import PhoneSwitches
from . import nlp
from .search import BraveSearch
from .validate import DomainChecker
from .whatsapp_runner import build_runner as build_whatsapp_runner
from .posts import build_runner as build_posts_runner

log = logging.getLogger("email_finder.worker")
IDLE_POLL_SECONDS = 20


def worker_role() -> str:
    """What this process does, set by the Jobs runner (workers/jobs):

    * ``all`` (default): everything, as before.
    * ``phone``: the PC while the finder runs on the server. Only the Galaxy A20e's
      own loops (FB groups run, WhatsApp sender, ambient session): no rows, no
      contact forms, no browsers and no spaCy, so it costs the PC little memory.
    * ``research``: the server. Rows and contact forms, never the phone.
    """
    role = (os.environ.get("EMAIL_FINDER_ROLE") or "all").strip().lower()
    return role if role in ("all", "phone", "research") else "all"


# Under the Jobs runner a code change ends the process with this code and the
# runner starts the new one, so the runner keeps track of the worker it owns.
RESTART_EXIT_CODE = 75
# email_finder_rows.email is VarChar(2000): a longer list is cut to whole
# addresses here, best first, so the API never has to (it notes a cut too).
MAX_EMAIL_LIST_CHARS = 2000
# More than this many addresses for one school is a page listing other people
# (a directory, a federation roster), not the school's own inboxes.
MAX_ADDRESSES_PER_SCHOOL = 12
# One morePhoneNumbers cell holds ten numbers (shared's MORE_PHONE_NUMBERS_LIMIT).
PHONE_CELL_LIMIT = 10
HEARTBEAT_SECONDS = 45
# How often the log states plainly that this laptop is connected and working.
LIVENESS_LOG_SECONDS = 300
CACHE_MAINTENANCE_SECONDS = 3600
# A restart waits until the code has been unchanged this long (an edit or
# git pull in progress shouldn't restart the worker halfway through).
CODE_SETTLE_SECONDS = 30
# Everything the worker does — heartbeats, claims, the "worker online" dot on the
# Dial page — runs on the event loop, so one blocking call silences all of it at
# once. A thread that only reads a counter watches from outside the loop.
LOOP_TICK_SECONDS = 5.0
LOOP_STALL_WARN_SECONDS = 120.0
LOOP_STALL_RESTART_SECONDS = 600.0
EXIT_LOOP_STUCK = 75


def why(err: BaseException) -> str:
    """An error's own words, or its type when it has none.

    httpx raises some connection errors with an empty message, and "API
    unreachable: " said nothing about what had happened."""
    return str(err).strip() or type(err).__name__


def setup_logging() -> None:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    handler = logging.handlers.RotatingFileHandler(
        CACHE_DIR / "worker.log", maxBytes=2_000_000, backupCount=3, encoding="utf-8"
    )
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    logging.basicConfig(level=logging.INFO, handlers=[handler, logging.StreamHandler(sys.stdout)])
    for noisy in ("httpx", "httpcore"):
        logging.getLogger(noisy).setLevel(logging.WARNING)


class Api:
    def __init__(self, base: str, token: str) -> None:
        self._client = httpx.AsyncClient(
            base_url=f"{base}/api/email-finder/worker",
            headers={"x-worker-token": token},
            timeout=30.0,
        )

    async def close(self) -> None:
        await self._client.aclose()

    async def heartbeat(self) -> None:
        (await self._client.post("/heartbeat")).raise_for_status()

    async def claim(self, n: int) -> list[dict]:
        res = await self._client.post("/claim", json={"max": n})
        res.raise_for_status()
        return res.json().get("rows", [])

    async def claim_forms(self) -> list[dict]:
        res = await self._client.post("/forms/claim")
        res.raise_for_status()
        return res.json().get("forms", [])

    async def arm_form(self, task: dict) -> bool:
        res = await self._client.post(f"/forms/{task['id']}/arm", json={"leaseToken": task["leaseToken"]})
        res.raise_for_status()
        return res.json().get("armed") is True

    async def form_result(self, item: dict) -> None:
        res = await self._client.post(f"/forms/{item['id']}/result", json=item)
        res.raise_for_status()

    async def submit(self, results: list[dict]) -> None:
        (await self._client.post("/results", json={"results": results})).raise_for_status()


def to_row(data: dict) -> Row:
    return Row(
        title=data.get("title", ""),
        website=data.get("website", ""),
        address=data.get("address", ""),
        phone=data.get("phone", ""),
        category=data.get("category", ""),
        facebook=data.get("facebook", ""),
        instagram=data.get("instagram", ""),
        shared_domain_count=int(data.get("sharedDomainCount") or 1),
        known_emails=[str(e) for e in (data.get("knownEmails") or []) if isinstance(e, str)],
        known_phones=[str(p) for p in (data.get("knownPhones") or []) if isinstance(p, str)],
        country=str(data.get("country") or ""),
    )


def address_list(emails: list[str], known: list[str] | None = None) -> tuple[list[str], list[str]]:
    """The addresses to report, best first, and the ones left out.

    Each address once (case doesn't matter), never one of `known` (Deepen
    reports only what the row doesn't have), at most MAX_ADDRESSES_PER_SCHOOL
    and only whole addresses within MAX_EMAIL_LIST_CHARS once joined with ", ".
    The old code joined everything and left the API to cut the string at 2,000
    characters, which could end in half an address; a longer list was rejected
    outright and the row researched again from scratch, round after round."""
    skip = {e.lower() for e in (known or [])}
    kept: list[str] = []
    dropped: list[str] = []
    seen: set[str] = set()
    length = 0
    for email in emails:
        key = (email or "").strip().lower()
        if not key or key in seen or key in skip:
            continue
        seen.add(key)
        next_length = length + (2 if kept else 0) + len(key)
        if dropped or len(kept) >= MAX_ADDRESSES_PER_SCHOOL or next_length > MAX_EMAIL_LIST_CHARS:
            dropped.append(key)
            continue
        kept.append(key)
        length = next_length
    return kept, dropped


def retry_after_seconds(finding: Finding) -> int | None:
    """The finding's deferral as the API's integer seconds, or None.

    The phone's pause is time arithmetic, so it arrives with a fraction; the API
    takes an integer between 60 and 86400 and rejects the whole result otherwise
    ("results.0.retryAfter: Expected integer, received float"). Every deferred
    row was then dropped and researched again from scratch."""
    if not finding.retry_after:
        return None
    return min(86400, max(60, int(round(float(finding.retry_after)))))


def to_result(row_id: str, f: Finding, lease_token: str, mode: str = "EMAIL",
              known: list[str] | None = None) -> dict:
    # All validated addresses for this school, comma-separated (best first);
    # Deepen reports only the ones the row didn't have.
    all_emails = f.emails if f.emails else ([f.email] if f.email else [])
    emails, dropped = address_list(all_emails, known if mode == "DEEPEN" else None)
    emails_csv = ", ".join(emails) or None
    notes = list(f.notes)
    if dropped:
        notes.append(f"{len(dropped)} more address(es) left out: {', '.join(dropped)}")
    social = f.enrichment if mode == "ENRICH" else None
    retry_after = retry_after_seconds(f)
    # Phone Hunter: the numbers found, in national digits (the API stores them
    # as E.164). The cell holds ten, so a longer list is cut here too.
    phones = list(f.phones[:PHONE_CELL_LIMIT]) if mode == "PHONE" else []
    # In enrichment mode the row's outcome is the social links, not an address:
    # FOUND means at least one column was filled, so the sheet's write-back and
    # the Dial page's "done" count both make sense. Profile mode is the same
    # idea: FOUND means the school published something a sentence can use.
    # Phone Hunter's FOUND means it found a number the row didn't have.
    if mode == "PROFILE":
        status = "RETRY" if retry_after else ("FOUND" if f.profile else "NOT_FOUND")
    elif mode == "ENRICH":
        status = "RETRY" if retry_after else (
            "FOUND" if social and not (f.notes and f.notes[0].startswith("error:")) else "NOT_FOUND")
    elif mode == "PHONE":
        if f.notes and f.notes[0].startswith("error:"):
            status = "FAILED"
        else:
            status = "FOUND" if phones else ("RETRY" if retry_after else "NOT_FOUND")
    elif mode == "DEEPEN":
        # FOUND only for an address the row didn't have; a contact form is no
        # news for a school that already has an address.
        if f.notes and f.notes[0].startswith("error:"):
            status = "FAILED"
        else:
            status = "RETRY" if retry_after and not emails else ("FOUND" if emails else "NOT_FOUND")
        if status == "NOT_FOUND" and known:
            notes.insert(0, f"No address beyond the {len(known)} already on file")
    else:
        status = "RETRY" if retry_after else (
            f.status if not (f.notes and f.notes[0].startswith("error:")) else "FAILED")
    return {
        "id": row_id,
        "leaseToken": lease_token,
        # The API checks FOUND against the pass that produced it: an enrichment
        # result legitimately carries no email, only social links.
        "mode": mode,
        "researchComplete": f.research_complete,
        **({"retryAfter": retry_after} if retry_after else {}),
        "status": status,
        "email": emails_csv,
        "emailType": f.email_type,
        "confidence": f.confidence or None,
        "sourceUrl": f.source_url if f.source_url and len(f.source_url) <= 1000 else None,
        "decisionMaker": f.decision_maker[:200] if f.decision_maker else None,
        "contactFormUrl": f.contact_form_url if f.contact_form_url and len(f.contact_form_url) <= 1000 else None,
        "notes": "; ".join(notes)[:1000] or None,
        "method": f.method[:200] if f.method and (emails or phones) else None,
        **({"enrichment": f.enrichment} if f.enrichment else {}),
        **({"profile": f.profile} if f.profile else {}),
        **({"phones": phones} if phones else {}),
    }


def loop_watchdog(ticks: list[float], stop: asyncio.Event, exit_process=None) -> None:
    """Watch the event loop from outside it; runs in its own thread.

    `ticks[0]` is the last time a task got to run. Heartbeats, claims and the
    API's "worker online" all live on that loop, so a blocking call stops every
    one of them at once and nothing in the loop is left to say so. This thread
    only reads a float, so it keeps going: it dumps the stacks (the blocked call
    is in them), logs the stall, and ends the process once the loop has clearly
    not recovered, which is the only thing the 10-minute scheduled task can see
    (a running process, so it does nothing).
    """
    exit_process = exit_process or os._exit
    warned_at = 0.0
    while not stop.is_set():
        time.sleep(LOOP_TICK_SECONDS)
        stuck = time.monotonic() - ticks[0]
        if stuck >= LOOP_STALL_RESTART_SECONDS:
            dump_stacks(f"the event loop was blocked for {stuck / 60:.0f} min")
            log.critical("The event loop has been blocked for %.0f min; nothing was claimed, "
                         "answered or reported in that time. Exiting so the scheduled task "
                         "starts a fresh worker.", stuck / 60)
            logging.shutdown()
            exit_process(EXIT_LOOP_STUCK)
            return
        if (stuck >= LOOP_STALL_WARN_SECONDS
                and time.monotonic() - warned_at >= LOOP_STALL_WARN_SECONDS):
            warned_at = time.monotonic()
            dump_stacks(f"the event loop has not ticked for {stuck:.0f} s")
            log.error("The event loop has not ticked for %.0f s: a blocking call is holding it, "
                      "so nothing is claimed or reported until that call returns. Its stack is "
                      "in .cache/stall-traceback.txt.", stuck)


def dump_stacks(reason: str) -> None:
    """Every thread's Python stack, in the file the watchdog points the log at.

    Called while the event loop is blocked, so it must not need the loop: the
    main thread's frames name the call that is holding it."""
    try:
        with (CACHE_DIR / "stall-traceback.txt").open("a", encoding="utf-8") as out:
            out.write(f"\n=== {time.strftime('%Y-%m-%d %H:%M:%S')} {reason}\n")
            faulthandler.dump_traceback(file=out, all_threads=True)
    except Exception:  # noqa: BLE001 - a diagnostic must not become the failure
        log.exception("could not write the stall traceback")


def new_code_ready(started: tuple[tuple[str, int], ...], rejected: set) -> bool:
    """True when the code on disk changed, has settled, and imports cleanly.

    The worker used to keep running code from before a git pull for days, and
    the API (deployed separately) then rejected every result it posted.
    """
    now = code_stamp()
    if now == started or now in rejected:
        return False
    if time.time() - max(mtime for _, mtime in now) / 1e9 < CODE_SETTLE_SECONDS:
        return False
    try:
        check = subprocess.run(
            [sys.executable, "-c", "import email_finder.worker"],
            cwd=PACKAGE_DIR.parent, capture_output=True, text=True, timeout=300,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
    except (subprocess.TimeoutExpired, OSError) as err:
        # The import alone (spaCy) has taken minutes on a loaded PC. That is not a
        # reason to crash: the old worker let this exception escape and died at
        # 16:33 on 23 Oct instead of restarting. Keep running, look again later.
        log.error("Worker code changed but the import check failed (%s); keeping the "
                  "running version.", why(err))
        rejected.add(now)
        return False
    if check.returncode != 0:
        log.error("Worker code changed but doesn't import; keeping the running version. %s",
                  (check.stderr.strip().splitlines() or [""])[-1])
        rejected.add(now)
        return False
    return True


async def run() -> bool:
    """Process rows until stopped. True means restart to load new code."""
    settings = load_settings()
    if not settings.worker_token:
        log.error("EMAIL_FINDER_WORKER_TOKEN is missing from the repo's .env; nothing to do.")
        return False

    if not settings.google_cx:
        log.info("No Programmable Search Engine ID (GOOGLE_SEARCH_ENGINE_ID); "
                 "that free CSE path stays off.")
    role = worker_role()
    if role != "all":
        log.info("Worker role: %s", role)
    # Fail at startup with a useful diagnosis rather than failing every row.
    try:
        if role != "phone":
            await asyncio.to_thread(nlp.nlp)
    except Exception:
        log.error("spaCy English model unavailable. Run setup-email-finder.ps1.")
        return False

    cache = Cache()
    await asyncio.to_thread(cache.maintain, True)
    fetcher = Fetcher(
        cache,
        settings.per_host_delay,
        settings.use_browser,
        chrome_profile_path=settings.chrome_profile_path,
        browser_cdp_url=settings.browser_cdp_url,
        social_cookies={"facebook": settings.facebook_cookies, "instagram": settings.instagram_cookies},
        social_daily_limit=settings.social_daily_limit,
        respect_robots=settings.respect_robots,
    )
    signed = [n for n, f in (("Facebook", settings.facebook_cookies), ("Instagram", settings.instagram_cookies)) if f]
    if signed:
        log.info("Social research signs in to %s with your exported cookies", " and ".join(signed))
    search = BraveSearch.from_settings(settings, cache)
    if search.enabled:
        providers = ", ".join(p[0] for p in search.providers)
    else:
        providers = "disabled"
    google = None
    if settings.google_free != "off" and settings.google_free_daily_limit > 0:
        # Its own Playwright driver: the fetcher's browser shutdown stops the
        # shared driver, which used to abort a search mid-query.
        google = GoogleFreeSearch(cache, daily_limit=settings.google_free_daily_limit,
                                  use_browser=settings.use_browser, cookies_file=settings.google_cookies,
                                  cse_id=settings.google_cx, cse_daily_limit=settings.cse_daily_limit)
        rows = "rows with no website or social profile" if settings.google_free == "bare" else "every row"
        how = f" (signed in via {settings.google_cookies.name})" if settings.google_cookies else ""
        providers = f"free Google{how} first for {rows}, then {providers}"
    galaxy = None
    adb = find_adb() if settings.galaxy and role != "research" else None
    switches = PhoneSwitches(settings.api_base, settings.worker_token)
    if adb:
        galaxy = Galaxy(cache, adb, settings.galaxy_serial, settings.galaxy_daily_limit,
                        ambient=settings.ambient)
        # The dashboard's A20e switches gate every phone path this process owns.
        galaxy.phone_switch = switches
        ready = await galaxy.available()
        log.info("Galaxy A20e backup for Facebook/Instagram: %s", "ready" if ready else
                 "not connected or locked right now (checked again before each use)")
    if galaxy is not None and settings.phone_google:
        # Google on the phone before anything headless: the home-screen widget
        # (Google app, one account) and Chrome (another account) are signed in
        # already, so a query costs no Brave credit and never meets the
        # cookies-file wall. The headless pass stays as the fallback, Brave after
        # that.
        google = PhoneFirstGoogle(
            PhoneGoogle(galaxy, cache, daily_limit=settings.phone_google_daily_limit), google
        )
        log.info("Google searches run on the Galaxy A20e first: the home-screen widget and "
                 "Chrome, each signed into its own account")
    engine = Engine(fetcher, search, DomainChecker(cache), settings.max_site_pages,
                    google=google, google_mode=settings.google_free, galaxy=galaxy,
                    collect=settings.collect)
    log.info("Collecting %s", {"all": "every address each school publishes (free sources)",
                               "paid": "every address each school publishes (free and paid search)",
                               "first": "the first good address per school"}[settings.collect])
    log.info("Scoring weights loaded: decision=%s own_domain=%s free_mail_with_own=%s minimum=%s",
             engine.scoring.decision_bonus, engine.scoring.own_domain_bonus,
             engine.scoring.free_mail_with_own_bonus, engine.scoring.minimum_score)
    api = Api(settings.api_base, settings.worker_token)
    form_sender = FormSender(fetcher, CACHE_DIR.parent / "form-answers.json")
    stop = asyncio.Event()
    # Counters for the liveness line, so a quiet log still shows work moving.
    claimed = [0]
    finished = [0]
    failures = [0]

    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop.set)
        except NotImplementedError:  # Windows: Ctrl+C raises KeyboardInterrupt instead
            pass

    async def heartbeat_loop() -> None:
        """Poll the API and report plainly what this laptop's connection is doing.

        The heartbeat used to be silent, so a log could sit quiet for the whole
        15-minute row timeout and look like the worker had stopped or like
        something outside this PC was holding it up. It never was: the worker
        only ever talks to the API, and the phone or browser showing progress has
        no say in whether rows are researched. These lines separate "this laptop
        cannot reach the API" from "connected and simply busy".
        """
        last_beat: float | None = None
        offline_since: float | None = None
        offline_said = 0
        while not stop.is_set():
            try:
                await api.heartbeat()
            except httpx.HTTPError as err:
                now = time.monotonic()
                offline_since = offline_since or now
                failures[0] += 1
                # Always the first failure, then at most one line a minute: a long
                # outage should stay visible without flooding the log.
                if offline_said == 0 or now - offline_said >= 60:
                    offline_said = now
                    log.warning("Cannot reach the API from this laptop (%s); the work queue is "
                                "unavailable until the connection is back. %.1f min so far.",
                                why(err), (now - offline_since) / 60)
                await _sleep(stop, HEARTBEAT_SECONDS)
                continue
            now = time.monotonic()
            if offline_since is not None:
                log.info("Back online: this laptop is connected to the API again after %.1f min.",
                         (now - offline_since) / 60)
                offline_since = None
                offline_said = 0
            if last_beat is None or now - last_beat >= LIVENESS_LOG_SECONDS:
                log.info("Alive: connected to the API; claimed %d, finished %d, %d still running%s.",
                         claimed[0], finished[0], claimed[0] - finished[0],
                         f", {failures[0]} heartbeat failure(s)" if failures[0] else "")
                last_beat = now
            await _sleep(stop, HEARTBEAT_SECONDS)

    async def flush_outbox() -> None:
        for key, item in cache.items("outbox-v2"):
            try:
                if item["kind"] == "research":
                    await api.submit([item["result"]])
                else:
                    await api.form_result(item["result"])
                cache.delete("outbox-v2", key)
            except httpx.HTTPStatusError as err:
                code = err.response.status_code
                if 400 <= code < 500 and code not in (401, 408, 429):
                    # Resending can't fix a rejected result, and it would hold up
                    # every result queued behind it. The row's lease expires and
                    # the row is researched again.
                    log.error("API rejected a result (HTTP %s): %s", code, err.response.text[:500])
                    cache.delete("outbox-v2", key)
                    continue
                log.warning("Result delivery pending (HTTP %s); saved locally for retry.", code)
                break
            except httpx.HTTPError:
                log.warning("Result delivery pending; saved locally for retry.")
                break

    async def research(item: dict) -> None:
        try:
            await research_row(item)
        except Exception:  # noqa: BLE001
            # The row's lease expires and it is researched again; the worker,
            # and the other rows in the batch, carry on.
            log.exception("research failed for row %s", item.get("id"))

    async def research_row(item: dict) -> None:
        if not item.get("leaseToken"):
            log.error("API is outdated: deploy the email finder recovery migration and API build.")
            return
        row = to_row(item["input"])
        # The API says which pass this row belongs to: the address hunt, the
        # social-column enrichment (Engine.enrich) that never scores addresses,
        # the profile pass (Engine.profile) behind the Status cell's sentences,
        # or the number hunt (Engine.phones) behind morePhoneNumbers.
        requested = str(item.get("mode") or "").upper()
        mode = requested if requested in ("ENRICH", "PROFILE", "DEEPEN", "PHONE") else "EMAIL"
        run = {"ENRICH": engine.enrich, "PROFILE": engine.profile,
               "DEEPEN": engine.deepen, "PHONE": engine.phones}.get(mode, engine.find)
        try:
            finding = await asyncio.wait_for(run(row), timeout=settings.row_timeout)
        except asyncio.TimeoutError:
            finding = Finding(notes=["Research time limit reached; will resume using cached pages"], retry_after=1800, research_complete=False)
        result = to_result(item["id"], finding, item["leaseToken"], mode, row.known_emails)
        social = ", ".join(sorted(finding.enrichment)) if mode == "ENRICH" else ""
        numbers = ", ".join(finding.phones[:PHONE_CELL_LIMIT]) if mode == "PHONE" else ""
        facts = ""
        if mode == "PROFILE" and finding.profile:
            facts = ", ".join((finding.profile.get("programs") or finding.profile.get("styles") or [])[:2])
        log.info("Research finished: %s%s (%s) row=%s%s%s%s%s%s", result["status"],
                 f" +{len(result['email'].split(', '))} address(es)" if mode == "DEEPEN" and result["email"] else "",
                 finding.email_type or "unresolved", item["id"],
                 f" — {finding.method}" if finding.method else "",
                 f" — social: {social}" if social else "",
                 f" — numbers: {numbers}" if numbers else "",
                 f" — profile: {facts}" if facts else "",
                 f"; retry in {finding.retry_after}s" if finding.retry_after else "")
        cache.set("outbox-v2", item["id"], {"kind": "research", "result": result}, 365 * 86400)
        finished[0] += 1
        await flush_outbox()

    async def form_loop() -> None:
        while not stop.is_set():
            try:
                for task in await api.claim_forms():
                    result = await form_sender.send(task, lambda: api.arm_form(task))
                    receipt = {"id": task["id"], "leaseToken": task["leaseToken"], "status": result.status, "notes": result.notes[:500]}
                    cache.set("outbox-v2", "form:" + task["id"], {"kind": "form", "result": receipt}, 365 * 86400)
                    await flush_outbox()
            except httpx.HTTPError:
                log.warning("Contact-form queue unavailable; retrying later.")
            await _sleep(stop, 30)

    beat = asyncio.create_task(heartbeat_loop())
    switches_task = asyncio.create_task(switches.loop())
    # Contact forms open a browser: not in the phone-only process.
    forms = asyncio.create_task(form_loop() if role != "phone" else _sleep(stop, 10 ** 9))
    # Everything — heartbeats, claims, the Dial page's "worker online" dot — runs
    # on the event loop, so one blocking call silences all of it at once: the log
    # goes quiet, the app reports the worker offline, and the scheduled task that
    # would restart it sees a live process and leaves it alone. On 23 Oct a cache
    # read waited for cache maintenance and the worker sat like that for 40
    # minutes. A thread that only reads a timestamp keeps working, so it can say
    # what happened and end the process when the loop cannot.
    ticks = [time.monotonic()]

    async def tick_loop() -> None:
        while not stop.is_set():
            ticks[0] = time.monotonic()
            await _sleep(stop, LOOP_TICK_SECONDS)

    tick = asyncio.create_task(tick_loop())
    threading.Thread(target=loop_watchdog, args=(ticks, stop), name="loop-watchdog",
                     daemon=True).start()
    if galaxy is not None and galaxy.start_ambient():
        caps = ", ".join(f"{name} {getattr(settings.ambient, field)}/day"
                         for name, field in (("likes", "likes_per_day"), ("follows", "follows_per_day"),
                                             ("interest", "interests_per_day"))
                         if getattr(settings.ambient, name.rstrip("s"), True))
        log.info("Ambient Reels session on the Galaxy A20e (%s); quiet hours %s; a security check "
                 "stops the phone for %d h.", caps or "no engagement",
                 f"{settings.ambient.quiet_hours[0]:02d}:00-{settings.ambient.quiet_hours[1]:02d}:00"
                 if settings.ambient.quiet_hours else "none", settings.ambient.cap_hours)
    # The Dial page's "FB groups" button creates a run; this loop is what moves it.
    # It shares the phone, its lock and its challenge handling with the lookups.
    fb_remote = None
    fb_task = None
    if galaxy is not None and settings.worker_token:
        fb_remote = FbRemote(settings.api_base, settings.worker_token)
        fb_task = asyncio.create_task(FbGroupsRunner(galaxy, fb_remote).loop(stop))
    elif galaxy is not None:
        log.info("Facebook groups loop not started: EMAIL_FINDER_WORKER_TOKEN is not set.")
    # The WhatsApp sender: the dashboard starts a run, this loop sends it on the
    # phone (wa.me links) and reports what the screen showed. It has its own
    # heartbeat so the dashboard knows the phone is there even between claims.
    wa_task = None
    wa_beat = None
    wa_runner = build_whatsapp_runner(galaxy) if galaxy is not None else None
    if wa_runner is not None:
        wa_task = asyncio.create_task(wa_runner.loop(stop))
        wa_beat = asyncio.create_task(wa_runner.heartbeat_loop(stop))
    else:
        log.info("WhatsApp sender not started: %s",
                 "EMAIL_FINDER_WORKER_TOKEN is not set." if galaxy is not None
                 else "no Galaxy A20e connected (EMAIL_FINDER_GALAXY=1 and adb).")

    # The school's newest social post for its emails (posts.py): every
    # sequence tells one, so the phone reads it before the email is due.
    posts_task = None
    posts_runner = build_posts_runner(galaxy)
    if posts_runner is not None:
        posts_task = asyncio.create_task(posts_runner.loop(stop))
    else:
        log.info("Social posts loop not started: needs the Galaxy A20e and the worker token.")

    backoff = IDLE_POLL_SECONDS
    started_code, rejected_code = IMPORTED_CODE, set()
    restart = False
    maintained_at = time.monotonic()
    log.info("Email finder worker started: %d concurrent rows; search providers: %s",
             settings.concurrency, providers)
    try:
        while not stop.is_set():
            if time.monotonic() - maintained_at > CACHE_MAINTENANCE_SECONDS:
                await asyncio.to_thread(cache.maintain)
                maintained_at = time.monotonic()
            # Between batches, so nothing claimed is abandoned.
            if await asyncio.to_thread(new_code_ready, started_code, rejected_code):
                log.info("Worker code changed on disk; restarting to load it.")
                restart = True
                break
            if role == "phone":
                # The rows are researched on the server; this process only keeps
                # the phone's loops (started above) running, and sends on any
                # result an earlier full run left in the outbox.
                with contextlib.suppress(Exception):
                    await flush_outbox()
                await _sleep(stop, IDLE_POLL_SECONDS)
                continue
            try:
                await flush_outbox()
                batch = await api.claim(settings.concurrency)
                claimed[0] += len(batch)
                if batch:
                    log.info("Claimed %d row(s) to research.", len(batch))
                backoff = IDLE_POLL_SECONDS
            except httpx.HTTPStatusError as err:
                if err.response.status_code == 401:
                    log.error("the API rejected the worker token; check EMAIL_FINDER_WORKER_TOKEN")
                else:
                    log.warning("claim failed: %s", why(err))
                batch, backoff = [], min(backoff * 2, 300)
            except httpx.HTTPError as err:
                log.warning("API unreachable: %s", why(err))
                batch, backoff = [], min(backoff * 2, 300)
            except Exception:  # noqa: BLE001
                log.exception("worker loop error; retrying shortly")
                batch, backoff = [], min(backoff * 2, 300)
            if not batch:
                if google:
                    await google.close_idle()
                await _sleep(stop, backoff)
                continue
            await asyncio.gather(*(research(item) for item in batch))
    finally:
        stop.set()
        beat.cancel()
        forms.cancel()
        tick.cancel()
        if fb_task is not None:
            fb_task.cancel()
        if wa_task is not None:
            wa_task.cancel()
        if wa_beat is not None:
            wa_beat.cancel()
        if posts_task is not None:
            posts_task.cancel()
        if galaxy is not None:
            await galaxy.stop_ambient()
        await asyncio.gather(beat, forms, tick, *([fb_task] if fb_task else []),
                             *([wa_task] if wa_task else []),
                             *([posts_task] if posts_task else []),
                             *([wa_beat] if wa_beat else []), return_exceptions=True)
        if fb_remote is not None:
            await fb_remote.close()
        if wa_runner is not None:
            await wa_runner.remote.close()
        await api.close()
        if google:
            await google.close()
        await fetcher.close()
        await search.close()
        log.info("email finder worker stopped")
    return restart


async def _sleep(stop: asyncio.Event, seconds: float) -> None:
    try:
        await asyncio.wait_for(stop.wait(), timeout=seconds)
    except asyncio.TimeoutError:
        pass


def main() -> None:
    setup_logging()
    if TEMP_SWITCHED:
        log.info("%%TEMP%% is not writable for this process; temp files go to %s", TEMP_SWITCHED)
    lockfile = (CACHE_DIR / "worker.lock").open("a+b")
    if os.name == "nt":
        import msvcrt
        import ctypes
        from ctypes import wintypes
        try:
            lockfile.seek(0)
            msvcrt.locking(lockfile.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            # Normal: the scheduled task re-launches every 10 minutes as a watchdog.
            return
        kernel = ctypes.windll.kernel32
        kernel.GetCurrentProcess.restype = wintypes.HANDLE
        kernel.SetPriorityClass.argtypes = (wintypes.HANDLE, wintypes.DWORD)
        # NORMAL, not BELOW_NORMAL (0x4000, what this was): on a busy PC a
        # below-normal worker is starved to a fraction of a core while the
        # browsers it spawns run at normal priority. Its event loop then takes
        # minutes to walk one Playwright reply, so the log goes quiet and the app
        # shows it offline - 23 Oct: 32-minute and 193-second stalls, then a
        # 10-minute one with the loop's thread inside Playwright's dispatch.
        kernel.SetPriorityClass(kernel.GetCurrentProcess(), 0x20)  # NORMAL_PRIORITY_CLASS

    try:
        restart = asyncio.run(run())
    except KeyboardInterrupt:
        restart = False
    except Exception:
        log.exception("email finder worker crashed; the scheduled task restarts it")
        raise
    if restart and os.environ.get("EMAIL_FINDER_SUPERVISED"):
        # The Jobs runner starts the new process itself.
        logging.shutdown()
        os._exit(RESTART_EXIT_CODE)
    if restart:
        lockfile.close()  # releases the single-instance lock for the new process
        args = [sys.executable, "-m", "email_finder.worker"]
        if os.name == "nt":
            subprocess.Popen(
                args, cwd=PACKAGE_DIR.parent, close_fds=True,
                creationflags=subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP,
            )
            # Leave at once instead of returning: interpreter shutdown joins the
            # executor's threads, and one still inside a slow SQLite call kept the
            # old process alive next to the new one for hours.
            logging.shutdown()
            os._exit(0)
        else:
            os.chdir(PACKAGE_DIR.parent)
            os.execv(sys.executable, args)


if __name__ == "__main__":
    main()
