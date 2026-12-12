"""Local configuration. Never log credential values."""
from __future__ import annotations
import os
import logging
import re
import shutil
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from dotenv import dotenv_values

from .ambient import AmbientSettings, ambient_settings

WORKER_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = WORKER_DIR.parent.parent
CACHE_DIR = WORKER_DIR / ".cache"
TEMP_FALLBACK_DIR = CACHE_DIR / "tmp"


def _writable(directory: str) -> bool:
    probe = Path(directory) / f".email-finder-probe-{os.getpid()}"
    try:
        probe.write_bytes(b"")
        probe.unlink()
        return True
    except OSError:
        return False


def ensure_writable_temp(fallback: Path = TEMP_FALLBACK_DIR) -> Path | None:
    """Give this process, and the browsers and drivers it starts, a temp
    folder it can write to. Returns the fallback folder when it had to switch.

    Since 2026-12-07 the repo folder carries a low-integrity label, so programs
    started from the venv run at Low integrity and may not write to %TEMP%.
    SQLite's VACUUM spills to a temp file there; it failed with "unable to open
    database file" and the worker crashed on every start for two days.
    Playwright's driver needs %TEMP% too. The fallback is inside .cache, which
    the same label leaves writable. Files older than three days are cleared."""
    current = os.environ.get("TMP") or os.environ.get("TEMP")
    if current and _writable(current):
        return None
    fallback.mkdir(parents=True, exist_ok=True)
    cutoff = time.time() - 3 * 86400
    for entry in fallback.iterdir():
        try:
            if entry.stat().st_mtime < cutoff:
                shutil.rmtree(entry) if entry.is_dir() else entry.unlink()
        except OSError:
            pass
    for name in ("TMP", "TEMP", "TMPDIR", "SQLITE_TMPDIR"):
        os.environ[name] = str(fallback)
    tempfile.tempdir = None  # recomputed from TMP on next use
    return fallback


# Where temp files go when %TEMP% isn't writable (None: %TEMP% is fine).
TEMP_SWITCHED = ensure_writable_temp()

# Process > .env > env.txt. Only parse assignments; never execute this notes file.
logging.getLogger("dotenv.main").setLevel(logging.ERROR)
for _env_path in (REPO_ROOT / ".env", REPO_ROOT / "env.txt"):
    for _key, _value in dotenv_values(_env_path).items():
        if _value:
            os.environ.setdefault(_key, _value)

# ── GCP credentials ──────────────────────────────────────────────────────────
# Point Application Default Credentials at the service account JSON if the env
# var is not already set (e.g. from a shell profile or Windows task).
_gcp_json = REPO_ROOT / "gcp-creds.json"
if _gcp_json.exists() and not os.environ.get("GOOGLE_APPLICATION_CREDENTIALS"):
    os.environ["GOOGLE_APPLICATION_CREDENTIALS"] = str(_gcp_json)

def _numbered_keys(*prefixes: str) -> tuple[str, ...]:
    """Values of NAME, NAME2, NAME3, ... for each prefix, in that order, without
    duplicates. env.txt holds BEAVE_API_KEY through BEAVE_API_KEY6, each with its
    own Brave credit."""
    found: list[tuple[int, int, str]] = []
    for name, value in os.environ.items():
        for rank, prefix in enumerate(prefixes):
            m = re.fullmatch(re.escape(prefix) + r"(\d*)", name)
            if m and value.strip():
                found.append((rank, int(m.group(1) or 1), value.strip()))
    return tuple(dict.fromkeys(v for _, _, v in sorted(found)))

def _cookie_file(name: str, *defaults: str) -> Path | None:
    """A cookies.txt export: the path in this setting, else the first default
    file in the repo root that exists; "off" turns it off."""
    value = (os.environ.get(name) or "").strip()
    if value.lower() in ("off", "none", "0"):
        return None
    for path in ([Path(value)] if value else [REPO_ROOT / d for d in defaults]):
        if path.is_file():
            return path
    return None

