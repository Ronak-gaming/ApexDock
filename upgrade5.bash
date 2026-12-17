#!/bin/bash
set -Eeuo pipefail
umask 022
export PATH=/opt/apexdock/runtime/bin:/usr/local/bin:/usr/bin:/usr/sbin:/bin
unset DOCKER_CONTEXT DOCKER_HOST DOCKER_TLS_VERIFY DOCKER_API_VERSION
export DOCKER_HOST=unix:///var/run/docker.sock
fail(){ echo "$*" >&2;exit 1; }
[[ $EUID == 0 ]] || fail 'Run as root'
self=$(realpath "$0")
exec 9>/run/apexdock-install.lock
flock -n 9 || fail 'Installer busy'
app=/opt/apexdock
web=/etc/apexdock-web/app.env
worker=/etc/apexdock-worker/app.env
ctl(){ supervisorctl -c /etc/apexdock/supervisor.conf "$@"; }
asworker(){ /usr/bin/setpriv --reuid=apexworker --regid=apexworker --groups=docker --no-new-privs "$@"; }
cd "$app"
grep -qx APEX_HOST=docker "$web" && grep -qx APEX_MANAGER=supervisor "$worker" || fail 'Requires working v4.3 Supervisor Docker profile'
if grep -qx APEX_V5=1 "$worker";then fail 'v5 is already enabled';fi
ctl status web | grep RUNNING
ctl status worker | grep RUNNING
for cmd in node npm docker ssh ssh-keygen pg_dump pg_restore;do command -v "$cmd" >/dev/null || fail "Missing $cmd";done
if runuser -u apexdock -- test -w /var/run/docker.sock;then fail 'Web account should not have Docker access';fi
[[ $(df -Pm /opt | awk 'NR==2{print $4}') -gt 4096 ]] || fail 'Need 4 GiB free'
stage=$(mktemp -d /opt/apexdock-release.XXXXXXXX)
chmod 755 "$stage"
cd "$stage"
sed '1,/^__V5__$/d' "$self" | base64 -d > release.tgz
echo '@HASH@  release.tgz' | sha256sum -c -
tar -xzf release.tgz
for f in *.js;do node --check "$f";done
echo 'Use a dedicated trusted Docker host. Disk budgets are not hard quotas. Existing v4 containers keep their current data and configuration.'
echo 'This builds two images and runs disposable tests. A successful upgrade restarts both panel services.'
read -rp 'Type UPGRADE to continue: ' ok
[[ $ok == UPGRADE ]] || fail 'Cancelled'
npm ci --omit=dev --no-audit --no-fund --ignore-scripts
mkdir context
cp Containerfile.v5 boot.sh context/
for base in debian:bookworm-slim ubuntu:24.04;do
 docker build --build-arg BASE="$base" -t "apexdock5:${base%%:*}" -f context/Containerfile.v5 context
done
asworker node probe5.js
[[ ${1:-} != --check ]] || { echo 'Checks completed. Panel unchanged.';exit 0; }
backup=$(mktemp -d /root/apexdock-v5-backup.XXXXXXXX)
echo "Backup: $backup"
cp -a "$web" "$backup/web.env"
cp -a "$worker" "$backup/worker.env"
files=(001.sql cli.js commerce.js engine.js identity.js package.json package-lock.json stage.html stage.js staging.js style.css vps.js worker.js)
extras=(fleet.js control5.js console.js console.css home.py)
mkdir "$backup/original"
for f in "${files[@]}" "${extras[@]}";do if [[ -f $app/$f ]];then cp -a "$app/$f" "$backup/original/";fi;done
install -d -m2750 -o apexworker -g apexdock /var/lib/apexdock5
install -d -m700 -o apexworker -g apexworker /var/lib/apexdock5/backups
rollback(){
 rc=$?
 trap - EXIT INT TERM
 set +e
 echo "Restoring previous panel from $backup"
 ctl stop web worker
 cp -a "$backup/original/." "$app/"
 cp -a "$backup/web.env" "$web"
 cp -a "$backup/worker.env" "$worker"
 if [[ -d $stage/previous-modules ]];then
 if [[ -d $app/node_modules ]];then mv "$app/node_modules" "$stage/failed-modules";fi
 mv "$stage/previous-modules" "$app/node_modules"
 fi
 ctl start worker web
 exit "$rc"
}
trap rollback EXIT
trap 'exit 1' INT TERM
ctl stop web worker
runuser -u postgres -- pg_dump -Fc apexdock > "$backup/db.dump"
pg_restore -l "$backup/db.dump" >/dev/null
mv "$app/node_modules" "$stage/previous-modules"
mv node_modules "$app/node_modules"
for f in "${files[@]}" "${extras[@]}";do install -m644 "$f" "$app/$f";done
cd "$app"
apexdock migrate
for f in "$worker" "$web";do printf '\nAPEX_V5=1\n' >> "$f";done
asworker node --env-file="$worker" vps.js doctor
ctl start worker
for i in {1..30};do if [[ -S /var/lib/apexdock5/control.sock ]] && runuser -u apexdock -- test -w /var/lib/apexdock5/control.sock;then break;fi;sleep 1;done
ctl start web
runuser -u apexdock -- node --input-type=module -e 'import {rpc} from "./control5.js";import {database} from "./commerce.js";import {loadEnvFile} from "node:process";loadEnvFile("/etc/apexdock-web/app.env");const db=database(process.env.DATABASE_URL);const {email}=(await db.query("SELECT email FROM accounts WHERE role=$1 LIMIT 1",["super"])).rows[0];const r=await rpc({email,p:{action:"locations"}});if(!r.places.length)throw Error("Locations missing");await db.close()'
curl -fsS http://127.0.0.1:7777/xterm.js -o /dev/null
apexdock status
trap - EXIT INT TERM
echo 'ApexDock v5 enabled. Sign in again and select Locations or open a running server console.'
exit 0
__V5__
