"""The Galaxy A20e backup (android.py) and Google Business Profile matching.
No phone and no network: screens are replayed from uiautomator-style dumps."""

import asyncio
import os
import sys
import time
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from email_finder.android import Galaxy, PhoneUnavailable, emails_on_screen, find_button, parse_dump, instagram_profile_shown
from email_finder.cache import Cache
from email_finder.engine import Engine, Row, _Job, _same_address, describe_method
from email_finder.extract import Candidate
from email_finder.fetch import Page


def screen(package: str, *nodes: tuple[str, str, bool]) -> str:
    """A uiautomator dump: (text, content-desc, clickable) per node."""
    rows = "".join(
        f'<node index="{i}" text="{t}" resource-id="{package}:id/n{i}" class="android.widget.TextView" '
        f'package="{package}" content-desc="{d}" clickable="{str(c).lower()}" bounds="[0,{100 * i}][720,{100 * i + 80}]" />'
        for i, (t, d, c) in enumerate(nodes, 1))
    return f"<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation=\"0\">{rows}</hierarchy>"


IG = "com.instagram.android"
PROFILE_NO_CONTACT = screen(IG, ("calsma_official", "", False), ("Follow", "", True), ("Message", "", True),
                            ("Taekwondo for kids and adults in Daly City", "", False))
PROFILE_WITH_CONTACT = screen(IG, ("calsma_official", "", False), ("Follow", "", True), ("Contact", "", True))
# Match the actual A20e profile header, distinct from Reel/feed controls.
PROFILE_NO_CONTACT = PROFILE_NO_CONTACT.replace(":id/n1", ":id/action_bar_title").replace(":id/n2", ":id/profile_header_follow_button")
PROFILE_WITH_CONTACT = PROFILE_WITH_CONTACT.replace(":id/n1", ":id/action_bar_title").replace(":id/n2", ":id/profile_header_follow_button")
CONTACT_SHEET = screen(IG, ("Call", "", True), ("Email", "", True), ("Directions", "", True))
# What the Instagram app really showed for thegrindbjj on 2026-10-04: the sheet
# lists the number and the address itself (resource id contact_option_sub_text).
REAL_SHEET = ('<?xml version="1.0"?><hierarchy rotation="0">'
              '<node text="Contact" resource-id="com.instagram.android:id/title" package="com.instagram.android" '
              'content-desc="" clickable="false" bounds="[0,1220][720,1280]"/>'
              '<node text="+1 559-759-8024" resource-id="com.instagram.android:id/contact_option_sub_text" '
              'package="com.instagram.android" content-desc="" clickable="false" bounds="[28,1330][700,1366]"/>'
              '<node text="thegrindbjj54@gmail.com" resource-id="com.instagram.android:id/contact_option_sub_text" '
              'package="com.instagram.android" content-desc="" clickable="false" bounds="[0,0][0,0]"/>'
              '</hierarchy>')
GMAIL_DRAFT = screen("com.google.android.gm", ("To", "", False), ("admin@calsma.com", "", False),
                     ("", "More options", True))


def test_reading_a_screen_dump():
    nodes = parse_dump("noise before " + PROFILE_WITH_CONTACT)
    assert find_button(nodes, "contact").center == (360, 340)
    assert emails_on_screen(parse_dump(GMAIL_DRAFT)) == ["admin@calsma.com"]
    assert parse_dump("ERROR: null root node returned by UiTestAutomationBridge.") == []


class FakePhone(Galaxy):
    """Galaxy with adb replaced by a script of screens."""

    def __init__(self, tmp_path, screens, foreground=f"{IG}/com.instagram.mainactivity.MainActivity"):
        super().__init__(Cache(tmp_path / "c.db"), "adb", lock_path=tmp_path / "galaxy.lock")
        self.screens, self.foreground, self.commands = list(screens), foreground, []

    async def available(self):
        return True

    async def _run(self, *args, timeout=25, tries=3):
        return ""

    async def _shell(self, command, timeout=25):
        self.commands.append(command)
        return ""

    async def _input(self, command, timeout=15):
        # Taps, swipes and keys: recorded the same way, and never retried.
        self.commands.append(command)
        return ""

    async def _screen(self):
        # The last screen stays up, as a real one would.
        if len(self.screens) > 1:
            return parse_dump(self.screens.pop(0))
        return parse_dump(self.screens[0]) if self.screens else []

    async def _foreground(self):
        return self.foreground


def _quick(monkeypatch):
    import email_finder.android as android

    async def no_wait(_):
        return None
    monkeypatch.setattr(android.asyncio, "sleep", no_wait)
    monkeypatch.setattr(android, "GAP", (0, 0))


