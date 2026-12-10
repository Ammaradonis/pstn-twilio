"""The WhatsApp sender: claims DMs from the API and sends them on the Galaxy A20e.

The dashboard starts a run and owns the limits; this loop only carries it out:

  1. POST /api/whatsapp/worker/claim — the next DMs, each with its wa.me link
     (digits only: wa.me refuses a "+") and the exact text to send, plus how
     long to wait first (the API paces the run: gap, hour, day, window).
  2. Open that link on the phone, verify the chat, type, tap Send, verify the
     message, and look for a reply before a later step goes out.
  3. POST /api/whatsapp/worker/results — what the screen showed, per DM. The
     API stores it, moves the sequence on, and the dashboard shows it.

A security check, a rate limit or a login screen is never retried through: the
sender pauses WhatsApp for a while, reports the rest of the batch as held, and
lets the phone sit. A screen it cannot read is saved to .cache/whatsapp-screens
and reported as held, never guessed at.

    .venv/Scripts/python -m email_finder.worker          (the worker starts it)
"""

from __future__ import annotations

import asyncio
import logging

import httpx

from .android import DEVICE_NAME, Galaxy, WaLookup
from .config import load_settings

log = logging.getLogger("email_finder.whatsapp")

# How long the sender sleeps when the API says there is nothing to do.
IDLE_SECONDS = 300
# Between the DMs of one batch. The API's gap is the real pacing; this is the
# phone's own floor so two taps never land back to back.
BATCH_GAP = (20.0, 45.0)
# A batch stops after this many structural failures: the screen is not what the
# reader expects, and hammering it would only produce more of the same.
MAX_STRUCTURAL_FAILURES = 2
HEARTBEAT_SECONDS = 60


class WhatsAppRemote:
    """The API's worker endpoints, authenticated with the finder's worker token."""

    def __init__(self, base: str, token: str) -> None:
        self._client = httpx.AsyncClient(
            base_url=f"{base}/api/whatsapp/worker",
            headers={"x-worker-token": token},
            timeout=30.0,
        )

    async def close(self) -> None:
        await self._client.aclose()

    async def heartbeat(self) -> None:
        (await self._client.post("/heartbeat")).raise_for_status()

    async def claim(self, max_dms: int = 5) -> dict:
        res = await self._client.post("/claim", json={"max": max_dms})
        res.raise_for_status()
        return res.json()

    async def results(self, results: list[dict]) -> None:
        (await self._client.post("/results", json={"results": results})).raise_for_status()


def status_for(found: WaLookup) -> tuple[str, str]:
    """(thread status, note) for what the phone saw, in the API's own words."""
    if found.replied:
        return "REPLIED", "they had already written: the sequence stops here"
    if found.not_on_whatsapp:
        return "NOT_ON_WHATSAPP", "WhatsApp says that number is not on WhatsApp"
    if found.invalid:
        return "INVALID_NUMBER", "WhatsApp says the number is invalid"
    if found.sent:
        return "SENT", found.note or ""
    if found.unverified:
        return "SENT_UNVERIFIED", found.note or "Send was tapped; the message was not seen afterwards"
    return "HELD", found.blocked or "the phone could not finish this one"


