"""The wa.me link rule, in Python, exactly as packages/shared/src/whatsapp.ts has it.

wa.me accepts one form: https://wa.me/<digits>, international, no plus sign, no
spaces or dashes, and never a leading trunk zero. A number in the sheet is
E.164 ("+15127190123"); one typed by hand may be national ("(512) 719-0123",
"020 4572 6501"), and the row's country fills in the missing code. Anything that
cannot be made international returns None, which the phone refuses to open.

The API builds the links a run uses; this mirror exists so the worker's own
tooling (`scripts/whatsapp_phone.py`) can check a number without the API, and so
both sides can be tested against the same cases.
"""

from __future__ import annotations

import re

LINK_RE = re.compile(r"^https://wa\.me/(\d{8,15})(?:[?#].*)?$")


def wa_digits(raw: str | None, country: str = "US") -> str | None:
    """The international digits for a number, or None when it cannot be made one."""
    digits = re.sub(r"\D", "", raw or "")
    # "0044 20 …" is how some people write a country code.
    if digits.startswith("00"):
        digits = digits[2:]
    if not digits:
        return None
    # "+44 (0)20 …": the trunk 0 is not part of the international form.
    if digits.startswith("440") and len(digits) == 13:
        return "44" + digits[3:]
    if not digits.startswith("0"):
        if len(digits) == 11 and digits.startswith("1"):
            return digits
        if len(digits) == 12 and digits.startswith("44"):
            return digits
        if len(digits) == 12 and digits.startswith("43"):
            return digits
        if len(digits) == 10:
            return ("44" if country == "GB" else "1") + digits
        if 8 <= len(digits) <= 15:
            return digits
        return None
    # A national number: the trunk 0 only exists nationally. Austria keeps that
    # trunk 0 too, and an Austrian mobile is 0 + 10 digits starting 05/06, which
    # no UK number is.
    if len(digits) == 11 and digits[:2] in ("05", "06"):
        return "43" + digits[1:]
    if len(digits) == 11:
        return "44" + digits[1:]
    if country == "AT" and 7 <= len(digits) <= 12:
        return "43" + digits[1:]
    if len(digits) == 10:
        return ("44" if country == "GB" else "1") + digits
    return None


def link_for(raw: str | None, country: str = "US") -> str | None:
    """https://wa.me/<digits>, or None when the number cannot be linked."""
    digits = wa_digits(raw, country)
    return f"https://wa.me/{digits}" if digits else None


def digits_for(link: str | None) -> str:
    """The digits a wa.me link points at ("" when it is not one)."""
    match = LINK_RE.match((link or "").strip())
    return match.group(1) if match else ""