@pytest.mark.parametrize("app", ["instagram", "facebook"])
@pytest.mark.parametrize("failed_command", ["get-state", "shell"])
def test_availability_timeout_skips_lookup_and_releases_phone(tmp_path, app, failed_command):
    phone = Galaxy(Cache(tmp_path / "c.db"), "adb", lock_path=tmp_path / "galaxy.lock")

    async def adb(*args, **kwargs):
        if args[0] == failed_command:
            raise PhoneUnavailable("the phone command timed out")
        return "device"

    phone._run = adb
    phone._instagram = AsyncMock()
    phone._facebook = AsyncMock()
    target = "dojo" if app == "instagram" else "https://facebook.com/dojo"
    found = asyncio.run(getattr(phone, app)(target))
    assert found.blocked == "unavailable"
    assert not phone.lock_path.exists() and not phone._lock.locked()
    assert phone._wanted == 0
    assert phone.cache._db.execute("select count(*) from counters where name='galaxy'").fetchone()[0] == 0
    phone._instagram.assert_not_called()
    phone._facebook.assert_not_called()


def test_availability_does_not_swallow_cancellation(tmp_path):
    phone = Galaxy(Cache(tmp_path / "c.db"), "adb", lock_path=tmp_path / "galaxy.lock")
    phone._run = AsyncMock(side_effect=asyncio.CancelledError)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(phone.available())


def test_instagram_waits_without_refreshing_then_reads_and_discards_the_draft(tmp_path, monkeypatch):
    _quick(monkeypatch)
    phone = FakePhone(tmp_path, [PROFILE_NO_CONTACT, PROFILE_NO_CONTACT, PROFILE_WITH_CONTACT, PROFILE_WITH_CONTACT,
                                 CONTACT_SHEET, GMAIL_DRAFT,
                                 screen("com.google.android.gm", ("Discard", "", True)),
                                 screen("com.google.android.gm", ("Discard", "", True))])
    found = asyncio.run(phone.instagram("calsma_official"))
    assert found.emails == {"admin@calsma.com": "contact"}
    swipes = [c for c in phone.commands if c.startswith("input swipe")]
    assert swipes == []  # wait for Contact without pulling down to refresh
    assert any("am force-stop com.google.android.gm" == c for c in phone.commands)
    assert not any("input text" in c or "KEYCODE_ENTER" in c for c in phone.commands)  # never types or sends
    assert phone.commands[-1] == "input keyevent KEYCODE_HOME"


def test_facebook_without_about_waits_without_pulling_to_refresh(tmp_path, monkeypatch):
    _quick(monkeypatch)
    fb = "com.facebook.katana"
    page = screen(fb, ("School", "", False))
    phone = FakePhone(tmp_path, [page], foreground=f"{fb}/.MainActivity")
    result = asyncio.run(phone.facebook("https://www.facebook.com/school"))
    assert not result.emails
    assert not any(c.startswith("input swipe") for c in phone.commands)


def test_the_real_contact_sheet_gives_address_and_phone_without_opening_an_email_app(tmp_path, monkeypatch):
    _quick(monkeypatch)
    profile = PROFILE_WITH_CONTACT.replace("calsma_official", "thegrindbjj")
    phone = FakePhone(tmp_path, [profile, profile, REAL_SHEET])
    found = asyncio.run(phone.instagram("thegrindbjj"))
    assert found.emails == {"thegrindbjj54@gmail.com": "contact"} and found.phones == ["+1 559-759-8024"]
    assert not any("force-stop" in c for c in phone.commands)
    assert "input keyevent KEYCODE_BACK" in phone.commands  # the sheet is closed again


def test_a_challenge_screen_is_never_touched_and_stops_the_phone(tmp_path, monkeypatch):
    """A challenge pauses that app for 12 h *and* takes the phone out of the
    worker's hands: it is the loudest signal the account ever gets."""
    _quick(monkeypatch)
    phone = FakePhone(tmp_path, [PROFILE_WITH_CONTACT],
                      foreground=f"{IG}/com.instagram.challenge.activity.ChallengeActivity")
    found = asyncio.run(phone.instagram("calsma_official"))
    assert found.blocked and not found.emails
    assert not any(c.startswith("input tap") for c in phone.commands)
    assert phone.paused_for("instagram") > 11 * 3600
    assert phone.phone_paused_for() > 11 * 3600
    again = asyncio.run(phone.instagram("someone_else"))
    assert again.blocked == "the phone is paused after a security check"
    assert phone.paused_for("facebook") == 0  # only the app that showed it is paused


def test_the_phone_wide_stop_can_be_turned_off(tmp_path, monkeypatch):
    _quick(monkeypatch)
    phone = FakePhone(tmp_path, [PROFILE_WITH_CONTACT],
                      foreground=f"{IG}/com.instagram.challenge.activity.ChallengeActivity")
    phone.ambient.stop_lookups_on_challenge = False
    asyncio.run(phone.instagram("calsma_official"))
    assert phone.paused_for("instagram") > 11 * 3600
    assert phone.phone_paused_for() == 0
    assert asyncio.run(phone.instagram("someone_else")).blocked == "paused"


