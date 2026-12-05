#!/usr/bin/env bash
set -euo pipefail
umask 077
mode=${1:?generate or replay}; version=${2:?published version}; archive=$(realpath -m "${3:?archive}")
[[ $version == 2026.12.2 && $(id -u) == 0 && -d /run/systemd/system && ! -e /.dockerenv ]]
root=$(pwd -P); harness=$root/scripts/e2e/lib/upgrade-survivor
case $mode in
  generate) [[ $# == 3 && ! -e $archive && ! -e $archive.sha256 ]] ;;
  replay) [[ $# == 5 ]]; candidate=$(realpath "$4"); evidence=$(realpath -m "$5"); mkdir -p "$evidence"; [[ $(sha256sum "$archive" | cut -d' ' -f1) == "$(cat "$archive.sha256")" ]] ;;
  *) exit 2 ;;
esac
user=oc-qa-upgrade; home=/home/$user; state=$home/.openclaw; prefix=$home/npm
[[ ! -e $home ]] && ! id "$user" &>/dev/null || { echo 'Disposable account already exists' >&2; exit 1; }
useradd --create-home --shell /bin/bash "$user"
pg=; temp=; registry_pid=
cleanup() {
  rc=$?; trap - EXIT; set +e
  if [[ -n $registry_pid ]]; then
    kill "$registry_pid" 2>/dev/null
    wait "$registry_pid" 2>/dev/null
  fi
  loginctl disable-linger "$user"; systemctl stop "user@$uid.service"
  loginctl terminate-user "$user" 2>/dev/null
  for ((i=0; i<100; i++)); do pgrep -u "$uid" >/dev/null || break; sleep 0.1; done
  userdel -r "$user" || rc=1
  if [[ -n $pg ]]; then docker rm -fv "$pg" >/dev/null || rc=1; fi
  [[ -z $temp ]] || rm -rf "$temp"; exit "$rc"
}
trap cleanup EXIT
start=$(date +%s%3N); uid=$(id -u "$user"); temp=$(mktemp -d); chmod 755 "$temp"
nodebin=$(command -v node)
install -d -m 755 "$temp/node_modules"
runtime=$(umask 022; "$nodebin" --input-type=module -e 'import {prepareNativeRuntimePath} from "./scripts/e2e/lib/upgrade-survivor/native-systemd-contract.mjs"; console.log(prepareNativeRuntimePath(process.argv[1]))' "$temp")
pg=$(docker run -d --rm -e POSTGRES_HOST_AUTH_METHOD=trust -p 127.0.0.1::5432 pgvector/pgvector:pg17@sha256:ac08538c6f8b9904c33c8224c5e5706dbe760aca29db1d096972b4052c22a75d)
port=$(docker port "$pg" 5432/tcp); [[ $port == 127.0.0.1:* ]]
for ((i=0; i<60; i++)); do docker exec "$pg" pg_isready -U postgres >/dev/null && break; sleep 1; done
dsn=postgresql://postgres@$port/postgres
docker exec "$pg" psql -U postgres -v ON_ERROR_STOP=1 -c 'CREATE ROLE qa_home_reader LOGIN; GRANT pg_read_all_data TO qa_home_reader; ALTER ROLE qa_home_reader SET default_transaction_read_only=on;' >/dev/null
if [[ $mode == generate ]]; then docker exec "$pg" psql -U postgres -v ON_ERROR_STOP=1 -c "CREATE EXTENSION unaccent; CREATE EXTENSION pg_trgm; CREATE EXTENSION vector;" >/dev/null; fi
as_user() { (cd "$home"; runuser -u "$user" -- env -i HOME="$home" USER="$user" LOGNAME="$user" PATH="$prefix/bin:$runtime" XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" OPENCLAW_DATABASE_DSN="$dsn" npm_config_prefix="$prefix" NPM_CONFIG_PREFIX="$prefix" OPENCLAW_CONFIG_PATH="$state/openclaw.json" OPENCLAW_STATE_DIR="$state" TMPDIR="$home/tmp" CI=1 "$@"); }
install -d -m 700 -o "$user" -g "$user" "$home/tmp"
loginctl enable-linger "$user"; systemctl start "user@$uid.service"; as_user systemctl --user import-environment OPENCLAW_DATABASE_DSN
as_user "$temp/npm" --version >/dev/null
as_user "$temp/npm" install --global --no-fund --no-audit "openclaw@$version" > "$temp/install.log" 2>&1 || { tail -20 "$temp/install.log"; exit 1; }
build=$prefix/lib/node_modules/openclaw/dist/build-info.json
jq -e --arg origin "$(jq -er --arg v "$version" '.releases[]|select(.version==$v)|.buildId' "$root/scripts/lib/update-compat-inventory.json")" --arg version "$version" '.version==$version and .buildId==$origin' "$build" >/dev/null
cli() { as_user "$prefix/bin/openclaw" "$@"; }
token=qa-stored-home-disposable; url=ws://127.0.0.1:18789
rpc() { cli gateway call "$1" --url "$url" --token "$token" --timeout 30000 --params "$2" --json; }
ready() { "$nodebin" "$harness/probe-gateway.mjs" --base-url http://127.0.0.1:18789 --path /readyz --expect ready --timeout-ms 120000 --out "$temp/ready.json" || { as_user systemctl --user show openclaw-gateway.service -p Result -p ExecMainStatus -p ActiveState -p ExecStart; journalctl --no-pager _UID="$uid" _SYSTEMD_USER_UNIT=openclaw-gateway.service -o cat | grep -Ei "error|failed|denied|missing|refused|stopped-writer|not found|cannot|not permitted" | tail -16; return 1; }; }
if [[ $mode == replay ]]; then
  as_user tar -xzf - --no-same-owner -C "$home" < "$archive"
  jq -e --argjson installed "$(cat "$build")" '.baseline.buildId==$installed.buildId and .baseline.version==$installed.version' "$home/witness.json" >/dev/null
  docker exec -i "$pg" pg_restore --exit-on-error --no-owner -U postgres -d postgres < "$home/agent.dump"
else
  cli config set database '{"engine":"sqlite","families":{"agent":{"engine":"postgres"}},"postgres":{"connection":{"source":"env","provider":"default","id":"OPENCLAW_DATABASE_DSN"}}}' --strict-json
  cli onboard --non-interactive --accept-risk --auth-choice skip --gateway-auth token --gateway-token "$token" --gateway-bind loopback --skip-daemon --skip-channels --skip-health --skip-ui --skip-skills --json >/dev/null
fi
cli gateway install --force --runtime node --port 18789 --token "$token" --json >/dev/null
ready; cli gateway probe --url "$url" --token "$token" --json > "$temp/before-probe.json"
jq -e --arg id "$(jq -r .buildId "$build")" --arg url "$url" '.targets[] | select(.url==$url) | .connect.ok and .server.buildId==$id' "$temp/before-probe.json" >/dev/null
session=agent:main:stored-home; marker='The archive retained the purple compass.'
check_data() {
  local schema store
  read -r schema store < <(as_user node --input-type=module -e '
    import assert from "node:assert/strict";
    import {DatabaseSync} from "node:sqlite";
    import {readFileSync} from "node:fs";
    const {jobId}=JSON.parse(readFileSync("witness.json"));
    const shared=new DatabaseSync(".openclaw/state/openclaw.sqlite",{readOnly:true});
    assert(shared.prepare("SELECT 1 FROM cron_jobs WHERE job_id=? AND enabled=0").get(jobId)); shared.close();
    const agent=new DatabaseSync(".openclaw/agents/main/agent/openclaw-agent.sqlite",{readOnly:true});
    const anchor=agent.prepare("SELECT engine,schema,store_id FROM openclaw_engine_anchor").get(); agent.close();
    assert.equal(anchor.engine,"postgres"); console.log(anchor.schema,anchor.store_id);')
  [[ $(docker exec -i "$pg" psql -XAtq -d postgres -U qa_home_reader -v ON_ERROR_STOP=1 -v schema="$schema" <<< 'SELECT store_id FROM :"schema".openclaw_schema_meta') == "$store" ]]
  rpc sessions.search '{"agentId":"main","sessionKeys":["agent:main:stored-home"],"query":"purple compass"}' | jq -er '.results | select(length == 1) | .[0].messageId' > "$temp/note-id"
  rpc chat.message.get "$(jq -nc --arg key "$session" --arg sid "$(jq -r .sessionId "$home/witness.json")" --arg id "$(cat "$temp/note-id")" '{agentId:"main",sessionKey:$key,sessionId:$sid,messageId:$id}')" | jq -e --arg marker "$marker" '.ok and .message.content[0].text==$marker' >/dev/null
  printf '%s\n' "$store" > "$temp/store-id"
  rpc chat.history '{"agentId":"main","sessionKey":"agent:main:stored-home","limit":10}' | jq -e --arg id "$(jq -r .sessionId "$home/witness.json")" --arg marker "$marker" '.sessionId==$id and (.messages|tostring|contains($marker))' >/dev/null
  rpc cron.list '{"includeDisabled":true}' | jq -e --arg id "$(jq -r .jobId "$home/witness.json")" '.jobs[]|select(.id==$id and .enabled==false and .name=="Stored home" and .payload.text=="Stored home")' >/dev/null
}
if [[ $mode == generate ]]; then
  session_id=$(rpc sessions.create '{"agentId":"main","key":"agent:main:stored-home"}' | jq -er '.sessionId')
  injected_id=$(rpc chat.inject "$(jq -nc --arg key "$session" --arg m "$marker" '{agentId:"main",sessionKey:$key,message:$m}')" | jq -er 'select(.ok).messageId')
  job_id=$(rpc cron.add '{"name":"Stored home","agentId":"main","enabled":false,"schedule":{"kind":"every","everyMs":86400000},"sessionTarget":"main","wakeMode":"now","payload":{"kind":"systemEvent","text":"Stored home"}}' | jq -er .id)
  jq -n --argjson baseline "$(cat "$build")" --arg job "$job_id" --arg session "$session_id" '{baseline:$baseline,jobId:$job,sessionId:$session}' | as_user tee "$home/witness.json" >/dev/null
  check_data
  [[ $(cat "$temp/note-id") == "$injected_id" ]]
  as_user tee "$home/note-id" < "$temp/note-id" >/dev/null
  as_user systemctl --user stop openclaw-gateway.service
  docker exec "$pg" pg_dump -Fc --no-owner -U postgres postgres | as_user tee "$home/agent.dump" >/dev/null
  mkdir -p "$(dirname "$archive")"; as_user tar -czf - -C "$home" .openclaw witness.json note-id agent.dump > "$archive.pending"
  mv "$archive.pending" "$archive"; sha256sum "$archive" | cut -d' ' -f1 > "$archive.sha256"
  chown --reference="$(dirname "$archive")" "$archive" "$archive.sha256"
  printf 'Generated release-made home %s sha256=%s\n' "$version" "$(cat "$archive.sha256")"; exit 0
fi
check_data; cp "$temp/store-id" "$temp/old-store-id"; cmp "$home/note-id" "$temp/note-id"; install -m 600 -o "$user" -g "$user" "$candidate" "$home/candidate.tgz"
tar -xOf "$candidate" package/dist/build-info.json > "$evidence/candidate.json"
candidate_env=()
if [[ -n ${OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR:-} ]]; then
  jq -e --arg sha "${OPENCLAW_DOCKER_E2E_SELECTED_SHA:?missing candidate source SHA}" \
    --arg version "${OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_CANDIDATE_VERSION:?missing candidate version}" \
    '.commit == $sha and .version == $version' "$evidence/candidate.json" >/dev/null
  source "$root/scripts/e2e/lib/prepublish-plugin-registry.sh"
  OPENCLAW_NPM_REGISTRY_BIND_HOST=127.0.0.1 openclaw_prepublish_plugin_registry_start_mounted \
    "$temp/candidate-registry" registry_pid '[]'
  candidate_env=(NPM_CONFIG_REGISTRY="$NPM_CONFIG_REGISTRY" npm_config_registry="$NPM_CONFIG_REGISTRY")
fi
update_started=$(date +%s); update_rc=0
as_user env "${candidate_env[@]}" "$prefix/bin/openclaw" update --yes --no-restart \
  --tag "$home/candidate.tgz" --timeout 600 --json > "$evidence/update.json" || update_rc=$?
jq -c '{runId,status,phase,reason,steps:[.steps[]?|{step,status,exitCode,failureFacts,detail}]}' "$evidence/update.json"
if ((update_rc)) || [[ ! -s $state/git-install/releases/.trial ]]; then
  echo 'Updater did not publish a pending trial.' >&2
  exit 2
fi
trial=$state/git-install/releases/.trial
run_id=$(jq -er '.runId // .run.runId' "$evidence/update.json")
jq -e --arg id "$run_id" '.runId==$id and .phase=="pending"' "$trial" >/dev/null
as_user systemctl --user restart openclaw-gateway.service || :
for ((i=0; i<240; i++)); do
  if jq -e --arg id "$run_id" '.runId==$id and (.phase=="rolled-back" or .phase=="committed")' "$trial" >/dev/null 2>&1; then break; fi
  sleep 1
done
jq -e --arg id "$run_id" '.runId==$id' "$trial" > /dev/null; cp "$trial" "$evidence/trial.json"
ready; cli gateway probe --url "$url" --token "$token" --json > "$evidence/probe.json"; check_data; cmp "$temp/store-id" "$temp/old-store-id"; cmp "$home/note-id" "$temp/note-id"
journalctl --no-pager --since "@$update_started" _UID="$uid" _SYSTEMD_USER_UNIT=openclaw-gateway.service | grep -E 'stopped-writer maintenance|hasLegacyStateSources|new build failed to start' > "$evidence/failure-signatures.txt" || :
expected=$(jq -er .buildId "$evidence/candidate.json"); serving=$(jq -er --arg url "$url" '.targets[]|select(.url==$url and .connect.ok)|.server.buildId' "$evidence/probe.json")
jq -n --arg archive "$(cat "$archive.sha256")" --arg package "$(sha256sum < "$candidate" | cut -d' ' -f1)" --argjson origin "$(jq .baseline "$home/witness.json")" --argjson updateExit "$update_rc" --arg run "$run_id" --arg phase "$(jq -r .phase "$trial")" --arg expected "$expected" --arg serving "$serving" --argjson ms "$(( $(date +%s%3N) - start ))" '{homeSha256:$archive,candidateSha256:$package,origin:$origin,runId:$run,updateExit:$updateExit,phase:$phase,expectedBuild:$expected,servingBuild:$serving,contentRetained:true,elapsedMs:$ms}' > "$evidence/summary.json"
chmod 755 "$evidence"; chmod 644 "$evidence/summary.json"
printf 'Home %s, update run %s: %s, serving %s, expected %s, transcript and disabled job retained\n' "$(cat "$archive.sha256")" "$run_id" "$(jq -r .phase "$trial")" "$serving" "$expected"
"$nodebin" --input-type=module -e 'import fs from "node:fs"; import {assertServingUpdate} from "./extensions/qa-lab/update-oracle.ts"; const [candidate, serving, trial] = process.argv.slice(1); assertServingUpdate(candidate, serving, JSON.parse(fs.readFileSync(trial)));' "$expected" "$serving" "$trial"

exit "$update_rc"
