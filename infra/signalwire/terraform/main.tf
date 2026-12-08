# The SignalWire media host: FreeSWITCH + coturn + the host agent.
#
# NOTHING HERE HAS BEEN APPLIED. `terraform apply` creates a billable server and IP and is
# an approval-gated step (docs/signalwire/06-APPROVALS.md, A-3). `terraform plan` is free.
#
# This stack never references the BulkVS server, its IPs, firewall, volume or key, and it
# uses its own state file.

resource "hcloud_ssh_key" "admin" {
  name       = "${var.project_name}-admin"
  public_key = var.ssh_public_key
  labels     = var.labels
}

resource "hcloud_primary_ip" "ipv4" {
  name          = "${var.project_name}-ipv4"
  location      = var.location
  type          = "ipv4"
  assignee_type = "server"
  auto_delete   = false
  labels        = var.labels

  # hcloud >= 1.71 reads an unattached IP back as assignee_type "unassigned"; the server
  # resource below does the assignment, so these two fields are not managed here.
  lifecycle {
    ignore_changes = [assignee_type, assignee_id]
  }
}

# Cloud firewall: the first layer. Must agree with ../firewall/nftables.conf.
resource "hcloud_firewall" "media" {
  name   = "${var.project_name}-fw"
  labels = var.labels

  rule {
    description = "SSH from administrators only"
    direction   = "in"
    protocol    = "tcp"
    port        = "22"
    source_ips  = var.admin_cidrs
  }
  rule {
    description = "SIP over WSS (browsers)"
    direction   = "in"
    protocol    = "tcp"
    port        = "7443"
    source_ips  = ["0.0.0.0/0", "::/0"]
  }
  rule {
    # SignalWire's in-dialog requests (BYE, re-INVITE) to the gateway's TLS Contact. SignalWire
    # publishes no static IP list, so this layer admits IPv4 and the host's nftables set
    # signalwire_sip4 (refreshed from DNS every 15 min) admits only SignalWire's addresses.
    description = "SignalWire SIP over TLS to the gateway contact (host nftables limits sources)"
    direction   = "in"
    protocol    = "tcp"
    port        = "5093"
    source_ips  = ["0.0.0.0/0"]
  }
  rule {
    description = "RTP"
    direction   = "in"
    protocol    = "udp"
    port        = "20000-20200"
    source_ips  = ["0.0.0.0/0", "::/0"]
  }
  rule {
    description = "STUN/TURN udp"
    direction   = "in"
    protocol    = "udp"
    port        = "3478"
    source_ips  = ["0.0.0.0/0", "::/0"]
  }
  rule {
    description = "STUN/TURN tcp"
    direction   = "in"
    protocol    = "tcp"
    port        = "3478"
    source_ips  = ["0.0.0.0/0", "::/0"]
  }
  rule {
    description = "TURN over TLS"
    direction   = "in"
    protocol    = "tcp"
    port        = "5349"
    source_ips  = ["0.0.0.0/0", "::/0"]
  }
  rule {
    description = "TURN relay"
    direction   = "in"
    protocol    = "udp"
    port        = "49300-49400"
    source_ips  = ["0.0.0.0/0", "::/0"]
  }
  rule {
    description = "ACME HTTP-01 (nftables keeps it closed except during issuance)"
    direction   = "in"
    protocol    = "tcp"
    port        = "80"
    source_ips  = ["0.0.0.0/0", "::/0"]
  }
  rule {
    direction  = "in"
    protocol   = "icmp"
    source_ips = ["0.0.0.0/0", "::/0"]
  }
  # Deliberately absent: 5060, 5061, 5090, 5092 (plain SIP), 8021 (Event Socket).
}

resource "hcloud_server" "media" {
  name         = "${var.project_name}-media"
  server_type  = var.server_type
  image        = var.image
  location     = var.location
  ssh_keys     = [hcloud_ssh_key.admin.id]
  firewall_ids = [hcloud_firewall.media.id]
  labels       = var.labels
  backups      = false
  user_data    = file("${path.module}/cloud-init.yaml")

  public_net {
    ipv4_enabled = true
    ipv4         = hcloud_primary_ip.ipv4.id
    ipv6_enabled = false
  }

  delete_protection  = true
  rebuild_protection = true

  # cloud-init runs only at creation. A later byte change to cloud-init.yaml (even line
  # endings: a CRLF checkout did exactly that on 2026-12-08) must never plan a replacement
  # of the running media server; rebuilding it is a deliberate `-replace`, not a side effect.
  lifecycle {
    ignore_changes = [user_data]
  }
}
