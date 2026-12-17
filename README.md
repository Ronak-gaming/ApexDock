# ApexDock 5 · Docker on Ubuntu 24.04

This upgrade targets a working ApexDock 4.3 Docker installation using Supervisor and PostgreSQL, including PID 1 sleep. KVM and systemd are unnecessary. Run the **upgrade-v5.sh** release as root in an interactive shell. Use a trusted, dedicated Docker daemon. The control worker has root-equivalent Docker access. Keep the web service on the existing private tunnel or HTTPS proxy.

## Upgrading

Download the release and its SHA-256 file from the same trusted commit. Verify before executing. From the directory containing both files run

    sha256sum -c upgrade-v5.sh.sha256 && bash upgrade-v5.sh

Enter UPGRADE. The installer needs internet access for the Node packages, Ubuntu and Debian builds, working Docker bridge networking, local SSH client and at least 4 GiB free for the build. The optional --check mode installs dependencies in a staging directory, builds Docker images and runs disposable workload tests without replacing panel services. Both modes leave the staging directory and images on disk. The full upgrade stops the panel after testing, backs up files, service environments and PostgreSQL under /root/apexdock-v5-backup.*, then installs the new panel. Keep this directory private and the previous dependencies in /opt/apexdock-release.*/previous-modules for recovery. Rollback restores the panel files and service environments on ordinary startup failures. The database migration is additive. Rollback leaves the additional tables and columns in place.

After signing in again, open Locations to label the existing node and configure its connection address. Choose a customer, location, plan and Linux image under New container. Click Console for an interactive unprivileged shell. Open Overview for live CPU, memory, I/O, Files, Network, Backups, Settings and Activity. Existing 4.3 containers have a temporary filesystem. Save anything needed from /tmp before stopping. Stop and reinstall the OS to convert an old container to the v5 layout.

## Operating limits

- The system image is read-only. Keep data in /home/tenant, a Docker volume. Files supports uploads and downloads up to 8 MiB per file and displays up to 1,000 entries per directory. Reinstall keeps the home volume. Deletion removes it. Stop and remove backup archives before deleting.
- Disk is a plan budget. Docker volumes on this profile have no hard quota. Monitor free space and use only trusted workloads. This configuration is unsuitable for untrusted public tenants. CPU and memory limits are enforced by Docker. Resource budgets are shared across the fleet.
- Backups are independent local compressed home archives stored in /var/lib/apexdock5/backups. They exclude SSH host keys and settings. Maximum three per server and 128 MiB compressed per archive. Stop the server first for consistency. Restore replaces home and starts the server. Maintain separate off-host disaster recovery copies.
- Network defaults to disabled. An administrator can stop a server and apply a dedicated Docker bridge, outbound access and up to five TCP mappings plus one SSH mapping. A public binding exposes ports on all host interfaces. Review provider restrictions, firewall rules and outbound access before enabling. Loopback is the default. Host port 0 requests automatic Docker allocation, which can change on restart. Manual host ports range from 22000 to 22999. Use the actual mapped address shown in Network. A provider NAT or an external daemon can prevent direct incoming connections.
- Enable SSH with one Ed25519 public key and a bridge. Never enter a private key. The account is tenant. Clear the key and apply to disable SSH. Administrative changes require a stopped workload and typing its name.
- Locations map to real Docker endpoints. For additional nodes provision the same image tags on a dedicated remote host and securely forward its Docker socket to a local Unix socket accessible only to the worker. Set /etc/apexdock-worker/nodes.json to a root-managed JSON object such as {"east":"/run/apex-east/docker.sock"}. Keep local reserved. Restart the worker and use Locations to verify and register the node. Never expose unauthenticated Docker TCP. Location changes do not move existing workloads.
- Login sessions last one hour. Console sessions belong to the signed-in user session and close after 30 seconds without polling. Activity logs actions without terminal input or file content. Use apexdock status and apexdock logs for troubleshooting. Start Docker before apexdock start after a provider restart.

## Development

Run npm ci, npm test and npm run build with Node 26 and tar. The build generates upgrade-v5.sh and its checksum. The original standalone install.sh and upgrade-docker.sh are the 4.3 bootstrap for fresh hosts. The v5 release is a separate upgrade.



## Legacy bootstrap · ApexDock 4.3 · Ubuntu 24.04 with or without systemd

## Docker on a Supervisor VPS

Use an interactive root terminal on Ubuntu 24.04 with a dedicated local Docker daemon, cgroup v2, 2 CPUs and at least 6144 MiB RAM. Docker socket access gives the worker root-equivalent control of the Docker host.

    bash /root/install.sh --docker --check
    bash /root/install.sh --docker

A fresh install sets up the panel first. An existing Supervisor panel goes directly to the embedded upgrade. You can also run bash /root/upgrade-docker.sh on that panel. Run only one upgrade method. Confirm with UPGRADE. The script backs up the database and configuration under /root, tests resource limits and restarts the services. Sign in again and open New container after creating a customer.

The profile allocates up to 1.5 vCPU and 5120 MiB across workloads. Debian 12 runs sleep infinity without networking or a user shell. Its root is read-only and /tmp is limited to 64 MiB and clears on stop. This profile is for lifecycle testing. After reboot, start Docker before running apexdock start.

## When PID 1 is sleep

Use a fresh Ubuntu 24.04 environment with root, apt, persistent disk, working PostgreSQL and permission to run background processes. Upload the new install.sh to /root/install.sh. The installer contains portable.sh and the application. Run these in an interactive root terminal.

    bash /root/install.sh --panel --check
    bash /root/install.sh --panel

This profile uses Supervisor and pg_ctlcluster. It does not change PID 1, install Caddy or create local containers. Press Enter at the optional proxy hostname prompt for private SSH forwarding. From your own computer use ssh -N -L 7777:127.0.0.1:7777 USER@HOST with your real SSH connection settings, then visit http://localhost:7777. If you only have a browser console, you need an existing HTTPS proxy forwarding to 127.0.0.1:7777 on the VPS, or SSH forwarding access. Use the proxy hostname at installation if applicable.

For actual workloads use --remote instead of --panel on a fresh installation. Prepare the separate Incus host and certificates as described below. Neither local profile is enabled without systemd. Check the mode before proceeding, as switching existing installations is not automated.

Use apexdock status, apexdock logs, apexdock stop, apexdock start or apexdock restart. Stop shuts down the private Supervisor instance, leaving PostgreSQL running. After a provider reboot use apexdock start or configure the provider's post-start hook to invoke it as root. No automatic restart across host reboots is guaranteed. If your host discards its overlay storage during recreation, back up the database and configuration elsewhere before restarting.

11 tests passed locally. Non-systemd mode selection was tested in a shell fixture and the packaged production dependencies were installed in isolation. Live Ubuntu installation, PostgreSQL service startup and provider permissions remain unverified.

## Systemd host instructions and remote prerequisites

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

