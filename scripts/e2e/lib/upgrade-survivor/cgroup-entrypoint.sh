#!/usr/bin/env bash
set -euo pipefail


[ "$(cat /proc/self/cgroup)" = "0::/" ]
mount -o remount,rw /sys/fs/cgroup
mkdir /sys/fs/cgroup/openclaw-gateway.service
service_user=appuser
if [ "${OPENCLAW_UPGRADE_SURVIVOR_ROOT_MANAGED_VPS:-0}" = 1 ]; then
  service_user=root
fi
chown "$service_user" /sys/fs/cgroup/cgroup.procs /sys/fs/cgroup/openclaw-gateway.service/cgroup.procs
if [ -r /sys/module/apparmor/parameters/enabled ] && [ "$(cat /sys/module/apparmor/parameters/enabled)" = Y ]; then


  printf 'exec docker-default' > /proc/self/attr/exec
fi

exec setpriv --reuid="$service_user" --regid="$service_user" --init-groups \
  --bounding-set=-all --inh-caps=-all --ambient-caps=-all --no-new-privs bash -c '
set -euo pipefail
if [ -r /sys/module/apparmor/parameters/enabled ] && [ "$(cat /sys/module/apparmor/parameters/enabled)" = Y ]; then
  IFS= read -r profile < /proc/self/attr/current
  [ "$profile" = "docker-default (enforce)" ]
  printf "Survivor payload AppArmor: %s\n" "$profile"
fi
exec "$@"
' survivor-cgroup "$@"