def _int(name: str, default: int) -> int:
    try:
        return max(0, int(os.environ.get(name, "") or default))
    except ValueError:
        return default

@dataclass(frozen=True)
class Settings:
    api_base: str
    worker_token: str | None
    brave_api_key: str | None
    brave_daily_limit: int
    beave_api_key: str | None
    beave_daily_limit: int
    concurrency: int
    per_host_delay: float
    max_site_pages: int
    use_browser: bool
    chrome_profile_path: str | None
    # Honour each site's robots.txt on the plain-HTTP and headless paths. Off
    # by default (the user's call, for speed): it costs a request per site.
    respect_robots: bool = False
    # The user's Programmable Search Engine ID. Its public results page is the
    # free CSE path in google_free.py; there is no JSON API key any more (that
    # API is closed to this project — see search.py).
    google_cx: str | None = None
    # Every Brave key found (BEAVE_API_KEY, BEAVE_API_KEY2, ... then BRAVE_API_KEY...).
    brave_keys: tuple[str, ...] = ()
    browser_cdp_url: str | None = None
    row_timeout: int = 900
    # Free Google search in a browser (google_free.py): "bare" runs it before
    # Brave for rows with no website or social profile, "all" for every row.
    google_free: str = "bare"
    google_free_daily_limit: int = 150
    # How many addresses a row is researched for. "all" (default): every free
    # source is read even after the first address (the whole site, the Facebook
    # and Instagram profiles, the links they list, the whole free Google pass),
    # so every address the school publishes is collected; paid search still runs
    # only for rows with nothing yet. "paid": paid search too, for every row.
    # "first": the old behaviour, research stops at the first good address.
    collect: str = "all"
    cse_daily_limit: int = 200
    # cookies.txt export whose google.com cookies sign the search browser in.
    google_cookies: Path | None = None
    # The user's Facebook / Instagram cookies.txt exports (social browser sign-in).
    facebook_cookies: Path | None = None
    instagram_cookies: Path | None = None
    social_daily_limit: int = 200
    # The user's Galaxy A20e over USB debugging (android.py).
    galaxy: bool = True
    galaxy_serial: str | None = None
    galaxy_daily_limit: int = 150
    # Google searches on the phone (phone_google.py): the home-screen widget and
    # Chrome, each signed into a different account, before the headless pass and
    # before Brave. One cap per surface, so neither account sees too much.
    phone_google: bool = True
    phone_google_daily_limit: int = 120
    # What the phone watches between lookups (ambient.py): the Reels session,
    # its engagement actions, and the caps that bound them.
    ambient: AmbientSettings = field(default_factory=ambient_settings)
    # Vertex AI Search — optional last-resort fallback (GCP billing applies);
    # off unless a project and an app or data store are configured.
    vertex_project: str | None = None
    vertex_data_store: str | None = None
    vertex_location: str = "global"

