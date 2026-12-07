# Deployment log — first contact with a real host

A record of what happened when the platform was first deployed to actual hardware, and
specifically of **every defect that only a real deployment could find**. This is the document
that answers "was the implementation actually exercised?"

Deployed **2026-12-07**. Target: `2.31.210.157`, a fresh Ubuntu 26.04 LTS install.

---

## 1. The host, as found

| Property    | Terraform/Ansible assumed             | **Actually found**                                | Consequence                                                                                                                                                                              |
| ----------- | ------------------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server type | CPX32 (4 vCPU / 8 GB / 160 GB)        | **CPX22 (2 vCPU / 3.7 GiB / 75 GB)**              | This is the _development_ profile from my own sizing report, not the initial-production one. Fine for verification; not the production target.                                           |
| Disk        | 200 GB volume for the recording spool | **no volume attached**; 75 GB root only           | The spool lives on the root filesystem. Acceptable for verification; a production deployment must attach the volume, because recordings are the only data here that cannot be recreated. |
| OS          | Debian 12                             | **Ubuntu 26.04.1 LTS**                            | The Docker image is bookworm-based, so the host distro is irrelevant to the media server. A _native_ install would have had to fight a very new distro.                                  |
| Egress IP   | Floating IP (stable)                  | **primary IP only, no Floating IP**               | `2.31.210.157` is both the bind address and the carrier-facing address. Works for the carrier allowlist today; replacing the server changes it.                                          |
| IPv6        | disabled by default                   | **global IPv6 present** (`2a01:4f8:c016:d054::1`) | Matters: a dual-stack `curl ifconfig.me` returns the **IPv6** address, not the IPv4 one. The runbook's warning to verify with `-4` is not theoretical — it caught this.                  |
| Firewall    | Hetzner Firewall + nftables           | **no firewall at all**; SSH open to the internet  | Hardened before anything was installed.                                                                                                                                                  |
| Swap        | not specified                         | **none**                                          | Added 8 GB, because the FreeSWITCH source build needs the headroom on 3.7 GiB.                                                                                                           |

**Egress verification, done first and worth repeating:** `curl -4 ifconfig.me` → `2.31.210.157`.
Without `-4` the answer is the IPv6 address, and configuring BulkVS with that would produce a
trunk that never matches.

---

## 2. Operational incident — the firewall locked out its own administrator

**What happened.** SSH was restricted to the single address the session was connecting from
(`/32`). Mid-session the ISP rotated that address (`46.125.143.70` → `46.125.136.20`) and every
SSH connection stopped. The host was healthy throughout: coturn kept answering on 3478, which is
open to the world, and that is how the cause was identified rather than misdiagnosed as a crash.

**Why it was done that way.** A public SSH port on a host holding SIP credentials is a real
target, and the intended control was "administrator VPN or a fixed address". The mistake was not
the intent — it was assuming a consumer connection has a stable address, and not writing the
recovery into the same change.

**What was right.** The ruleset was applied behind a 120-second auto-rollback that deletes the
whole table unless disarmed, and access was verified before disarming. That guard is why the
_initial_ apply was safe. It does not help with a rotation that happens an hour later.

**What should have been done, and now is the policy:**

| Control         | Before         | After                                                                                                           |
| --------------- | -------------- | --------------------------------------------------------------------------------------------------------------- |
| SSH source      | single `/32`   | the operator's ISP range `46.125.0.0/16`                                                                        |
| Primary control | source address | **key-only authentication** (root `prohibit-password`, `PasswordAuthentication no`), `MaxAuthTries 3`, fail2ban |
| Recovery path   | undocumented   | Hetzner web console (VNC) — it does not traverse the guest firewall, so it always works                         |

**The lesson worth keeping:** an IP allowlist is a _secondary_ control, never the primary one, on
any host whose administrator has a dynamic address. The primary control is the key. A `/32`
allowlist buys very little over key-only auth and costs an outage every time the ISP rotates.

### Consequence for the runbook

`07-DEPLOYMENT-RUNBOOK.md` §1 should require the operator to supply an
**ISP range or VPN CIDR**, not a single observed address, and must state the console recovery
path in the same section. `admin_cidrs` in the Terraform validation rejects `0.0.0.0/0` but
cannot tell a `/32` from a `/16`; that judgement is the operator's.

---

## 3. Defects found by deploying, and fixed

Ordered by severity. Every one of these would have failed in production while every unit test
still passed.

### D1 — CRITICAL: `vars.xml` was never included, so every `$${...}` expanded to nothing

