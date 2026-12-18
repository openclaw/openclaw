import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(dir, "../../..");
const args = process.argv.slice(2);
assert(args.length === 4 && args[0] === "--base" && args[2] === "--head",
  "Preparation only: node prepare.mjs --base <new-frozen-SHA> --head <new-frozen-SHA>");
const base = args[1], head = args[3];
assert(/^[a-f0-9]{40}$/.test(base) && /^[a-f0-9]{40}$/.test(head) && base !== head);
const env = { ...process.env, GIT_NO_LAZY_FETCH: "1" };
const git = (...argv) => execFileSync("git", argv, { cwd: root, env, maxBuffer: 32 * 1024 * 1024 });
const text = (...argv) => git(...argv).toString("utf8").trim();
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
assert(text("rev-parse", "HEAD") === head, "Parent must reconcile the clean checkout to its frozen candidate first");
assert(text("status", "--porcelain", "--untracked-files=no") === "", "Tracked source must be clean");
git("cat-file", "-e", base + "^{commit}");
git("merge-base", "--is-ancestor", base, head);
const changed = git("diff", "--name-only", "-z", base, head).toString("utf8").split("\0").filter(Boolean);
assert(changed.length > 0, "An empty comparison is not a negative/control pair");
const required = [
  "test/helpers/openclaw-test-instance.ts", "test/gateway-restart.test-support.ts",
  "test/helpers/openai-responses-sse.ts", "test/helpers/promise.ts", "src/test-utils/port-claims.ts",
  "src/infra/gateway-lock.ts", "src/infra/node-sqlite.ts",
  "src/config/sessions/session-accessor.sqlite-export-read.ts",
  "ui/src/e2e/chat-lifecycle.test-support.ts",
  "ui/src/test-helpers/control-ui-e2e-readiness.ts",
  "ui/src/test-helpers/control-ui-e2e-screenshot.ts",
  "ui/src/test-helpers/control-ui-e2e-artifacts.ts",
  "src/agents/bash-durable-process-store.ts",
  "src/agents/subagents/registry/subagent-registry-run-recovery.ts",
  "src/agents/subagents/registry/subagent-registry-memory.ts",
  "src/gateway/session-restart-resume.ts", "src/gateway/session-restart-resume-custody.ts",
  "src/gateway/session-restart-resume-admission-queue.ts",
  "src/agents/subagents/announce/subagent-announce.requester-settle-wake.ts",
];
for (const revision of [base, head]) for (const file of required) git("cat-file", "-e", revision + ":" + file);
const paths = [...new Set([
  ...changed.filter((file) => !file.startsWith(".openclaw/tmp/restart-ordering-proof/")),
  ...required,
])].sort();
const files = Object.fromEntries(paths.map((file) => [file, Object.fromEntries([["before", base], ["after", head]].map(([stage, rev]) => {
  try { return [stage, { blob: text("rev-parse", rev + ":" + file), sha256: hash(git("show", rev + ":" + file)) }]; }
  catch { return [stage, null]; }
}))]));
const id = "durable-" + head.slice(0, 12) + "-" + new Date().toISOString().replaceAll(/[^0-9TZ]/g, "");
const out = path.join(dir, "prepared-" + id);
mkdirSync(out, { recursive: false });
const bundle = path.join(out, "sources.bundle");
execFileSync("git", ["bundle", "create", bundle, "HEAD", "^" + base], { cwd: root, env, timeout: 120000, stdio: "pipe" });
git("bundle", "verify", bundle);
const bytes = readFileSync(bundle);
const header = bytes.subarray(0, bytes.indexOf(Buffer.from("\n\n"))).toString("utf8");
const prerequisites = header.split("\n").flatMap((line) => { const match = line.match(/^-([0-9a-f]{40})(?: |$)/); return match ? [match[1]] : []; });
assert(prerequisites.length > 0);
for (const prerequisite of prerequisites) git("merge-base", "--is-ancestor", prerequisite, base);
const fixtureFiles = ["durable-flow.test.ts", "proof.config.ts", "durable-worker.cjs"];
const fixtureHashes = Object.fromEntries(fixtureFiles.map((file) => [file, hash(readFileSync(path.join(dir, file)))]));
const scenarioSha256 = hash(Buffer.from(JSON.stringify({
  fixtures: fixtureHashes, requesterCount: 1, helperCount: 1, target: "parent", command: "real durable Gateway background exec", release: "first observed replacement process handle, before awaiting readiness", observationMs: 480000, modelRequestLimit: 80,
})));
const manifest = {
  schemaVersion: 3, status: "prepared-not-executed", allocationAuthorized: false, id,
  before: base, after: head, beforeTree: text("rev-parse", base + "^{tree}"), afterTree: text("rev-parse", head + "^{tree}"),
  changed, files, scenarioSha256, fixtureHashes,
  bundle: { file: "sources.bundle", sha256: hash(bytes), bytes: statSync(bundle).size, prerequisites, heads: text("bundle", "list-heads", bundle) },
  sourceTransport: "Verified incremental Git bundle; exact detached worktrees, no source overlay",
  bounds: { setupMs: 300000, observationMs: 480000, testMs: 1200000, workSeconds: 3300, providerRequests: 80, maxAllocations: 1 },
  stimulus: "One real core helper, completionTarget parent, supported durable service, confirmed exec/yield receipts, owned graceful SIGTERM restart. Release only the external command at observable replacement-process publication.",
  negativeControl: "Exact retired-owner decision naming the real captured-success run, unchanged recoverable source, no actual authority refusal, normal recovery trace, real failure notice and no automatic final. Summary timestamp alone is not an oracle.",
  candidate: "Same public scenario after qualified main only; actual result exactly once, no false notice. Do not claim early candidate wait unless observed.",
  outOfScope: ["Extra completed-helper model turn", "Production or other-session changes", "Source/recovery/DB hooks", "Startup delays or scheduling overrides"],
  prerequisites: ["Existing systemd 250+ user manager", "Unmodified proxy/manager environment", "Actual tool permission and durable launch confirmation", "New frozen refs and separate parent execution instruction"],
};
writeFileSync(path.join(out, "source-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
let payload = "#!/usr/bin/env bash\nset -euo pipefail\n";
payload += "export PROOF_ID=" + quote(id) + "\n";
payload += 'PROOF_INPUT="$PWD/.openclaw/tmp/restart-ordering-proof/input-$PROOF_ID"\n';
payload += 'test ! -e "$PROOF_INPUT" || { echo "Refusing reused input directory"; exit 39; }\nmkdir -p "$PROOF_INPUT"\nexport PROOF_INPUT\n';
for (const [name, data] of [
  ["sources.bundle", bytes], ["source-manifest.json", readFileSync(path.join(out, "source-manifest.json"))],
  ...fixtureFiles.map((name) => [name, readFileSync(path.join(dir, name))]),
]) {
  payload += 'base64 -d > "$PROOF_INPUT/' + name + '" <<\'FROZEN_BYTES\'\n' + data.toString("base64") + "\nFROZEN_BYTES\n";
  payload += "printf '%s  %s\\n' " + quote(hash(data)) + ' "$PROOF_INPUT/' + name + '" | sha256sum -c -\n';
}
payload += readFileSync(path.join(dir, "remote.sh"), "utf8");
writeFileSync(path.join(out, "payload.sh"), payload, { mode: 0o700 });
writeFileSync(path.join(out, "preparation.json"), JSON.stringify({
  status: "prepared-not-authorized-to-execute", id, base, head, scenarioSha256,
  payloadSha256: hash(Buffer.from(payload)), manifestSha256: hash(readFileSync(path.join(out, "source-manifest.json"))),
}, null, 2) + "\n");
console.log(JSON.stringify({ preparedDirectory: path.relative(root, out), base, head, scenarioSha256, allocated: false, executed: false }, null, 2));
