# Deployment runbook

Read `06-PURCHASE-READINESS.md` §17–§19 first. **Nothing in this runbook has been executed
against Hetzner or BulkVS.**

Every step has a verification. If a verification fails, stop — do not continue to the next
step, because each step's failure mode looks like a later step's problem.

---

## §0 — Preconditions

- [ ] Written authorisation for the spend (≈€58.13 net/month, or €69.76 gross without a VAT ID).
- [ ] `hcloud` API token, stored as `HCLOUD_TOKEN` in the environment. **Never in a `.tf` file.**
- [ ] An SSH key registered in the Hetzner project.
- [ ] An administrator VPN, or a fixed address, for `admin_cidrs`.
- [ ] A BulkVS account, enabled for termination, with at least one DID.
- [ ] Access to the Cloudflare DNS zone.

**Do not proceed without the VPN/address.** The `admin_cidrs` validation rejects `0.0.0.0/0`,
but an over-broad `/8` is just as bad and cannot be caught automatically.

---

## §1 — Provision

```bash
cd infra/hetzner/terraform
cp terraform.tfvars.example terraform.tfvars
# edit: admin_cidrs (required), ssh_key_names, carrier_cidrs = [] for now
terraform init
terraform validate
terraform plan -out=tfplan      # READ THE PLAN
```

Confirm in the plan before applying:

- exactly **one** server, `cpx32`, `nbg1`;
- exactly **one** Primary IPv4 and **one** Floating IPv4;
- exactly **one** volume, 200 GB, with `delete_protection = true`;
- a firewall whose rules match `infra/hetzner/firewall/matrix.md` — and with **no** rule for
  22 from the world, 8021, or 5061.

```bash
terraform apply tfplan
terraform output
```

**Verify:** `terraform output primary_ipv4` and `egress_ipv4` are populated and different.

---

## §2 — Provision the operating system

```bash
cd ../ansible
cp inventory.example.yml inventory.yml
# fill in ansible_host (primary_ipv4), public_ip, volume_device from `terraform output`
ansible-galaxy collection install community.general ansible.posix
ansible-playbook playbook.yml --check --diff    # dry run
ansible-playbook playbook.yml
```

Secret handling: create an encrypted vars file and pass it.

```bash
ansible-vault create secrets.vault.yml
# vault_esl_password, vault_bridge_secret, vault_xml_curl_secret,
# vault_turn_shared_secret, vault_r2_access_key_id, vault_r2_secret_access_key
ansible-playbook playbook.yml -e @secrets.vault.yml --ask-vault-pass
```

The play **fails** if a secret is missing or too short. That is intentional.

**Verify**, on the host:

```bash
systemctl status freeswitch coturn fs-agent --no-pager
fs_cli -x "status" | head -5
fs_cli -x "sofia status" | grep -E "internal|external"
# The health check is the only thing that proves readiness, not liveness:
/usr/share/softphone/healthcheck.sh && echo READY
```

If `fs_cli` fails, the Event Socket is not up — check
`journalctl -u freeswitch -n 100` for `mod_event_socket`.

---

## §3 — DNS

**Manual. Do not Terraform the zone.** The live site's records are in it.

| Type | Name                      | Content       | Proxy status |
| ---- | ------------------------- | ------------- | ------------ |
| A    | `sip.bestsoftphone.site`  | `egress_ipv4` | **DNS only** |
| A    | `turn.bestsoftphone.site` | `egress_ipv4` | **DNS only** |

**Both must be grey-cloud (unproxied).** Cloudflare's proxy does not pass WebSocket-upgrade on
7443 or arbitrary UDP. Proxying them produces a failure that looks like a TLS or firewall
problem and is neither.

**Verify:**

```bash
dig +short sip.bestsoftphone.site     # must be the Floating IP, unresolvably "proxied"
dig +short turn.bestsoftphone.site
```

---

## §4 — TLS

```bash
# On the host, or wherever ACME runs. Adjust to whichever client you use.
certbot certonly --standalone -d sip.bestsoftphone.site -d turn.bestsoftphone.site
```

