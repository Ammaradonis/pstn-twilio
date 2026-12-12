"""Proof run: Google searches on the Galaxy A20e through both signed-in surfaces.

    .venv\\Scripts\\python scripts\\verify_phone_google.py "Haus des Meeres Wien Telefon"

For each surface it prints the account the surface is signed in as and the
results it read, and it keeps a screenshot of what the phone showed under
.cache/phone-google-proof/. Nothing is written to the sheets or the API.
"""

from __future__ import annotations

import asyncio
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from email_finder.android import Galaxy, find_adb  # noqa: E402
from email_finder.cache import Cache  # noqa: E402
from email_finder.phone_google import (  # noqa: E402
    PhoneGoogle,
    PhoneGoogleBlocked,
    PhoneGoogleUnavailable,
)

PROOF_DIR = Path(__file__).resolve().parents[1] / ".cache" / "phone-google-proof"


async def screenshot(galaxy: Galaxy, name: str) -> Path | None:
    """What the phone is showing, kept as the proof for this run."""
    PROOF_DIR.mkdir(parents=True, exist_ok=True)
    phone_path = f"/sdcard/{name}-{int(time.time())}.png"
    target = PROOF_DIR / f"{name}.png"
    try:
        await galaxy._shell(f"screencap -p {phone_path}")
        await galaxy._run("pull", phone_path, str(target))
        await galaxy._shell(f"rm -f {phone_path}")
        return target if target.exists() else None
    except Exception as err:  # noqa: BLE001 - a screenshot is evidence, not a requirement
        print(f"   (screenshot failed: {err})")
        return None


async def main(query: str) -> int:
    adb = find_adb()
    cache = Cache()
    galaxy = Galaxy(cache, adb) if adb else None
    phone = PhoneGoogle(galaxy, cache, daily_limit=1000)

    print(f"adb: {adb or 'NOT FOUND'}")
    print(f"galaxy ready: {await phone.available() if galaxy else False}")
    if galaxy is None:
        print("No Galaxy A20e: nothing to verify.")
        return 2

    failed = 0
    for surface in ("widget", "chrome"):
        print(f"\n=== {surface} ===")
        try:
            results = await phone.search(query, surface=surface)
        except PhoneGoogleBlocked as err:
            print(f"  BLOCKED: {err}")
            failed += 1
            continue
        except PhoneGoogleUnavailable as err:
            print(f"  UNAVAILABLE: {err}")
            failed += 1
            continue
        shot = await screenshot(galaxy, surface)
        print(f"  account: {phone.account(surface) or '(not shown)'}")
        print(f"  results: {len(results)}   screenshot: {shot or '-'}")
        for i, result in enumerate(results[:8], 1):
            print(f"   {i}. {result.title[:72]}")
            print(f"      {result.url[:110]}")
            if result.extra:
                print(f"      also on the panel: {', '.join(result.extra)}")

    # The Phone Hunter's own call: the Business Profile panel.
    print("\n=== business profile (what the Phone Hunter reads) ===")
    try:
        panel = await phone.business_profile(query, country="AT")
    except PhoneGoogleUnavailable as err:
        print(f"  UNAVAILABLE: {err}")
        panel = None
    if panel:
        print(f"  name:    {panel.get('name')}")
        print(f"  phone:   {panel.get('phone')}")
        print(f"  address: {panel.get('address')}")
        print(f"  website: {panel.get('website')}")
        print(f"  emails:  {', '.join(panel.get('emails') or [])}")
    print(f"\nsearch counts today: widget={phone.used('widget')} chrome={phone.used('chrome')}")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "Haus des Meeres Wien Telefon")))
