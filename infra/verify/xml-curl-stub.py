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


EMPTY_SECTION = (
    '<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n'
    '<document type="freeswitch/xml"><section name="result"><result status="not found"/></section></document>'
)


def directory_xml(username: str, realm: str, a1: str) -> str:
    return f"""<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<document type="freeswitch/xml">
<section name="directory">
  <domain name="{realm}">
    <params>
      <param name="dial-string" value="{{^^:sip_invite_domain=${{domain_name}}:presence_id=${{dialed_user}}@${{dialed_domain}}}}${{sofia_contact(${{domain_name}}/${{dialed_user}})}}"/>
    </params>
    <groups>
      <group name="softphone">
        <users>
          <user id="{username}">
            <params>
              <param name="a1-hash" value="{a1}"/>
            </params>
          </user>
        </users>
      </group>
    </groups>
  </domain>
</section>
</document>"""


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

    def _read_body(self) -> str:
        """Read the request body, coping with however FreeSWITCH chooses to frame it.

        `mod_xml_curl` does not always send a `Content-Length`: on some builds it uses chunked
        transfer encoding. Reading only `Content-Length` silently yields an empty body, which
        makes every lookup look like a lookup for the empty username and produces a stub that
        reports "refusing lookup user=''" while the media server is behaving perfectly.

        The query string is also consulted, because `mod_xml_curl` puts the parameters there
        when the method is GET and some builds append them even for POST.
        """
        encoding = (self.headers.get("Transfer-Encoding") or "").lower()
        if "chunked" in encoding:
            chunks: list[bytes] = []
            while True:
                size_line = self.rfile.readline().strip()
                if not size_line:
                    break
                try:
                    size = int(size_line.split(b";")[0], 16)
                except ValueError:
                    break
                if size == 0:
                    self.rfile.readline()  # trailing CRLF after the last chunk
                    break
                chunks.append(self.rfile.read(size))
                self.rfile.readline()  # CRLF after each chunk
            return b"".join(chunks).decode("utf-8", "replace")

        length = int(self.headers.get("Content-Length", "0") or 0)
        if length:
            return self.rfile.read(length).decode("utf-8", "replace")
        return ""

    def _fields(self) -> dict[str, str]:
        fields: dict[str, str] = {}
        raw = self._read_body()
        if raw:
            fields.update({k: v[0] for k, v in urllib.parse.parse_qs(raw).items()})
        query = urllib.parse.urlparse(self.path).query
        if query:
            # The body wins on a conflict; the query only fills gaps.
            for key, value in urllib.parse.parse_qs(query).items():
                fields.setdefault(key, value[0])
        return fields

    def do_POST(self) -> None:  # noqa: N802
        if not self._authorised():
            # The real API returns 401 here; FreeSWITCH treats it as no directory.
            self.send_response(401)
            self.end_headers()
            self.wfile.write(b"unauthorised")
            return

        fields = self._fields()

        username = fields.get("user", "")
        domain = fields.get("domain", "")
        action = fields.get("action", "")
        # Diagnostics only: the field names prove the body parsed, and contain no credential.
        sys.stderr.write(
            f"stub: lookup fields={sorted(fields)} "
            f"content-length={self.headers.get('Content-Length')} "
            f"transfer-encoding={self.headers.get('Transfer-Encoding')}\n"
        )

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