Install so both daemons can read it:

```bash
install -o root -g freeswitch -m 0640 \
  /etc/letsencrypt/live/sip.bestsoftphone.site/privkey.pem /etc/freeswitch/tls/wss.key
install -o root -g freeswitch -m 0640 \
  /etc/letsencrypt/live/sip.bestsoftphone.site/fullchain.pem /etc/freeswitch/tls/wss.crt
cat /etc/freeswitch/tls/wss.key /etc/freeswitch/tls/wss.crt > /etc/freeswitch/tls/wss.pem
chmod 0640 /etc/freeswitch/tls/wss.pem

install -o root -g turnserver -m 0640 \
  /etc/letsencrypt/live/sip.bestsoftphone.site/privkey.pem /etc/turn/tls/turn.key
install -o root -g turnserver -m 0640 \
  /etc/letsencrypt/live/sip.bestsoftphone.site/fullchain.pem /etc/turn/tls/turn.crt

systemctl reload freeswitch   # NOT restart: a restart drops every active call
systemctl restart coturn
```

**Verify:**

```bash
openssl s_client -connect sip.bestsoftphone.site:7443 -servername sip.bestsoftphone.site </dev/null \
  | openssl x509 -noout -subject -dates
echo | openssl s_client -connect turn.bestsoftphone.site:5349 2>/dev/null | grep -E "Verify return code"
```

`Verify return code: 0`. A non-zero code means the chain is incomplete and **every** browser
will refuse WSS.

Renewal: a systemd timer that reloads on change. Expiry is a diagnostics check because a lapsed
certificate stops all calling.

---

## §5 — Confirm the egress address, then configure the carrier

**This is the step that is most often skipped, and it is the one that silently breaks outbound
calling.**

```bash
ssh root@<host> 'curl -s https://ifconfig.me; echo'
```

That value **must** equal `terraform output egress_ipv4`. If it is the Primary IP instead, the
Floating IP is not the egress and BulkVS must be configured with whichever address actually
leaves the host.

Then, in the BulkVS portal:

1. **Interconnection → Hosts → add the egress IP.**
2. **Trunk Groups → create an _IP_ trunk group** (not a SIP-registration trunk group).
   - Record its name → `BULKVS_TRUNK_GROUP` in the API environment.
3. **Inbound → DIDs →** attach the DID(s) to that trunk group.
4. **Copy the signalling source IP list from the portal.** This becomes `carrier_cidrs`.
5. Lock the account to US/Canada. This is the third layer of the destination policy.

**Do not create a SIP-registration trunk.** It must re-REGISTER every ≤25 s and delivers
inbound calls only to the most recently registered address; one missed cycle blackholes inbound
silently.

**Verify** the trunk appears with the right IP and that the DID is attached.

---

## §6 — Open carrier signalling, then prove local registration

Only after §5's list is in hand **and** any discrepancy with BulkVS's published pages has been
raised with their support:

```bash
# terraform.tfvars
carrier_cidrs = ["<from the portal>", "…"]
# then: terraform plan && terraform apply
# and:  add the same list to inventory.yml, re-run the playbook
```

**Verify** the port is closed to everyone else:

```bash
# from an unrelated host — must time out:
nc -zvu <egress_ipv4> 5060
# from the host itself:
fs_cli -x "sofia status gateway bulkvs"    # State must be UP or NOREG (IP trunks do not register)
```

### Prove local registration before involving the carrier at all

1. In the API environment, set `SOFTPHONE_ENABLED=true`, `SOFTPHONE_WSS_URL=wss://sip.…`,
   all `SOFTPHONE_*` and `FREESWITCH_*` values, and `SOFTPHONE_ICE_URLS`.
2. Grant a test user access: `UPDATE users SET softphone_access = true WHERE email = '…';`
3. Create the settings row and a number row (see §9).
4. Open `https://bestsoftphone.site/softphone/dial`. Grant the microphone.
5. The status pill must reach **Registered**.