def test_ready_in_is_the_longest_wait_that_applies(tmp_path):
    phone = Galaxy(Cache(tmp_path / "c.db"), "adb", lock_path=tmp_path / "galaxy.lock", daily_limit=1)
    assert phone.ready_in("instagram") == 0
    # A Facebook checkpoint stops the whole phone; Instagram's own pause is 0.
    phone._pause("facebook", "a security checkpoint")
    phone._stop_everything("a security checkpoint")
    assert phone.paused_for("instagram") == 0
    assert 11 * 3600 < phone.ready_in("instagram") <= 12 * 3600


def test_a_spent_daily_limit_is_ready_with_the_counters_next_day(tmp_path):
    phone = Galaxy(Cache(tmp_path / "c.db"), "adb", lock_path=tmp_path / "galaxy.lock", daily_limit=1)
    assert phone.cache.reserve("galaxy", 1)
    assert abs(phone.ready_in("instagram") - (86400 - time.time() % 86400)) < 5


def test_facebook_app_reads_the_page_then_its_about_tab(tmp_path, monkeypatch):
    _quick(monkeypatch)
    fb = "com.facebook.katana"
    header = screen(fb, ("CALSMA Taekwondo", "", True), ("812 followers", "", True), ("About", "", True))
    # The posts start before any address: only the About tab can still have one.
    with_posts = screen(fb, ("CALSMA Taekwondo", "", True), ("812 followers", "", True),
                        ("About", "", True), ("All posts", "", False))
    about = screen(fb, ("Contact info", "", False), ("info@calsma.com", "", False))
    phone = FakePhone(tmp_path, [header, with_posts, about],
                      foreground=f"{fb}/com.facebook.katana.activity.FbMainTabActivity")
    found = asyncio.run(phone.facebook("https://www.facebook.com/calsma"))
    assert found.emails == {"info@calsma.com": "page"}
    assert any(c.startswith("input tap") for c in phone.commands)  # About was opened
    assert not any(c.startswith("input swipe") for c in phone.commands)  # the posts were not scrolled


FIXTURES = Path(__file__).parent / "fixtures"
FB = "com.facebook.katana"


def _fb_screen(name: str) -> str:
    """A real dump from the Galaxy A20e (2026-12-10), Facebook nodes only."""
    return (FIXTURES / f"fb_page_{name}.xml").read_text(encoding="utf-8")


def test_facebook_lookup_opens_the_page_with_the_link_the_app_accepts(tmp_path, monkeypatch):
    """The real Paragould ATA page: header, then Details with its address. The
    app refuses https links ("unable to resolve Intent"), so the lookup must use
    fb://facewebmodal, and read only the page's own Details."""
    _quick(monkeypatch)
    phone = FakePhone(tmp_path, [_fb_screen("header"), _fb_screen("contact"), _fb_screen("posts")],
                      foreground=f"{FB}/.immersiveactivity.ImmersivePortraitActivity")
    found = asyncio.run(phone.facebook("https://m.facebook.com/ParagouldATA/videos/"))
    assert found.emails == {"info@ataparagould.com": "page"}
    assert not found.blocked and not found.missing
    starts = [c for c in phone.commands if c.startswith("am start")]
    assert starts == ["am start -a android.intent.action.VIEW -d "
                      "'fb://facewebmodal/f?href=https://www.facebook.com/paragouldata'"]
    assert "Paragould" in found.context and "1723 West Kingshighway" in found.context


def test_facebook_lookup_never_reads_another_apps_screen(tmp_path, monkeypatch):
    """What the old lookup did: the link failed and the screen that was up (here
    an Instagram caption with someone's address) was read as the school's page."""
    _quick(monkeypatch)
    other = screen(IG, ("dm me at someone.else@gmail.com", "", False))
    phone = FakePhone(tmp_path, [other], foreground="com.sec.android.app.launcher/.activities.LauncherActivity")
    found = asyncio.run(phone.facebook("https://www.facebook.com/paragouldata"))
    assert found.emails == {} and found.blocked == "the Facebook page did not open"


def test_facebook_news_feed_fallback_is_not_read(tmp_path, monkeypatch):
    """Seen live for facebook.com/kswsanmateo: the app shows its News Feed for a
    page it won't show. Nothing on it is read, and the page counts as not there,
    so the row isn't deferred to try it again every day."""
    _quick(monkeypatch)
    feed = screen(FB, ("Allison Julie\u20224h\u2022Shared with: Public group", "", False),
                  ("Call me, plumber wanted: allison@example.com", "", True))
    phone = FakePhone(tmp_path, [feed], foreground=f"{FB}/.activity.FbMainTabActivity")
    found = asyncio.run(phone.facebook("https://www.facebook.com/kswsanmateo"))
    assert found.emails == {} and found.missing and not found.blocked


