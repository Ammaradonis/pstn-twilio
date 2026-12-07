# Coturn

TURN/STUN for browser media. This file is the whole server configuration; the README
explains the reasoning and the port conflicts.

## Why it exists

A browser on CGNAT, a symmetric corporate NAT, or a restrictive hotel Wi-Fi cannot form
a direct ICE path to the media server. Without a relay those calls connect at the SIP
level and carry no audio — the failure mode that looks like "the softphone is broken".

## The one architectural fact that matters

**FreeSWITCH has no TURN client.** It is a full ICE agent in its own core, but it
advertises only host and server-reflexive candidates and never relays. TURN is used by
the **browser** side only. FreeSWITCH simply sends RTP to whatever relay address appears
in the peer's SDP.

Consequence: TURN credentials are issued to browsers by the API
(`SoftphoneTurnService`), never configured into FreeSWITCH. Configuring a TURN client on
the media server is not a thing that exists, and trying to do it is a common and
expensive misunderstanding.

## Credentials

`use-auth-secret` with a `static-auth-secret`. The server holds only the secret; the API
mints `username = "<unix-expiry>:<device-id>"` and
`credential = base64(HMAC-SHA1(secret, username))`.

Why not static users: a TURN server is a bandwidth relay, so a leaked static credential is
an open relay for anyone who reads it out of the page. With a shared secret there is
nothing to leak and nothing to revoke — the credential carries its own expiry.

`COTURN_SHARED_SECRET` must be identical in the API environment and here. Rotating it
invalidates only credentials that have not yet been issued; browsers pick up a new one on
their next registration.

## Never an open relay

Four independent limits, all of which must stay set:

| Setting                           | Effect                                                              |
| --------------------------------- | ------------------------------------------------------------------- |
| `no-multicast-peers`              | refuses multicast destinations                                      |
| `denied-peer-ip` (private ranges) | refuses to relay into RFC1918 space                                 |
| `user-quota` / `total-quota`      | bounds allocations per user and in total                            |
| `max-bps` / `bps-capacity`        | bounds bandwidth, so a hijacked credential cannot saturate the host |

## Port conflicts — the actual answer

| Port                | Used for                                        | Conflict                                                                                                                                                                            |
| ------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3478/udp + 3478/tcp | STUN + TURN                                     | none                                                                                                                                                                                |
| 5349/tcp + 5349/udp | TURN over TLS / DTLS                            | none                                                                                                                                                                                |
| 443/tcp             | TURN over TLS for firewalls that only allow 443 | **only viable because the website is served by Cloudflare Pages, not by this host.** Nothing else on this machine binds 443. If a reverse proxy is ever added here, this must move. |

The relay range is a narrow, documented window (`49160-49200`, 41 ports) rather than the
conventional `/16`. At two ports per relayed call that is ~20 concurrent relayed calls,
which is beyond the initial sizing, and it keeps the firewall matrix reviewable.
