# FreeSWITCH Reference — WebRTC Softphone (WSS+SIP ↔ SIP trunk)

**[V - url]** = verified at that URL; **[U]** = unverified/assumption. Verified 2026-12. Source refs are `signalwire/freeswitch@master`.

> Docs caveat: the Confluence wiki is superseded by `developer.signalwire.com/freeswitch/` (Parts 1–12). Most `module-reference/<mod>/` pages are stubs saying "see Chapter N" — cite the chapter.

## 1. Release & stewardship

**Current stable = 1.11.4** (2026-11-18, `prerelease:false`). **[V - https://github.com/signalwire/freeswitch/releases/tag/v1.11.4]**

- 1.11.x is a **release branch**: v1.11.0 notes say "[GHA] Treat v1.11 as a release branch". **[V - .../tag/v1.11.0]**
- **1.10.12 (2024-08-03) is the last 1.10.x**; no 1.12.x exists. **[V - /releases]**
- Active cadence: 1.11.0 (05-07) → .1 (05-26) → .2 (08-09) → .3 (08-28) → .4 (11-18), security-driven. **[V]**
- **Steward = SignalWire** ("Maintained by SignalWire"; "founded by the FreeSWITCH team"). Commercial "FreeSWITCH Enterprise" = `signalwire/stack`, access-gated. **[V - .../foundations/getting-started/]**
- **Binaries:** Windows MSI only on GitHub; **no Linux binaries** (those come from the token-gated apt repo). **[V]**

⚠️ Odd-numbered 1.11 ≠ unstable. It is GA.

## 2. Install on modern Linux

**(a) SignalWire apt — works, token required.** Not deprecated, **authenticated**: `.../debian-release/dists/` → **401** unauthenticated (probed). **[V]**

```bash
TOKEN=...
wget --http-user=signalwire --http-password="$TOKEN" -O /usr/share/keyrings/sw-fs.gpg \
  https://freeswitch.signalwire.com/repo/deb/debian-release/signalwire-freeswitch-repo.gpg
echo "machine freeswitch.signalwire.com login signalwire password $TOKEN" > /etc/apt/auth.conf.d/freeswitch.conf
chmod 600 /etc/apt/auth.conf.d/freeswitch.conf
echo "deb [signed-by=/usr/share/keyrings/sw-fs.gpg] https://freeswitch.signalwire.com/repo/deb/debian-release/ $(lsb_release -sc) main" \
  > /etc/apt/sources.list.d/freeswitch.list
apt-get update && apt-get install -y freeswitch-meta-vanilla freeswitch-sounds-en-us-callie
```

Token: `my.signalwire.com/?page=personal_access_tokens`; account required, **binaries only** (source build needs none). Meta pkgs: `-all`, `-vanilla` (use this), `-default`, `-bare`, `-codecs`, `-lang`. Config → `/etc/freeswitch`. **[V - foundations/getting-started]**

**Distros:** CI builds Debian **bookworm** + **trixie**, ARM64 on `ubuntu-24.04`. **[V - .github/workflows/build.yml]** Bullseye **dropped** (1.11.3); trixie **added** (1.11.0). Exact Ubuntu codename list **[U]** — repo suites need a token.

**(b) Source:** `./bootstrap.sh -j && ./configure && make && make install && make cd-sounds-install`; prefix `/usr/local/freeswitch`. **[V]**

**(c) Docker — ⚠️ no official image.** `hub.docker.com/v2/repositories/signalwire/freeswitch/` → **404**. **[V]** Only `signalwire/freeswitch-public-base` (a _build base_: `bookworm, bullseye, stretch, centos7, old-buster`; last push 2024-06). **[V]** In-tree `docker/` claims "official" but `docker/release/Dockerfile` is `FROM debian:jessie`, `ENV FS_MAJOR 1.6`, sourcing dead `files.freeswitch.org` — **unusable**. **[V]** Build your own. Third-party (`safarov/freeswitch`, `bdfoster`) **[U]**.

## 3. Module names

`<load module="…"/>` in `conf/autoload_configs/modules.conf.xml`; build list = `modules.conf`.

| Module                                                                                                                                          | Notes                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `mod_sofia`                                                                                                                                     | SIP stack — **provides WSS, ICE, DTLS-SRTP**                                                    |
| `mod_verto` (+ `mod_rtc` first)                                                                                                                 | JSON-RPC browser protocol. **Not needed** for SIP-over-WSS                                      |
| `mod_event_socket`                                                                                                                              | ESL                                                                                             |
| `mod_json_cdr` / `mod_xml_cdr`                                                                                                                  | Both **not loaded by default**; `mod_xml_cdr` lives in `src/mod/xml_int/`, not `event_handlers` |
| `mod_conference`, `mod_dptools`, `mod_commands`, `mod_httapi`, `mod_curl`, `mod_valet_parking`, `mod_db`, `mod_hash`, `mod_enum`, `mod_spandsp` | applications                                                                                    |
| `mod_sndfile`, `mod_native_file`, `mod_local_stream`, `mod_tone_stream`, `mod_shout`                                                            | formats                                                                                         |
| `mod_opus`, `mod_loopback`                                                                                                                      | codec / endpoint                                                                                |
| ❌ `mod_g711`, `mod_pcm`                                                                                                                        | **Don't exist** — G.711 PCMU/PCMA is in the **core**                                            |
| ❌ `mod_dtmf`                                                                                                                                   | **Don't exist** — RFC 4733 DTMF in core `switch_rtp.c`                                          |
| ❌ `mod_tls`, `mod_dtls`                                                                                                                        | **Don't exist** — SIP TLS in `mod_sofia`/OpenSSL; **DTLS-SRTP is core**                         |

**[V for ❌ - .../module-reference/ (index lists mod_opus/mod_amr/mod_g729/mod_ilbc…; no mod_g711/mod_pcm/mod_dtmf/mod_tls/mod_dtls)]**

**Verto not required** — `mod_sofia`'s `wss-binding` serves browsers (JsSIP/SIP.js) directly; both paths share the core media engine, so media behavior is identical. **[V - .../webrtc-sip/, .../verto/]** ~30 legacy modules were removed in 1.11.0 (mod_rayo, mod_python, mod_ssml, mod_yaml, mod_cdr_mongodb…) — none above. **[V]**

## 4. SIP over WSS

```xml
<param name="ws-binding"  value=":5066"/>   <!-- plain WS -->
<param name="wss-binding" value=":7443"/>   <!-- WSS; default port 7443 -->
```

Form `[ip]:port`; omitted IP = all interfaces. Listeners are **additive** to the UDP/TCP port. Vanilla `internal` ships both. **[V - .../webrtc-sip/, .../sip-profiles/]**

**Certs** from `tls-cert-dir` (default global `certs_dir`, e.g. `/etc/freeswitch/tls`). Lookup: `wss.key`+`wss.crt` → else `wss.pem` → else **auto self-signed** (browsers refuse). WSS certs are **independent** of SIP-TLS (`agent.pem`/`cafile.pem`) and DTLS (`dtls-srtp.pem`). **[V]** Mixed-content policy forces `wss-binding` + **CA-signed** cert in production. **[V]**

TLS params **[V]**: `tls` (`false`), `tls-only` (`false`), `tls-sip-port` (`5061`), `tls-cert-dir` (**also governs WSS cert lookup**), `tls-version` (`tlsv1,tlsv1.1,tlsv1.2,tlsv1.3` — **restrict to `tlsv1.2,tlsv1.3`**), `tls-ciphers` (`ALL:!ADH:!LOW:!EXP:!MD5:@STRENGTH`).

**Params that matter for browser WebRTC:**

| Param                               | Verdict                                                                                                                                                                                               |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apply-candidate-acl`               | **Required in practice**, repeatable. Unset → defaults to `wan.auto` **and logs a warning**; non-matching candidates silently discarded → classic one-way audio. **UDP candidates only**, TCP ignored |
| `inbound-late-negotiation`          | `true` — dialplan picks codec after offer. Vanilla already true                                                                                                                                       |
| `rtcp_mux` (chanvar)                | **Offered by default**; `false` disables. Browsers want it                                                                                                                                            |
| `ice_lite`                          | Leave **unset** — `true` = ICE-lite controlled agent, skips checks                                                                                                                                    |
| `inbound-codec-prefs`/`codec-prefs` | Must include OPUS, PCMU, PCMA                                                                                                                                                                         |
| `enable-3pcc`                       | Not needed unless doing 3PCC                                                                                                                                                                          |
| `disable-naptr`                     | Default `false` — leave it                                                                                                                                                                            |
| `inbound-zrtp-passthru`             | **[U]** — absent from current manual; irrelevant to browsers (DTLS-SRTP, not ZRTP)                                                                                                                    |

**[V - webrtc-sip, sip-profiles]** A browser profile needs: `wss-binding=:7443`, `tls-cert-dir`, `tls-version=tlsv1.2,tlsv1.3`, two `apply-candidate-acl` entries (e.g. `wan_v4.auto` + `rfc1918.auto`), `inbound-late-negotiation=true`, `inbound-codec-prefs=OPUS,PCMU,PCMA`.

## 5. ICE / TURN

**FreeSWITCH is a full ICE agent, in the core — not via `mod_verto`.** Generates `a=ice-ufrag` (16 ch) / `a=ice-pwd` (24 ch) per session by default. **[V - webrtc-sip]**

Candidates per component: **host** (`rtp-ip`); **srflx** (`ext-rtp-ip` as address, `rtp-ip` as `raddr`, only when `ext-rtp-ip` set and ≠ `rtp-ip`). **Never relay** — but it _accepts_ relay candidates from the browser's SDP. **[V]**

**TURN is browser-side only.** FreeSWITCH has **no TURN client**, never requests relay; the relay is transparent (it just sends RTP to an IP:port). **[V]**

| Param        | Role                                                     |
| ------------ | -------------------------------------------------------- |
| `sip-ip`     | local SIP bind (default `auto`)                          |
| `rtp-ip`     | local RTP bind → **ICE host candidate**; repeatable      |
| `ext-sip-ip` | public IP in SIP `Contact`/`Via`/`Record-Route`          |
| `ext-rtp-ip` | public IP in SDP `c=`/`m=` → **srflx candidate address** |

**[V - .../media-and-codecs/handling/]** Gotchas: `ext-sip-ip` set + `ext-rtp-ip` unset → `ext-rtp-ip` **inherits** it; **reverse false**. **[V]** Accepted forms: literal IP · `stun:host[:port]` · `host:name` · `auto` · `auto-nat`. **[V]** `stun:` does **one** binding request at profile load (≤5 retries), then never again during calls. **[V]** `auto-nat` tries **NAT-PMP (RFC 6886) first**, falls back to **UPnP IGD**; if neither answers, no public address advertised. **[V]** For ICE clients `ext-rtp-ip` matters less. **[V]**

⚠️ `autonat` and `stun-auto-disable` appear in **no** sofia param table and are undocumented — **[U]**. Documented equivalents: `auto-nat` (a _value_) and `abort-on-empty-external-ip` (bool, `false`).

## 6. DTLS-SRTP

**No profile param enables it** — activated purely by `a=fingerprint` in the offer. **[V]**

1. Record remote fingerprint. 2. Local fingerprint from `$${certs_dir}/dtls-srtp.pem` (fallback `.key`+`.crt`, else self-signed at startup). 3. Emit `a=fingerprint` + `a=setup`. SHA-256 default; mirrors remote hash type. **[V]**

**`a=setup`:** offer → `actpass`. Answer → `active` (DTLS client) if browser offered `passive`/`actpass`; `passive` if browser offered `active`. Automatic, no param. **[V]** `dtls-srtp.pem` ≠ `wss.pem` (media vs signaling). **[V]**

**`rtp_secure_media` is SDES, not DTLS.** Channel variable: `mandatory`/`true` (require SAVP), `optional`, `forbidden`/`false`, `default`. Colon-suffix restricts suites; directional `rtp_secure_media_inbound`/`_outbound` override. **[V - .../reference/channel-variables/]** ⚠️ **Do not set it on a browser DTLS profile** — unnecessary and SDES-only. **[V]**

**rtcp-mux** is **offered by default** (`rtcp_mux=false` disables) — correct for browsers. **[V]**

**Known bugs:** 1.11.2 added "**Verify DTLS client cert against SDP fingerprint (server role)**" + stricter DTLS/STUN validation → earlier versions did **not** verify; **run ≥1.11.2**. **[V]** 1.11.0: "[core] Fix **DTLS Peer Certificate verification**"; "add missing **ice_mutex to protect dtls**" (race). **[V]** 1.11.2: STUN MESSAGE-INTEGRITY verification is **opt-in**. **[V]** Re-INVITE after hold fixed in 1.11.1: "**Offer all negotiated codecs in 200 OK when receiving re-INVITE without SDP**". **[V]** 1.11.1 change: "**don't hangup call on SRTP errors**" — can mask media faults. **[V]** DTLS version not configurable (OpenSSL) — **[U]** for exact floor.

## 7. Browser Opus/PCMU ↔ G.711u carrier

`inbound-codec-negotiation` (profile): `generous` (default — first remote codec the profile supports) · `greedy` (reorder remote offer to profile priority) · `scrooge` (greedy + refuse unknown). **[V - sip-profiles]**

| Var                                 | Effect                                                                                                                                                    |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inherit_codec`                     | B-leg **inherits A-leg codec** — cleanest anti-transcode lever                                                                                            |
| `absolute_codec_string`             | Used **exactly**, no intersection; overrides `codec_string`                                                                                               |
| `codec_string`                      | Intersected with endpoint caps (softer)                                                                                                                   |
| `media_mix_inbound_outbound_codecs` | Default **false** → B-leg offered **exactly** the A-leg codecs (post-FS-8321). `true` restores mixing, which docs warn can exceed UDP MTU and break setup |
| `disable-transcoding` (profile)     | Offer outbound leg only the inbound codec                                                                                                                 |

**[V - channel-variables]** **Cost:** Opus is 48 kHz vs G.711 8 kHz → real transcode (resample + codec). Per-call CPU **[U]** — no official benchmark. G.711↔G.711 is repacketization only, near-free.

**Ordering guidance** (engineering, not official): browsers have native G.711, so set the WSS profile to `PCMU,PCMA,OPUS` and the gateway to `PCMU` → **zero transcode**, at ~64 kbps vs Opus ~24 kbps; plus `inherit_codec=true` and leave `media_mix_inbound_outbound_codecs=false`. Vanilla default `global_codec_prefs=OPUS,G722,PCMU,PCMA` **will** transcode against a G.711-only carrier. **[V for the default - .../media-and-codecs/codecs/; recommendation is [U]]**

## 8. Session timers & RTP timeouts — **profile param vs channel variable**

Verified in source: `config_sofia()` parses XML profile params; `check_media_timeout_params()` reads channel vars via `switch_channel_get_variable()`.

| Name                                                            | Where                           | Semantics                                                     | Default |
| --------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------- | ------- |
| `enable-timer`                                                  | **profile**                     | RFC 4028; `false` → `PFLAG_DISABLE_TIMER`                     | `true`  |
| `session-timeout`                                               | **profile**                     | `Session-Expires` interval; `0` disables                      | `0`     |
| `minimum-session-expires`                                       | **profile**                     | inbound floor; **coerced up to 90** (RFC 4028)                | `0`     |
| `sip_require_timer`                                             | **chanvar**                     | `false` → don't require timer on outbound INVITE              | —       |
| `rtp-timeout-sec`                                               | **profile, DEPRECATED**         | RTP inactivity (s) → hangup                                   | `0`     |
| `rtp-hold-timeout-sec`                                          | **profile, DEPRECATED**         | same on hold                                                  | `0`     |
| `media_timeout`                                                 | **chanvar — `set` in dialplan** | RTP inactivity → hangup                                       | —       |
| `media_hold_timeout`                                            | **chanvar**                     | on hold; **defaults to `media_timeout × 10`**                 | —       |
| `media_timeout_audio/_video`, `media_hold_timeout_audio/_video` | **chanvar**                     | per-media-type                                                | —       |
| `rtp-keepalive`                                                 | ❌ **does not exist**           | use the **`enable_keepalive` mod_dptools app** (`0` disables) | —       |

**[V params — sofia.c L5332/5348/5355/5689/5701, inside `config_sofia()`]**
**[V chanvars — switch_core_media.c `check_media_timeout_params()` L2730–2775; switch_rtp.c L3037]**
**[V `enable_keepalive` — .../dialplan/dptools/]**

**Trap 1 — units change.** `rtp-timeout-sec` = **seconds**; `media_timeout` = **milliseconds**. Source comment verbatim: _"the values are in milliseconds, not in seconds as the deprecated rtp_timeout_sec"_. `media_timeout=300` means **300 ms** → instant drops. Use `media_timeout=300000` / `media_hold_timeout=1800000` via `<action application="set" …/>`.

**Trap 2 — not interchangeable.** `session-timeout`/`enable-timer`/`minimum-session-expires` are **profile-only** (no documented per-channel `session_timeout`). `media_timeout`/`media_hold_timeout` are **channel-vars only**. The `rtp-timeout-sec`/`rtp-hold-timeout-sec` params still work but log `…deprecated use media_timeout variable`; vanilla `internal` uses that deprecated form (`300`/`1800`). **[V]**

## 9. CDR → webhook

**`mod_json_cdr`** (`json_cdr.conf.xml`, **not loaded by default**, no build flag):

| Param                                           | Meaning                                                                              | Default             |
| ----------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------- |
| `url`                                           | HTTP/S; **repeatable ≤20** for failover. UUID appended as `?uuid=`                   | none                |
| `log-b-leg`                                     | record B-legs                                                                        | `true`              |
| `log-dir` / `err-log-dir`                       | disk dir (empty → `${prefix}/logs/json_cdr`) / failed POSTs (≤20)                    | unset / = `log-dir` |
| `log-errors-to-disk`                            | `false` → silently discard failures                                                  | `true`              |
| `retries` / `delay`                             | **extra** attempts / secs between; **delay forced to 5** if `retries` set without it | `0` / `5`           |
| `queue-capacity`                                | >0 → **async queue + background thread**; unset = synchronous at hangup              | unset               |
| `encode`                                        | `false` raw JSON, `true` form-urlencoded, `base64`                                   | `false`             |
| `enable-cacert-check` / `enable-ssl-verifyhost` | TLS verify                                                                           | ⚠️ **`false`**      |
| `rotate`                                        | SIGHUP → timestamped subdir                                                          | `false`             |

**[V - .../module-reference/event-handlers/mod_json_cdr/]** — **retry and queueing both supported**.

**`mod_xml_cdr`** (`xml_cdr.conf.xml`, **not loaded by default**): same shape — `url` ≤20, `cred`, `retries`, `delay` (also per-attempt TCP connect timeout), `timeout`, `log-dir` (empty → `${prefix}/logs/xml_cdr`), `err-log-dir`, `log-b-leg` (source `true`, **vanilla sets `false`**), `prefix-a-leg`, `rotate`, `cookie-file`, same TLS defaults. `encode=textxml` sends raw XML as `text/xml`. Failures → `err-log-dir/<uuid>.cdr.xml`; per-call override `xml_cdr_base`. **[V - .../integration/cdr/]**

**Unreachable webhook → unbounded disk growth: yes.** **No** retention/max-age/max-files/cleanup param exists in either module. `rotate` fires only on **SIGHUP** and merely creates new subdirs — frees nothing. A dead endpoint + live traffic writes one file per leg forever. **[V by absence from the documented tables]** Mitigate: external `logrotate`/reaper on `err-log-dir`, or `log-errors-to-disk=false`; enable `queue-capacity` so a slow receiver can't stall teardown. Synchronous `retries=3, delay=5` = up to 15 s blocking **per leg**.

## 10. Event Socket

**⚠️ `<X-PRE-POOL-PASSWORD>` does not exist.** Grepped `mod_event_socket.c` for `PRE-POOL`/`X-PRE` → **zero** matches. Auth is the plain `auth <password>` command. **[V - src/mod/event_handlers/mod_event_socket/mod_event_socket.c; `set_pref_pass("ClueCon")`]**

Lifecycle: connect → ACL fail ⇒ `text/rude-rejection` + close → else `Content-Type: auth/request` → `auth ClueCon` + blank line → `Reply-Text: +OK accepted` / `-ERR invalid`. **[V - .../integration/event-socket/]**

| Param               | Meaning                                                       | Default                                                   |
| ------------------- | ------------------------------------------------------------- | --------------------------------------------------------- |
| `listen-ip`         | bind address                                                  | `127.0.0.1` when **omitted entirely** (vanilla sets `::`) |
| `listen-port`       | port                                                          | `8021`                                                    |
| `password`          | ESL password                                                  | `ClueCon`                                                 |
| `apply-inbound-acl` | ACL name(s), ≤100, repeatable; **must pass EVERY listed ACL** | `loopback.auto` when absent                               |

**[V]** TCP keepalive is **not** configurable — module sets `SO_KEEPALIVE`, `TCP_KEEPIDLE=30`, `TCP_KEEPINTVL=30` on _outbound_ sockets only; accepted inbound connections get **none**. **[V]** Restricted listener = `listen-ip` set to a specific interface + narrow `apply-inbound-acl` (defined in `acl.conf.xml`) + long random `password`.

**Call lifecycle events:**

| Event                                  | Fires                                | Key headers                                       |
| -------------------------------------- | ------------------------------------ | ------------------------------------------------- |
| `CHANNEL_CREATE`                       | object created, pre-answer           | `Unique-ID`, `Call-Direction`                     |
| `CHANNEL_PROGRESS` / `_PROGRESS_MEDIA` | 180 / 183                            | `Unique-ID`                                       |
| `CHANNEL_ANSWER`                       | answered                             | `Unique-ID`, `Answer-State`                       |
| `CHANNEL_BRIDGE`                       | bridged                              | **`Other-Leg-Unique-ID`, `Bridge-A/B-Unique-ID`** |
| `CHANNEL_HANGUP` / `_COMPLETE`         | hangup begins / **all timers final** | `Hangup-Cause`, `Unique-ID`                       |
| `CHANNEL_DESTROY`                      | object freed                         | `Unique-ID`                                       |

**[V - .../programming/events-catalog/]** **Correlation:** every channel event carries headers from `switch_channel_event_set_data()` — `Unique-ID`, `Channel-State`, `Channel-Call-State`, `Answer-State`, `Caller-*`, and the **full `variable_*` set**. Peer leg = `Other-Leg-Unique-ID`. **Prefer `CHANNEL_HANGUP_COMPLETE`** for CDR logic. Also subscribe `CUSTOM sofia::register|unregister|expire|gateway_state`. **[V]**

## 11. Dialplan, bridge, recording

**Restricting destinations:** dedicated context per trust level (profile `context` or `user_context`), plus pass/fail-context ACL: `<param name="apply-inbound-acl" value="trusted-carriers:carrier_ctx:reject_ctx"/>`. Empty fail-context + `auth-calls=true` → falls back to digest auth; `auth-calls-acl-only=true` rejects instead. **[V - .../integration/acls/]** Then regex-gate egress and default `respond 403`.

**Bridge:** `data="sofia/gateway/mygw/15551234567"` — a full dial string; `|` = failover, `,` = simultaneous, `[]` per-leg vars, `{}` global leg vars. **[V - .../dialplan/dptools/]**

| Var                                   | Semantics                                                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `origination_caller_id_number`        | CLI sent on the **outbound/originated** leg                                                                                    |
| `effective_caller_id_number`          | CLI **presented on this channel** — use to rewrite                                                                             |
| `ignore_early_media`                  | process early media; required for `call_timeout` to keep running after 183                                                     |
| `hangup_after_bridge`                 | `true` → hang up A-leg at bridge end, don't continue (after `park_after_bridge`)                                               |
| `continue_on_fail`                    | Q.850 causes (or `true`) making the bridge "succeed" so dialplan continues                                                     |
| `call_timeout`                        | secs to B-leg answer; **A-leg-wide, all bridges**; **no effect once early media unless `ignore_early_media=true`**; default 60 |
| `leg_timeout`                         | per-leg, **`[]` block only**, **overrides `call_timeout`**; illegal in `{}` → use `originate_timeout`                          |
| `execute_on_answer` / `api_on_answer` | **application** / **API command** on answer (`export nolocal:…` for B-leg)                                                     |

**[V - channel-variables, dptools]** **Recording:** `record_session` (app) = background recording of the **full bridged session (both legs)**, `<path> [+<timeout_sec>]`, preferred for call recording; companions `stop_/pause_/resume_/mask_/unmask_record_session`; **`uuid_record`** (API) = out-of-band by UUID from ESL, for "record on demand". **[V]**

**Dual-channel:** `RECORD_STEREO=true` (**uppercase, exact case**) → **A-leg left, B-leg right**; `RECORD_STEREO_SWAP=true` reverses. Also `RECORD_READ_ONLY`, `RECORD_WRITE_ONLY`, `RECORD_MIN_SEC` (default 3 — shorter files deleted), `RECORD_APPEND`, `recording_follow_transfer`, `record_sample_rate`. **[V - channel-variables]** Set `RECORD_STEREO` **before** `record_session`; use lossless `.wav` (`<action application="set" data="RECORD_STEREO=true"/>` then `<action application="record_session" data="${recordings_dir}/${uuid}.wav"/>`).

## 12. Vanilla security

**Yes: `1000`–`1019` with shared password `1234`** ship enabled, from `default_password` in `vars.xml`. Also `internal` on 5060, `external` on 5080, and demo destinations `9196` echo / `9664` MOH / `5000` IVR / `3000-3099` conf / `*98` voicemail. **[V - foundations/getting-started]**

**Checklist:** ① delete/disable 1000–1019, change `default_password`, ideally move to your own directory backend ② don't expose `external` — it ships **`auth-calls=false`** (trusts by IP); bind to the carrier-facing interface + `apply-inbound-acl` ③ `internal` ships `apply-inbound-acl=domains` (only users with a `cidr` attr) — add `apply-register-acl` ④ ESL: `listen-ip=127.0.0.1` (vanilla `::`), strong password, ACL ⑤ CA-signed WSS/DTLS certs, `tls-version=tlsv1.2,tlsv1.3`, `enable-cacert-check=true` on CDR (default **false**) ⑥ keep `mod_xml_rpc` unloaded (or set all three auth params) ⑦ disable unused modules ⑧ run **≥1.11.4**. **[V]**

`acl.conf.xml`: `<configuration name="acl.conf"><network-lists><list name="trusted-carriers" default="deny"><node type="allow" cidr="203.0.113.0/24"/></list></network-lists></configuration>`. `<list name default="allow|deny">` (default `allow`) with `<node type="allow|deny">` matched by **exactly one** of `cidr`, `host`+`mask`, `domain`, plus optional `port`/`ports`/`port-min`/`port-max`. **Document order, first match wins** — most specific first. Reload: `reloadacl`. Built-ins: `loopback.auto`, `rfc1918.auto`, `rfc6598.auto`, `localnet.auto`, `nat.auto`, `wan.auto`, `wan_v4/v6.auto`, `any_v4/v6.auto`. **[V - integration/acls]**

**Trusting carrier IPs without digest:** `auth-calls=false` (the `external` default) **+** `apply-inbound-acl=trusted-carriers`; optionally `auth-calls-acl-only=true` to hard-reject. Behind a trusted SBC, `apply-proxy-acl` + `X-AUTH-IP` re-evaluates the real client IP. **[V]**

## 13. Health & monitoring

`status` (uptime, sessions, SPS, idle CPU — canonical liveness probe) · `sofia status` / `sofia status profile internal reg` · `show channels [count|like X]` · `show calls` · `show registrations`. **[V - .../reference/cli-and-api/]**

**No dedicated health endpoint.** Closest is **`mod_xml_rpc`** (**not loaded by default**): embedded HTTP server, `http-port` default **8080**, exposing **every** API command at `/api/<cmd>` plus `/webapi/`, `/txtapi/`, `/xmlapi/`, XML-RPC `/RPC2`, WebSocket `/socket`. So `curl -u user:pass http://localhost:8080/api/status` **is** your health check. Auth needs **all three** of `auth-realm`/`auth-user`/`auth-pass`; `/pub` bypasses auth; needs `xmlrpc-c` at build. **[V - .../module-reference/xml-interfaces/mod_xml_rpc/]** Simplest no-extra-module probe: ESL `api status`, or `fs_cli -x "status" | grep -q "^UP"` (upstream Dockerfile uses `HEALTHCHECK … CMD /healthcheck.sh` running `fs_cli status`). **[V]**

Reload/restart: `reloadxml` (no downtime) · `sofia profile internal rescan` (no dropped calls) · `reloadacl` · `fsctl shutdown elegant` (wait for sessions) · `asap` · `fsctl shutdown restart` · `fsctl shutdown reincarnate now`. **[V]** Prefer `fsctl shutdown restart`; **avoid `systemctl restart`** (kills live calls). Bare `restart now` is **[U]**.

## 14. SIPp

**Maintained.** Latest **v3.8.0** (2026-10-13); repo pushed 2026-11-30, not archived. **[V - https://github.com/SIPp/sipp/releases]**

**Docker:** no Docker _Official_ Image. Best: **`sipp/sipp`** (org-namespaced, tracks v3.8.0, updated 2026-10-30). `ctaloi/sipp` has 211k pulls but is **stale (2017, v3.5)** — avoid; `drachtio/sipp` stale (2018). **[V - Docker Hub API]** `sipp/sipp`'s formal maintainership **[U]**.

**Built-in scenarios** often mean no XML: `-sn uac`, `-sn uas`, `-sn uac_pcap`; `-sd` prints their source. **[V - https://sipp.readthedocs.io/en/latest/scenarios/ownscenarios.html]** Minimal UAC = `<send>` INVITE (with `[service] [remote_ip] [local_ip] [call_id] [len] [media_port]` + SDP `m=audio [media_port] RTP/AVP 0`) → `<recv response="100" optional="true"/>` → `180 optional` → `200` → `<send>` ACK with `[peer_tag_param]` → `<pause milliseconds="5000"/>` → `<send>` BYE → `<recv response="200"/>`. All keywords documented. Run: `docker run --rm --network host -v $PWD:/s sipp/sipp -sf /s/uac.xml -m 1 -trace_msg -i 10.0.0.50 -p 5062 [fs-ip]:5060`.

**Register with digest:** `<recv response="401" auth="true"/>` stores the challenge, then resend with the `[authentication]` keyword. **[V - .../scenarios/sipauth.html]** ⚠️ Official docs show **INVITE** auth only — a REGISTER scenario XML is **[U]**; compose from the same keywords or use a real softphone.

**pjsua (PJSIP)** is a real UA with a config file — better for _functional_ checks (actual RTP, codec negotiation, audio quality), worse for load. SIPp for concurrency/regression, pjsua for "does audio actually sound right". **[U — no official comparison]**

---

**Top 8 gotchas:** ① run **≥1.11.4** (DTLS cert-vs-fingerprint check landed only in 1.11.2) ② `media_timeout` is **ms**, `rtp-timeout-sec` is **s** ③ **no `signalwire/freeswitch` image** (404) ④ apt needs a **token** (authenticated, not deprecated) ⑤ **don't set `rtp_secure_media`** for browser DTLS ⑥ **`mod_verto` not required**; G.711/DTMF/TLS/DTLS have no module ⑦ **CDR error dirs grow unbounded** — no retention param ⑧ **`apply-candidate-acl` unset → silent candidate drops** = one-way audio. **[V]**
