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
echo "@SHA@  $backup/release.tgz" | sha256sum -c -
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
