# Verification harness

Two small aids that let the media server be verified **before** the API, the database, or
the carrier exist. Neither is part of the production path, and neither is loaded by default.

| File                                                       | Purpose                                                                                                                                                   | Enabled by                                            |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `xml-curl-stub.py`                                         | Stands in for the API's `mod_xml_curl` directory endpoint, so a SIP client can actually register. Also proves the XML contract the real API must satisfy. | run manually                                          |
| `../freeswitch/conf/dialplan/99-verification.xml.inactive` | Loopback-only `9196` echo and `9197` milliwatt extensions, so a media path can be exercised with no carrier.                                              | `cp 99-verification.xml.inactive 99-verification.xml` |

## Why the stub rather than the real API

The real API needs Postgres, Redis, a JWT, and a `User` row with `softphone_access`. None of
that is needed to answer the question _"does FreeSWITCH accept my directory XML and my
`a1-hash`?"_ — and answering that question with a 120-line stub is far cheaper than standing
up the whole control plane first.

The stub is deliberately strict, because its job is to catch contract mistakes:

- it requires the same HTTP basic credential the real endpoint requires;
- it refuses anything that is not a `sp_...` username, and refuses a wrong domain;
- it returns an **empty `<section/>`** for an unknown user, which is exactly what the real
  API does and what makes FreeSWITCH refuse the registration;
- it prints whether the `a1-hash` it served matches an independently computed
  `MD5(user:realm:password)`, so a realm or username mangling is caught immediately.

## The verification sequence

```bash
# 1. Start the stub. It reads the xml_curl secret from the same root-only file the
#    container does, so the credential is never typed or echoed.
sudo python3 infra/verify/xml-curl-stub.py --port 3999

# 2. Point FreeSWITCH at the stub instead of the real API, and start the stack.
#    SOFTPHONE_API_URL is a container env var, so this is a compose .env change:
#      SOFTPHONE_API_URL=http://127.0.0.1:3999

# 3. Enable the loopback test extensions inside the container's config mount.
cp infra/freeswitch/conf/dialplan/99-verification.xml.inactive \
   infra/freeswitch/conf/dialplan/99-verification.xml

# 4. Register and place a call with sipp (see the runbook, §6).
```

**Remove `99-verification.xml` and the stub afterwards.** The verification extensions answer
and echo audio; they belong on a loopback-bound profile during a test and nowhere near a
carrier-facing one.
