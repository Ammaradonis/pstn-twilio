output "server_name" {
  description = "Server name, for `hcloud server list` and the Ansible inventory."
  value       = hcloud_server.media.name
}

output "primary_ipv4" {
  description = "The server's own IPv4. Bind address; not necessarily what the carrier trusts."
  value       = hcloud_primary_ip.ipv4.ip_address
}

output "egress_ipv4" {
  description = <<-EOT
    The stable IPv4 to give BulkVS in the trunk's IP allowlist. This is the address whose
    value must be verified against the host's actual egress address before the carrier is
    configured — see docs/softphone/07-DEPLOYMENT-RUNBOOK.md §5.
  EOT
  value       = var.create_floating_ip ? hcloud_floating_ip.egress[0].ip_address : hcloud_primary_ip.ipv4.ip_address
}

output "ipv6" {
  description = "The server's IPv6 address, when enabled."
  value       = var.enable_ipv6 ? hcloud_primary_ip.ipv6[0].ip_address : null
}

output "volume_device" {
  description = "The block device the recording spool volume is attached as. Ansible formats and mounts it."
  value       = "/dev/disk/by-id/scsi-0HC_Volume_${hcloud_volume.spool.id}"
}

output "firewall_id" {
  description = "Firewall id, for auditing that the expected rule set is attached."
  value       = hcloud_firewall.softphone.id
}

output "estimated_monthly_net_eur" {
  description = <<-EOT
    Indicative only, from prices verified 2026-12-06. Server + Primary IPv4 + Floating IPv4 +
    backups (20%) + volume. Excludes VAT: an Austrian business with a VAT ID pays the net
    figure under reverse charge; without a VAT ID, 20% Austrian VAT applies.
  EOT
  value = {
    note                 = "Indicative, not a quote. Verify against the current Hetzner price list before purchase."
    server_type          = var.server_type
    server_eur           = 35.99
    primary_ipv4_eur     = 0.50
    floating_ipv4_eur    = var.create_floating_ip ? 3.00 : 0.00
    backups_eur          = var.enable_backups ? 7.20 : 0.00
    volume_eur           = var.volume_size_gb * 0.0572
  }
}