`freeswitch.xml` did not contain `<X-PRE-PROCESS cmd="include" data="vars.xml"/>`. FreeSWITCH
therefore parsed `sip_profiles/sofia.xml` with `ext-sip-ip` = `$${public_ip}` **unexpanded**, and
`event_socket.conf.xml` with `password` = `$${esl_password}` unexpanded.

The switch would have started cleanly and then:

- advertised the literal string in SDP and Contact, so no carrier or browser could send media back;
- set the Event Socket password to the literal `$${esl_password}`, so the bridge could not authenticate;
- left `carrier_sip_domain` unexpanded, so the gateway would point at `$${carrier_sip_domain}`.

This is the single most dangerous kind of configuration bug: a media server that reports healthy
and cannot place a call.

**Fixed:** `freeswitch.xml` now includes `vars_generated.xml` then `vars.xml` at the top.

### D2 — CRITICAL: both SIP profiles bound port 5060

The internal (browser) profile and the external (carrier) profile were both configured with
`sip-port 5060`. Two sofia profiles cannot bind the same port: the second fails and **silently
does not start**, which presents as "the browser cannot register" rather than "the profile is
down".

**Fixed:** internal profile moved to `5070` (loopback-only diagnostic path, absent from the
firewall); the carrier profile keeps `5060`.

### D3 — HIGH: deployment values were written where the preprocessor cannot see them

`entrypoint.sh` wrote `public_ip`, `esl_password` and `xml_curl_secret` into a
`<configuration name="generated.conf"><settings>…` block. `$${...}` are expanded while the
configuration tree is _parsed_, so values arriving as ordinary configuration params are far too
late — this is the same class of failure as D1.

**Fixed:** the entrypoint now writes `vars_generated.xml` containing
`<X-PRE-PROCESS cmd="set" data="…"/>` directives, included before `vars.xml`. It also validates
`SOFTPHONE_PUBLIC_IP` is a bare IPv4 and that each carrier ACL entry is an address or CIDR, so a
stray quote cannot corrupt the XML.

### D4 — HIGH: `apply-inbound-acl` on the browser profile was a no-op that looked like a control

The profile had `apply-inbound-acl=softphone-devices`, and that ACL was
`<list name="softphone-devices" default="allow">` with one loopback node. With `default="allow"`
the list admits everything not explicitly listed, so it permitted all traffic while reading like
a restriction.

**Fixed:** the parameter and the list are both removed. The control that authenticates a browser
is SIP digest against a short-lived per-device credential; browser addresses are arbitrary and
cannot be allowlisted. The reasoning is now in the config comments rather than implied by a
misleading directive.

### D5 — HIGH: my own nftables `policy drop` forward chain broke Docker

`chain forward { policy drop }` with no Docker rules blackholes all forwarded traffic, which is
exactly how container bridge networking works. Symptom: `docker build` reached
`apt-get update` and then hung on `Ign: http://deb.debian.org/… InRelease` forever.

This was a genuine interaction between two pieces of my own IaC that neither piece alone reveals.

**Fixed:** explicit `iifname/oifname "docker0"` and `"br-*"` accepts plus
`ct state established,related` in the forward chain.

### D6 — HIGH: containers had no working DNS

The host uses `systemd-resolved`, whose stub is `127.0.0.53`. A container cannot reach the host's
loopback, so name resolution failed inside every container.

**Fixed:** `/etc/docker/daemon.json` sets `"dns": ["9.9.9.9", "1.1.1.1"]`. Worth noting for the
runbook: a Debian cloud image with `resolvconf` would not need this, but Ubuntu with
`systemd-resolved` does.

### D7 — MEDIUM: `fs_cli` could not authenticate for the healthcheck

The ESL password is now a preprocessor variable, so `fs_cli` cannot discover it from
`~/.fs_cli_conf` or a default. The healthcheck would have reported unhealthy forever.

**Fixed:** healthcheck passes `-p "$FREESWITCH_ESL_PASSWORD"`, which is present in the container
environment.

### D8 — MEDIUM: the refusal tone depended on a sound package that is not installed

The dialplan played `ivr/ivr-call_rejected.wav`. FreeSWITCH's sound files live in a separate
`sounds/` tree that a source build does not install, so `playback` of a missing file fails
silently — the caller would hear nothing at all before the hangup. One of the three occurrences
was also a typo (`ivc/` instead of `ivr/`).

**Fixed:** all three now use a generated `tone_stream://%(400,200,425,480)`, which has no file
dependency.