def test_facebook_still_loading_is_blocked_not_missing(tmp_path, monkeypatch):
    _quick(monkeypatch)
    loading = screen(FB, ("Loading", "", False))
    phone = FakePhone(tmp_path, [loading], foreground=f"{FB}/.activity.FbMainTabActivity")
    found = asyncio.run(phone.facebook("https://www.facebook.com/slowdojo"))
    assert found.blocked == "the Facebook page did not open" and not found.missing


def test_a_page_facebook_says_is_gone_is_missing_not_blocked(tmp_path, monkeypatch):
    _quick(monkeypatch)
    gone = screen(FB, ("This content isn't available right now", "", False))
    phone = FakePhone(tmp_path, [gone], foreground=f"{FB}/.activity.FbMainTabActivity")
    found = asyncio.run(phone.facebook("https://www.facebook.com/closeddojo"))
    assert found.missing and not found.blocked and not found.emails


def test_the_app_refusing_the_link_is_reported(tmp_path, monkeypatch):
    _quick(monkeypatch)
    phone = FakePhone(tmp_path, [_fb_screen("header")], foreground=f"{FB}/.activity.FbMainTabActivity")

    async def refuse(command, timeout=25):
        phone.commands.append(command)
        return "Error: Activity not started, unable to resolve Intent"
    phone._shell = refuse
    found = asyncio.run(phone.facebook("https://www.facebook.com/paragouldata"))
    assert found.blocked == "the Facebook app did not take the page link" and not found.emails


def test_the_last_page_is_not_mistaken_for_the_next(tmp_path, monkeypatch):
    """The app shows the page it was left on for a moment before the new one."""
    _quick(monkeypatch)
    old = screen(FB, ("Paragould ATA", "", True), ("1.5 thousand followers", "", True),
                 ("old@ataparagould.com", "", False))
    new = screen(FB, ("CALSMA Taekwondo", "", True), ("812 followers", "", True),
                 ("info@calsma.com", "", False))
    phone = FakePhone(tmp_path, [old, new, new], foreground=f"{FB}/.activity.FbMainTabActivity")
    phone._fb_last_page = "Paragould ATA"
    found = asyncio.run(phone.facebook("https://www.facebook.com/calsma"))
    assert found.emails == {"info@calsma.com": "page"}


@pytest.mark.parametrize("link, page", [
    ("https://www.facebook.com/ParagouldATA", "https://www.facebook.com/paragouldata"),
    ("http://www.facebook.com/TamAikido", "https://www.facebook.com/tamaikido"),
    ("https://m.facebook.com/IMAASV/videos/", "https://www.facebook.com/imaasv"),
    ("https://www.facebook.com/ChurchsMartialArts/reviews/", "https://www.facebook.com/churchsmartialarts"),
    ("https://www.facebook.com/pg/dojo/about/", "https://www.facebook.com/dojo"),
    ("https://www.facebook.com/profile.php?id=100085369657214&mibextid=ZbWKwL",
     "https://www.facebook.com/profile.php?id=100085369657214"),
    ("https://www.facebook.com/people/Some-Dojo/100064512345678/",
     "https://www.facebook.com/profile.php?id=100064512345678"),
    ("https://www.facebook.com/Evolution-muay-thai-martial-science-989502301078595",
     "https://www.facebook.com/evolution-muay-thai-martial-science-989502301078595"),
    ("https://www.facebook.com/sharer.php?u=https://dojo.com", None),
    ("https://www.facebook.com/groups/123456/", None),
    ("https://www.instagram.com/dojo/", None),
])
def test_facebook_links_become_the_page_itself(link, page):
    from email_finder.android import fb_page_url
    assert fb_page_url(link) == page


# ── the engine: the phone as the backup, and the notification's wording ─────


class _Fetcher:
    use_browser = False

    def __init__(self, ig_page=None, fb_page=None):
        self.ig_page, self.fb_page = ig_page, fb_page

    async def fetch_fb_profile(self, url):
        return self.fb_page

    async def fetch_ig_profile(self, url):
        return self.ig_page

    async def get(self, url):
        return None

    async def render(self, url):
        return None


class _Phone:
    def __init__(self, ig=None, fb=None):
        from email_finder.android import AppLookup
        self.ig, self.fb, self.asked = ig or AppLookup(), fb or AppLookup(), []

    async def instagram(self, handle):
        self.asked.append(("instagram", handle))
        return self.ig

    async def facebook(self, url):
        self.asked.append(("facebook", url))
        return self.fb


class _Domains:
    async def accepts_mail(self, domain):
        return True


class _NoSearch:
    enabled = False


def _job(fetcher, phone, **row):
    return _Job(Engine(fetcher, _NoSearch(), _Domains(), galaxy=phone), Row(**row))  # type: ignore[arg-type]