**Verify** on the host: `fs_cli -x "sofia status profile internal reg"` lists the device.

If it does not register, in this order: certificate trusted? `/api/softphone/diagnostics`
`wss` check `ok`? the directory lookup returning a `<user>`?
`tail -f /var/log/softphone/…` and `journalctl -u freeswitch -f`.

### A SIPp/loopback smoke test without a carrier

With no carrier configured, outbound calls will fail at the bridge. That is a useful negative
test: it proves the dialplan refuses to dial without a gateway. To exercise the SIP path
without a carrier:

```bash
# On the host. uas=server, uac=client; loop them over loopback.
sipp -sn uas -i 127.0.0.1 -p 5090 &
sipp -sn uac -d 5000 -m 1 127.0.0.1:5090 -i 127.0.0.1 -p 5091
```

`sipp` v3.8.x (`sipp/sipp` image) is maintained. This proves SIP framing only — **not** media,
and not the state machine.

---

## §7 — Media verification (the part that cannot be unit-tested)

Run all ten. A passing registration proves none of them.

| #   | Scenario                                          | Expected                                                                                                 |
| --- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 1   | Two-way audio, direct (no TURN)                   | both directions audible                                                                                  |
| 2   | Browser hears PSTN, PSTN does not hear browser    | should **not** happen; if it does, check `ext-rtp-ip` against `curl ifconfig.me`                         |
| 3   | PSTN hears browser, browser does not hear PSTN    | should not happen; check `apply-candidate-acl`                                                           |
| 4   | Signalling succeeds, media fails                  | diagnostics must show a media problem, not claim health                                                  |
| 5   | Hold for 60 s, then resume                        | audio returns, no re-dial                                                                                |
| 6   | Wi-Fi → mobile mid-call                           | call survives if ICE can re-negotiate; controls stay; **no new INVITE**                                  |
| 7   | Background the tab mid-call                       | audio continues; the keepalive re-registers                                                              |
| 8   | TURN unavailable (`systemctl stop coturn`)        | direct calls still work; relayed calls fail with no audio, and diagnostics still says TURN is configured |
| 9   | Change `ext-rtp-ip` to a wrong address and reload | calls fail — proves the value is load-bearing                                                            |
| 10  | Force a relayed call (block host candidates)      | TURN allocates, audio works                                                                              |

**Verify** in `fs_cli`:

```bash
fs_cli -x "show channels"          # codec columns should read PCMU on BOTH legs
fs_cli -x "uuid_dump <uuid>" | grep -E "read_codec|write_codec"
```

PCMU on both legs = no transcode. Opus on one side = a transcode you did not intend.

### DTMF

Call a real IVR (a toll-free menu is cheapest). Press digits. If they do not register, the
distinction to determine, in order:

1. Did the browser send it? Check the call page's DTMF notice.
2. Did FreeSWITCH receive it? `fs_cli -x "uuid_dump <uuid>" | grep dtmf`
3. Did the carrier convert it? A CDR with the right duration but an unresponsive IVR points
   here. The remedy is `start_dtmf` **for that call only** — do not enable it globally, or every
   endpoint that already relays RFC 2833 gets doubled tones.

### Benchmark (produces the concurrency number)

```bash
# 20 loopback calls, 5 minutes each, while 2 are recording
sipp -sn uac -d 300000 -m 20 -r 2 127.0.0.1:5090
watch -n2 'fs_cli -x "show channels count"; iostat -x 1 | tail -3'
```

Record: max concurrent channels, CPU, jitter from `sipp`'s RTP report, and disk write latency.
**That** is the capacity figure to quote — not a multiple of the vCPU count.

---

## §8 — Carrier call verification

1. Number setup (§9), then **one outbound call to a number you control.**
   - audio both ways; correct caller ID presented; one CDR row with a plausible `durationSecs`.
2. **One inbound call** to the DID → the browser rings → answer → audio.
   - Confirm the ledger records the answering device.
3. **Two devices, one call.** Answer on the second. The first must show "answered elsewhere" and
   must not have bridged.
