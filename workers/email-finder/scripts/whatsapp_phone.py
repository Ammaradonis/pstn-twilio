"""Probe the WhatsApp path on the Galaxy A20e without a run.

The dashboard is where a real run is started; this is the tool for checking the
phone and the link before one: it opens the chat for a number and reports what
WhatsApp showed, sending nothing unless asked.

    .venv\\Scripts\\python scripts/whatsapp_phone.py link  +15127190123
    .venv\\Scripts\\python scripts/whatsapp_phone.py probe +15127190123
    .venv\\Scripts\\python scripts/whatsapp_phone.py send  +15127190123 "test message"

A link is always https://wa.me/<digits> — no plus, no spaces, no leading zero —
which is exactly what wa.me accepts and what the dashboard writes into a row.
"""

from __future__ import annotations

import argparse
import asyncio
import logging
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from email_finder.android import Galaxy, find_adb  # noqa: E402
from email_finder.cache import Cache  # noqa: E402
from email_finder.phone_links import link_for, digits_for  # noqa: E402


def link(number: str) -> str | None:
    """The wa.me link for a number, digits only (shared by the API's rule)."""
    return link_for(number)


def main() -> int:
    parser = argparse.ArgumentParser(description="WhatsApp on the Galaxy A20e")
    parser.add_argument("action", choices=("link", "probe", "send"))
    parser.add_argument("number", help="+15127190123, (512) 719-0123, 020 4572 6501 …")
    parser.add_argument("text", nargs="?", default="", help="the message for `send`")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")

    url = link(args.number)
    if not url:
        print(f"{args.number!r} cannot be made into a WhatsApp number "
              f"(it needs a country code: +1 …, +44 …).")
        return 2
    print(f"link: {url}   digits: {digits_for(url)}")
    if args.action == "link":
        return 0
    if args.action == "send" and not args.text.strip():
        print("send needs a message: whatsapp_phone.py send <number> \"…\"")
        return 2

    adb = find_adb()
    if not adb:
        print("adb was not found: install platform-tools and enable USB debugging on the phone.")
        return 1
    galaxy = Galaxy(Cache(), adb)
    if not asyncio.run(galaxy.available()):
        print("The phone is locked, off USB, or asking for authorisation.")
        return 1
    found = asyncio.run(galaxy.whatsapp(url, args.text or "probe", dry_run=args.action == "probe"))
    if found.blocked:
        print(f"blocked: {found.blocked}")
        return 1
    if found.replied:
        print("that chat already holds a message from them: a run would stop here")
    elif found.not_on_whatsapp:
        print("WhatsApp says that number is not on WhatsApp")
    elif found.invalid:
        print("WhatsApp says that number is invalid")
    elif found.sent:
        print("sent")
    elif found.unverified:
        print("Send was tapped; the message was not seen afterwards")
    else:
        print("dry run: the chat opened and the message box is there")
    if found.via:
        print(f"via: {found.via}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