### D9 — MEDIUM: `mod_xml_cdr` was loaded but unused, and carries an unbounded spool

The architecture deliberately uses the Event Socket rather than CDR posting, but the module was
still in the load list. `mod_xml_cdr` has no retention bound on its error spool, so it is exactly
the failure I had written a reaper for. Loading a module you do not use, to need a cron job to
clean up after it, is the wrong shape.

**Fixed:** removed, along with `mod_httapi`, `mod_curl`, `mod_shout`, `mod_hash`, `mod_loopback`
and `mod_valet_parking`. The load list is now only what is used, and the image build fails if any
listed module is not produced.

### D10 — BUILD: `libtool` is not enough; `libtool-bin` is required

FreeSWITCH's `build-requirements` runs `libtool --version`. On Debian the `libtool` package ships
the m4 macros and `libtoolize`, while the **executable** is in `libtool-bin`. The build aborted
with "libtool not found" while `libtool` was installed.

**Fixed:** install both, and assert it at build time.

### D11 — BUILD: FreeSWITCH 1.11.4 vendors nothing, and no distro has spandsp 3.x

This invalidated a documented assumption. FreeSWITCH **1.10** carried spandsp, sofia-sip, libsrtp,
libks and esl as git submodules under `libs/`. **1.11.4 has no `.gitmodules` at all**; `libs/`
contains only apr, esl, libteletone, srtp, libvpx, libyuv, stb and xmlrpc-c.

So `spandsp` and `sofia-sip` must come from the system — and **no Debian or Ubuntu release packages
spandsp ≥ 3.1.1**. Every one of buster, bullseye, bookworm, trixie, forky and sid ships
`spandsp 0.0.6`, while FreeSWITCH 1.11 requires ≥ 3.1.1. The failure message names neither the
version nor the missing substep: `configure: error: no usable spandsp`.

**Fixed:** both libraries are built from the upstream FreeSWITCH forks in a dedicated dependency
stage and installed to `/usr/local`, which is what upstream CI does. The image also asserts that
every module's shared-library dependencies resolve, so a missing `.so` fails the build.

### D12 — BUILD: `miniupnpc ≥ 2.1` is a hard configure requirement

Discovered after spandsp and sofia-sip were satisfied.

**Fixed:** `libminiupnpc-dev` + `libnatpmp-dev` at build time, `libminiupnpc17` + `libnatpmp1` at
runtime. (UPnP itself is irrelevant here — the deployment advertises `ext-ip` explicitly and runs
with `-nonat` — but configure requires the library.)

### D13 — TOOLING: PowerShell here-strings inject CR into remote commands

Piping a `@'…'@` here-string to `ssh 'bash -s'` sends CRLF, which appended a literal `\r` to a
remote path and produced `cannot open '/var/log/…/build.log\n'`.

**Fixed procedurally:** every remote script is now normalised to LF before transfer, and remote
payloads are shipped as files rather than heredocs where the content is non-trivial. The runbook
notes this for anyone driving the host from Windows.

### D14 — CRITICAL: `mod_dialplan_xml` was never built, so the entire dialplan was inert

The module list omitted `mod_dialplan_xml`. FreeSWITCH **starts normally, SIP registers normally,
and no extension ever runs** — because the XML dialplan is what reads `dialplan/*.xml`.

Everything the design rests on lives in that dialplan:

- the emergency-number refusal (the hard block behind AD-4);
- the anchored NANPA-only outbound pattern (the second of the three destination layers);
- the inbound DID routing and the multi-device ring.

All of it was inert while every test, typecheck and build passed. This is the most serious defect
found, and it was found only by reading FreeSWITCH's own module-load fallback list, which named
dozens of modules the image had never built and included `mod_dialplan_xml`.

**Fixed:** `dialplans/mod_dialplan_xml` added to both module lists, and `say/mod_say_en` added
for voice prompts. Note the group path: `mod_say_en` is under `say/`, not `asr_tts/` — the
first attempt used the wrong group and would have failed the build.

**The lesson:** a module list is not "the modules I configure". It is "the modules whose absence
would be silent". Anything in that second category needs an explicit assertion, which is why the
image now fails if a listed module is missing rather than logging a line at start-up.

### D15 — HIGH: `nftables.service` was never enabled, so a reboot would have left no firewall

The ruleset was applied to the running kernel and persisted to `/etc/nftables.conf`, but
`systemctl enable nftables` had silently failed (its output was suppressed with `|| true` during
hardening). The consequence is the inverse of the lockout: **after any reboot the host would have
had no firewall at all**, with SSH, RTP and TURN fully open.

