#!/bin/bash
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ! -d /opt/apexdock ]]
apt-get update -qq
apt-get install -y -qq supervisor postgresql-16
systemctl start postgresql
app=/opt/apexdock
cfg=/etc/apexdock
state=/var/lib/apexdock-installer
install -d -m755 "$app" "$app/runtime"
ln -s "$1" "$app/runtime/bin"
export PATH="$app/runtime/bin:$PATH"
install -d -m700 "$cfg" "$state" /run/apexdock /var/log/apexdock
for u in apexdock apexworker;do useradd --system --user-group --shell /usr/sbin/nologin --home-dir "$app" "$u";done
install -d -m750 -g apexdock /etc/apexdock-web
install -d -m750 -g apexworker /etc/apexdock-worker
cp previous/{*.js,*.json,001.sql,style.css,stage.html} "$app/"
pass=$(openssl rand -hex 18)
runuser -u postgres -- psql -v ON_ERROR_STOP=1 -c "create role apexdock login password '$pass'" -c 'create database apexdock owner apexdock'
docker pull debian:bookworm-slim
digest=$(docker inspect --format '{{index .RepoDigests 0}}' debian:bookworm-slim)
umask 077
cat > "$cfg/private.env" <<EOF
NODE_ENV=production
DATABASE_URL=postgresql://apexdock:$pass@127.0.0.1:5432/apexdock
PUBLIC_ORIGIN=http://localhost:7777
APEX_MANAGER=supervisor
APEX_HOST=docker
CPU_MILLI=1500
RAM_MIB=5120
DISK_GIB=30
IMAGE_MAP='{"Docker":{"Debian 12":"$digest"}}'
EOF
umask 022
install -m640 -g apexdock "$cfg/private.env" /etc/apexdock-web/app.env
install -m640 -g apexworker "$cfg/private.env" /etc/apexdock-worker/app.env
cat >/usr/local/bin/apexdock <<'EOF'
#!/bin/bash
cd /opt/apexdock
if [[ $1 == status ]];then supervisorctl -c /etc/apexdock/supervisor.conf status && curl -fsS http://127.0.0.1:7777/healthz;exit;fi
exec /opt/apexdock/runtime/bin/node --env-file=/etc/apexdock/private.env cli.js "$@"
EOF
chmod +x /usr/local/bin/apexdock
sed -n '/^\[unix_http_server\]/,/^CONF$/{ /^CONF$/!p; }' previous/portable.sh > "$cfg/supervisor.conf"
cat >>"$cfg/supervisor.conf" <<EOF
[program:worker]
directory=/opt/apexdock
command=/usr/bin/setpriv --reuid=apexworker --regid=apexworker --groups=docker --no-new-privs /opt/apexdock/runtime/bin/node --env-file=/etc/apexdock-worker/app.env vps.js worker
autorestart=true
startsecs=3
redirect_stderr=true
stdout_logfile=/var/log/apexdock/worker.log
EOF
(cd "$app";npm ci --omit=dev --ignore-scripts --no-fund --no-audit;apexdock migrate;apexdock plans:import plans.json
node --env-file=/etc/apexdock/private.env --input-type=module <<'JS'
import {database} from './commerce.js'
import {credentials} from './identity.js'
const db=database(process.env.DATABASE_URL)
await db.query("INSERT INTO accounts VALUES ('admin@example.test','super',$1)",[JSON.stringify(credentials('fixture-only-password'))])
await db.close()
JS
)
supervisord -c "$cfg/supervisor.conf"
sleep 5
apexdock status
bash upgrade-v5.sh <<< UPGRADE