def test_galaxy_finds_what_instagrams_website_hides_and_the_method_says_so():
    from email_finder.android import AppLookup
    profile = Page("https://www.instagram.com/calsma_official/", 200,
                   "<h2>calsma_official</h2><p>California School of Martial Arts, Daly City</p>",
                   "https://www.instagram.com/calsma_official/", False, via="iphone")
    phone = _Phone(ig=AppLookup(emails={"admin@calsma.com": "contact"},
                                context="calsma_official California School of Martial Arts Contact"))
    job = _job(_Fetcher(ig_page=profile), phone, title="California School of Martial Arts",
               address="2025 Gellert Blvd Ste 203, Daly City, CA 94015")
    job.social = {"https://www.instagram.com/calsma_official/"}

    async def run():
        await job._scrape_social_profiles()
        await job._finish(await job._decide())
    asyncio.run(run())
    assert phone.asked == [("instagram", "calsma_official")]
    assert job.finding.email == "admin@calsma.com"
    assert job.finding.method == "Instagram Contact button in the app on the Galaxy A20e"


def test_a_queued_process_gets_the_phone_before_the_workers_lookups(tmp_path):
    worker = Galaxy(Cache(tmp_path / "c.db"), "adb", lock_path=tmp_path / "galaxy.lock")
    worker._queue_path.write_text("999999")  # the DM sender is waiting
    assert asyncio.run(worker._hold_phone(wait_s=0)) is False  # the worker lets it go first
    assert not worker.lock_path.exists()
    assert asyncio.run(worker._wait(5)) is False  # a Reel slice stops at once

    sender = Galaxy(Cache(tmp_path / "c.db"), "adb", lock_path=tmp_path / "galaxy.lock")
    assert asyncio.run(sender._hold_phone(wait_s=0, queue=True)) is True
    assert not sender._queue_path.exists()  # its queue note is gone once it holds the phone
    sender._release_phone()


def test_a_stale_queue_note_does_not_block_the_worker(tmp_path):
    worker = Galaxy(Cache(tmp_path / "c.db"), "adb", lock_path=tmp_path / "galaxy.lock")
    worker._queue_path.write_text("999999")
    old = time.time() - 600
    os.utime(worker._queue_path, (old, old))
    assert asyncio.run(worker._hold_phone(wait_s=0)) is True
    worker._release_phone()


def test_facebook_blocking_the_browser_sends_the_page_to_the_phone():
    blocked = Page("https://www.facebook.com/calsma", 200, "", "https://www.facebook.com/login/", True)
    phone = _Phone()
    job = _job(_Fetcher(fb_page=blocked), phone, title="California School of Martial Arts")
    job.social = {"https://www.facebook.com/calsma"}
    asyncio.run(job._scrape_social_profiles())
    assert ("facebook", "https://www.facebook.com/calsma") in phone.asked


@pytest.mark.parametrize("blocked", ["unavailable", "daily limit", "the phone stopped answering"])
def test_unread_known_profile_is_deferred(blocked):
    from email_finder.android import AppLookup
    from email_finder.worker import to_result

    job = _job(_Fetcher(), _Phone(ig=AppLookup(blocked=blocked)), title="Dojo")
    asyncio.run(job._galaxy_lookup("instagram", "https://instagram.com/dojo/"))
    result = to_result("row", job.finding, "lease")
    assert result["status"] == "RETRY" and result["researchComplete"] is False
    assert 60 <= result["retryAfter"] <= 86405
    assert blocked in result["notes"]


def test_a_row_waiting_on_the_stopped_phone_waits_until_it_restarts(tmp_path):
    """The Facebook checkpoint of 2026-10-25 stopped the phone for 12 h, but an
    Instagram row was deferred by the Instagram app's own pause (none), so it
    came back every half hour into the same refusal."""
    from email_finder.worker import to_result

    phone = FakePhone(tmp_path, [])
    phone._pause("facebook", "a security checkpoint")
    phone._stop_everything("a security checkpoint")
    job = _job(_Fetcher(), phone, title="Dojo")
    asyncio.run(job._galaxy_lookup("instagram", "https://instagram.com/dojo/"))
    result = to_result("row", job.finding, "lease")
    assert result["status"] == "RETRY"
    assert 11 * 3600 < result["retryAfter"] <= 12 * 3600 + 1


def test_a_row_refused_for_the_daily_limit_waits_for_the_next_day(tmp_path):
    from email_finder.worker import to_result

    phone = FakePhone(tmp_path, [])
    phone.daily_limit = 1
    assert phone.cache.reserve("galaxy", 1)
    job = _job(_Fetcher(), phone, title="Dojo")
    asyncio.run(job._galaxy_lookup("instagram", "https://instagram.com/dojo/"))
    result = to_result("row", job.finding, "lease")
    assert result["status"] == "RETRY" and "daily limit" in result["notes"]
    assert abs(result["retryAfter"] - (86400 - time.time() % 86400)) < 60