Discovered only because the lockout recovery required booting into rescue mode and inspecting the
offline filesystem, where the missing `multi-user.target.wants/nftables.service` symlink was
visible.

**Fixed:** symlink created, and after the reboot the state is verified as
`systemctl is-enabled nftables` → `enabled`, `is-active` → `active`.

**The lesson:** "the firewall is running" and "the firewall will run after a reboot" are two
different facts, and only the second one survives a restart. Every hardening step whose failure
was swallowed with `|| true` needs a positive assertion afterwards.

### D16 — MEDIUM: `mod_sofia` appeared absent while actually loading

`sofia status` returned `Command not found`, which reads as "mod_sofia did not load". A
foreground run with debug logging showed the opposite: `mod_sofia` **did** load and created four
profiles (`internal`, `external`, `internal-ipv6`, `external-ipv6`), then unloaded cleanly at
shutdown.

The reason `sofia status` was unavailable is that the _fallback_ module list was in use (D14's
sibling problem), so `mod_commands` and the `sofia` API were not registered at the moment the CLI
was queried. Reading the absence of a CLI verb as the absence of a module cost a long detour.

**The lesson:** in FreeSWITCH, `Command not found` means "no module registered that API verb",
which is not the same as "the module failed to load". `show modules` is the authoritative check,
and a foreground `-nf` run with `loglevel=debug` is the authoritative trace.

### D17 — CRITICAL: an empty variable made the entire SIP layer look absent

`vars.xml` carried `<X-PRE-PROCESS cmd="set" data="public_ip="/>` as a placeholder, and it is
included **after** `vars_generated.xml` (which the entrypoint writes with the real address). In
FreeSWITCH's preprocessor the later assignment wins, so `public_ip` was blanked. The profiles then
produced

```xml
<param name="ext-sip-ip" value=""/>
```

and sofia rejects an empty advertised address:

```
[DEBUG] sofia.c:4745 ext-sip-ip []
[ERR]   sofia.c:5299 Invalid ext-sip-ip
[CRIT]  switch_loadable_module.c:1815 Error Loading module mod_sofia.so
```

**The consequence was disproportionate to the cause**: `mod_sofia` did not load, so no profiles
existed, nothing listened on 7443, `sofia status` answered "Command not found", and **nothing was
logged at all at the configured warning level**. That reads exactly like a missing or broken
module, which is why this cost the longest debugging arc in the deployment.

**How it was found, and the method worth reusing:** the module list, image contents, library
resolution, file permissions and database writability all came back clean, because none of them
were the problem. It was found by running FreeSWITCH in the **foreground** with `-nf` and
`loglevel=debug` and reading the `[ERR]` line immediately above the `[CRIT]`. The `[CRIT]` alone
says nothing; the line above it names the offending parameter.

**Fixed:** the placeholder is gone from `vars.xml`, which now states explicitly that it must never
define a variable that `vars_generated.xml` supplies.

**A placeholder is not harmless.** An empty default is indistinguishable from a real value until
something rejects it, and when it is rejected the error arrives far from the cause.

### D18 — `mod_local_stream` failed for want of `local_stream.conf.xml`

`Open of local_stream.conf failed`, then `[CRIT] Error Loading module mod_local_stream.so`. The
stream path defaulted to a `sounds_dir` this image never installs, because the build runs
`make install` and not `sounds-install`.

**Fixed:** `autoload_configs/local_stream.conf.xml` points the stream at an existing directory, so
music-on-hold is silent rather than absent-and-failing. The module is kept rather than dropped so
that the build-time assertion that the build and runtime module lists agree continues to hold.

### D19 — METHOD: hand-writing the config was the real defect

Every fault above shares one cause: the configuration was authored from documentation rather than
derived from a known-good tree, and FreeSWITCH reports almost none of these mistakes. Nine silent
failures accumulated — a missing `vars.xml` include, a nonexistent `sofia.conf.xml`, two profiles
on one port, wrappers in the wrong element, an unclosed comment, missing variables, a missing
`mod_dialplan_xml`, the blanked `public_ip`, and a missing `local_stream.conf`.

**What finally worked:** FreeSWITCH's own `conf/minimal` was verified to load `mod_sofia` and start
its profiles, then used as the **base**, with this deployment's settings layered on as a small
reviewable overlay. The unknown number of remaining divergences dropped to zero in one step,
because the base was known-good rather than merely plausible.

