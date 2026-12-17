#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
export PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
die(){ echo "ApexDock: $*" >&2; exit 1; }
[[ $EUID == 0 ]] || die 'Run as root'
self=$(realpath "$0")
exec 9>/run/apexdock-install.lock
flock -n 9 || die 'Installer busy'
cd /opt/apexdock
cfg=/etc/apexdock
conf=$cfg/supervisor.conf
web=/etc/apexdock-web/app.env
worker=/etc/apexdock-worker/app.env
profile=/var/lib/apexdock-installer/profile
ctl(){ supervisorctl -c "$conf" "$@"; }
dock(){ docker --host unix:///var/run/docker.sock "$@"; }
unset DOCKER_CONTEXT DOCKER_HOST DOCKER_TLS_VERIFY DOCKER_API_VERSION
[[ $(cat "$profile") == panel ]] && grep -qx APEX_HOST=panel "$cfg/private.env" && grep -qx APEX_MANAGER=supervisor "$cfg/private.env" && cmp -s "$cfg/private.env" "$web" || die 'Expected an unchanged Supervisor panel installation'
[[ ! -e $worker ]] && ! grep -qF '[program:worker]' "$conf" || die 'Worker already configured'
ctl status web | grep RUNNING
command -v setpriv pg_dump docker >/dev/null
[[ -S /var/run/docker.sock ]] || die 'Local Docker socket unavailable'
if runuser -u apexdock -- test -w /var/run/docker.sock; then die 'Remove Docker access from web account first'; fi
curl -fsS --unix-socket /var/run/docker.sock http://localhost/v1.47/info >/dev/null
echo 'Use only a trusted Docker daemon dedicated to your VPS. Worker access gives root-equivalent control of the Docker host.'
echo 'This pulls Debian 12 and tests a disposable container. The web panel will restart.'
read -rp 'Type UPGRADE to proceed: ' answer
[[ $answer == UPGRADE ]] || die Cancelled
backup=$(mktemp -d /root/apexdock-backup.XXXXXXXX)
echo "Backup directory: $backup"
files=(engine.js vps.js stage.js stage.html)
mkdir "$backup/new"
sed '1,/^__DATA__$/d' "$self" | base64 -d > "$backup/release.tgz"
echo "3c84eb798f6289ba993b98f070309ca74aea1fa5b042ec8abf5171e7d87b17b6  $backup/release.tgz" | sha256sum -c -
tar -xzf "$backup/release.tgz" -C "$backup/new"
for f in engine.js vps.js stage.js; do runtime/bin/node --check "$backup/new/$f"; done
dock pull debian:bookworm-slim
image=$(dock image inspect --format '{{index .RepoDigests 0}}' debian:bookworm-slim)
[[ $image =~ ^(docker.io/library/)?debian@sha256:[a-f0-9]{64}$ ]] || die 'Unexpected image reference'
dock run --rm --network none --read-only --user 10000:10000 --cap-drop ALL --security-opt no-new-privileges:true --tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777 --pids-limit 256 --memory 128m --memory-swap 128m --cpus 0.5 "$image" sh -ec 'test "$(cat /sys/fs/cgroup/memory.max)" = 134217728 && test "$(cat /sys/fs/cgroup/cpu.max)" = "50000 100000" && test "$(cat /sys/fs/cgroup/pids.max)" = 256 && touch /tmp/check || exit 1'
if ! id apexworker >/dev/null 2>&1; then
 useradd --system --user-group --shell /usr/sbin/nologin --home-dir /opt/apexdock apexworker
fi
[[ $(id -u apexworker) != 0 && $(id -gn apexworker) == apexworker && $(getent passwd apexworker | cut -d: -f7) == /usr/sbin/nologin ]] || die 'Unexpected worker account'
launch="/usr/bin/setpriv --reuid=apexworker --regid=apexworker --groups=docker --no-new-privs /opt/apexdock/runtime/bin/node --env-file=$worker vps.js"
cp -a "${files[@]}" "$cfg/private.env" "$conf" "$web" "$profile" "$backup/"
sed -e 's/^APEX_HOST=.*/APEX_HOST=docker/' -e '/^IMAGE_MAP=/d' -e 's/^CPU_MILLI=.*/CPU_MILLI=1500/' -e 's/^RAM_MIB=.*/RAM_MIB=5120/' "$cfg/private.env" > "$backup/new/env"
printf "IMAGE_MAP='{\"Docker\":{\"Debian 12\":\"%s\"}}'\n" "$image" >> "$backup/new/env"
rollback(){
 rc=$?
 trap - EXIT INT TERM
 set +e
 echo "Upgrade interrupted. Restoring panel from $backup" >&2
 ctl stop worker
 cp -a "$backup/supervisor.conf" "$conf"
 ctl reread
 ctl update
 for f in "${files[@]}";do cp -a "$backup/$f" "$f";done
 cp -a "$backup/private.env" "$cfg/private.env"
 cp -a "$backup/app.env" "$web"
 cp -a "$backup/profile" "$profile"
 if [[ -f $worker ]];then mv "$worker" "$backup/failed-worker.env";fi
 ctl start web || ctl restart web
 /usr/local/bin/apexdock status
 exit "$rc"
}
trap rollback EXIT
trap 'exit 1' INT TERM
ctl stop web
runuser -u postgres -- pg_dump -Fc apexdock > "$backup/db.dump"
pg_restore -l "$backup/db.dump" >/dev/null
for f in "${files[@]}";do install -m644 "$backup/new/$f" "$f";done
install -d -m750 -g apexworker /etc/apexdock-worker
install -m640 -g apexworker "$backup/new/env" "$worker"
$launch doctor
install -m600 "$backup/new/env" "$cfg/private.env"
install -m640 -g apexdock "$backup/new/env" "$web"
cat >> "$conf" <<EOF

[program:worker]
directory=/opt/apexdock
command=$launch worker
autorestart=true
startsecs=3
startretries=5
redirect_stderr=true
stdout_logfile=/var/log/apexdock/worker.log
stdout_logfile_maxbytes=5MB
stdout_logfile_backups=2
EOF
ctl reread
ctl update
wait_worker(){
 local status heartbeat i
 for ((i=0;i<45;i++));do
  status=$(ctl status worker 2>&1) || true
  case "$status" in
   *RUNNING*)
    heartbeat=$(runuser -u postgres -- psql -XAt -d apexdock -c "SELECT 1 FROM service_health WHERE name='worker' AND seen>now()-interval '30 seconds'") || return 1
    if [[ $heartbeat == 1 ]];then echo "$status";return 0;fi
    ;;
   *FATAL*|*EXITED*) break;;
  esac
  sleep 1
 done
 echo "Worker failed readiness check: $status. Check /var/log/apexdock/worker.log" >&2
 return 1
}
wait_worker
echo docker > "$profile"
ctl start web
/usr/local/bin/apexdock status
trap - EXIT INT TERM
echo
echo 'ApexDock Docker profile enabled. Sign in again and open New container.'
exit 0
__DATA__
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
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==
