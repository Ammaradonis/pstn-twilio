variable "project_name" {
  description = "Prefix for every resource. Must differ from the BulkVS stack's prefix."
  type        = string
  default     = "pstn-signalwire"
  validation {
    condition     = can(regex("signalwire", var.project_name))
    error_message = "project_name must contain 'signalwire' so it can never collide with the BulkVS stack."
  }
}

variable "location" {
  description = "Hetzner location. fsn1/nbg1 are closest to the operator; ash is closest to SignalWire's US edge. Confirm availability with `hcloud server-type list` at plan time."
  type        = string
  default     = "fsn1"
}

variable "server_type" {
  description = "2 vCPU / 4 GB is ample for a handful of concurrent G.711 calls. Confirm price and availability at plan time."
  type        = string
  default     = "cx23"
}

variable "image" {
  type    = string
  default = "debian-12"
}

variable "admin_cidrs" {
  description = "CIDRs allowed to SSH. Never 0.0.0.0/0."
  type        = list(string)
  validation {
    condition     = length(var.admin_cidrs) > 0 && !contains(var.admin_cidrs, "0.0.0.0/0")
    error_message = "admin_cidrs must be set and must not be 0.0.0.0/0."
  }
}

variable "ssh_public_key" {
  description = "A NEW key generated for this host only. Never reuse the BulkVS host's key."
  type        = string
}

variable "labels" {
  type = map(string)
  default = {
    platform = "signalwire"
    managed  = "terraform"
  }
}
