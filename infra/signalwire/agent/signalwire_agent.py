#!/usr/bin/env python3
"""
SignalWire host agent.

Runs beside the SignalWire FreeSWITCH (host network) and is the only thing that touches its
Event Socket besides the healthcheck. Python standard library only: nothing to install and
no supply chain beyond the interpreter.

It does four things, all outbound to the SignalWire API (the API never connects in):
  1. claims queued commands     GET  /api/signalwire/fs/commands
     and reports each result    POST /api/signalwire/fs/commands/<id>/result
  2. heartbeats what sofia      POST /api/signalwire/fs/heartbeat
     really reports (profiles, gateways, registrations, calls, WSS certificate expiry)
  3. re-delivers CDRs that mod_json_cdr could not deliver, then removes them
  4. bounds that directory (rejected records are set aside; nothing grows forever)

Every command is validated against an allowlist BEFORE it becomes an ESL command. There is
no passthrough: the API can ask for exactly two things (hang up one call by UUID, flush the
registrations of revoked SignalWire users) and nothing else.

Secrets come from the environment and are never logged.
"""

from __future__ import annotations

import base64
import json
import os
import re
import socket
import ssl
import sys
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

VERSION = "signalwire-agent/1.0.0"
BASIC_USER = "signalwire-fs"
BROWSER_PROFILE = "signalwire_browser"

UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
SIP_USER_RE = re.compile(r"^sw_[A-Z2-7]{20}$")
DOMAIN_RE = re.compile(r"^[a-z0-9.-]{1,253}$")
GATEWAY_RE = re.compile(r"^sw_[a-z0-9_]{1,40}$")
HANGUP_CAUSES = {"NORMAL_CLEARING", "ALLOTTED_TIMEOUT", "MEDIA_TIMEOUT", "CALL_REJECTED"}


def log(message: str) -> None:
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    print(f"{stamp} {message}", flush=True)


# --------------------------------------------------------------------------- ESL


class EslError(Exception):
    pass


class Esl:
    """Minimal inbound Event Socket client: auth, then `api` commands."""

    def __init__(self, host: str, port: int, password: str, timeout: float = 5.0) -> None:
        self.host, self.port, self.password, self.timeout = host, port, password, timeout
        self.sock: socket.socket | None = None
        self.buffer = b""

    def _read_message(self) -> tuple[dict[str, str], str]:
        assert self.sock is not None
        while b"\n\n" not in self.buffer:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise EslError("event socket closed")
            self.buffer += chunk
        head, self.buffer = self.buffer.split(b"\n\n", 1)
        headers = parse_esl_headers(head.decode("utf-8", "replace"))
        length = int(headers.get("Content-Length", "0") or 0)
        while len(self.buffer) < length:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise EslError("event socket closed mid-body")
            self.buffer += chunk
        body, self.buffer = self.buffer[:length], self.buffer[length:]
        return headers, body.decode("utf-8", "replace")

    def connect(self) -> None:
        self.close()
        self.sock = socket.create_connection((self.host, self.port), timeout=self.timeout)
        headers, _ = self._read_message()
        if headers.get("Content-Type") != "auth/request":
            raise EslError("unexpected greeting")
        self.sock.sendall(f"auth {self.password}\n\n".encode())
        headers, _ = self._read_message()
        if not headers.get("Reply-Text", "").startswith("+OK"):
            raise EslError("authentication refused")

    def api(self, command: str) -> str:
        if "\n" in command or "\r" in command:
            raise EslError("refusing a multi-line command")
        if self.sock is None:
            self.connect()
        assert self.sock is not None
        try:
            self.sock.sendall(f"api {command}\n\n".encode())
            while True:
                headers, body = self._read_message()
                if headers.get("Content-Type") == "api/response":
                    return body
        except (OSError, EslError):
            self.close()
            raise

    def close(self) -> None:
        if self.sock is not None:
            try:
                self.sock.close()
            except OSError:
                pass
        self.sock = None
        self.buffer = b""


def parse_esl_headers(text: str) -> dict[str, str]:
    headers: dict[str, str] = {}
    for line in text.split("\n"):
        if ": " in line:
            key, value = line.split(": ", 1)
            headers[key.strip()] = value.strip()
    return headers


# --------------------------------------------------------------------------- commands


