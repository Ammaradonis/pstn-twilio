# SignalWire gateways (host-only, never committed)

Each file here defines ONE FreeSWITCH gateway that registers to the SignalWire space with
ONE SignalWire SIP credential. SignalWire sets the outbound caller ID from that credential's
"send as" number, so there is one gateway per caller ID.

- Copy `sw_gateway.xml.example` to `sw_<label>.xml` **on the host only**, fill in the
  placeholders, `chmod 0640`, `chown root:freeswitch`.
- The gateway name must match `^sw_[a-z0-9_]{1,40}$`. The API refuses any other name, and
  the entrypoint refuses to start if a file still has a `__PLACEHOLDER__` in it or names a
  gateway outside that pattern.
- Register the same name on the caller ID in the portal (Owner → Caller IDs).
- `.gitignore` in this folder keeps real gateway files out of the repository.

The SIP credential is NOT the REST API token. It is a separate SignalWire resource
(a SIP endpoint) created in the SignalWire dashboard. Creating one is an approval-gated step.
