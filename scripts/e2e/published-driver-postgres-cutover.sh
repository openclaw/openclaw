#!/usr/bin/env bash
set -euo pipefail

die() { printf '%s\n' "$*" >&2; exit 1; }
[[ $# == 5 ]] || die 'usage: published-driver-postgres-cutover.sh SOURCE_DIR T.tgz SHA256 SOURCE_COMMIT NEW_EVIDENCE_DIR'
ROOT_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
kit="$ROOT_DIR/scripts/e2e/lib/upgrade-survivor/postgres-cutover"
source_dir=$(realpath "$1")
[[ -f "$2" && ! -L "$2" ]] || die 'invalid cutover archive'
archive=$(realpath "$2")
export CUTOVER_T_SHA256="$3" CUTOVER_T_COMMIT="$4"
[[ "$3" =~ ^[0-9a-f]{64}$ && "$4" =~ ^[0-9a-f]{40}$ ]] || die 'invalid cutover seal'
[[ "${CUTOVER_ARTIFACT_ID:-}" =~ ^[1-9][0-9]*$ && "${CUTOVER_ARTIFACT_RUN_ID:-}" =~ ^[1-9][0-9]*$ ]] || die 'invalid producer artifact or run ID'
digest=$(sha256sum "$archive"); [[ ${digest%% *} == "$3" ]] || die 'cutover archive checksum mismatch'
read_package_metadata() {
  tar -xOf "$archive" "$1" 2>/dev/null | python3 -c '
import json, sys
def invalid_constant(_):
    raise ValueError()
limit = int(sys.argv[1])
data = sys.stdin.buffer.read(limit + 1)
if len(data) > limit:
    sys.exit(1)
metadata = json.loads(data.decode("utf-8"), parse_constant=invalid_constant)
if not isinstance(metadata, dict):
    sys.exit(1)
if len(sys.argv) == 3:
    if metadata.get("name") != "openclaw" or metadata.get("version") != sys.argv[2]:
        sys.exit(1)
    versions = metadata["openclaw"]["schemaVersions"]
    schemas = {key: versions[key] for key in ("state", "agent")}
    if not all(type(v) is int and 0 < v < 2**53 - 1 for v in schemas.values()):
        sys.exit(1)
    print(json.dumps(schemas))
else:
    sys.stdout.buffer.write(data)
' "${@:2}" 2>/dev/null
}
build=$(read_package_metadata package/dist/build-info.json 16384) || die 'invalid or oversized cutover build metadata'
manifest="$(dirname "$archive")/install-smoke-candidate-payload.json"
manifest_sha=${CUTOVER_MANIFEST_SHA256:-}
producer_harness=""
producer_attempt=""
producer_job=""
producer_digest=""
source_archive_sha=""
if [[ -n "$manifest_sha" || -e "$manifest" || -L "$manifest" ]]; then
  [[ "$manifest_sha" =~ ^[0-9a-f]{64}$ ]] || die 'producer manifest digest required'
  [[ -f "$manifest" && ! -L "$manifest" && "${archive##*/}" == candidate.tgz ]] || die 'invalid install-smoke payload'
  source_archive_sha=$(python3 -B "$kit/render.py" producer-source-sha "$manifest" "$manifest_sha")
  binding=${CUTOVER_PRODUCER_BINDING:-}
  [[ -n "$binding" && ${#binding} -le 1024 ]] || die 'missing authenticated Install Smoke producer'
  fields=$(jq -ser --arg repo "${CUTOVER_REPOSITORY:?missing repository}" --arg source "$CUTOVER_T_COMMIT" \
    --arg artifact "$CUTOVER_ARTIFACT_ID" --arg run "$CUTOVER_ARTIFACT_RUN_ID" '
    select(length==1) | .[0] | select(.repository==$repo and $repo=="openclaw/openclaw" and
      .source==$source and .artifactId==$artifact and .runId==$run and
      (.attempt | test("\\A[1-9][0-9]*\\z")) and (.jobId | test("\\A[1-9][0-9]*\\z")) and
      (.harnessSha | test("\\A[0-9a-f]{40}\\z")) and (.artifactDigest | test("\\Asha256:[0-9a-f]{64}\\z"))) |
    [.harnessSha,.attempt,.jobId,.artifactDigest] | @tsv' <<<"$binding" 2>/dev/null) || die 'invalid authenticated Install Smoke producer'
  IFS=$'\t' read -r producer_harness producer_attempt producer_job producer_digest <<<"$fields"
  version=$(jq -er '.version' <<<"$build")
  node "$ROOT_DIR/scripts/install-smoke-candidate-payload.mts" verify \
    --payload-dir "$(dirname "$archive")" --repository "${CUTOVER_REPOSITORY:?missing repository}" \
    --target-sha "$CUTOVER_T_COMMIT" --harness-repository "$CUTOVER_REPOSITORY" --harness-sha "$producer_harness" \
    --run-id "$CUTOVER_ARTIFACT_RUN_ID" --run-attempt "$producer_attempt" --package-version "$version" \
    --manifest-sha256 "$manifest_sha" --source-archive-sha256 "$source_archive_sha" >/dev/null
fi
jq -e --arg sha "$4" --arg seal "$manifest_sha" \
  'has("commit") and (.commit == $sha or (.commit == null and $seal != ""))' <<<"$build" >/dev/null || die 'cutover archive source mismatch'
jq -e '.buildId | type == "string" and test("\\A[A-Za-z0-9._-]{1,96}\\z")' <<<"$build" >/dev/null || die 'cutover archive build ID missing'
[[ $(git -C "$source_dir" rev-parse HEAD) == "$4" ]] || die 'cutover checkout source mismatch'
source_status=$(git -C "$source_dir" status --porcelain --untracked-files=normal)
[[ -z "$source_status" ]] || die 'cutover source is not clean'
[[ -f "$source_dir/package.json" && ! -L "$source_dir/package.json" ]] || die 'invalid cutover source package metadata'
read -r source_mode source_bytes < <(git -C "$source_dir" ls-tree --format='%(objectmode) %(objectsize)' "$4" -- package.json) ||
  die 'missing cutover source package metadata'
[[ "$source_mode" =~ ^100(644|755)$ && "$source_bytes" =~ ^[1-9][0-9]{0,6}$ ]] && (( source_bytes <= 1048576 )) ||
  die 'invalid or oversized cutover source package metadata'
version=$(git -C "$source_dir" cat-file blob "$4:package.json" |
  jq -ser 'select(length == 1) | .[0].version | select(type == "string" and length <= 96 and test("\\A[0-9]+[.][0-9]+[.][0-9]+(-[A-Za-z0-9_.-]+)?\\z"))') || die 'invalid cutover source package version'
schemas=$(read_package_metadata package/package.json 1048576 "$version") || die 'invalid or oversized cutover package metadata, or package/source version mismatch'
jq -e --arg version "$version" '.version==$version' <<<"$build" >/dev/null || die 'cutover build/source version mismatch'
[[ $(uname -s) == Linux ]] || die 'Linux Docker runner required'

harness=$(git -C "$ROOT_DIR" rev-parse HEAD)
[[ "${CUTOVER_HARNESS_SHA:?missing harness commit}" == "$harness" ]] || die 'cutover harness revision mismatch'
mkdir -m 700 "$5"
out=$(realpath "$5")
work="$out/private"
public="$out/public"
mkdir -m 700 "$work" "$public"
jq -n --argjson build "$build" --arg sha "$CUTOVER_T_SHA256" --arg source "$CUTOVER_T_COMMIT" \
  --arg harness "$harness" --arg producerHarness "$producer_harness" --arg attempt "$producer_attempt" \
  --arg repo "${CUTOVER_REPOSITORY:-}" --arg manifest "$manifest_sha" --arg sourceArchive "$source_archive_sha" \
  --arg artifact "${CUTOVER_ARTIFACT_ID:-}" --arg run "${CUTOVER_ARTIFACT_RUN_ID:-}" --arg job "$producer_job" --arg outerDigest "$producer_digest" \
  '{repository:$repo,source:$source,packageCommit:$build.commit,buildId:$build.buildId,version:$build.version,
    tSha256:$sha,harness:$harness,producerHarness:$producerHarness,producerAttempt:$attempt,producerRun:$run,producerJob:$job,producerArtifactDigest:$outerDigest,
    artifactId:$artifact,manifestSha256:$manifest,sourceArchiveSha256:$sourceArchive}' >"$public/admission.json"
chmod 644 "$public/admission.json"
# shellcheck source=scripts/lib/docker-e2e-image.sh
source "$ROOT_DIR/scripts/lib/docker-e2e-image.sh"
export DOCKER_E2E_HARNESS_ROOT_DIR="$ROOT_DIR"
nonce=$(tr -d '-' </proc/sys/kernel/random/uuid)
if [[ "${MEASUREMENT_INPUTS_ONLY:-}" == 1 ]]; then
  [[ "${MEASUREMENT_NONCE:-}" =~ ^[a-f0-9]{32}$ ]] || die 'missing measurement ownership'
  nonce=$MEASUREMENT_NONCE
fi
label="org.openclaw.cutover=$nonce"
tag="openclaw-cutover-bare:$nonce"
pg='pgvector/pgvector:pg17@sha256:ac08538c6f8b9904c33c8224c5e5706dbe760aca29db1d096972b4052c22a75d'
owned_image=false

clean_resources() {
  local ids networks cid net left
  ids=$(docker_e2e_docker_cmd ps -aq --no-trunc --filter "label=$label") || return 1
  for cid in $ids; do docker_e2e_docker_cmd rm -fv "$cid" >/dev/null || return 1; done
  networks=$(docker_e2e_docker_cmd network ls --no-trunc -q --filter "label=$label") || return 1
  for net in $networks; do docker_e2e_docker_cmd network rm "$net" >/dev/null || return 1; done
  left=$(docker_e2e_docker_cmd ps -aq --no-trunc --filter "label=$label") || return 1
  [[ -z "$left" ]] || return 1
  left=$(docker_e2e_docker_cmd network ls -q --filter "label=$label") || return 1
  [[ -z "$left" ]]
}

stage='prepare-runner'
active_mode=setup

driver_phase() {
  local file="$work/$active_mode/phase.txt" name bytes
  if [[ -f "$file" && ! -L "$file" && -r "$file" ]] && bytes=$(stat -c %s -- "$file") &&
    (( bytes > 0 && bytes <= 64 )) && IFS= read -r -n 64 name <"$file"; then
    case "$name" in
      app-entry|driver-inputs|install-driver|installed-identity|postgres-fresh|fixture|seed-state|install-service|before-ready|gateway-before|before-build|seed-ack|seed-read|prepare-target|prepare|during-capture-read|after-capture-build|after-capture-pid|after-capture-read|after-capture-ack|after-capture-reread|ack-pid|activate|rollback-ready|rollback-build|rollback-pid|rollback-read|rollback-workspace-read|ledger|recorded-run|restored-write|restored-reread|stop-service|assertions)
        if cmp -s -- "$file" <(printf '%s\n' "$name"); then printf '%s' "$name"; return 0; fi ;;
    esac
  fi
  printf 'unknown'
}

driver_observations() {
  python3 - "$work/$active_mode" "$work/$active_mode.cid" <<'PYOBS'
import json, os, re, stat, sys
from pathlib import Path
root, cid = map(Path, sys.argv[1:])
def regular(file):
    try:
        return stat.S_ISREG(os.lstat(file).st_mode)
    except FileNotFoundError:
        return False
valid_id = False
if regular(cid):
    with cid.open("rb") as stream:
        valid_id = re.fullmatch(rb"[0-9a-f]{64}\n?", stream.read(66)) is not None
observations = {
    "containerIdValid": valid_id,
    "phaseFilePresent": regular(root / "phase.txt"),
    "stateBeforePresent": regular(root / "state-before.json"),
    "captureRpcOutputPresent": regular(root / "during-capture-read.stdout"),
}
def unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError()
    return obj

def receipt(name):
    try:
        fd = os.open(root / name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(fd)
            if stat.S_ISREG(info.st_mode) and 0 < info.st_size <= 512:
                data = stream.read(513)
                if len(data) == info.st_size:
                    obj = json.loads(data, object_pairs_hook=unique)
                    if isinstance(obj, dict):
                        return obj
    except (OSError, ValueError, TypeError, RecursionError):
        pass
    return {}

def valid_location(obj, sources):
    return (set(obj) == {"source", "line", "column"} and obj["source"] in sources and
            all(type(obj[k]) is int and 1 <= obj[k] <= 999999 for k in ("line", "column")))

location = receipt("failure-location.json")
if valid_location(location, ("driver", "qualify", "observe")):
    observations["failureLocation"] = location

run = receipt("during-capture-rpc.json").get("runId")
if isinstance(run, str) and re.fullmatch(r"[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}", run):
    attempts = []
    for n in (1, 2):
        hook = receipt(f"witness-hook-{n}.json")
        if (set(hook) != {"runId", "pid"} or hook["runId"] != run or
                type(hook["pid"]) is not int or not 2 <= hook["pid"] <= 4194304):
            continue
        item = {"attempt": n, "hookEntered": True}
        fault = receipt(f"witness-fault-{n}.json")
        pid = fault.pop("pid", None)
        if type(pid) is int and pid == hook["pid"] and valid_location(fault, ("observe",)):
            item["failureLocation"] = fault
        attempts.append(item)
    if attempts:
        observations["witnessAttempts"] = attempts
print(json.dumps(observations))
PYOBS
}

write_failure() {
  local observations
  observations=$(driver_observations 2>/dev/null) || observations='{"containerIdValid":null,"phaseFilePresent":null,"stateBeforePresent":null,"captureRpcOutputPresent":null}'
  jq -n --arg stage "$stage" --arg mode "$active_mode" --arg phase "$2" --argjson rc "$1" --argjson observations "$observations" \
    '{stage:$stage,mode:$mode,phase:$phase,exitCode:$rc,observations:($observations | del(.failureLocation))} +
      (if $observations.failureLocation then {failureLocation:$observations.failureLocation} else {} end)' >"$work/wrapper-failure.json" &&
    mv -fT -- "$work/wrapper-failure.json" "$public/failure.json"
}

finish() {
  local rc=$? cleanup=true images phase=unknown
  trap - EXIT INT TERM HUP
  if (( rc != 0 )); then
    write_failure "$rc" unknown || :
    if [[ "$stage" == installed-driver ]]; then
      (python3 -IB "$kit/render.py" public-witness-views "$work/$active_mode" "$active_mode" >"$work/witness-views.tmp" &&
        mv -fT -- "$work/witness-views.tmp" "$public/witness-views.json") 2>/dev/null || :
    fi
  fi
  clean_resources || cleanup=false
  if [[ "$owned_image" == true ]]; then
    images=$(docker_e2e_docker_cmd image ls -q --filter "reference=$tag") || cleanup=false
    if [[ -n "$images" ]]; then docker_e2e_docker_cmd image rm "$tag" >/dev/null || cleanup=false; fi
    images=$(docker_e2e_docker_cmd image ls -q --filter "reference=$tag") || cleanup=false
    [[ -z "$images" ]] || cleanup=false
  fi
  jq -n --argjson rc "$rc" --argjson cleaned "$cleanup" \
    '{exitCode:$rc, resourcesAbsent:$cleaned}' >"$public/cleanup.json" || exit 1
  if [[ "$rc" == 0 && "$cleanup" != true ]]; then rc=1; stage=cleanup; fi
  if [[ "$rc" != 0 ]]; then
    if [[ "$cleanup" == true && "$stage" == installed-driver ]]; then phase=$(driver_phase) || phase=unknown; fi
    if [[ "$phase" != unknown || ! -s "$public/failure.json" ]]; then write_failure "$rc" "$phase" || :; fi
  fi
  exit "$rc"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

python3 -B "$kit/render.py" "$ROOT_DIR" "$work/projected"
mkdir -m 1777 "$work/inputs"
chmod 755 "$work/projected"
chmod 644 "$work/projected/"*.mjs
image_list=$(docker_e2e_docker_cmd image ls -q --filter "reference=$tag")
[[ -z "$image_list" ]] || die 'cutover image tag collision'
owned_image=true
if [[ -n "${MEASUREMENT_INPUTS_ONLY:-}" ]]; then
  [[ "$MEASUREMENT_INPUTS_ONLY" == 1 && -n "$manifest_sha" && "$producer_digest" == sha256:* ]] || die 'missing measurement package admission'
  bare=${MEASUREMENT_BARE_IMAGE:?}; pg_id=${MEASUREMENT_PG_IMAGE:?}
  [[ "$bare" =~ ^sha256:[0-9a-f]{64}$ && "$pg_id" =~ ^sha256:[0-9a-f]{64}$ ]] || die 'invalid measurement images'
  [[ $(docker_e2e_docker_cmd image inspect --format '{{.Id}}' "$bare") == "$bare" &&
     $(docker_e2e_docker_cmd image inspect --format '{{.Id}}' "$pg") == "$pg_id" ]] || die 'measurement image identity mismatch'
else
  stage='bare-image'
  OPENCLAW_SKIP_DOCKER_BUILD=0 docker_e2e_build_or_reuse "$tag" postgres-cutover "$ROOT_DIR/scripts/e2e/Dockerfile" "$ROOT_DIR" bare >"$work/bare-build.log" 2>&1
  bare=$(docker_e2e_docker_cmd image inspect --format '{{.Id}}' "$tag")
  stage='postgres-image'
  docker_e2e_docker_cmd pull "$pg" >"$work/postgres-pull.log" 2>&1
  pg_id=$(docker_e2e_docker_cmd image inspect --format '{{.Id}}' "$pg")
fi
stage='successor-build'
docker_e2e_docker_run_cmd run --rm --init --label "$label" --cap-drop ALL --security-opt=no-new-privileges \
  --env CI=true --env GIT_CONFIG_COUNT=1 --env GIT_CONFIG_KEY_0=safe.directory --env GIT_CONFIG_VALUE_0=/source \
  -v "$source_dir:/source:ro" -v "$archive:/inputs/t.tgz:ro" -v "$public/admission.json:/inputs/admission.json:ro" -v "$work/projected:/projected:ro" \
  -v "$work/inputs:/output" "$bare" node /projected/release-fixture.mjs /source /inputs/t.tgz /output >"$work/successor-build.log" 2>&1
for output in next.tgz fixture.json; do
  [[ ! -L "$work/inputs/$output" && -f "$work/inputs/$output" ]] || die "invalid cutover successor output: $output"
done
builds=$(git -C "$source_dir" show "$CUTOVER_T_COMMIT:src/state/postgres-schema.generated/state.postgres.sql" |
  python3 -B "$kit/render.py" public-builds "$public/admission.json" "$schemas" "$work/inputs/fixture.json")
read -r CUTOVER_NEXT_SHA256 _ < <(sha256sum "$work/inputs/next.tgz"); export CUTOVER_NEXT_SHA256
jq -n --arg harness "$harness" --arg source "$CUTOVER_T_COMMIT" --arg t "$CUTOVER_T_SHA256" \
  --arg n "$CUTOVER_NEXT_SHA256" --arg bare "$bare" --arg pg "$pg_id" --arg pgRef "$pg" \
  --arg artifact "${CUTOVER_ARTIFACT_ID:-}" --arg run "${CUTOVER_ARTIFACT_RUN_ID:-}" \
  --argjson builds "$builds" \
  '{harness:$harness,source:$source,tSha256:$t,successorSha256:$n,bareImage:$bare,pgImage:$pg,pgDigest:$pgRef,artifactId:$artifact,producerRun:$run,builds:$builds}' >"$public/provenance.json"
chmod 644 "$public/provenance.json"

if [[ "${MEASUREMENT_INPUTS_ONLY:-}" == 1 ]]; then exit 0; fi

for CUTOVER_MODE in reuse recapture; do
  active_mode=$CUTOVER_MODE
  stage='postgres-setup'
  export CUTOVER_MODE
  raw="$work/$CUTOVER_MODE"; mkdir -m 1777 "$raw"
  record="$public/$CUTOVER_MODE"; mkdir -m 700 "$record"
  net=$(docker_e2e_docker_cmd network create --label "$label" "cutover-$nonce-$CUTOVER_MODE")
  db="cutover_${CUTOVER_MODE}_${nonce:0:12}"
  # shellcheck disable=SC2016
  cid=$(docker_e2e_docker_cmd create --init --label "$label" --network "$net" --network-alias cutover-pg \
    --user postgres --cap-drop ALL --security-opt=no-new-privileges \
    --tmpfs /var/lib/postgresql/data:rw,mode=1777 --entrypoint bash "$pg_id" -euc '
      export PGDATA=/var/lib/postgresql/data/cluster
      initdb --encoding=UTF8 --auth-local=peer --auth-host=reject >/dev/null
      printf "local all postgres peer\nhost %s %s all trust\nhost all all all reject\n" "$1" "$1" > "$PGDATA/pg_hba.conf"
      exec postgres -k /tmp -c listen_addresses="*"
    ' init "$db")
  docker_e2e_docker_cmd inspect "$cid" | jq -e '
    .[0] | (.HostConfig.PortBindings | length == 0) and
    (all(.Mounts[]?; .Type != "volume" and .Type != "bind")) and
    (.HostConfig.Tmpfs | has("/var/lib/postgresql/data"))' >/dev/null
  docker_e2e_docker_cmd start "$cid" >/dev/null
  control=(exec --user postgres "$cid" psql -X -h /tmp -U postgres -v ON_ERROR_STOP=1)
  deadline=$(( SECONDS + 90 ))
  until docker_e2e_docker_cmd exec --user postgres "$cid" pg_isready -q -h /tmp; do
    (( SECONDS < deadline )) || die 'private PostgreSQL did not become ready'
    sleep 1
  done
  docker_e2e_docker_cmd "${control[@]}" -c "CREATE ROLE $db LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS"
  docker_e2e_docker_cmd "${control[@]}" -c "CREATE DATABASE $db OWNER $db"
  docker_e2e_docker_cmd "${control[@]}" -d "$db" -c 'CREATE EXTENSION unaccent; CREATE EXTENSION pg_trgm; CREATE EXTENSION vector;'
  export OPENCLAW_UPGRADE_TEST_POSTGRES_DSN="postgresql://$db@cutover-pg:5432/$db"
  export CELL_DEADLINE_EPOCH_SECONDS=$(( $(date +%s) + 1500 ))
  DOCKER_E2E_CONTAINER_CIDFILE="$work/$CUTOVER_MODE.cid"
  stage='installed-driver'
  # shellcheck disable=SC2016
  OPENCLAW_DOCKER_E2E_RUN_TIMEOUT=1560s docker_e2e_run_with_harness --init --label "$label" --network "$net" \
    --cap-drop ALL --security-opt=no-new-privileges \
    -e CELL_DEADLINE_EPOCH_SECONDS -e CUTOVER_MODE -e CUTOVER_T_SHA256 -e CUTOVER_T_COMMIT \
    -e CUTOVER_NEXT_SHA256 -e OPENCLAW_UPGRADE_TEST_POSTGRES_DSN \
    -v "$kit:/proof:ro" -v "$archive:/inputs/t.tgz:ro" -v "$public/admission.json:/inputs/admission.json:ro" \
    -v "$work/inputs/next.tgz:/inputs/next.tgz:ro" -v "$public/provenance.json:/inputs/provenance.json:ro" \
    -v "$work/projected/published-driver.mjs:/app/scripts/e2e/lib/upgrade-survivor/published-driver.mjs:ro" \
    -v "$raw:/tmp/cutover-evidence" "$bare" bash -euc '
      umask 022
      printf "app-entry\n" >/tmp/cutover-evidence/phase.txt
      node scripts/e2e/lib/upgrade-survivor/published-driver.mjs /inputs/next.tgz /tmp/cutover-evidence "$1" || {
        rc=$?
        python3 -IB /proof/render.py app-witness-view /tmp/cutover-evidence >/dev/null 2>&1 || :
        exit "$rc"
      }
      cd /tmp/cutover-evidence
      for f in migration-*.json state-before.json pre-activation.json captured.json state-restored.json product-evidence.json stop-service-exit.json; do
        [[ -f "$f" && ! -L "$f" ]] && chmod 644 "$f" || exit 1
      done
    ' cutover "$version" >"$work/$CUTOVER_MODE.log" 2>&1
  stage='verify-receipts'
  [[ ! -e "$raw/failure.json" && ! -L "$raw/failure.json" &&
     ! -e "$raw/retained-runtime.json" && ! -L "$raw/retained-runtime.json" ]] || die 'service cleanup incomplete'
  staged="$work/validated-$CUTOVER_MODE"
  mkdir -m 700 "$staged"
  app=$(python3 -B "$kit/render.py" public-receipts "$raw" "$CUTOVER_MODE" "$builds" "$staged" "$DOCKER_E2E_CONTAINER_CIDFILE")
  stage=cleanup
  [[ "$cid" =~ ^[0-9a-f]{64}$ && "$app" =~ ^[0-9a-f]{64}$ && "$net" =~ ^[0-9a-f]{64}$ ]] || die 'missing container or network identity'
  clean_resources
  for id in "$cid" "$app"; do
    left=$(docker_e2e_docker_cmd ps -aq --no-trunc --filter "id=$id")
    [[ -z "$left" ]] || die 'fixture container remains after cleanup'
  done
  left=$(docker_e2e_docker_cmd network ls -q --filter "id=$net")
  [[ -z "$left" ]] || die 'fixture network remains after cleanup'
  jq -n --arg pg "$cid" --arg net "$net" --arg app "$app" \
    '{serviceStopped:true,containersAbsent:true,networkAbsent:true,pgData:"tmpfs",pg:$pg,network:$net,app:$app}' >"$staged/cleanup.json"
  mv -T -- "$staged" "$record"
done
