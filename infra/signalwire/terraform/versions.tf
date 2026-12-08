terraform {
  required_version = ">= 1.6"
  required_providers {
    hcloud = {
      source  = "hetznercloud/hcloud"
      version = "~> 1.49"
    }
  }
  # Local state on purpose until a backend is approved. This state file is NOT the BulkVS
  # host's state (infra/hetzner/terraform): the two stacks can never plan each other.
}

provider "hcloud" {
  # HCLOUD_TOKEN from the environment. Use a token for a project that does not contain
  # the BulkVS server, so a mistaken destroy here cannot reach it.
}
