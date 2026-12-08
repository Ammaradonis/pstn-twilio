output "public_ipv4" {
  description = "Goes into SIGNALWIRE_FS_PUBLIC_IP and the two DNS A records (approval-gated)."
  value       = hcloud_primary_ip.ipv4.ip_address
}

output "dns_records_to_create" {
  value = {
    "sip-signalwire.bestsoftphone.site"  = hcloud_primary_ip.ipv4.ip_address
    "turn-signalwire.bestsoftphone.site" = hcloud_primary_ip.ipv4.ip_address
  }
}
