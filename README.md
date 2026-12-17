# ApexDock 4.1 • Ubuntu 24.04 with or without KVM

Upload install.sh to a fresh, backed-up Ubuntu 24.04 LTS server with systemd on x86-64 or ARM64. Point a panel hostname to the server, verify DNS and allow HTTPS certificate validation on ports 80 and 443. Keep PostgreSQL and port 7777 private. The installer needs outbound internet and the Ubuntu universe repository. This is a private pilot, not an in-place upgrade.

## Select the profile

    sudo bash install.sh --check
    sudo bash install.sh

Run both as root for consistent loop-device checks. Automatic selection prefers directory storage with project quotas, then loop-backed Btrfs, then panel-only if neither is detected or resources are insufficient. Read the selected profile before entering INSTALL. Automatic selection never chooses a remote server. Local checks cannot prove your provider supports nested containers.

| Command | When to use |
|---|---|
| sudo bash install.sh --dir | Local Incus without loop devices. The filesystem containing /var/lib must be ext4 or XFS with project quotas enabled. |
| sudo bash install.sh --local | Local Incus with a free loop device and Btrfs support. |
| sudo bash install.sh --remote | Run the dashboard and worker on a restricted VPS, with containers running on a separate Incus host. |
| sudo bash install.sh --panel | Dashboard and account management only. No container provisioning, engine or worker. |

Append --check after the profile flag for a read-only preflight. Local hosting requires 2 CPUs, 4 GB RAM, 40 GiB available, cgroup v2 and user namespaces. If the VPS itself is a container, the provider must allow nested Incus and required mounts. KVM and /dev/kvm are unnecessary. Do not try to bypass provider restrictions. Remote and panel-only modes require 1 CPU, 2 GB RAM and 10 GiB available, plus working systemd, PostgreSQL and Caddy. Even these modes may fail on providers blocking systemd service isolation.

## Remote prerequisites

Use an existing dedicated Incus project reachable over a trusted private network, a quota-capable pool named apexdock, an accessible Debian 12 container image with a known full fingerprint and a client identity restricted to that project. Grant only the necessary instance, operation, image and pool permissions. Set project resource limits independently. Use a DNS name matching the remote TLS certificate. Do not expose an unrestricted Incus endpoint.

Before installation place these files on the panel VPS under /root/apexdock-remote/ with root-only permissions.

- ca.crt — CA certificate for verifying the remote Incus server
- client.crt — registered client certificate
- client.key — matching private key without a passphrase for unattended service startup

Enter the endpoint as https://incus.example.com:8443 with no trailing slash, the project name, fingerprint and remote sellable capacity in millicores, MiB and GiB. Use a dedicated project and leave host reserves. The worker checks engine access before startup. Private keys stay out of the web service. Remote assignments consume real resources on the separate machine.

## Setup and recovery

Run from an interactive terminal. If you downloaded install.sh.sha256, use sha256sum -c install.sh.sha256 first. The installer prompts for the panel domain and administrator details. Use a unique password of 12 to 256 characters. Caddy issues the HTTPS certificate. Sign in, add a customer and assign a container on a hosting profile.

For status use sudo bash install.sh --status. After an interrupted installation correct the cause and use sudo bash install.sh --resume with the same script. The selected profile is saved. Check /var/log/apexdock-install.log and the system journal. No automatic rollback is provided. Protect /etc/apexdock, /etc/apexdock-worker and /var/lib/apexdock-installer. Back up engine data separately from PostgreSQL. Local workers have privileged Incus access.

This edition does not provide public workload networking, SSH, live billing or a commercial production guarantee. Ten tests passed with embedded PostgreSQL and simulated engines. A separate loopback mutual TLS test verified certificate and project handling. No real Ubuntu VPS or remote Incus server was used.

[Incus directory storage](https://linuxcontainers.org/incus/docs/main/reference/storage_dir/) · [Incus REST API](https://linuxcontainers.org/incus/docs/main/rest-api/) · [Incus installation](https://linuxcontainers.org/incus/docs/main/installing/)