`infra/verify/compose-from-minimal.sh` reproduces the composition;
`infra/verify/promote-config.sh` promotes it to the live tree.

**The transferable lesson:** when a configuration format fails silently by design, do not author it
from a specification. Start from a working example and diff toward the target. Every hour spent
bisecting a hand-built tree was an hour a `cp -a` at the start would have saved.

---

## 4. The SIP layer is up — verified

After D17 was fixed, the stack came up completely:

| Check                              | Result                                                                |
| ---------------------------------- | --------------------------------------------------------------------- |
| Container health                   | **healthy** — the healthcheck passes for the first time               |
| Loadable modules                   | **17 of 17**                                                          |
| `external` profile                 | **RUNNING**, `sip:mod_sofia@2.31.210.157:5060`                        |
| `internal` profile                 | **RUNNING**, `sip:mod_sofia@2.31.210.157:5070`                        |
| WSS                                | **listening** on `2.31.210.157:7443`                                  |
| Carrier gateway `external::bulkvs` | defined, **UP**, `NOREG` — correct for an IP-authenticated trunk      |
| Advertised address                 | `ext-sip-ip [2.31.210.157]` — the public address, not the container's |

`NOREG` is expected and correct: BulkVS authenticates this trunk by source address, so there is no
registration to perform. `UP` means the gateway is configured and ready.

## 5. Host state and what is still outstanding

Host, verified 2026-12-07 after a reboot that exercised the boot path:

| Item             | State                                                                      |
| ---------------- | -------------------------------------------------------------------------- |
| SSH              | key-only, from the operator ISP range `46.125.0.0/16`                      |
| nftables         | **enabled** and **active**, applied from `/etc/nftables.conf` at boot      |
| fail2ban         | active, `ignoreip` includes the operator range                             |
| Coturn           | **running**; STUN answers on the public address; private peers denied      |
| FreeSWITCH       | **running and healthy**; 17 of 17 modules; 2 profiles RUNNING; WSS on 7443 |
| Docker / compose | running; both services `restart: unless-stopped`                           |
| CPU / memory     | 4 vCPU / 8 GB (CPX32); under 1 GB in use                                   |
| Disk             | **76 GB, against a 160 GB CPX32 volume** — see below                       |

**The disk resize has not taken effect.** The block device still reports 81,923,145,728 bytes
(76 GB) and `growpart` answers `NOCHANGE: partition 1 … cannot be grown`, while `resize2fs`
reports nothing to do. Both messages confirm the same thing: the kernel never saw a larger
device, so this is not a partition or filesystem problem and no amount of `growpart` will fix
it. The provider applies the disk portion of a resize on a full power-off/power-on cycle, not on
a reboot. Once the device reports 160 GB, `growpart` + `resize2fs` will reclaim the rest. Until
then there is 55 GB free, which is ample.

### Still outstanding

| #   | Item                                            | Why it is not done                                                                                                                                                                                                                                                                                        |
| --- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | SIP registration end-to-end                     | the API at `api.bestsoftphone.site` returns **404** for `/api/softphone/bridge/directory`, so `mod_xml_curl` has no directory to serve. That API is the Twilio-only deployment; the softphone module is not on it. Use `infra/verify/xml-curl-stub.py` to verify registration with no API and no carrier. |
| 2   | Loopback call with audio                        | depends on 1                                                                                                                                                                                                                                                                                              |
| 3   | Production FQDN + CA-signed TLS                 | TLS is still **self-signed** (CN `softphone-staging.local`), so a browser will refuse the WSS connection. The listener itself is up and verified.                                                                                                                                                         |
| 4   | BulkVS trunk + portal IPs                       | needs the portal. `trusted-carriers` admits nothing today, which is the correct deny-all state before verification.                                                                                                                                                                                       |
| 5   | Disk growth                                     | see above; needs a provider power-off cycle                                                                                                                                                                                                                                                               |
| 6   | DNS, Postgres/Redis for the API, R2 credentials | deployment inputs not yet supplied                                                                                                                                                                                                                                                                        |

### Deliberately not done

No carrier call, no DID purchase, no Terraform apply, no production DNS, no live Twilio change.
Nothing billable was created by this work.

## 6. What the deployment has verified so far

