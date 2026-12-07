terraform {
  required_version = ">= 1.6.0"

  required_providers {
    hcloud = {
      source = "hetznercloud/hcloud"
      # Pinned to the version verified on 2026-12-06.
      version = "~> 1.71"
    }
  }

  # Remote state is deliberately NOT configured here: a state backend is an
  # infrastructure decision with its own cost and access story. Configure it before the
  # first apply, or state will live on the operator's workstation.
  #
  # backend "s3" {
  #   bucket = "..."
  #   key    = "softphone/terraform.tfstate"
  #   region = "auto"
  # }
}

provider "hcloud" {
  # Supplied by HCLOUD_TOKEN. Never committed, never placed in a .tf file.
  token = var.hcloud_token
}
