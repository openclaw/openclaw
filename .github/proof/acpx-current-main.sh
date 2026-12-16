#!/usr/bin/env bash
set -euo pipefail
baseline=cae6c1a42113bc8ca0c867ba5ca0b084f32dfe71
repo="$PWD"
evidence="$repo/test-results/acpx-current-main"
mkdir -p "$evidence"
git cat-file -e "$baseline^{commit}"
git diff --exit-code "$baseline" HEAD -- . ':!.github/proof/acpx-current-main.sh' ':!.github/workflows/acpx-current-main-proof.yml'
git diff --exit-code HEAD -- package.json pnpm-lock.yaml pnpm-workspace.yaml extensions/acpx src/gateway/gateway-acp-bind.live.test.ts
printf '%s\n' "$baseline" > "$evidence/baseline.txt"
git rev-parse HEAD HEAD^{tree} > "$evidence/proof-source.txt"
cat > "$evidence/inputs.sha256" <<'HASHES'
ce698c09f9c6180d7d6f24176129d1daef5e3d816fc95570ddafa376ff253730  package.json
60a7f55128390c592f4744ea67abbcb8b3aad596007e22063c740c8a652aa585  extensions/acpx/package.json
16b04c7a4860093e4c7ee6fbff51ac4b2a0ed6eb613b58bae6200582c7a2b686  pnpm-workspace.yaml
a0b9005d7f44a0092609fd191fb06c6e6330d15fa5adcfdac08e340c47d29418  pnpm-lock.yaml
b206a17f9050f97dbe8fe7d271e4ca8a547183566b18cc18d8ff661c279c32e3  src/gateway/gateway-acp-bind.live.test.ts
93623ccce03ccfed05508477d2787b2bfbc31018ef8c8eb4a378a8681af39223  extensions/acpx/src/runtime.ts
HASHES
sha256sum -c "$evidence/inputs.sha256"
if [[ "${1:-}" == verify ]]; then
  exit 0
fi
scratch="$(mktemp -d)"
helper="$HOME/.local/bin/openclaw-testbox-env"
cleanup() {
  result=$?
  rm -rf "$scratch"
  printf 'PROOF_EXIT=%s; private scratch removed; no module overlay used\n' "$result" | tee -a "$evidence/summary.txt"
}
trap cleanup EXIT
export PROOF_SCRATCH="$scratch"
{
  node --version
  pnpm --version
  nproc
} > "$evidence/toolchain.txt"
"$helper" node --input-type=module <<'NODE'
import fs from 'node:fs';
const env=process.env;
if (!env.OPENAI_API_KEY) throw new Error('Missing CI OpenAI authentication');
if (!env.ANTHROPIC_API_KEY && !env.CLAUDE_CODE_OAUTH_TOKEN && !fs.existsSync(env.HOME+'/.claude/.credentials.json')) throw new Error('Missing CI Claude authentication');
const overrides=Object.keys(env).filter(k=>k.startsWith('OPENCLAW_LIVE_ACP_BIND') && env[k]);
if(overrides.length) throw new Error('Unexpected live-test overrides: '+overrides.join(', '));
const proxy=env.HTTPS_PROXY || env.https_proxy || env.OPENCLAW_PROXY_URL;
fs.writeFileSync(env.PROOF_SCRATCH+'/openclaw.json',JSON.stringify(proxy?{proxy:{proxyUrl:proxy}}:{}),{mode:0o600});
console.log('Network route: '+(proxy?'CI-provided proxy':'standard credentialed CI direct route'));
NODE
node --input-type=module > "$evidence/packages.json" <<'NODE'
import {createRequire} from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
const r=createRequire(path.resolve('extensions/acpx/package.json'));
const root=createRequire(path.resolve('package.json'));
const runtime=r.resolve('acpx/runtime');
if(fs.realpathSync(root.resolve('acpx/runtime'))!==fs.realpathSync(runtime)) throw new Error('Root and plugin resolve different acpx runtimes');
const adapter=r.resolve('@agentclientprotocol/claude-agent-acp/package.json');
const ar=createRequire(adapter);
const sdkEntry=ar.resolve('@anthropic-ai/claude-agent-sdk');
const sdk=JSON.parse(fs.readFileSync(path.join(path.dirname(sdkEntry),'package.json')));
const info={acpx:JSON.parse(fs.readFileSync(path.resolve(path.dirname(runtime),'../package.json'))).version,adapter:JSON.parse(fs.readFileSync(adapter)).version,sdk:sdk.version,cli:sdk.claudeCodeVersion};
console.log(JSON.stringify(info,null,2));
if(info.acpx!=='0.26.0'||info.adapter!=='0.99.1'||info.sdk!=='0.3.312'||info.cli!=='2.1.312') throw new Error('Bundled package inputs differ');
NODE
cat "$evidence/packages.json"
cat > "$scratch/redact.cjs" <<'NODE'
const fs=require('node:fs');
let text=fs.readFileSync(process.argv[2],'utf8');
const secrets=new Set();
function collect(value){
  if(typeof value==='string' && value.length>=12) secrets.add(value);
  else if(value && typeof value==='object') for(const item of Object.values(value)) collect(item);
}
for(const [name,value] of Object.entries(process.env)) if(value && value.length>=12 && /KEY|TOKEN|SECRET|CREDENTIAL|PASSWORD|PROFILE/i.test(name)) secrets.add(value);
for(const file of [process.env.HOME+'/.claude.json',process.env.HOME+'/.claude/.credentials.json']){
  try {collect(JSON.parse(fs.readFileSync(file,'utf8')))} catch {}
}
for(const value of [...secrets].sort((a,b)=>b.length-a.length)) text=text.split(value).join('[REDACTED]');
text=text.replace(/(?:sk-(?:ant-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|test-[0-9a-f-]{36})/g,'[REDACTED]');
text=text.replace(/(authorization\s*[:=]\s*)(?:Bearer\s+)?[^\s,}]+/gi,'$1[REDACTED]');
process.stdout.write(text);
NODE
started="$(date +%s)"
set +e
"$helper" env OPENCLAW_CONFIG_PATH="$scratch/openclaw.json" OPENCLAW_LIVE_ACP_BIND=1 OPENCLAW_LIVE_ACP_BIND_AGENT=claude OPENCLAW_VITEST_MAX_WORKERS=1 timeout --signal=TERM --kill-after=30s 14m pnpm test:live src/gateway/gateway-acp-bind.live.test.ts > "$scratch/stock.log" 2>&1
live_rc=$?
set -e
"$helper" node "$scratch/redact.cjs" "$scratch/stock.log" > "$evidence/stock.log"
cat "$evidence/stock.log"
printf 'stock exit=%s seconds=%s\n' "$live_rc" "$(( $(date +%s)-started ))" | tee -a "$evidence/summary.txt"
sha256sum -c "$evidence/inputs.sha256" | tee "$evidence/inputs-after.txt"
git diff --exit-code HEAD -- package.json pnpm-lock.yaml pnpm-workspace.yaml extensions/acpx src/gateway/gateway-acp-bind.live.test.ts
exit "$live_rc"
