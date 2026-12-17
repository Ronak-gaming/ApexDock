#!/usr/bin/env bash
# ApexDock 4.3 · fresh Ubuntu 24.04 LTS host
set -Eeuo pipefail
if [[ $OSTYPE == linux* ]];then export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin;fi
umask 022
step=preflight
fatal(){ printf '\nApexDock: %s\n' "$*" >&2; exit 1; }
trap 'printf "\nFailed during %s at line %s. See /var/log/apexdock-install.log if present.\n" "$step" "$LINENO" >&2' ERR
phase(){ step="$1"; printf '\n▶ %s\n' "$step"; }
self=$0
[[ $self == /* ]] || self="$PWD/$self"
archive_hash=__ARCHIVE_HASH__
unpack(){ sed '1,/^__APEXDOCK_DATA__$/d' "$self" | base64 -d; }
verify(){
 local hash
 hash=$(unpack | sha256sum)
 [[ ${hash%% *} == "$archive_hash" ]] || fatal 'Corrupted payload. Download install.sh again.'
 echo 'Embedded release verified.'
}
profile=auto
docker_requested=no
case "${1:-}" in
 --docker) docker_requested=yes;profile=panel;shift;;
 --local|--dir|--remote|--panel) profile=${1#--};shift;;
esac
case "${1:-}" in
 --verify)
 if [[ $OSTYPE == msys* || $OSTYPE == cygwin* ]];then
  node -e 'const s=require("fs").readFileSync(process.argv[1],"utf8");const b=Buffer.from(s.split("\n__APEXDOCK_DATA__\n")[1],"base64");if(require("crypto").createHash("sha256").update(b).digest("hex")!==process.argv[2])process.exit(1);console.log("Embedded release verified.")' "$self" "$archive_hash"
 else verify;fi
 exit 0;;
 --help) echo 'bash install.sh [--docker | --local | --dir | --remote | --panel] [--verify | --check | --resume | --status]';exit 0;;
 --check|--resume|--status|'') ;;
 *) fatal 'Unknown option. Use --help.';;
esac
[[ $OSTYPE == linux* ]] || fatal 'Run this installer on the Ubuntu VPS, not Windows.'
[[ -f /etc/os-release ]] || fatal 'Missing Ubuntu release information.'
manager=supervisor
if [[ -d /run/systemd/system && $(< /proc/1/comm) == systemd ]] && command -v systemctl >/dev/null;then manager=systemd;fi
echo "Process manager: $manager"
if [[ $manager == supervisor ]];then
 case "$profile" in
 auto) profile=panel;;
 local|dir) fatal 'Local Incus installation requires systemd. Use --panel or --remote.';;
 esac
fi
. /etc/os-release
[[ $ID == ubuntu && $VERSION_ID == 24.04 ]] || fatal 'This release supports fresh Ubuntu 24.04 LTS hosts.'
case $(uname -m) in x86_64) arch=x64;; aarch64) arch=arm64;; *) fatal 'Requires x86_64 or arm64.';; esac
cfg=/etc/apexdock
app=/opt/apexdock
state=/var/lib/apexdock-installer
if [[ ${1:-} == --status ]];then
 if [[ $manager == supervisor ]];then exec /usr/local/bin/apexdock status;fi
 systemctl --no-pager status apexdock caddy
 if [[ $(cat "$state/profile") != panel ]];then systemctl --no-pager status apexdock-worker;fi
 curl -fsS http://127.0.0.1:7777/healthz
 exit
fi
verify
for tool in apt-get dpkg-query awk df nproc flock runuser getent; do command -v "$tool" >/dev/null || fatal "Missing $tool"; done
mem=$(awk '/^MemTotal:/ {print int($2/1024)}' /proc/meminfo)
disk=$(df -BG --output=avail /var/lib | awk 'NR==2 {sub("G",""); print $1}')
cpu=$(nproc)
if [[ -r /sys/fs/cgroup/memory.max ]];then
 cap=$(cat /sys/fs/cgroup/memory.max)
 if [[ $cap =~ ^[0-9]+$ ]] && ((cap/1048576<mem));then mem=$((cap/1048576));fi
fi
if [[ -r /sys/fs/cgroup/cpu.max ]];then
 read -r quota period < /sys/fs/cgroup/cpu.max
 if [[ $quota =~ ^[0-9]+$ ]] && ((quota/period<cpu));then cpu=$((quota/period));fi
fi
if [[ ${1:-} == --resume ]];then
 [[ -r $state/profile ]] || fatal 'Missing installer state. Resume as root.'
 profile=$(cat "$state/profile")
fi
docker_upgrade(){
 local tmp
 tmp=$(mktemp -d)
 unpack | tar -xzf - -C "$tmp" upgrade-docker.sh
 bash "$tmp/upgrade-docker.sh"
}
if [[ $docker_requested == yes ]];then
 [[ $manager == supervisor ]] || fatal 'Docker profile requires the Supervisor installation.'
 [[ -S /var/run/docker.sock ]] && command -v docker >/dev/null || fatal 'Install and start local Docker first.'
 docker --host unix:///var/run/docker.sock info >/dev/null || fatal 'Docker unavailable.'
 ((cpu>=2 && mem>=6144)) || fatal 'Docker profile requires 2 CPUs and 6144 MiB RAM.'
 if [[ -f $state/complete ]];then
  [[ $(cat "$state/profile") == panel ]] || fatal 'Expected an existing panel-only installation. Use --status.'
  if [[ ${1:-} == --check ]];then echo 'Panel and Docker detected. Runtime limits will be tested during upgrade.';exit 0;fi
  ((EUID==0)) || fatal 'Run as root.'
  docker_upgrade
  exit 0
 fi
 [[ $profile == panel ]] || fatal 'Resume the original profile first.'
 echo 'Docker setup will install the Supervisor panel first, then run the Docker upgrade.'
fi
loop=no
if [[ -c /dev/loop-control ]] && command -v losetup >/dev/null && losetup -f >/dev/null 2>&1;then loop=yes;fi
dirquota=no
if command -v findmnt >/dev/null;then
 fs=$(findmnt -n -o FSTYPE -T /var/lib)
 opts=$(findmnt -n -o OPTIONS -T /var/lib)
 if [[ $fs =~ ^(ext4|xfs)$ && ,$opts, =~ ,(prjquota|pquota), ]];then dirquota=yes;fi
fi
echo "Local storage: free loop device=$loop, directory project quotas=$dirquota. KVM is not needed."
if [[ $profile == auto ]];then
 if ((mem<3500 || disk<40 || cpu<2)) || [[ ! -e /sys/fs/cgroup/cgroup.controllers || ! -e /proc/self/ns/user ]];then profile=panel
 elif [[ $dirquota == yes ]];then profile=dir
 elif [[ $loop == yes ]];then profile=local
 else profile=panel;fi
fi
case "$profile" in
 local|dir) local_engine=yes;;
 remote|panel) local_engine=no;;
 *) fatal 'Unknown installation profile.';;
esac
echo "Selected profile: $profile"
if [[ $profile == panel && $docker_requested == no ]];then echo 'Panel only: customer accounts and dashboard, no local workloads. Use --remote for a separate Incus host.';fi
echo "Ubuntu $VERSION_ID · $arch · $cpu CPUs · $mem MiB · $disk GiB free on /var/lib"
if [[ ${1:-} != --resume ]];then
 if [[ $local_engine == yes ]];then
  ((mem>=3500 && disk>=40 && cpu>=2)) || fatal 'Local hosting requires 2 CPUs, 4 GB RAM and 40 GiB free. Try --remote or --panel.'
  if [[ $profile == local && $loop != yes ]];then fatal 'No free loop device visible. Check as root or choose --dir, --remote or --panel.';fi
  if [[ $profile == dir && $dirquota != yes ]];then fatal 'Directory mode requires ext4 or XFS with project quotas active. Use --remote or --panel.';fi
  [[ -e /sys/fs/cgroup/cgroup.controllers && -e /proc/self/ns/user ]] || fatal 'Local engine requires cgroup v2 and user namespaces.'
 else
  ((mem>=1500 && disk>=10 && cpu>=1)) || fatal 'Panel requires 1 CPU, 2 GB RAM and 10 GiB free.'
 fi
 if [[ $profile == remote ]];then
  for file in ca.crt client.crt client.key;do [[ -s /root/apexdock-remote/$file ]] || fatal "Missing /root/apexdock-remote/$file";done
 fi
 if [[ $local_engine == yes && -e /var/lib/incus ]];then fatal 'Existing Incus data. Use a fresh host or remote mode.';fi
 paths=("$app" "$cfg" "$state" /usr/local/bin/apexdock /etc/postgresql /etc/apexdock-worker)
 if [[ $manager == systemd ]];then paths+=(/etc/systemd/system/apexdock{,-worker}.service /etc/caddy)
 else paths+=(/etc/apexdock-web /run/apexdock /var/log/apexdock);fi
 for p in "${paths[@]}";do
  [[ ! -e "$p" && ! -L "$p" ]] || fatal "Existing $p. Use a fresh VPS. For interrupted v4 setup use --resume."
 done
 for u in apexdock apexworker;do
 if [[ $profile == panel && $u == apexworker ]];then continue;fi
  if getent passwd "$u" >/dev/null || getent group "$u" >/dev/null;then fatal "Existing account or group $u.";fi
 done
 ports="5432 7777"
 if [[ $manager == systemd ]];then ports+=" 80 443";fi
 for port in $ports;do
  if command -v ss >/dev/null;then
   busy=$(ss -H -ltn "sport = :$port")
  else
   [[ -r /proc/net/tcp ]] || fatal 'Install iproute2 to check listening ports.'
   busy=$(awk -v p="$(printf '%04X' "$port")" '$4=="0A" && $2 ~ ":"p"$" {print $2}' /proc/net/tcp)
   if [[ -r /proc/net/tcp6 ]];then busy+=$(awk -v p="$(printf '%04X' "$port")" '$4=="0A" && $2 ~ ":"p"$" {print $2}' /proc/net/tcp6);fi
  fi
  [[ -z "$busy" ]] || fatal "Port $port is already in use."
 done
 echo 'Local prerequisite checks passed. Package installation and service startup are still untested.'
 if [[ ${1:-} == --check ]];then exit;fi
fi
((EUID==0)) || fatal 'Run sudo bash install.sh on the VPS.'
[[ -t 0 ]] || fatal 'Use an interactive SSH terminal.'
exec 9>/run/apexdock-install.lock
flock -n 9 || fatal 'Installer lock busy. Check /run/apexdock-install.lock holders before retrying.'
# Only the waiting parent owns the lock. Long-lived children cannot inherit it.
(
exec 9>&-
if [[ ${1:-} == --resume ]];then
 [[ -f $state/release && $(cat "$state/release") == "$archive_hash" ]] || fatal 'No matching interrupted v4 install.'
 [[ ! -f $state/complete ]] || fatal 'Installation already complete. Use --status.'
 [[ $(cat "$state/manager") == "$manager" ]] || fatal "Service manager changed since installation."
 domain=$(cat "$state/domain")
else
 if [[ $manager == supervisor ]];then
  echo 'Press Enter for a private SSH tunnel. Only specify a hostname for an existing HTTPS proxy forwarding to 127.0.0.1:7777.'
  read -rp 'Optional proxy hostname: ' domain
  domain=${domain,,}
  if [[ -z $domain ]];then domain=localhost;fi
  [[ $domain == localhost || $domain =~ ^([a-z0-9-]+\.)+[a-z]{2,63}$ ]] || fatal 'Invalid hostname.'
  echo 'Installs PostgreSQL, Supervisor and a private Node.js runtime. No public listener.'
 else
 read -rp 'Panel hostname (e.g. panel.yourdomain.com): ' domain
 domain=${domain,,}
 [[ $domain =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ && ${#domain} -le 253 ]] || fatal 'Enter a domain without https://, port or path.'
 getent ahosts "$domain" >/dev/null || fatal 'DNS must resolve before installation.'
 echo 'Installs PostgreSQL, Caddy and private Node.js.'
 fi
 if [[ $local_engine == yes ]];then
  echo "Installs Incus ($profile storage) and grants the dedicated worker privileged Incus access. Provider support for nesting is required inside a container VPS."
 elif [[ $profile == panel ]];then
  echo 'PANEL ONLY. No container hosting or worker. To use another Incus machine, cancel and run with --remote.'
 else
  read -rp 'Incus HTTPS endpoint (https://host:8443): ' endpoint
  [[ $endpoint =~ ^https://[a-z0-9.-]+:[0-9]{1,5}$ ]] || fatal 'Expected HTTPS hostname and port'
  read -rp 'Dedicated remote project name: ' project
  [[ $project =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || fatal 'Invalid project name'
  read -rp 'Debian 12 image fingerprint (64 hex characters): ' fingerprint
  [[ $fingerprint =~ ^[a-f0-9]{64}$ ]] || fatal 'Invalid fingerprint'
  read -rp 'Remote sellable capacity (millicores MiB GiB, e.g. 2000 6144 60): ' rcpu rram rdisk
  for n in "$rcpu" "$rram" "$rdisk";do [[ $n =~ ^[1-9][0-9]{0,7}$ ]] || fatal 'Expected three positive integers';done
 fi
 echo 'Use only a fresh, backed-up VPS. Check the selected mode before continuing.'
 read -rp 'Type INSTALL to proceed: ' answer
 [[ $answer == INSTALL ]] || fatal 'Cancelled.'
 install -d -m 700 "$state"
 echo "$profile" > "$state/profile"
 echo "$manager" > "$state/manager"
 if [[ $profile == remote ]];then echo "$endpoint $project $fingerprint $rcpu $rram $rdisk" > "$state/remote";fi
 printf '%s\n' "$domain" > "$state/domain"
 printf '%s\n' "$archive_hash" > "$state/release"
 printf '%s %s %s\n' "$cpu" "$mem" "$disk" > "$state/host"
fi
read -r cpu mem disk < "$state/host"
pool=$(( (disk-10)*3/4 ))
touch /var/log/apexdock-install.log
chmod 600 /var/log/apexdock-install.log
exec > >(tee -a /var/log/apexdock-install.log) 2>&1
export DEBIAN_FRONTEND=noninteractive
phase 'Installing Ubuntu packages'
if [[ ! -e $state/packages ]];then
 apt-get -o Acquire::Retries=3 update
 packages=()
 if [[ $manager == supervisor ]];then packages+=(supervisor);else packages+=(caddy);fi
 if [[ $local_engine == yes ]];then packages+=(incus incus-client);fi
 if [[ $profile == local ]];then packages+=(btrfs-progs);fi
 apt-get -o Acquire::Retries=3 -o DPkg::Lock::Timeout=120 install -y ca-certificates curl xz-utils openssl postgresql "${packages[@]}"
 touch "$state/packages"
fi
phase 'Verifying Node.js and installing application dependencies'
install -d -m 755 "$app"
install -d -m 700 "$cfg"
for u in apexdock apexworker;do
 if [[ $profile == panel && $u == apexworker ]];then continue;fi
 if ! id "$u" >/dev/null 2>&1;then useradd --system --user-group --shell /usr/sbin/nologin --home-dir "$app" "$u";fi
done
if [[ ! -e $state/runtime ]];then
 cd "$state"
 url=https://nodejs.org/dist/v26.15.0
 file="node-v26.15.0-linux-$arch.tar.xz"
 case "$arch" in
 x64) sha=8cca2e7a67e8e7d21ba7929638b18c5ad1c77a3229c1105b687dd1522b7c3fc6;;
 arm64) sha=9e5b85bcf94d014fa1790a3215f9d72974ad5832fa9f9b9459fa01d415fd30af;;
 esac
 curl --retry 3 -fsS "$url/$file" -o "$file"
 printf '%s  %s\n' "$sha" "$file" | sha256sum -c -
 install -d -m 755 "$app/runtime"
 tar -xJf "$file" --strip-components=1 --no-same-owner -C "$app/runtime"
 touch "$state/runtime"
fi
export PATH="$app/runtime/bin:$PATH"
cd "$app"
node -e 'if(typeof require("node:crypto").argon2Sync!=="function") process.exit(1)'
if [[ ! -e $state/deps ]];then
 unpack | tar -xzf - --no-same-owner
 npm ci --omit=dev --ignore-scripts --no-audit --no-fund
 node -e 'import("./vps.js")'
 touch "$state/deps"
fi
phase 'Preparing PostgreSQL'
if [[ $manager == supervisor ]];then
 install -d -m 2775 -o postgres -g postgres /run/postgresql
 if [[ ! -f /etc/postgresql/16/main/postgresql.conf ]];then pg_createcluster 16 main;fi
 if ! pg_ctlcluster --skip-systemctl-redirect 16 main status >/dev/null;then pg_ctlcluster --skip-systemctl-redirect 16 main start;fi
else systemctl enable --now postgresql;fi
pg_isready -q || fatal 'PostgreSQL not ready'
if [[ ! -e $state/dbpass ]];then openssl rand -hex 32 > "$state/dbpass";fi
pass=$(cat "$state/dbpass")
pg(){ runuser -u postgres -- psql -v ON_ERROR_STOP=1 -X -qAt "$@"; }
if [[ $(pg -c "SELECT 1 FROM pg_roles WHERE rolname='apexdock'") != 1 ]];then
 pg <<< "CREATE ROLE apexdock LOGIN PASSWORD '$pass';"
fi
if [[ $(pg -c "SELECT 1 FROM pg_database WHERE datname='apexdock'") != 1 ]];then
 runuser -u postgres -- createdb -O apexdock apexdock
fi
rcpu=$((cpu*750));rram=$((mem*2/3));rdisk=$((pool*3/4))
images='{}'
if [[ $local_engine == yes ]];then
phase 'Preparing Incus and a pinned Debian image'
systemctl enable --now incus.socket
incus admin waitready --timeout=90
getent group incus-admin >/dev/null || fatal 'Missing incus-admin group.'
if ! incus storage show apexdock >/dev/null 2>&1;then
 if [[ $profile == dir ]];then incus storage create apexdock dir
 else incus storage create apexdock btrfs size="${pool}GiB";fi
fi
if ! incus image info local:apexdock-debian >/dev/null 2>&1;then
 incus image copy images:debian/12 local: --alias apexdock-debian
fi
fingerprint=$(incus image list local: --format=json | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).find(i=>i.aliases.some(a=>a.name==="apexdock-debian")).fingerprint')
[[ $fingerprint =~ ^[0-9a-f]{64}$ ]] || fatal 'Cannot identify the downloaded Incus image.'
elif [[ $profile == remote ]];then
 read -r endpoint project fingerprint rcpu rram rdisk < "$state/remote"
 install -d -m 750 -o root -g apexworker /etc/apexdock-worker
 for file in ca.crt client.crt client.key;do
  install -o root -g apexworker -m 640 "/root/apexdock-remote/$file" "/etc/apexdock-worker/$file"
 done
 cat > "$cfg/remote.env" <<EOF
INCUS_ENDPOINT=$endpoint
INCUS_PROJECT=$project
INCUS_CA=/etc/apexdock-worker/ca.crt
INCUS_CERT=/etc/apexdock-worker/client.crt
INCUS_KEY=/etc/apexdock-worker/client.key
EOF
fi
if [[ $profile != panel ]];then images=$(printf '{"Incus LXC":{"Debian 12":"%s"}}' "$fingerprint");fi
origin=https://$domain
if [[ $manager == supervisor && $domain == localhost ]];then origin=http://localhost:7777;fi
if [[ ! -f $cfg/private.env ]];then
 (umask 077; cat > "$cfg/private.env" <<EOF
NODE_ENV=production
DATABASE_URL=postgresql://apexdock:$pass@127.0.0.1:5432/apexdock
PUBLIC_ORIGIN=$origin
APEX_MANAGER=$manager
APEX_HOST=$profile
CPU_MILLI=$rcpu
RAM_MIB=$rram
DISK_GIB=$rdisk
IMAGE_MAP='$images'
EOF
 )
fi
unset pass
cat > /usr/local/bin/apexdock <<'EOF'
#!/bin/sh
set -eu
cd /opt/apexdock
if [ -x /opt/apexdock/control ];then
 case "${1:-}" in start|stop|restart|status|logs) exec /opt/apexdock/control "$@";;esac
fi
exec /opt/apexdock/runtime/bin/node --env-file=/etc/apexdock/private.env cli.js "$@"
EOF
chmod 755 /usr/local/bin/apexdock
apexdock migrate
if [[ ! -e $state/plans ]];then apexdock plans:import "$app/plans.json";touch "$state/plans";fi
phase 'Creating administrator'
if [[ $(pg -d apexdock -c "SELECT count(*) FROM accounts WHERE role='super'") == 0 ]];then
 echo 'Enter your administrator details. Use a unique password of 12 or more characters.'
 apexdock admin:create --super
fi
if [[ $manager == supervisor ]];then source "$app/portable.sh";exit 0;fi
phase 'Installing isolated services'
units=(apexdock)
if [[ $profile != panel ]];then units+=(apexdock-worker);fi
for unit in "${units[@]}";do
 mode=web
 user=apexdock
 extra='InaccessiblePaths=-/var/lib/incus -/run/docker.sock'
 if [[ $unit == apexdock-worker ]];then
  user=apexworker
  mode=worker
  if [[ $profile == remote ]];then extra="EnvironmentFile=$cfg/remote.env"
  else extra='SupplementaryGroups=incus-admin';fi
 fi
 cat > "/etc/systemd/system/$unit.service" <<EOF
[Unit]
Description=ApexDock v4 $mode
After=network-online.target postgresql.service
Wants=network-online.target
[Service]
User=$user
$extra
WorkingDirectory=$app
EnvironmentFile=$cfg/private.env
ExecStart=$app/runtime/bin/node $app/vps.js $mode
Restart=on-failure
RestartSec=10
TimeoutStopSec=90
NoNewPrivileges=true
PrivateTmp=true
PrivateDevices=true
ProtectHome=true
ProtectSystem=strict
ProtectKernelTunables=true
ProtectControlGroups=true
CapabilityBoundingSet=
UMask=0077
[Install]
WantedBy=multi-user.target
EOF
done
systemctl daemon-reload
if [[ $profile != panel ]];then
 properties=(-p SupplementaryGroups=incus-admin)
 if [[ $profile == remote ]];then properties=(-p EnvironmentFile="$cfg/remote.env");fi
 systemd-run --wait --pipe --collect -p User=apexworker "${properties[@]}" -p WorkingDirectory="$app" -p EnvironmentFile="$cfg/private.env" "$app/runtime/bin/node" "$app/vps.js" doctor
fi
systemctl enable --now "${units[@]}"
curl --retry 10 --retry-connrefused --retry-delay 2 -fsS http://127.0.0.1:7777/healthz
phase 'Configuring HTTPS'
if [[ ! -f $state/original-caddy ]];then cp /etc/caddy/Caddyfile "$state/original-caddy";fi
cat > "$state/Caddyfile" <<EOF
$domain {
 encode gzip
 header Referrer-Policy no-referrer
 reverse_proxy 127.0.0.1:7777
}
EOF
caddy validate --config "$state/Caddyfile" --adapter caddyfile
install -m 644 "$state/Caddyfile" /etc/caddy/Caddyfile
systemctl enable --now caddy
systemctl reload caddy
phase 'Checking panel and TLS certificate'
ok=no
for i in {1..30};do
 if curl --max-time 5 --resolve "$domain:443:127.0.0.1" -fsS "https://$domain/healthz" 2>/dev/null | grep -q '"ok":true';then ok=yes;break;fi
 sleep 4
done
[[ $ok == yes ]] || fatal 'Check DNS, inbound 80/443 and journalctl -u caddy. Then rerun with --resume.'
if [[ $profile != panel ]];then systemctl is-active --quiet apexdock-worker;fi
echo "Installed profile: $profile"
systemctl is-active --quiet apexdock
touch "$state/complete"
printf '\nApexDock v4 is online at https://%s\nCreate your first customer with: sudo apexdock customer:create\n' "$domain"
exit 0
)
if [[ $docker_requested == yes ]];then
 exec 9>&-
 docker_upgrade
fi
exit 0
__APEXDOCK_DATA__