def test_blocked_handle_guess_does_not_defer_completed_research():
    from email_finder.android import AppLookup
    job = _job(_Fetcher(), _Phone(ig=AppLookup(blocked="unavailable")), title="Dojo")
    asyncio.run(job._galaxy_lookup("instagram", "https://instagram.com/guess/", must_match=True))
    assert job.finding.research_complete and job.finding.retry_after is None


def test_facebook_policy_link_is_never_sent_to_browser_or_phone():
    fetcher, phone = _Fetcher(), _Phone()
    fetcher.fetch_fb_profile = AsyncMock()
    job = _job(fetcher, phone, title="Dojo")
    job.social = {"https://www.facebook.com/policy.php/"}
    asyncio.run(job._scrape_social_profiles())
    fetcher.fetch_fb_profile.assert_not_called()
    assert not phone.asked


def test_galaxy_method_wording():
    c = Candidate("a@dojo.com", "text", "https://www.facebook.com/dojo", "", via="galaxy")
    assert describe_method(c, None, set()) == "Facebook page in the app on the Galaxy A20e"


# ── Google Business Profile ──────────────────────────────────────────────────

CALSMA_PANEL = {
    "name": "California School of Martial Arts (CALSMA TAEKWONDO)",
    "address": "2025 Gellert Blvd Ste 203, Daly City, CA 94015, United States",
    "phone": "+1 650-810-5595", "website": "http://www.calsma.com/",
    "profiles": {"facebook": "https://www.facebook.com/people/California-School-of-Martial-Arts-Calsma-Taekwondo/100083472663859/?locale=hi_IN",
                 "youtube": "https://www.youtube.com/channel/UCjhJn245sSiigT1wafmZUeA",
                 "instagram": "https://www.instagram.com/calsma_official/"},
}


def test_same_address():
    assert _same_address("2025 Gellert Blvd Ste 203, Daly City, CA 94015", CALSMA_PANEL["address"])
    assert _same_address("257 Harlestone Rd, Northampton NN5 6DD", "257 Harlestone Road, Northampton NN5 6DD, UK")
    assert not _same_address("2025 Gellert Blvd, Daly City, CA 94015", "100 Main St, Daly City, CA 94015")
    assert not _same_address("", CALSMA_PANEL["address"])


class _Google:
    enabled = True

    def __init__(self, panels):
        self.panels, self.asked = panels, []

    async def business_profile(self, query, country="US"):
        self.asked.append(query)
        return self.panels.get(query)

    async def search(self, query, country="US"):
        """The free Google pass a bare row now keeps after its business profile
        supplies pages (2026-10-07). It answers nothing here so these tests stay
        about the profile's enrichment."""
        return []


def _panel_job(google, **row):
    engine = Engine(_Fetcher(), _NoSearch(), _Domains(), google=google)  # type: ignore[arg-type]
    return _Job(engine, Row(**row))


CALSMA_ROW = dict(title="California School of Martial Arts", address="2025 Gellert Blvd Ste 203, Daly City, CA 94015",
                  phone="+1 (650) 810-5595", website="http://www.calsma.com")


def test_the_business_profile_gives_the_schools_own_social_pages():
    google = _Google({"California School of Martial Arts": CALSMA_PANEL})
    job = _panel_job(google, **CALSMA_ROW)
    asyncio.run(job._google_business_profile())
    assert google.asked == ["California School of Martial Arts"]  # matched on the first search
    assert "https://www.instagram.com/calsma_official/" in job.social
    assert "https://www.facebook.com/people/California-School-of-Martial-Arts-Calsma-Taekwondo/100083472663859/" in job.social
    assert not any("youtube" in u for u in job.social)


def test_a_panel_for_another_place_falls_back_to_name_plus_address():
    elsewhere = dict(CALSMA_PANEL, address="10 Market St, San Jose, CA 95113", phone="+1 408-555-0100",
                     profiles={"instagram": "https://www.instagram.com/calsma_sanjose/"})
    google = _Google({"California School of Martial Arts": elsewhere,
                      "California School of Martial Arts 2025 Gellert Blvd Ste 203, Daly City, CA 94015": CALSMA_PANEL})
    job = _panel_job(google, **CALSMA_ROW)
    asyncio.run(job._google_business_profile())
    assert len(google.asked) == 2
    assert "https://www.instagram.com/calsma_official/" in job.social
    assert "https://www.instagram.com/calsma_sanjose/" not in job.social


def test_a_google_pause_hands_over_to_brave_instead_of_waiting(tmp_path):
    from email_finder.google_free import GoogleBlocked, GoogleFreeSearch
    google = GoogleFreeSearch(Cache(tmp_path / "c.db"), gap=(0, 0))
    google.cache.set("search-state", "google-pause", {"until": time.time() + 600, "step": 1}, 3600)

    async def run():
        try:
            await google.search("anything")
        except GoogleBlocked as err:
            return str(err)
        finally:
            await google.close()
    assert "paused" in asyncio.run(run())


# ── Business Profile first, and details for the sheet ───────────────────────