def load_settings() -> Settings:
    try:
        delay = max(0.5, float(os.environ.get("EMAIL_FINDER_PER_HOST_DELAY", "1.5")))
    except ValueError:
        delay = 1.5

    # The Programmable Search Engine (CSE) — accept both env-var spellings used
    # in env.txt. GOOGLE_SEARCH_API_KEY is no longer read: the Custom Search
    # JSON API refuses this project, so only the free CSE results page is used.
    google_cx = (
        os.environ.get("GOOGLE_SEARCH_CX")
        or os.environ.get("GOOGLE_CSE_ID")
        or os.environ.get("GOOGLE_SEARCH_ENGINE_ID")  # env.txt spelling
        or None
    )

    # Vertex AI Search — project + app or data-store ID. Neither has a default:
    # it is billed per query, so the provider is off unless both are set here.
    vertex_project = (
        os.environ.get("VERTEX_AI_PROJECT")
        or os.environ.get("GOOGLE_CLOUD_PROJECT")
        or None
    )
    vertex_data_store = (
        os.environ.get("VERTEX_AI_DATA_STORE_ID")
        or os.environ.get("Vertex_AI_Search_APP_ID")  # env.txt key
        or None
    )
    vertex_location = os.environ.get("VERTEX_AI_LOCATION") or "global"
    google_free = (os.environ.get("EMAIL_FINDER_GOOGLE_FREE") or "bare").strip().lower()
    collect = (os.environ.get("EMAIL_FINDER_COLLECT") or "all").strip().lower()
    google_cookies = _cookie_file("EMAIL_FINDER_GOOGLE_COOKIES", "www.google.com_cookies.txt", "cookies.txt")

    return Settings(
        api_base=(os.environ.get("EMAIL_FINDER_API_BASE") or os.environ.get("PUBLIC_BASE_URL")
                  or "https://api.bestsoftphone.site").rstrip("/"),
        worker_token=os.environ.get("EMAIL_FINDER_WORKER_TOKEN") or None,
        brave_api_key=os.environ.get("BRAVE_API_KEY") or None,
        brave_daily_limit=_int("EMAIL_FINDER_BRAVE_DAILY_LIMIT", 300),
        beave_api_key=os.environ.get("BEAVE_API_KEY") or None,
        beave_daily_limit=_int("EMAIL_FINDER_BEAVE_DAILY_LIMIT", 300),
        concurrency=min(4, max(1, _int("EMAIL_FINDER_CONCURRENCY", 2))),
        per_host_delay=delay,
        max_site_pages=max(4, _int("EMAIL_FINDER_MAX_SITE_PAGES", 10)),
        use_browser=os.environ.get("EMAIL_FINDER_USE_BROWSER", "1") != "0",
        respect_robots=(os.environ.get("EMAIL_FINDER_RESPECT_ROBOTS") or "off").strip().lower()
        in ("on", "1", "yes"),
        # Never automatically launch against the user's locked, default Chrome profile.
        chrome_profile_path=os.environ.get("EMAIL_FINDER_CHROME_PROFILE_PATH") or None,
        google_cx=google_cx,
        brave_keys=_numbered_keys("BEAVE_API_KEY", "BRAVE_API_KEY"),
        browser_cdp_url=os.environ.get("EMAIL_FINDER_BROWSER_CDP_URL") or None,
        row_timeout=min(1000, max(60, _int("EMAIL_FINDER_ROW_TIMEOUT", 900))),
        google_free=google_free if google_free in ("bare", "all", "off") else "bare",
        collect=collect if collect in ("all", "paid", "first") else "all",
        google_free_daily_limit=_int("EMAIL_FINDER_GOOGLE_FREE_DAILY_LIMIT", 150),
        cse_daily_limit=_int("EMAIL_FINDER_CSE_DAILY_LIMIT", 200),
        google_cookies=google_cookies,
        facebook_cookies=_cookie_file("EMAIL_FINDER_FACEBOOK_COOKIES", "www.facebook.com_cookies.txt"),
        instagram_cookies=_cookie_file("EMAIL_FINDER_INSTAGRAM_COOKIES", "www.instagram.com_cookies.txt"),
        social_daily_limit=_int("EMAIL_FINDER_SOCIAL_DAILY_LIMIT", 200),
        galaxy=(os.environ.get("EMAIL_FINDER_GALAXY") or "on").strip().lower() not in ("off", "0", "no"),
        galaxy_serial=os.environ.get("EMAIL_FINDER_GALAXY_SERIAL") or None,
        galaxy_daily_limit=_int("EMAIL_FINDER_GALAXY_DAILY_LIMIT", 150),
        phone_google=(os.environ.get("EMAIL_FINDER_PHONE_GOOGLE") or "on").strip().lower()
        not in ("off", "0", "no"),
        phone_google_daily_limit=_int("EMAIL_FINDER_PHONE_GOOGLE_DAILY_LIMIT", 120),
        ambient=ambient_settings(),
        vertex_project=vertex_project,
        vertex_data_store=vertex_data_store,
        vertex_location=vertex_location,
    )
