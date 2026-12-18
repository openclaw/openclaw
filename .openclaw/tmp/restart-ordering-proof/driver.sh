#!/usr/bin/env bash
set -euo pipefail
proof="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$proof/../../.." && pwd)"
cd "$root"
if test "$#" -ne 6 || test "${1:-}" != --base || test "${3:-}" != --head || test "${5:-}" != --prepared; then
  echo "Execution held: driver.sh --base <frozen-SHA> --head <frozen-SHA> --prepared <directory>" >&2
  exit 39
fi
base=$2
head=$4
[[ "$base" =~ ^[a-f0-9]{40}$ && "$head" =~ ^[a-f0-9]{40}$ ]] || exit 39
test "${RESTART_ORDERING_EXECUTION:-}" = authorized-frozen-pair || { echo "No allocation: parent execution instruction is still required"; exit 39; }
prepared=$(realpath "$6")
case "$prepared" in "$proof"/prepared-*) ;; *) exit 39;; esac
node --input-type=module - "$prepared" "$base" "$head" <<'CHECK'
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
const [dir,base,head]=process.argv.slice(2);
const p=JSON.parse(fs.readFileSync(path.join(dir,"preparation.json")));
const m=JSON.parse(fs.readFileSync(path.join(dir,"source-manifest.json")));
assert(p.base===base && p.head===head && m.before===base && m.after===head);
assert(p.status==="prepared-not-authorized-to-execute");
for(const [name,hash] of [["payload.sh",p.payloadSha256],["source-manifest.json",p.manifestSha256]])
 assert(createHash("sha256").update(fs.readFileSync(path.join(dir,name))).digest("hex")===hash,"Frozen bytes changed: "+name);
CHECK
test "$(git rev-parse HEAD)" = "$head"
git diff --quiet && git diff --cached --quiet
id=$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1])).id' "$prepared/source-manifest.json")
attempt=$(mktemp -d "$proof/execution-$id-XXXXXX")
printf 'ATTEMPT_DIR=%s\n' "$attempt"
{ printf '#!/usr/bin/env bash\nexport RESTART_ORDERING_EXECUTION=authorized-frozen-pair\n'; cat "$prepared/payload.sh"; } > "$attempt/authorized-payload.sh"
sha256sum "$attempt/authorized-payload.sh" > "$attempt/authorized-payload.sha256"
CRABBOX=$(command -v crabbox)
export CRABBOX
cleanup() {
  rc=$?
  trap - EXIT
  set +e
  node --input-type=module - "$attempt/remote-run.log" > "$attempt/owned-leases.txt" <<'LEASE'
import fs from "node:fs";
const file=process.argv[2];
if(!fs.existsSync(file))process.exit(2);
const ids=new Set();
function visit(x){if(typeof x==="string" && /^cbx_[a-z0-9]+$/.test(x))ids.add(x);else if(x&&typeof x==="object")Object.values(x).forEach(visit)}
for(const line of fs.readFileSync(file,"utf8").split("\n")){
 if(line.startsWith("{")){try{visit(JSON.parse(line))}catch{}}
 const match=line.match(/^(?:run details provider=aws|lease cleanup stopped=(?:true|false) policy=\S+|lease retained provider=aws|run summary) lease=(cbx_[a-z0-9]+)/);
 if(match)ids.add(match[1]);
}
if(!ids.size)process.exit(3);
for(const id of ids)console.log(id);
LEASE
  if test -s "$attempt/owned-leases.txt"; then
    while IFS= read -r lease; do
      "$CRABBOX" stop --provider aws --target linux --id "$lease" --wait > "$attempt/cleanup-$lease.log" 2>&1
      stopped=$?
      printf 'LEASE=%s\nBLOCKING_STOP_EXIT=%s\n' "$lease" "$stopped" >> "$attempt/result.txt"
      test "$stopped" -eq 0 || rc=1
    done < "$attempt/owned-leases.txt"
  else
    printf 'CLEANUP_UNVERIFIED_NO_EXACT_LEASE_ID\n' >> "$attempt/result.txt"
    rc=1
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
set +e
node scripts/crabbox-wrapper.mjs run --provider aws --target linux --pond restart-followup-ui-proof --label restart-durable-ordering-proof --ttl 70m --idle-timeout 15m --timing-json --stop-after always --download ".openclaw/tmp/restart-ordering-proof/$id-success.tgz=$attempt/artifacts-success.tgz" --download-on-failure ".openclaw/tmp/restart-ordering-proof/$id-failure.tgz=$attempt/artifacts-failure.tgz" --script "$attempt/authorized-payload.sh" > "$attempt/remote-run.log" 2>&1
rc=$?
set -e
printf 'WRAPPER_EXIT=%s\n' "$rc" > "$attempt/result.txt"
if test "$rc" -eq 0; then
  test -s "$attempt/artifacts-success.tgz" || rc=1
  tar -tzf "$attempt/artifacts-success.tgz" > "$attempt/archive-contents.txt" || rc=1
  sha256sum "$attempt/artifacts-success.tgz" > "$attempt/archive.sha256" || rc=1
elif test -s "$attempt/artifacts-failure.tgz"; then
  tar -tzf "$attempt/artifacts-failure.tgz" > "$attempt/archive-contents.txt" || true
  sha256sum "$attempt/artifacts-failure.tgz" > "$attempt/archive.sha256"
fi
exit "$rc"
