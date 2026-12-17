#!/bin/sh
set -eu
if [ -z "${APEX_KEY:-}" ]; then exec sleep infinity; fi
umask 077
mkdir -p /run/sshd
chmod 755 /run/sshd
host=/etc/apexkeys/host
if [ ! -f "$host" ];then ssh-keygen -q -N '' -t ed25519 -f "$host";fi
printf '%s\n' "$APEX_KEY" > /run/tenant.pub
chmod 644 /run/tenant.pub
unset APEX_KEY
exec /usr/sbin/sshd -D -e -f /dev/null -h "$host" -p 2222 -o AllowUsers=tenant -o AuthorizedKeysFile=/run/tenant.pub -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no -o PermitRootLogin=no -o DisableForwarding=yes -o PermitUserEnvironment=no -o UsePAM=no -o PidFile=/run/sshd.pid -o Subsystem="sftp internal-sftp"
