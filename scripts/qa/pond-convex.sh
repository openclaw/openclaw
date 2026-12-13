#!/usr/bin/env bash
# Bash 5.3+ can deadlock writing heredoc pipes on macOS before the reader starts.
if [[ ${OSTYPE:-} == darwin* && $BASH != /bin/bash ]] && ((BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 3))); then
  exec /bin/bash "$0" "$@"
fi

set -euo pipefail

lease=${1:?Usage: pond-convex.sh LEASE slack|discord|telegram [QA arguments]}
channel=${2:?Missing QA channel}
shift 2
if [[ ! ${OPENCLAW_QA_CONVEX_SECRET_CI:-} =~ ^oc-sent-v2[.][A-Za-z0-9_-]+[.]end$ ||
      ! ${HTTPS_PROXY:-} =~ ^http://openclaw:[A-Za-z0-9_-]+@127[.]0[.]0[.]1:[0-9]+/?$ ||
      ! ${OPENCLAW_QA_CONVEX_SITE_URL:-} =~ ^https://([a-z0-9-]+[.]convex[.]site)/?$ ]]; then
  echo 'Run from Gateway-hosted exec with a protected CI credential bound to the HTTPS Convex site.' >&2
  exit 2
fi
broker=${BASH_REMATCH[1]}
case $channel in
  discord|slack) route=(--allow "$broker" --profile "$channel") ;;
  telegram) route=(--allow "$broker,api.telegram.org") ;;
  *) echo 'Expected slack, discord, or telegram.' >&2; exit 2 ;;
esac
ca=$(node -p 'require("node:tls").getCACertificates("extra").join("\n")')
[[ -n $ca ]] || { echo 'Missing Gateway public CA bundle.' >&2; exit 2; }

export CRABBOX_ENV_ALLOW=OPENCLAW_QA_CONVEX_SITE_URL,OPENCLAW_QA_CONVEX_SECRET_CI
exec crabbox egress run --provider aws --id "$lease" "${route[@]}" \
  --upstream-proxy-env HTTPS_PROXY --no-sync --no-hydrate --script-stdin -- "$channel" "$@" <<REMOTE
#!/bin/bash
set -eu
umask 077
ca=\$(mktemp)
trap 'rm -f -- "\$ca"' EXIT
cat > "\$ca" <<'PUBLIC_CA'
$ca
PUBLIC_CA
unset HTTP_PROXY http_proxy ALL_PROXY all_proxy
export HTTPS_PROXY=http://127.0.0.1:3128 https_proxy=http://127.0.0.1:3128
export NO_PROXY=localhost,127.0.0.1,::1 no_proxy=localhost,127.0.0.1,::1
export NODE_USE_ENV_PROXY=1 NODE_EXTRA_CA_CERTS="\$ca"
pnpm openclaw qa "\$@" --credential-source convex --credential-role ci
REMOTE