class WhatsAppRunner:
    """One loop for the whole worker: claim, send, report."""

    def __init__(self, galaxy: Galaxy, remote: WhatsAppRemote) -> None:
        self.g = galaxy
        self.remote = remote
        self.sent = 0
        self.failed = 0

    async def heartbeat_loop(self, stop: asyncio.Event) -> None:
        while not stop.is_set():
            try:
                await self.remote.heartbeat()
            except httpx.HTTPError:
                pass
            await _sleep(stop, HEARTBEAT_SECONDS)

    async def loop(self, stop: asyncio.Event) -> None:
        log.info("WhatsApp sender started: %s is the phone; the dashboard starts the runs.", DEVICE_NAME)
        while not stop.is_set():
            try:
                batch = await self.remote.claim()
            except httpx.HTTPStatusError as err:
                if err.response.status_code == 401:
                    log.error("the API rejected the worker token; check EMAIL_FINDER_WORKER_TOKEN")
                else:
                    log.warning("WhatsApp claim failed: HTTP %s", err.response.status_code)
                await _sleep(stop, 120)
                continue
            except httpx.HTTPError as err:
                log.warning("WhatsApp claim failed (%s); retrying later.", _why(err))
                await _sleep(stop, 120)
                continue
            wait = float(batch.get("waitSeconds") or IDLE_SECONDS)
            threads = batch.get("threads") or []
            if not threads:
                # The API says why (paused, outside the window, limit, nothing due).
                log.debug("WhatsApp: nothing to send (%s); waiting %.0f s",
                          batch.get("waitReason") or "nothing due", wait)
                await _sleep(stop, max(30.0, min(wait, 900.0)))
                continue
            await self.run_batch(threads, stop)
        log.info("WhatsApp sender stopped: %d sent, %d not sent this run.", self.sent, self.failed)

    async def run_batch(self, threads: list[dict], stop: asyncio.Event) -> None:
        results: list[dict] = []
        structural = 0
        stopped = False
        for index, thread in enumerate(threads):
            if stop.is_set() or stopped:
                # Nothing was attempted: hold it (the API retries in an hour),
                # rather than spending an attempt on "the run was paused".
                results.append(_held(thread, "the run stopped before this one"))
                continue
            if index:
                await _sleep(stop, _gap())
            if self.g.phone_paused_for() or self.g.paused_for("whatsapp"):
                results.append(_held(thread, "the phone is paused after a WhatsApp notice"))
                stopped = True
                continue
            try:
                # From the second DM on, a message already in the thread from
                # them means the sequence stops instead of talking over them.
                step = int(thread.get("step") or 1)
                found = await self.g.whatsapp(thread["link"], thread["body"], check_reply=step > 1)
            except Exception as err:  # noqa: BLE001 - one DM must not sink the loop
                log.exception("WhatsApp send to +%s failed", _digits(thread.get("link")))
                results.append(_held(thread, f"the worker could not drive the phone: {_why(err)}"))
                stopped = True
                continue
            status, note = status_for(found)
            if status == "SENT" or status == "SENT_UNVERIFIED":
                self.sent += 1
                log.info("DM %s to %s sent%s", thread.get("step"), thread.get("school"), 
                         "" if status == "SENT" else " (not seen afterwards)")
            elif status == "HELD":
                self.failed += 1
                structural += 1
                log.warning("DM %s to %s not sent: %s", thread.get("step"), thread.get("school"), note)
                if structural >= MAX_STRUCTURAL_FAILURES:
                    stopped = True
            else:
                log.info("DM %s to %s: %s", thread.get("step"), thread.get("school"), status)
            results.append({
                "id": thread["id"],
                "leaseToken": thread["leaseToken"],
                "status": status,
                "note": (found.note or note or "")[:1000] or None,
                "via": found.via or None,
            })
        if results:
            try:
                await self.remote.results(results)
            except httpx.HTTPStatusError as err:
                # A rejected batch is not retried here: the thread's lease
                # expires and the API re-queues it. Say so with the reason.
                log.error("the API rejected the WhatsApp results (HTTP %s): %s",
                          err.response.status_code, err.response.text[:300])
            except httpx.HTTPError as err:
                log.warning("WhatsApp results could not be delivered (%s); the lease will run out.",
                            _why(err))


def _held(thread: dict, reason: str) -> dict:
    return {
        "id": thread["id"],
        "leaseToken": thread["leaseToken"],
        "status": "HELD",
        "note": reason[:1000],
        "via": None,
    }


def _gap() -> float:
    import random

    return random.uniform(*BATCH_GAP)


def _digits(link: str | None) -> str:
    import re

    return re.sub(r"\D", "", link or "")


def _why(err: BaseException) -> str:
    return str(err).strip() or type(err).__name__


async def _sleep(stop: asyncio.Event, seconds: float) -> None:
    try:
        await asyncio.wait_for(stop.wait(), timeout=seconds)
    except asyncio.TimeoutError:
        pass


def build_runner(galaxy: Galaxy | None = None) -> WhatsAppRunner | None:
    """The sender for this worker, or None when there is no phone/token."""
    settings = load_settings()
    if not settings.worker_token:
        return None
    if galaxy is None:
        return None
    return WhatsAppRunner(galaxy, WhatsAppRemote(settings.api_base, settings.worker_token))
