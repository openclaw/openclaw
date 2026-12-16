export const AGENT_GITHUB_SHIM = `#!/bin/sh
set +x
shim_dir=\${0%/*}
tool=\${0##*/}
family=GH_TOKEN
token=\${GH_TOKEN:-}
if [ -z "$token" ]; then
  family=GH_ENTERPRISE_TOKEN
  token=\${GH_ENTERPRISE_TOKEN:-}
fi
if [ -n "\${OPENCLAW_GITHUB_LAUNCH:-}" ] && [ -n "$token" ]; then
  selection=\${OPENCLAW_GITHUB_LAUNCH#*:}
  hosts=\${selection#*:}/hosts.yml
  section=
  current=
  if [ -f "$hosts" ] && [ ! -L "$hosts" ]; then
    while read -r key value; do
      case $key in
        "\${selection%%:*}:") section=1 ;;
        oauth_token:) [ -z "$section" ] || { current=$value; break; } ;;
      esac
    done 2>/dev/null < "$hosts"
  fi
  case $current in *[!A-Za-z0-9._-]*) current= ;; esac
  if [ "$current" != "$token" ] &&
     [ "$(printf %s "$token" | command -p cksum)" = "\${OPENCLAW_GITHUB_LAUNCH%%:*}" ]; then
    if [ -n "$current" ]; then
      export "$family=$current"
    else
      case "$tool $* " in
        gh\\ *|*\\ push\\ *|*\\ fetch\\ *|*\\ pull\\ *|*\\ clone\\ *|*\\ ls-remote\\ *)
          printf '%s\\n' "OpenClaw could not refresh this command's GitHub credential, so it is using the one it started with. If GitHub returns 401, reconnect GitHub Identity in Settings, then start this command again." >&2 ;;
      esac
    fi
  fi
fi
remaining=\${PATH-}:
PATH=
separator=
while [ -n "$remaining" ]; do
  entry=\${remaining%%:*}
  remaining=\${remaining#*:}
  if [ "$entry" != "$shim_dir" ]; then
    PATH=$PATH$separator$entry
    separator=:
  fi
done
export PATH
[ "\${BASH_ENV:-}" != "$shim_dir/bash-env" ] || unset BASH_ENV
exec "$tool" "$@"
`;