def test_business_profile_runs_first_and_reports_details_for_empty_cells():
    google = _Google({"California School of Martial Arts": CALSMA_PANEL})
    row = dict(CALSMA_ROW, website="", phone="+1 (650) 810-5595")
    job = _panel_job(google, **row)
    asyncio.run(job.run())
    assert google.asked[0] == "California School of Martial Arts"  # before anything else
    e = job.finding.enrichment
    assert e["websiteUrl"] == "http://www.calsma.com/"
    assert e["instagramUrl"] == "https://www.instagram.com/calsma_official/"
    assert e["facebookUrl"].endswith("/100083472663859/") and "?" not in e["facebookUrl"]
    assert e["youtubeUrl"] == "https://www.youtube.com/channel/UCjhJn245sSiigT1wafmZUeA"
    assert "phoneNumber" not in e  # the sheet already has one
    from email_finder.worker import to_result
    assert to_result("id", job.finding, "lease")["enrichment"] == e


def test_the_phones_contact_sheet_number_is_reported():
    from email_finder.android import AppLookup
    phone = _Phone(ig=AppLookup(emails={"thegrindbjj54@gmail.com": "contact"}, phones=["+1 559-759-8024"],
                                context="The Grind Martial Arts Academy"))
    job = _job(_Fetcher(), phone, title="The Grind Martial Arts Academy")
    job.social = {"https://www.instagram.com/thegrindbjj/"}

    async def run():
        await job._scrape_social_profiles()
        await job._finish(await job._decide())
    asyncio.run(run())
    assert job.finding.enrichment == {"phoneNumber": "+1 559-759-8024",
                                      "instagramUrl": "https://www.instagram.com/thegrindbjj/"}


def test_the_programmable_search_engine_replaces_paid_directory_searches():
    from email_finder.search import Result

    class Cse(_Google):
        cse_id = "engine"

        async def cse_search(self, query):
            self.asked.append(query)
            return [Result("https://www.yelp.com/biz/warrior-martial-arts-elk-grove", "Warrior Martial Arts - Elk Grove",
                           "Warrior Martial Arts, Elk Grove, CA 95624", provider="google-cse")]

    class Brave:
        enabled = True

        def __init__(self):
            self.queries = []

        async def search(self, q, country="US"):
            self.queries.append(q)
            return []

    brave, cse = Brave(), Cse({})
    job = _Job(Engine(_Fetcher(), brave, _Domains(), google=cse, google_mode="off"),  # type: ignore[arg-type]
               Row(title="Warrior Martial Arts", address="9500 Elk Grove Blvd, Elk Grove, CA 95624"))
    asyncio.run(job._search_cse())
    assert job._cse_answered
    asyncio.run(job._search_directories())
    asyncio.run(job._search_federations())
    assert brave.queries == []  # covered by the user's engine for free


def test_a_contact_button_gmail_is_kept_even_when_the_site_shows_a_domain_address():
    job = _job(_Fetcher(), _Phone(), title="Rōnin Martial Arts Academy SD", website="https://www.roninmartialartssd.com")
    job.own_domains = {"roninmartialartssd.com"}
    context = "ronin_martial_arts_sd Rōnin Martial Arts Academy SD Contact"
    contact = job._score("kajukenbofighter22@hotmail.com",
                         [Candidate("kajukenbofighter22@hotmail.com", "app-contact",
                                    "https://www.instagram.com/ronin_martial_arts_sd/", context, via="galaxy")],
                         [], True)
    page = job._score("kajukenbofighter22@hotmail.com",
                      [Candidate("kajukenbofighter22@hotmail.com", "text",
                                 "https://www.instagram.com/ronin_martial_arts_sd/", context)], [], True)
    assert contact.score >= job.e.scoring.minimum_score > page.score


def test_one_process_at_a_time_drives_the_phone(tmp_path, monkeypatch):
    _quick(monkeypatch)
    lock = tmp_path / "galaxy.lock"
    lock.write_text("4242")  # another process is in the middle of a lookup
    phone = FakePhone(tmp_path, [PROFILE_WITH_CONTACT])

    async def busy():
        return await phone._hold_phone(wait_s=0)
    assert asyncio.run(busy()) is False
    import os
    os.utime(lock, (time.time() - 600, time.time() - 600))  # that process died long ago
    assert asyncio.run(busy()) is True
    phone._release_phone()
    assert not lock.exists()


NOT_FOUND_SCREEN = screen(IG, ("User not found", "", False), ("Back", "", True))


def test_user_not_found_is_opened_twice_then_left(tmp_path, monkeypatch):
    _quick(monkeypatch)
    phone = FakePhone(tmp_path, [NOT_FOUND_SCREEN, NOT_FOUND_SCREEN])
    found = asyncio.run(phone.instagram("gone_dojo"))
    assert found.missing and not found.emails and not found.blocked
    assert sum("am start" in c for c in phone.commands) == 2


