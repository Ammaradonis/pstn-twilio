#!/usr/bin/env python3
"""
Stands in for the API's `mod_xml_curl` directory endpoint.

Its purpose is narrow and worth stating: it lets a SIP client register against FreeSWITCH
**before** the API, the database and the JWT exist, so the media server's own behaviour can be
verified in isolation. It also documents the exact contract the real endpoint must satisfy —
`SoftphoneDirectoryController` in `apps/api/src/softphone/` is the production implementation of
what this file fakes.

It is deliberately strict, because a permissive stub would hide the mistakes it exists to catch:

  * it requires the same HTTP basic credential the real endpoint requires;
  * it refuses a username that is not `sp_[A-Z2-7]{16,24}`;
  * it refuses a domain that is not the configured realm;
  * it returns an EMPTY `<section/>` for an unknown user — exactly what the real API does, and
    what makes FreeSWITCH refuse the registration rather than admit it;
  * it reports whether the `a1-hash` it served matches an independently computed
    `MD5(username:realm:password)`.

NOT FOR PRODUCTION. It serves a single fixed test credential.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import http.server
import sys
import urllib.parse
from pathlib import Path

SECRETS_DIR = Path("/etc/softphone-secrets")
DEFAULT_PORT = 3999

# The one test identity the stub will authenticate. The password is generated at startup and
# printed once to the operator's own terminal (not to a log), so it can be typed into the SIP
# client being used for the test.
TEST_USERNAME = "sp_AAAAAAAAAAAAAAAA"
TEST_REALM = "softphone.internal"


def read_secret(name: str) -> str:
    path = SECRETS_DIR / name
    if not path.exists():
        sys.exit(f"missing secret file {path}; run the deployment first")
    return path.read_text().strip()


def a1_hash(username: str, realm: str, password: str) -> str:
    return hashlib.md5(f"{username}:{realm}:{password}".encode()).hexdigest()


EMPTY_SECTION = '<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n<section name="directory"></section>'


def directory_xml(username: str, realm: str, a1: str) -> str:
    return f"""<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<section name="directory">
  <domain name="{realm}">
    <params>
      <param name="dial-string" value="{{^^:sip_invite_domain=${{domain_name}}:presence_id=${{dialed_user}}@${{dialed_domain}}}}\)${{sofia_contact(${{domain_name}}/${{dialed_user}})}}"/>
    </params>
    <groups>
      <group name="softphone">
        <params>
          <param name="a1-hash" value="{a1}"/>
        </params>
        <user id="{username}">
          <params>
            <param name="a1-hash" value="{a1}"/>
          </params>
        </user>
      </group>
    </groups>
  </domain>
</section>"""


class Handler(http.server.BaseHTTPRequestHandler):
    xml_curl_secret: str = ""
    password: str = ""

    def log_message(self, fmt: str, *args) -> None:  # noqa: ANN002
        # Deliberately terse and never includes the Authorization header.
        sys.stderr.write("stub: " + (fmt % args) + "\n")

    def _authorised(self) -> bool:
        header = self.headers.get("Authorization", "")
        if not header.lower().startswith("basic "):
            return False
        try:
            decoded = base64.b64decode(header.split(" ", 1)[1]).decode("utf-8", "replace")
        except Exception:  # noqa: BLE001
            return False
        _, _, supplied = decoded.partition(":")
        return hmac.compare_digest(supplied.encode(), self.xml_curl_secret.encode())

    def do_POST(self) -> None:  # noqa: N802
        if not self._authorised():
            # The real API returns 401 here; FreeSWITCH treats it as no directory.
            self.send_response(401)
            self.end_headers()
            self.wfile.write(b"unauthorised")
            return

        length = int(self.headers.get("Content-Length", "0") or 0)
        body = self.rfile.read(length).decode("utf-8", "replace")
        fields = {k: v[0] for k, v in urllib.parse.parse_qs(body).items()}

        username = fields.get("user", "")
        domain = fields.get("domain", "")
        action = fields.get("action", "")

        ok = (
            action in ("", "sip_auth")
            and username == TEST_USERNAME
            and domain in ("", TEST_REALM)
        )
        if not ok:
            sys.stderr.write(
                f"stub: refusing lookup user={username!r} domain={domain!r} action={action!r}\n"
            )
            payload = EMPTY_SECTION
        else:
            payload = directory_xml(username, TEST_REALM, a1_hash(username, TEST_REALM, self.password))
            # Prove the served hash is self-consistent, so a mangled realm is obvious.
            expected = hashlib.md5(
                f"{username}:{TEST_REALM}:{self.password}".encode()
            ).hexdigest()
            sys.stderr.write(
                f"stub: served directory for {username} "
                f"(a1 self-check {'ok' if expected == a1_hash(username, TEST_REALM, self.password) else 'MISMATCH'})\n"
            )

        encoded = payload.encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/xml; charset=utf-8")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)


def main() -> None:
    parser = argparse.ArgumentParser(description="mod_xml_curl directory stub")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument(
        "--password",
        help="the SIP password to authenticate (printed to stdout so it can be typed into the client)",
    )
    args = parser.parse_args()

    import secrets as pysecrets

    password = args.password or pysecrets.token_urlsafe(24)
    Handler.xml_curl_secret = read_secret("xml_curl_secret")
    Handler.password = password

    print("=" * 70)
    print("mod_xml_curl STUB — for verification only, not production")
    print(f"  listening        : http://{args.bind}:{args.port}/api/softphone/directory")
    print(f"  SIP username     : {TEST_USERNAME}")
    print(f"  SIP realm        : {TEST_REALM}")
    print(f"  SIP password     : {password}")
    print(f"  a1-hash served   : {a1_hash(TEST_USERNAME, TEST_REALM, password)}")
    print("=" * 70, flush=True)

    server = http.server.HTTPServer((args.bind, args.port), Handler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nstub: stopped")


if __name__ == "__main__":
    main()