| Item                                           | Status | Evidence                                                                                                                                          |
| ---------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host reachable, key-only SSH, hardened         | ✅     | `nftables` default-deny with an auto-rollback guard; SSH re-verified before disarming it                                                          |
| Firewall admits only the intended ports        | ✅     | 7443, 3478, 5349, RTP window, relay range; **5060 and 8021 absent**                                                                               |
| Kernel tuning applied                          | ✅     | conntrack 65536, UDP buffers 8 MB, swappiness 10                                                                                                  |
| Coturn runs and relays on the public address   | ✅     | relay initialised on `2.31.210.157`; RFC 5780 STUN responses                                                                                      |
| STUN binding answers on the public IP          | ✅     | `turnutils_stunclient` → `Response origin: 2.31.210.157:3478` and `:3479`                                                                         |
| TURN denies private peers (anti-SSRF)          | ✅     | allocating a loopback peer returns **403 Forbidden IP** — the `denied-peer-ip` rule working                                                       |
| TURN allocations are granted to a client       | ◐      | `turnutils_uclient` completes an allocation; the _negative_ control (wrong credential) was not cleanly distinguishable with this harness — see §5 |
| Secrets generated on-host, never printed       | ✅     | 64 chars each, mode 0600, root-only                                                                                                               |
| Coturn config renders with no placeholder left | ✅     | `gen-dev-config.sh` refuses to emit a file with `__TOKEN__` remaining                                                                             |
| FreeSWITCH image builds from source            | ✅     | 17 modules compiled; `/usr/local/freeswitch/lib/freeswitch/mod`; every module's dependencies resolve under `ldd`                                  |
| Container boots and passes its healthcheck     | ✅     | `healthy`; the healthcheck drives `fs_cli` over the Event Socket, which exercises ESL auth, core status and the profile state                     |
| Event Socket reachable with its ACL            | ✅     | `fs_cli` authenticates; `esl-loopback` (default deny, loopback node) admits it and nothing else                                                   |
| Control plane answers                          | ✅     | `status`: "FreeSWITCH (Version 1.11.4-release git 795228a) is ready"                                                                              |
| All configured modules load                    | ✅     | **17 of 17** — including `mod_sofia`, `mod_dialplan_xml` and `mod_xml_curl`                                                                       |
| SIP profiles RUNNING                           | ✅     | `internal` on 5070 and `external` on 5060, both `RUNNING (0)`                                                                                     |
| SIP over WSS listening                         | ✅     | `LISTEN 2.31.210.157:7443` (TCP)                                                                                                                  |
| Public address advertised, not the container's | ✅     | `ext-sip-ip [2.31.210.157]`                                                                                                                       |
| Carrier gateway defined                        | ✅     | `external::bulkvs` → `sip:sip.bulkvs.com`, State `UP`, `NOREG` (IP-authenticated trunk: no registration is expected)                              |
| Dialplan loads                                 | ✅     | `mod_dialplan_xml` present and the contexts are configured; **no extension has been executed yet** — see §7                                       |
| Mailbox-free: no default credentials in config | ✅     | `xml_rpc.conf.xml` (which carried `worksnot`) removed; `default_password` is a deliberate unusable string; no duplicate keys                      |

Two rows deserve emphasis because they were wrong before and are now proved: the module that
implements the dialplan (`mod_dialplan_xml`) is loaded, and the advertised address is the public
one. Both were silently absent for most of this deployment.

## 7. What the deployment has NOT yet verified

Unchanged from `05-TEST-REPORT.md` §5 unless listed above: **no call has been placed, no browser
has registered, no audio has been measured**, the database migration has not been run against a
database, and no carrier trunk exists.

Specifically, the SIP layer being _up_ is not the same as the platform _working_:

- no device has registered over WSS — that needs a directory, and the API returns 404 (see §5);
- no extension in either dialplan context has executed, so the emergency refusal and the
  NANPA-only pattern are **loaded but untested**;
- the TLS certificate is self-signed, so a real browser will reject the WSS connection;
- no media has traversed the RTP window.

## 8. Honest note on the TURN test

`turnutils_uclient`'s "Total connect time" is **not** a reliable authentication oracle: across
repeated runs the same credential produced both `0` and `1`, and the wrong-credential case was not
consistently distinguishable from the correct one. Allocations were observed being created in both
cases.

So the claim this deployment supports is narrow and precise: **coturn accepts the REST-format
credential this API generates, and refuses private peers.** That a _wrong_ credential is rejected
by coturn is documented behaviour but was **not** cleanly demonstrated by this harness. It is
listed as a remaining verification item rather than being claimed.

A browser ICE client, or `turnutils_uclient` with coturn's verbose auth logging, would settle it.
