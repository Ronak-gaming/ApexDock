#!/usr/bin/env bash
# Sourced by install.sh after migration. No PID 1 changes.
phase 'Configuring private Supervisor instance'
install -d -m 700 /var/log/apexdock
install -d -m 750 -o root -g apexdock /etc/apexdock-web
install -m 640 -o root -g apexdock "$cfg/private.env" /etc/apexdock-web/app.env
cat > "$cfg/supervisor.conf" <<'CONF'
[unix_http_server]
file=/run/apexdock/control.sock
chmod=0600

[supervisord]
logfile=/var/log/apexdock/supervisor.log
logfile_maxbytes=5MB
logfile_backups=2
pidfile=/run/apexdock/supervisor.pid
childlogdir=/var/log/apexdock
umask=0077

[rpcinterface:supervisor]
supervisor.rpcinterface_factory=supervisor.rpcinterface:make_main_rpcinterface

[supervisorctl]
serverurl=unix:///run/apexdock/control.sock

[program:web]
directory=/opt/apexdock
user=apexdock
command=/opt/apexdock/runtime/bin/node --env-file=/etc/apexdock-web/app.env vps.js web
autorestart=true
startsecs=2
startretries=5
redirect_stderr=true
stdout_logfile=/var/log/apexdock/web.log
stdout_logfile_maxbytes=5MB
stdout_logfile_backups=2
CONF
if [[ $profile == remote ]];then
 install -m 640 -o root -g apexworker "$cfg/private.env" /etc/apexdock-worker/app.env
 install -m 640 -o root -g apexworker "$cfg/remote.env" /etc/apexdock-worker/remote.env
 runuser -u apexworker -- "$app/runtime/bin/node" --env-file=/etc/apexdock-worker/app.env --env-file=/etc/apexdock-worker/remote.env vps.js doctor
 cat >> "$cfg/supervisor.conf" <<'CONF'

[program:worker]
directory=/opt/apexdock
user=apexworker
command=/opt/apexdock/runtime/bin/node --env-file=/etc/apexdock-worker/app.env --env-file=/etc/apexdock-worker/remote.env vps.js worker
autorestart=true
startsecs=2
startretries=5
stopwaitsecs=90
redirect_stderr=true
stdout_logfile=/var/log/apexdock/worker.log
stdout_logfile_maxbytes=5MB
stdout_logfile_backups=2
CONF
fi
cat > "$app/control" <<'CONTROL'
#!/usr/bin/env bash
set -euo pipefail
cd /opt/apexdock
conf=/etc/apexdock/supervisor.conf
ctl(){ supervisorctl -c "$conf" "$@"; }
case "$1" in
 start)
  install -d -m 700 /run/apexdock
  if ! pg_ctlcluster --skip-systemctl-redirect 16 main status >/dev/null;then
   install -d -m 2775 -o postgres -g postgres /run/postgresql
   pg_ctlcluster --skip-systemctl-redirect 16 main start
  fi
  pg_isready -q
  if ! ctl pid >/dev/null 2>&1;then
   env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin HOME=/root /usr/bin/supervisord -c "$conf"
  else
   ctl start all
  fi
  curl --retry 10 --retry-connrefused --retry-delay 1 -fsS http://127.0.0.1:7777/healthz
  sleep 3
  ctl status
  ;;
 stop) ctl shutdown ;;
 restart) ctl restart all ;;
 status) pg_isready;ctl status;curl -fsS http://127.0.0.1:7777/healthz ;;
 logs) tail -n 60 /var/log/apexdock/*.log ;;
 *) exit 2;;
esac
CONTROL
chmod 755 "$app/control"
"$app/control" start 9>&-
touch "$state/complete"
echo "ApexDock $profile installed. Open $origin via your private tunnel or configured HTTPS proxy."
echo 'After a provider restart run: apexdock start'
