"""The Jobs dashboard's A20e switches, as this worker last heard them.

The Galaxy A20e is plugged into the PC, so the dashboard cannot reach it: it
records that a phone job is switched off and the PC asks. This polls the answer
once a minute (the owner token, like the worker's other calls) and the phone
work consults it -- the ambient session, the posts, WhatsApp and Facebook groups
through `phone-jobs`, the Google searches through `phone-google`.

A failed poll changes nothing: a dashboard that cannot be reached must not stop
work that is already allowed.
"""

from __future__ import annotations

import asyncio
import logging

import httpx

log = logging.getLogger(__name__)

JOBS = ("phone-jobs", "phone-google", "ig-dms", "ig-bio-links")
POLL_SECONDS = 60


class PhoneSwitches:
    def __init__(self, api_base: str, token: str) -> None:
        self.api_base = api_base.rstrip("/")
        self.token = token
        self.on: dict[str, bool] = {job: True for job in JOBS}

    def allowed(self, job: str) -> bool:
        """Is this A20e job switched on (a job we do not know is on)?"""
        return self.on.get(job, True)

    async def refresh(self) -> None:
        if not self.token:
            return
        async with httpx.AsyncClient(timeout=10.0) as client:
            response = await client.get(
                f"{self.api_base}/jobs/runner/phone",
                headers={"Authorization": f"Bearer {self.token}"},
            )
            response.raise_for_status()
            payload = response.json().get("phone") or {}
        changed = {}
        for job, on in payload.items():
            if job in JOBS and bool(on) != self.on.get(job, True):
                changed[job] = bool(on)
                self.on[job] = bool(on)
        if changed:
            for job, on in changed.items():
                log.info("A20e switch: %s is now %s", job, "on" if on else "off")

    async def loop(self, every: float = POLL_SECONDS) -> None:
        while True:
            try:
                await self.refresh()
            except (httpx.HTTPError, ValueError) as err:
                log.info("A20e switches: could not read them (%s); keeping the last answer", err)
            await asyncio.sleep(every)
