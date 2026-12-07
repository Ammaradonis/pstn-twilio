# The softphone media server: FreeSWITCH + Coturn + the bridge.
#
# Nothing in this file has been applied. Review `terraform plan` and obtain written
# authorisation before `terraform apply`.

# ---------------------------------------------------------------------------
# Addresses
# ---------------------------------------------------------------------------

# The server's own address. Billed at EUR 0.50/month.
resource "hcloud_primary_ip" "ipv4" {
  name          = "${var.project_name}-primary-ipv4"
  location      = var.location
  type          = "ipv4"
  assignee_type = "server"
  auto_delete   = false
  labels        = var.labels
}

resource "hcloud_primary_ip" "ipv6" {
  count         = var.enable_ipv6 ? 1 : 0
  name          = "${var.project_name}-primary-ipv6"
  location      = var.location
  type          = "ipv6"
  assignee_type = "server"
  auto_delete   = false
  labels        = var.labels
}

# The stable address the carrier allowlists. Movable between servers without a power-off.
resource "hcloud_floating_ip" "egress" {
  count         = var.create_floating_ip ? 1 : 0
  name          = "${var.project_name}-egress"
  type          = "ipv4"
  home_location = var.location
  labels        = var.labels
}

# ---------------------------------------------------------------------------
# Recording spool
# ---------------------------------------------------------------------------

# A separate volume, because recordings are the only data on this host that cannot be
# recreated. FreeSWITCH can be reinstalled; a call recording that was never uploaded
# cannot be recovered.
resource "hcloud_volume" "spool" {
  name     = "${var.project_name}-spool"
  location = var.location
  size     = var.volume_size_gb
  format   = "ext4"
  labels   = var.labels

  # Volumes are NOT included in Hetzner server backups. That is why the upload path is
  # treated as the backup: a recording is spooled, uploaded, verified, and only then
  # removed locally.
  delete_protection  = true
  rebuild_protection = false
}

# ---------------------------------------------------------------------------
# Firewall
# ---------------------------------------------------------------------------
#
# Applied at the hypervisor, outside the guest OS, so it cannot be bypassed from inside a
# compromised container. The OS firewall (nftables, infra/hetzner/firewall/nftables.conf)
# repeats these rules: two independent layers, because either alone is one mistake away
# from an open SIP port.
#
# The full matrix with reasons is infra/hetzner/firewall/matrix.md.

resource "hcloud_firewall" "softphone" {
  name   = "${var.project_name}-fw"
  labels = var.labels

  # SSH — administrator VPN or fixed address only. Never the internet.
  dynamic "rule" {
    for_each = var.admin_cidrs
    content {
      direction  = "in"
      protocol   = "tcp"
      port       = "22"
      source_ips = [rule.value]
      description = "SSH from an administrator address"
    }
  }

  # SIP over WSS for browsers. The only publicly reachable signalling port.
  rule {
    direction   = "in"
    protocol    = "tcp"
    port        = "7443"
    source_ips  = ["0.0.0.0/0", "::/0"]
    description = "SIP over secure WebSocket for browser softphones"
  }

  # Carrier SIP. Restricted to verified BulkVS sources. With an empty list this rule is
  # absent, so 5060 is closed — the correct state before the carrier is verified.
  dynamic "rule" {
    for_each = length(var.carrier_cidrs) > 0 ? [1] : []
    content {
      direction   = "in"
      protocol    = "udp"
      port        = "5060"
      source_ips  = var.carrier_cidrs
      description = "SIP from verified BulkVS signalling sources"
    }
  }

  dynamic "rule" {
    for_each = length(var.carrier_cidrs) > 0 ? [1] : []
    content {
      direction   = "in"
      protocol    = "tcp"
      port        = "5060"
      source_ips  = var.carrier_cidrs
      description = "SIP over TCP from verified BulkVS signalling sources"
    }
  }

  # RTP. A narrow window, not a /16. Kept in lockstep with vars.xml rtp_start_port /
  # rtp_end_port and with the OS firewall.
  rule {
    direction   = "in"
    protocol    = "udp"
    port        = "16384-16584"
    source_ips  = ["0.0.0.0/0", "::/0"]
    description = "RTP media (narrow, reviewable window)"
  }

  # STUN / TURN.
  rule {
    direction   = "in"
    protocol    = "udp"
    port        = "3478"
    source_ips  = ["0.0.0.0/0", "::/0"]
    description = "STUN and TURN over UDP"
  }
  rule {
    direction   = "in"
    protocol    = "tcp"
    port        = "3478"
    source_ips  = ["0.0.0.0/0", "::/0"]
    description = "TURN over TCP"
  }
  rule {
    direction   = "in"
    protocol    = "tcp"
    port        = "5349"
    source_ips  = ["0.0.0.0/0", "::/0"]
    description = "TURN over TLS"
  }
  rule {
    direction   = "in"
    protocol    = "udp"
    port        = "5349"
    source_ips  = ["0.0.0.0/0", "::/0"]
    description = "TURN over DTLS"
  }
  rule {
    direction   = "in"
    protocol    = "tcp"
    port        = "443"
    source_ips  = ["0.0.0.0/0", "::/0"]
    description = "TURN over TLS on 443, for networks that permit nothing else"
  }

  # TURN relay range. Coturn allocates these; they must be reachable from the browser's
  # side of the relay.
  rule {
    direction   = "in"
    protocol    = "udp"
    port        = "49160-49200"
    source_ips  = ["0.0.0.0/0", "::/0"]
    description = "TURN relay allocation range"
  }

  # ICMP for path MTU discovery. Without it, a large DTLS handshake can blackhole.
  rule {
    direction   = "in"
    protocol    = "icmp"
    source_ips  = ["0.0.0.0/0", "::/0"]
    description = "ICMP, required for path MTU discovery"
  }

  # NOTE: 8021 (Event Socket) and 3000 (any API port) are absent by design. There is no
  # inbound management port on this host. The bridge dials out; the API never dials in.
}

# ---------------------------------------------------------------------------
# Server
# ---------------------------------------------------------------------------

resource "hcloud_server" "media" {
  name         = "${var.project_name}-media"
  server_type  = var.server_type
  image        = var.image
  location     = var.location
  ssh_keys     = var.ssh_key_names
  firewall_ids = [hcloud_firewall.softphone.id]
  labels       = var.labels

  backups = var.enable_backups

  public_net {
    ipv4_enabled = true
    ipv4         = hcloud_primary_ip.ipv4.id
    ipv6_enabled = var.enable_ipv6
    ipv6         = var.enable_ipv6 ? hcloud_primary_ip.ipv6[0].id : null
  }

  # Runs once, at first boot, and does nothing privileged: it installs Ansible's
  # prerequisites and creates the directories Ansible expects. All configuration and
  # every secret arrive later, from Ansible.
  user_data = file("${path.module}/cloud-init.yaml")

  lifecycle {
    # Replacing the server must never silently destroy the recording spool. The volume is
    # detached and re-attached deliberately, by hand, as part of the runbook.
    ignore_changes = [user_data]
  }

  depends_on = [hcloud_volume.spool]
}

resource "hcloud_volume_attachment" "spool" {
  volume_id = hcloud_volume.spool.id
  server_id = hcloud_server.media.id
  automount = true
}

# Point the floating IP at the server. Moving it later is a one-line change, and needs no
# power-off — which is the whole reason it exists.
resource "hcloud_floating_ip_assignment" "egress" {
  count        = var.create_floating_ip ? 1 : 0
  floating_ip_id = hcloud_floating_ip.egress[0].id
  server_id      = hcloud_server.media.id
}
