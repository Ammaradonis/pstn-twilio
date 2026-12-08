# 08 — Rollback

Every layer can be turned off on its own. None of these steps touches Twilio or BulkVS, because
nothing of theirs was changed (00-AUDIT §4).

| Layer             | Fast off (seconds)                                                                                                                                                                      | Full removal                                                                |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Calling           | `fly secrets set --app pstn-signalwire-api SIGNALWIRE_PLATFORM_ENABLED=false` — registration, intents and the switch routes refuse at once; the static dialplan then refuses every call | —                                                                           |
| One device / user | Settings → Revoke (credential revoked + registration flushed), or Owner → Access → Revoke (revokes all their credentials)                                                               | —                                                                           |
| Carrier           | delete `gateways/sw_*.xml` on the host and restart FreeSWITCH, or disable the SIP endpoint in SignalWire                                                                                | delete the SIP endpoint; release any number (≥ 30 days after purchase)      |
| Switch host       | `docker compose down` in `/opt/pstn-signalwire/compose`                                                                                                                                 | lift delete protection, `terraform destroy` in `infra/signalwire/terraform` |
| API app           | `fly scale count 0 --app pstn-signalwire-api`                                                                                                                                           | `fly apps destroy pstn-signalwire-api`                                      |
| DNS / TLS         | delete the three `*-signalwire` / `signalwire-api` records                                                                                                                              | `certbot delete --cert-name pstn-signalwire`                                |
| Web               | the portal already shows "API unreachable" without the API; to remove the route, revert the additive lines in `apps/web/src/app.tsx` and `components/require-auth.tsx`                  | delete `apps/web/src/signalwire/`                                           |
| CSP               | revert the `connect-src` addition                                                                                                                                                       | —                                                                           |

## Database (only if removing the platform entirely; approval required — it deletes SignalWire data)

```sql
-- SignalWire objects only. Nothing here names an existing table.
DROP TABLE IF EXISTS pstn.signalwire_call_events, pstn.signalwire_calls, pstn.signalwire_call_intents,
  pstn.signalwire_sip_credentials, pstn.signalwire_devices, pstn.signalwire_caller_ids,
  pstn.signalwire_recordings, pstn.signalwire_contacts, pstn.signalwire_blocked_numbers,
  pstn.signalwire_suppressions, pstn.signalwire_audit_logs, pstn.signalwire_fs_commands,
  pstn.signalwire_component_status, pstn.signalwire_settings, pstn.signalwire_access CASCADE;
DROP TYPE IF EXISTS pstn."SignalwireCallStatus", pstn."SignalwireCallDirection",
  pstn."SignalwireCallerIdKind", pstn."SignalwireRecordingStatus";
DELETE FROM pstn._prisma_migrations WHERE migration_name = '20261208120000_signalwire_platform';
```

Then remove the migration folder and the `// SIGNALWIRE PLATFORM` section of `schema.prisma`
in the same commit, so Prisma's history and schema agree again.