4. **Decline on one device.** The caller must keep ringing the other, not be sent to voicemail by
   the declining device.
5. **Caller hangs up while ringing.** All device legs must be cancelled; no zombie call.
6. **Leave a voicemail.** It must appear after the upload verifies, and play back.
7. **Turn recording on for one number,** place a 30 s call, confirm `storedAt` and playback.
8. **Reconciliation:** next day, compare a hand-picked CDR against the BulkVS portal's record for
   the same call. Record the delta. This calibrates assumption A8.

Only after 1–8 pass should §10 begin.

---

## §9 — Data setup (SQL)

There is no admin UI for these; that is deliberate, because number ownership and portal access
are operator decisions.

```sql
-- 1. Grant portal access
UPDATE users SET softphone_access = true WHERE email = 'owner@example.com';

-- 2. Per-user settings (maxConcurrentCalls / maxDailyMinutes are the spend guards)
INSERT INTO softphone_settings (user_id, enabled, max_concurrent_calls, max_daily_minutes, recording_enabled)
VALUES ('<user-uuid>', true, 2, 300, false)
ON CONFLICT (user_id) DO UPDATE SET enabled = true;

-- 3. A DID. capabilities_sms stays false: messaging is NOT provisioned.
INSERT INTO softphone_numbers (id, provider, user_id, phone_number_e164, friendly_name, country_code,
                               capabilities_voice, capabilities_sms, carrier_trunk_group,
                               e911_enabled, stir_shaken_enabled, recording_policy, active)
VALUES (gen_random_uuid(), 'BULKVS', '<user-uuid>', '+16672206726', 'Main', 'US',
        true, false, '<bulkvs trunk group>',
        false, false, 'off', true);
```

**`e911_enabled` stays false and `stir_shaken_enabled` stays false.** Neither capability is
claimed, and both are documented as unsupported (`02-PROVIDER-BULKVS.md` §5–§6).

**Verify:** the number appears in `/softphone/dial`'s "Call from" selector.

---

## §10 — Enable users gradually

One at a time. After each, check:

```
GET /api/softphone/diagnostics   → callingOperational: true, inboundOperational: true
GET /api/softphone/calls         → the new user's calls appear and no one else's
```

Watch for: a spike in `SoftphoneCallEvent` rows with `ignoredReason`, any
`softphone.outbound_rejected` audit rows (a user hitting the destination policy is a
configuration conversation, not a bug), and the unconfirmed-recordings count.

---

## §11 — What to do when it goes wrong

| Symptom                          | First check                                                 | Likely cause                                                          |
| -------------------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------- |
| Browser never registers          | diagnostics `wss` check; `openssl s_client -connect …:7443` | certificate not trusted, or 7443 not open                             |
| Registers, then drops every 30 s | `fs_cli -x "sofia status profile internal"`                 | session timer mismatch; `media_timeout` set in **seconds** by mistake |
| Calls connect, no audio          | `ext-rtp-ip` vs `curl ifconfig.me`                          | wrong advertised address                                              |
| One-way audio                    | `apply-candidate-acl` present?                              | missing candidate ACL — the classic cause                             |
| 488 on every call                | `fs_cli -x "show channels"` codec columns                   | codec mismatch; PCMA or Opus offered to the carrier                   |
| Carrier rejects the INVITE (403) | BulkVS portal                                               | caller ID not on the account                                          |
| Inbound never rings              | `fs_cli -x "sofia status gateway bulkvs"`; DID attached?    | trunk/DID wiring, or 5060 not open to the right sources               |
| Ghost calls                      | `fs_cli -x "show channels"`                                 | reconciliation not running; check the agent is up                     |
| Recordings never become playable | diagnostics `storage` check                                 | R2 not configured — files are safely in the spool                     |
| Every bridge request 401         | clocks                                                      | skew > 5 minutes between the host and the API                         |

---

## §12 — Rollback

See `08-ROLLBACK.md`. The short version: **disable the portal flag, and Twilio is unaffected.**
