variable "hcloud_token" {
  description = "Hetzner Cloud API token. Supply via HCLOUD_TOKEN or TF_VAR_hcloud_token."
  type        = string
  sensitive   = true
  default     = null
}

variable "project_name" {
  description = "Prefix for every resource name, so resources are attributable."
  type        = string
  default     = "pstn-softphone"
}

variable "location" {
  description = "Hetzner location. nbg1 (Nuremberg) is the only German location that carries CPX22 and larger plus all CCX types."
  type        = string
  default     = "nbg1"

  validation {
    condition     = contains(["nbg1", "fsn1", "hel1"], var.location)
    error_message = "location must be one of nbg1, fsn1, hel1."
  }
}

variable "server_type" {
  description = "Server type. CPX32 is the verified initial-production recommendation; CCX23 is the growth step (dedicated vCPU)."
  type        = string
  default     = "cpx32"
}

variable "image" {
  description = <<-EOT
    OS image. Debian 12 is used because FreeSWITCH's upstream CI builds bookworm, so the
    runtime libraries match a tested configuration. Do not switch to a non-LTS release.
  EOT
  type        = string
  default     = "debian-12"
}

variable "ssh_key_names" {
  description = "Names of SSH keys already registered in the Hetzner project. Keys are referenced, never embedded."
  type        = list(string)
  default     = []
}

variable "admin_cidrs" {
  description = <<-EOT
    Source CIDRs permitted to reach SSH (22/tcp). MUST be an administrator VPN or a single
    fixed address. Never "0.0.0.0/0": a public SSH port on a VoIP host is scanned within
    minutes, and this host holds SIP credentials.
  EOT
  type        = list(string)
  default     = []

  validation {
    condition     = !contains(var.admin_cidrs, "0.0.0.0/0") && !contains(var.admin_cidrs, "::/0")
    error_message = "admin_cidrs must never include the whole internet."
  }
}

variable "carrier_cidrs" {
  description = <<-EOT
    BulkVS signalling source addresses, from the BulkVS PORTAL (not a copied web page —
    BulkVS's own FAQ pages disagree with each other). Leave empty until verified: an empty
    list makes the firewall deny 5060 entirely and FreeSWITCH's ACL deny everything, which
    is the correct pre-verification state.
  EOT
  type        = list(string)
  default     = []
}

variable "volume_size_gb" {
  description = "Recording spool volume size. Recordings dominate disk: roughly 29 MB per call-hour per leg in G.711 WAV."
  type        = number
  default     = 200

  validation {
    condition     = var.volume_size_gb >= 10 && var.volume_size_gb <= 10240
    error_message = "Hetzner volumes are 10 GB to 10 TB."
  }
}

variable "enable_backups" {
  description = "Hetzner backups, billed at 20% of the instance price. Recommended: a recording spool can be rebuilt, but the FreeSWITCH database and configuration cannot."
  type        = bool
  default     = true
}

variable "create_floating_ip" {
  description = <<-EOT
    Whether to create the stable Floating IPv4 used for the carrier IP allowlist.

    Cost: EUR 3.00/month. Worth it because a Floating IP can be moved to a replacement
    server without powering it off, whereas a Primary IP requires the server to be stopped.
  EOT
  type        = bool
  default     = true
}

variable "enable_ipv6" {
  description = <<-EOT
    Whether the server gets an IPv6 address.

    Left false by default ON PURPOSE. FreeSWITCH's ICE agent will advertise IPv6 host
    candidates if the host has a global IPv6 address, and a carrier that cannot route IPv6
    will then receive an SDP whose preferred candidate is unreachable. Enable this only
    after verifying end-to-end IPv6 media with the carrier.
  EOT
  type        = bool
  default     = false
}

variable "labels" {
  description = "Labels applied to every resource, for cost attribution and firewall selectors."
  type        = map(string)
  default = {
    project = "pstn-twilio"
    platform = "softphone"
    provider = "freeswitch-bulkvs"
    managed_by = "terraform"
  }
}