def test_user_not_found_once_is_a_hiccup(tmp_path, monkeypatch):
    _quick(monkeypatch)
    profile = PROFILE_WITH_CONTACT.replace("calsma_official", "thegrindbjj")
    phone = FakePhone(tmp_path, [NOT_FOUND_SCREEN, profile, profile, REAL_SHEET])
    found = asyncio.run(phone.instagram("thegrindbjj"))
    assert found.emails == {"thegrindbjj54@gmail.com": "contact"}
    assert sum("am start" in c for c in phone.commands) == 2


@pytest.mark.parametrize("stale", [
    screen(IG, ("Message", "", True), ("Follow", "", True), ("Contact", "", True)),
    PROFILE_WITH_CONTACT.replace("calsma_official", "previous_school"),
])
def test_old_profile_or_reel_is_never_a_completed_lookup(tmp_path, monkeypatch, stale):
    _quick(monkeypatch)
    phone = FakePhone(tmp_path, [stale])
    found = asyncio.run(phone.instagram("calsma_official"))
    assert found.blocked == "requested Instagram profile did not open"
    assert not found.missing and not found.emails
    assert not any(c.startswith("input tap") for c in phone.commands)
    assert sum("am start" in c for c in phone.commands) == 2


def test_slow_navigation_waits_for_the_requested_account(tmp_path, monkeypatch):
    _quick(monkeypatch)
    stale = PROFILE_WITH_CONTACT.replace("calsma_official", "previous_school")
    phone = FakePhone(tmp_path, [stale, stale, PROFILE_WITH_CONTACT, PROFILE_WITH_CONTACT, REAL_SHEET])
    found = asyncio.run(phone.instagram("calsma_official"))
    assert found.emails == {"thegrindbjj54@gmail.com": "contact"}
    assert sum("am start" in c for c in phone.commands) == 1


def test_profile_header_must_be_visible_and_belong_to_instagram():
    nodes = parse_dump(PROFILE_WITH_CONTACT)
    assert instagram_profile_shown(nodes, "CALsma_official")
    nodes[0].bounds = (0, 0, 0, 0)
    assert not instagram_profile_shown(nodes, "calsma_official")
    assert not instagram_profile_shown(parse_dump(PROFILE_WITH_CONTACT.replace(IG, "other.app")), "calsma_official")


def test_profile_without_top_bar_title_is_recognised_by_its_header_username():
    # Instagram's 2026-11-26 layout: an empty top bar, the display name, then the username.
    nodes = parse_dump(PROFILE_WITH_CONTACT.replace(":id/action_bar_title", ":id/profile_header_full_name_above_vanity"))
    assert instagram_profile_shown(nodes, "calsma_official")
    assert not instagram_profile_shown(nodes, "previous_school")
    # A handle that is only a chip further down (a "Followed by" or story label) is not the header.
    chip = parse_dump(PROFILE_WITH_CONTACT.replace(":id/action_bar_title", ":id/igds_prism_chip_label"))
    assert not instagram_profile_shown(chip, "calsma_official")


def test_delayed_contact_sheet_is_waited_for(tmp_path, monkeypatch):
    _quick(monkeypatch)
    phone = FakePhone(tmp_path, [PROFILE_WITH_CONTACT] * 4 + [REAL_SHEET])
    found = asyncio.run(phone.instagram("calsma_official"))
    assert found.emails == {"thegrindbjj54@gmail.com": "contact"}
    assert sum(c.startswith("input tap") for c in phone.commands) == 1


def test_contact_tap_that_does_not_open_is_retryable(tmp_path, monkeypatch):
    _quick(monkeypatch)
    phone = FakePhone(tmp_path, [PROFILE_WITH_CONTACT])
    found = asyncio.run(phone.instagram("calsma_official"))
    assert found.blocked and not found.emails
    assert sum(c.startswith("input tap") for c in phone.commands) == 1


def test_direct_email_button_discards_draft(tmp_path, monkeypatch):
    _quick(monkeypatch)
    profile = PROFILE_WITH_CONTACT.replace('text="Contact"', 'text="Email"')
    discard = screen("com.google.android.gm", ("Discard", "", True))
    phone = FakePhone(tmp_path, [profile, profile, GMAIL_DRAFT, discard, discard])
    found = asyncio.run(phone.instagram("calsma_official"))
    assert found.emails == {"admin@calsma.com": "contact"}
    assert "am force-stop com.google.android.gm" in phone.commands


def test_profile_changed_after_loading_is_not_scraped(tmp_path, monkeypatch):
    _quick(monkeypatch)
    stale = PROFILE_WITH_CONTACT.replace("calsma_official", "different_school")
    phone = FakePhone(tmp_path, [PROFILE_WITH_CONTACT, stale])
    found = asyncio.run(phone.instagram("calsma_official"))
    assert found.blocked and not found.emails
    assert not any(c.startswith("input tap") for c in phone.commands)