def esl_command_for(kind: str, payload: Any, sip_domain: str) -> list[str]:
    """Turns an API command into ESL commands, or raises ValueError. Allowlist only."""
    if not isinstance(payload, dict):
        raise ValueError("payload is not an object")
    if kind == "hangup":
        uuid = str(payload.get("uuid", ""))
        cause = str(payload.get("cause", "NORMAL_CLEARING"))
        if not UUID_RE.match(uuid):
            raise ValueError("invalid call uuid")
        if cause not in HANGUP_CAUSES:
            raise ValueError("hangup cause not allowed")
        return [f"uuid_kill {uuid} {cause}"]
    if kind == "flush_registration":
        domain = str(payload.get("domain", "")).lower()
        users = payload.get("usernames")
        if domain != sip_domain or not DOMAIN_RE.match(domain):
            raise ValueError("domain does not match this host")
        if not isinstance(users, list) or not 1 <= len(users) <= 20:
            raise ValueError("usernames must be a list of 1..20")
        out = []
        for user in users:
            if not isinstance(user, str) or not SIP_USER_RE.match(user):
                raise ValueError("invalid SignalWire SIP username")
            out.append(f"sofia profile {BROWSER_PROFILE} flush_inbound_reg {user}@{domain} reboot")
        return out
    raise ValueError("unsupported command kind")


def command_succeeded(kind: str, reply: str) -> bool:
    if reply.startswith("+OK"):
        return True
    # A call that already ended is the outcome the API wanted.
    return kind == "hangup" and "No such channel" in reply


# --------------------------------------------------------------------------- sofia parsing


def parse_profiles(xml_text: str) -> list[dict[str, str]]:
    out = []
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return out
    for node in root.iter("profile"):
        name = (node.findtext("name") or "").strip()
        kind = (node.findtext("type") or "").strip()
        state = (node.findtext("state") or "").strip()
        if kind == "profile" and name.startswith("signalwire_"):
            out.append({"name": name[:40], "state": state[:40]})
    return out


def parse_gateways(xml_text: str) -> list[dict[str, Any]]:
    """Only name/state/status/ping leave this function; never a username or password."""
    out = []
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return out
    for node in root.iter("gateway"):
        name = (node.findtext("name") or "").strip()
        if not GATEWAY_RE.match(name):
            continue
        ping = node.findtext("ping")
        try:
            ping_ms = round(float(ping) * 1000, 1) if ping not in (None, "") else None
        except ValueError:
            ping_ms = None
        out.append(
            {
                "name": name,
                "state": (node.findtext("state") or "").strip()[:20],
                "status": (node.findtext("status") or "").strip()[:10],
                "pingMs": ping_ms,
            }
        )
    return out


def parse_count(text: str) -> int:
    match = re.search(r"(\d+)\s+total", text)
    return int(match.group(1)) if match else 0


def certificate_expiry(path: str) -> str | None:
    try:
        decoded = ssl._ssl._test_decode_cert(path)  # type: ignore[attr-defined]
        not_after = decoded.get("notAfter")
        if not not_after:
            return None
        when = datetime.strptime(not_after, "%b %d %H:%M:%S %Y %Z").replace(tzinfo=timezone.utc)
        return when.isoformat().replace("+00:00", "Z")
    except Exception:  # noqa: BLE001 - a missing or unreadable cert is reported as unknown
        return None


# --------------------------------------------------------------------------- API client


class Api:
    def __init__(self, base: str, secret: str, timeout: float = 10.0) -> None:
        if not re.match(r"^https://[a-z0-9.-]+(:\d+)?$", base):
            raise SystemExit("SIGNALWIRE_API_URL must be https://host with no path")
        self.base = base + "/api/signalwire/fs"
        token = base64.b64encode(f"{BASIC_USER}:{secret}".encode()).decode()
        self.auth = f"Basic {token}"
        self.timeout = timeout
        self.context = ssl.create_default_context()

    def request(self, method: str, path: str, body: Any = None, raw: bytes | None = None) -> tuple[int, Any]:
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        req = urllib.request.Request(self.base + path, data=data, method=method)
        req.add_header("Authorization", self.auth)
        req.add_header("User-Agent", VERSION)
        if data is not None:
            req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout, context=self.context) as res:
                text = res.read().decode("utf-8", "replace")
                return res.status, (json.loads(text) if text.startswith(("{", "[")) else text)
        except urllib.error.HTTPError as error:
            return error.code, None


# --------------------------------------------------------------------------- CDR re-delivery


