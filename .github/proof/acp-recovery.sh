#!/usr/bin/env bash
set -euo pipefail
repo="$PWD"
scratch="$(mktemp -d)"
evidence="$repo/.openclaw/proof/acp"
base=491fb512b5cd97193fa775c1ab447ccacaf5fb8c
candidate=c84e5b6367732373dc73939312fc5779f4327c01
helper="$HOME/.local/bin/openclaw-testbox-env"
module="$repo/extensions/acpx/node_modules/acpx"
mkdir -p "$evidence"
cleanup() {
  result=$?
  if test -L "$scratch/original-module" || test -e "$scratch/original-module"; then
    rm -f "$module"
    mv "$scratch/original-module" "$module"
  fi
  rm -rf "$scratch"
  printf 'PROOF_EXIT=%s; scratch removed; original module restored\n' "$result" | tee -a "$evidence/summary.txt"
}
trap cleanup EXIT
git rev-parse HEAD HEAD^{tree} | tee "$evidence/source.txt"
printf 'b206a17f9050f97dbe8fe7d271e4ca8a547183566b18cc18d8ff661c279c32e3  src/gateway/gateway-acp-bind.live.test.ts\n93623ccce03ccfed05508477d2787b2bfbc31018ef8c8eb4a378a8681af39223  extensions/acpx/src/runtime.ts\n00582669892a86dc9b5be074a9bdc3e6753006984e017051f0157a4c6d4f506b  .github/proof/acpx-first-turn.bundle\n' | sha256sum -c -
sha256sum package.json pnpm-lock.yaml pnpm-workspace.yaml extensions/acpx/package.json src/gateway/gateway-acp-bind.live.test.ts > "$scratch/inputs.sha256"
cp "$scratch/inputs.sha256" "$evidence/inputs.sha256"
node --version
pnpm --version
nproc
free -m
export PROOF_SCRATCH="$scratch"
"$helper" node --input-type=module <<'NODE'
import fs from 'node:fs';
const env=process.env;
if (!env.OPENAI_API_KEY) throw new Error('Missing guest OpenAI authentication');
if (!env.ANTHROPIC_API_KEY && !env.CLAUDE_CODE_OAUTH_TOKEN && !fs.existsSync(env.HOME+'/.claude/.credentials.json')) throw new Error('Missing guest Claude authentication');
const proxy=env.HTTPS_PROXY || env.https_proxy || env.OPENCLAW_PROXY_URL;
fs.writeFileSync(env.PROOF_SCRATCH+'/openclaw.json',JSON.stringify(proxy?{proxy:{proxyUrl:proxy}}:{}),{mode:0o600});
console.log('Network route: '+(proxy?'guest-provided proxy':'standard credentialed CI direct route'));
NODE
node --input-type=module <<'NODE'
import {createRequire} from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
const r=createRequire(path.resolve('extensions/acpx/package.json'));
const runtime=r.resolve('acpx/runtime');
const adapter=r.resolve('@agentclientprotocol/claude-agent-acp/package.json');
const ar=createRequire(adapter);
const sdkEntry=ar.resolve('@anthropic-ai/claude-agent-sdk');
const sdk=JSON.parse(fs.readFileSync(path.join(path.dirname(sdkEntry),'package.json')));
const info={acpx:JSON.parse(fs.readFileSync(path.resolve(path.dirname(runtime),'../package.json'))).version,adapter:JSON.parse(fs.readFileSync(adapter)).version,sdk:sdk.version,cli:sdk.claudeCodeVersion};
console.log('Stock packages: '+JSON.stringify(info));
if(info.acpx!=='0.26.0'||info.adapter!=='0.99.1'||info.sdk!=='0.3.312'||info.cli!=='2.1.312') throw new Error('Bundled package inputs differ');
NODE
cat > "$scratch/redact.cjs" <<'NODE'
const fs=require('node:fs');
let text=fs.readFileSync(process.argv[2],'utf8');
for(const [name,value] of Object.entries(process.env)) if(value&&value.length>=12&&/KEY|TOKEN|SECRET|CREDENTIAL|PASSWORD|PROFILE/i.test(name)) text=text.split(value).join('[REDACTED]');
text=text.replace(/(?:sk-(?:ant-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,'[REDACTED]');
process.stdout.write(text);
NODE
run_live() {
  phase="$1"
  started="$(date +%s)"
  cd "$repo"
  sha256sum -c "$scratch/inputs.sha256"
  set +e
  "$helper" env OPENCLAW_CONFIG_PATH="$scratch/openclaw.json" OPENCLAW_LIVE_ACP_BIND=1 OPENCLAW_LIVE_ACP_BIND_AGENT=claude OPENCLAW_VITEST_MAX_WORKERS=1 timeout --signal=TERM --kill-after=30s 14m pnpm test:live src/gateway/gateway-acp-bind.live.test.ts > "$scratch/$phase.log" 2>&1
  live_rc=$?
  set -e
  "$helper" node "$scratch/redact.cjs" "$scratch/$phase.log" > "$evidence/$phase.log"
  cat "$evidence/$phase.log"
  printf '%s exit=%s seconds=%s\n' "$phase" "$live_rc" "$(( $(date +%s)-started ))" | tee -a "$evidence/summary.txt"
  sha256sum -c "$scratch/inputs.sha256"
}
require_red() {
  test "$live_rc" -ne 0
  grep -q 'bind command completed' "$scratch/$phase.log"
  grep -q 'Resource not found' "$scratch/$phase.log"
  printf '%s: expected first-turn resume failure observed\n' "$phase" | tee -a "$evidence/summary.txt"
}
run_live stock-red
require_red
git init -q "$scratch/acpx"
git -C "$scratch/acpx" remote add origin https://github.com/openclaw/acpx.git
git -C "$scratch/acpx" fetch --depth 1 origin "$base"
git -C "$scratch/acpx" checkout -q --detach FETCH_HEAD
git -C "$scratch/acpx" bundle verify "$repo/.github/proof/acpx-first-turn.bundle"
git -C "$scratch/acpx" fetch "$repo/.github/proof/acpx-first-turn.bundle" HEAD
test "$(git -C "$scratch/acpx" rev-parse FETCH_HEAD)" = "$candidate"
test "$(git -C "$scratch/acpx" rev-parse "$candidate^{tree}")" = 21251a4eaa1047a9ed2b8fe76eec03d3a22bfeb1
build_runtime() {
  revision="$1"
  phase="$2"
  git -C "$scratch/acpx" checkout -q --detach "$revision"
  cd "$scratch/acpx"
  pnpm install --frozen-lockfile --ignore-scripts
  pnpm run build
  mkdir -p "$scratch/$phase-pack" "$scratch/$phase-install"
  npm pack --ignore-scripts --pack-destination "$scratch/$phase-pack" > "$scratch/pack-name"
  package="$scratch/$phase-pack/$(tail -1 "$scratch/pack-name")"
  sha256sum "$package" | tee -a "$evidence/package-hashes.txt"
  npm install --prefix "$scratch/$phase-install" --ignore-scripts --no-audit --no-fund "$package"
  if ! test -e "$scratch/original-module" && ! test -L "$scratch/original-module"; then
    mv "$module" "$scratch/original-module"
  fi
  ln -sfn "$scratch/$phase-install/node_modules/acpx" "$module"
  git rev-parse HEAD HEAD^{tree} | tee -a "$evidence/acpx-sources.txt"
  cd "$repo"
}
build_runtime "$base" upstream-base
run_live upstream-base-red
require_red
build_runtime "$candidate" upstream-candidate
run_live upstream-candidate-green
test "$live_rc" -eq 0
printf 'GATEWAY_RED_GREEN_COMPLETE\n' | tee -a "$evidence/summary.txt"