def redeliver_cdrs(api: Api, directory: Path, max_files: int = 50, max_age_days: int = 30) -> dict[str, int]:
    counts = {"delivered": 0, "rejected": 0, "kept": 0, "expired": 0}
    if not directory.is_dir():
        return counts
    rejected_dir = directory / "rejected"
    now = time.time()
    files = sorted((p for p in directory.iterdir() if p.is_file()), key=lambda p: p.stat().st_mtime)
    for path in files[:max_files]:
        age = now - path.stat().st_mtime
        if age < 60:
            continue  # mod_json_cdr may still be writing it
        if age > max_age_days * 86400:
            path.unlink(missing_ok=True)
            counts["expired"] += 1
            continue
        status, _ = api.request("POST", "/cdr", raw=path.read_bytes())
        if status == 200:
            path.unlink(missing_ok=True)
            counts["delivered"] += 1
        elif status == 400:
            rejected_dir.mkdir(exist_ok=True)
            path.rename(rejected_dir / path.name)
            counts["rejected"] += 1
        else:
            counts["kept"] += 1
            break  # API unavailable: try again next round, oldest first
    if rejected_dir.is_dir():
        kept = sorted(rejected_dir.iterdir(), key=lambda p: p.stat().st_mtime)
        for old in kept[:-1000]:
            old.unlink(missing_ok=True)
    return counts


# --------------------------------------------------------------------------- main loop


def env(name: str, minimum: int = 1) -> str:
    value = os.environ.get(name, "")
    if len(value) < minimum:
        raise SystemExit(f"{name} is required (min length {minimum}); refusing to start")
    return value


def main() -> int:
    api = Api(env("SIGNALWIRE_API_URL"), env("SIGNALWIRE_FS_SHARED_SECRET", 32))
    sip_domain = env("SIGNALWIRE_SIP_DOMAIN").lower()
    esl = Esl("127.0.0.1", 8021, env("SIGNALWIRE_FS_ESL_PASSWORD", 24))
    cert_path = os.environ.get("SIGNALWIRE_WSS_CERT", "/etc/freeswitch/tls/wss.pem")
    cdr_dir = Path(os.environ.get("SIGNALWIRE_CDR_ERR_DIR", "/var/lib/freeswitch/cdr-undelivered"))
    poll_seconds = 5
    heartbeat_every = 60
    last_heartbeat = 0.0
    last_redeliver = 0.0
    log(f"{VERSION} started; API {api.base.split('/api/')[0]}; domain {sip_domain}")

    while True:
        try:
            status, body = api.request("GET", "/commands?limit=10")
            if status == 200 and isinstance(body, dict):
                for command in body.get("commands", [])[:10]:
                    run_command(api, esl, command, sip_domain)
            elif status not in (200,):
                log(f"command poll answered HTTP {status}")

            now = time.time()
            if now - last_heartbeat >= heartbeat_every:
                last_heartbeat = now
                heartbeat(api, esl, cert_path)
            if now - last_redeliver >= 120:
                last_redeliver = now
                counts = redeliver_cdrs(api, cdr_dir)
                if any(counts.values()):
                    log(f"CDR re-delivery: {counts}")
        except (OSError, EslError) as error:
            log(f"loop error: {type(error).__name__}: {str(error)[:120]}")
            esl.close()
        time.sleep(poll_seconds)


def run_command(api: Api, esl: Esl, command: dict[str, Any], sip_domain: str) -> None:
    command_id = str(command.get("id", ""))
    kind = str(command.get("kind", ""))
    if not UUID_RE.match(command_id):
        return
    try:
        lines = esl_command_for(kind, command.get("payload"), sip_domain)
    except ValueError as error:
        api.request("POST", f"/commands/{command_id}/result", {"ok": False, "error": f"refused: {error}"})
        log(f"command {command_id} ({kind}) refused: {error}")
        return
    replies = []
    ok = True
    for line in lines:
        reply = esl.api(line).strip()
        replies.append(reply[:120])
        ok = ok and command_succeeded(kind, reply)
    api.request(
        "POST",
        f"/commands/{command_id}/result",
        {"ok": ok, "error": None if ok else "; ".join(replies)[:300], "result": {"replies": replies}},
    )
    log(f"command {command_id} ({kind}) {'done' if ok else 'failed'}")


def heartbeat(api: Api, esl: Esl, cert_path: str) -> None:
    payload = {
        "version": (esl.api("version short").strip() or "unknown")[:40],
        "registrations": parse_count(esl.api("show registrations count")),
        "activeCalls": parse_count(esl.api("show calls count")),
        "profiles": parse_profiles(esl.api("sofia xmlstatus")),
        "gateways": parse_gateways(esl.api("sofia xmlstatus gateway")),
        "certificateExpiresAt": certificate_expiry(cert_path),
    }
    status, _ = api.request("POST", "/heartbeat", payload)
    if status != 200:
        log(f"heartbeat answered HTTP {status}")


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(0)
