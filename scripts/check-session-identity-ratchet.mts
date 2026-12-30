import { execFileSync } from "node:child_process";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import {
  loadRatchetReference,
  loadRatchetSnapshot,
  runPerFileCountRatchet,
} from "./lib/shrink-ratchet.mts";

const BASELINE_PATH = "config/session-identity-allowlist.txt";
const BASELINE_HEADER = [
  "# Identity class A: per-file counts of id compares, pin names and inference refusals.",
  "# Ratchet: counts may only shrink. Address chats by ChatRef; fence writers by TranscriptLease.",
  "# Stage B continuation additions are capped per file in check-session-identity-ratchet.mts.",
  "# Format: repo-relative path, tab, positive count. Zero-count files are omitted.",
  "",
].join("\n");
const CRABBOX_RUNTIME = "extensions/crabbox/src/console/runtime.ts";
const CRABBOX_SESSION_OWNER = `
function sameSessionId(a: SessionBinding, b: SessionBinding): boolean {
  return a.sessionId === b.sessionId;
}
`;
const ROOTS = ["src", "extensions"];
const OWNER = /^src\/config\/sessions\//u;
const ID = String.raw`(?:\w*[sS]essionId|lifecycleRevision|\w*[rR]unId|generation|\w*[lL]eafEntryId)`;
const SOURCE_KEY = String.raw`(?:\w*[iI]dentity\??\.(?:sessionKey|agentId)|getRpcSourceIdentity\([^()]*\)\.(?:sessionKey|agentId))`;
const PATTERNS = [
  /\bexpected(?:SessionId|LifecycleRevision)\b/gu,
  new RegExp(String.raw`(?:^|[^\w$])${ID}\s*[!=]==`, "gu"),
  new RegExp(String.raw`[!=]==\s*[\w$.?()[\]]*(?:^|[^\w$])${ID}\b`, "gu"),
  new RegExp(String.raw`(?:^|[^\w$])${SOURCE_KEY}\s*[!=]==`, "gu"),
  new RegExp(String.raw`[!=]==\s*${SOURCE_KEY}\b`, "gu"),
  /differs from the captured|no longer active|changed before|was replaced/giu,
];
const TYPEOF_COMPARISON = new RegExp(
  String.raw`(\btypeof\s+[\w$.?()[\]]*${ID}\s*)[!=]==(\s*(["'])(?:undefined|object|boolean|number|bigint|string|symbol|function)\3)(?=\s*(?:$|[),;:?]|&&|\|\|))`,
  "gu",
);
const TOKENS = [
  "essionId",
  "ifecycleRevision",
  "unId",
  "generation",
  "eafEntryId",
  "dentity",
  "differs from the captured",
  "no longer active",
  "changed before",
  "was replaced",
];
const EXCLUDE = [
  "*.test.ts",
  "*.test-*.ts",
  "*test-support*",
  "*test-fixtures*",
  "*test-helpers*",
  "*test-utils*",
  "*test-harness*",
  "*.e2e.ts",
]
  .map((glob) => `:(exclude,glob)**/${glob}`)
  .concat(
    ":(exclude)extensions/qa-lab/src/runtime-tool-search-evidence.ts",
    ":(exclude)src/logging/diagnostic-heap-snapshot.ts",
  );

// Stage B's continuation cutover adds durable run and session custody to the fork.
// Each entry is bounded to its audited current count. Remove this integration
// allowance when the comparison base contains the continuation feature.
const STAGE_B_CONTINUATION_ALLOWANCES = new Map<string, number>([
  ["src/agents/command/attempt-execution.continue-work.ts", 2],
  ["src/agents/embedded-agent-runner/run/recovery-context-pressure.ts", 1],
  ["src/agents/subagent-announce.continuation.accounting.ts", 7],
  ["src/agents/subagent-announce.continuation.runtime.ts", 5],
  ["src/agents/subagents/registry/subagent-registry-queries.ts", 5],
  ["src/agents/subagents/registry/subagent-registry-run-launch-queued.ts", 6],
  ["src/agents/subagents/registry/subagent-registry-run-launch-record.ts", 4],
  ["src/agents/subagents/registry/subagent-registry-run-manager.ts", 18],
  ["src/agents/subagents/registry/subagent-registry-spawn-acceptance-api.ts", 3],
  ["src/agents/subagents/registry/subagent-registry-spawn-acceptance-writes.ts", 4],
  ["src/agents/subagents/registry/subagent-registry-spawn-acceptance.ts", 6],
  ["src/agents/subagents/registry/subagent-registry-sweep-accepted.ts", 24],
  ["src/agents/subagents/registry/subagent-registry.types.ts", 4],
  ["src/agents/subagents/registry/subagent-session-cleanup.ts", 13],
  ["src/agents/subagents/spawn/subagent-spawn-acceptance.ts", 6],
  ["src/agents/subagents/spawn/subagent-spawn-rollback.ts", 6],
  ["src/auto-reply/continuation/context-pressure.ts", 9],
  ["src/auto-reply/continuation/continuation-wake.ts", 4],
  ["src/auto-reply/continuation/custody/custody-store.worker.ts", 2],
  ["src/auto-reply/continuation/delegate-dispatch-accepted-children.ts", 2],
  ["src/auto-reply/continuation/delegate-dispatch-recovery.ts", 5],
  ["src/auto-reply/continuation/delegate-flow-store.ts", 2],
  ["src/auto-reply/continuation/delegate-fold-payment.ts", 3],
  ["src/auto-reply/continuation/delegate-spawn-authority.ts", 4],
  ["src/auto-reply/continuation/delegate-store.ts", 6],
  ["src/auto-reply/continuation/requester-occurrence.ts", 2],
  ["src/auto-reply/continuation/session-reset-retention-resolve.ts", 2],
  ["src/auto-reply/continuation/work-dispatch-execution.ts", 4],
  ["src/auto-reply/continuation/work-replacement-store.ts", 2],
  ["src/auto-reply/continuation/work-store.ts", 3],
  ["src/auto-reply/reply/agent-runner-execute.ts", 1],
  ["src/auto-reply/reply/post-compaction-delegate-dispatch.ts", 2],
  ["src/auto-reply/reply/post-compaction-source-lifecycle.ts", 3],
  ["src/auto-reply/reply/session-system-events.ts", 4],
  ["src/gateway/server-methods/sessions-compact.ts", 17],
  ["src/gateway/session-restart-resume-custody.ts", 3],
  ["src/infra/session-delivery-queue-codec.ts", 2],
  ["src/infra/system-event-managed-delivery.ts", 9],
]);

export function countSessionIdentityPins(line: string, filePath?: string) {
  if (
    filePath === "src/logging/logger-file-transport.ts" &&
    line.trim() === 'throw new Error("File log changed before its replacement");'
  ) {
    return 0;
  }
  if (
    (filePath === "extensions/knowledge/recovery-api.ts" &&
      line.trim() === "after.generation === before.generation + 1 &&") ||
    (filePath === "src/gateway/openclaw-id/upgrade-switch.ts" &&
      line.trim() === "plan.binding.generation !== generation ||")
  ) {
    return 0;
  }
  if (
    filePath === "src/update/cli.ts" &&
    line.trim() === 'if (!rollback && trial?.runId === runId && trial.phase === "rolled-back") {'
  ) {
    return 0;
  }
  if (
    filePath === "src/node-host/installed-version-selection.ts" &&
    line.trim() === 'const pending = trial?.phase === "pending" && trial.runId === run.runId;'
  ) {
    return 0;
  }
  if (
    filePath === "src/agents/cli-output-records.ts" &&
    [
      "const sameRun = !runId || !task?.runId || runId === task.runId;",
      "? receipt.runId === originRunId",
    ].includes(line.trim())
  ) {
    return 0;
  }
  const comparisons = line
    .replace(TYPEOF_COMPARISON, "$1 $2")
    .replace(
      /(?<![\w$.])(?:undefined|null)\s*[!=]==|[!=]==\s*(?:undefined|null)(?=\s*(?:$|[),;:?]|&&|\|\|))/gu,
      " ",
    );
  return PATTERNS.reduce((sum, pattern) => sum + (comparisons.match(pattern)?.length ?? 0), 0);
}

function countSource(source: string, filePath: string) {
  const checked =
    filePath === CRABBOX_RUNTIME ? `\n${source}\n`.replace(CRABBOX_SESSION_OWNER, "\n") : source;
  return checked
    .split("\n")
    .reduce((sum, line) => sum + countSessionIdentityPins(line, filePath), 0);
}

function collectCurrent(root: string, staged: boolean) {
  let output = "";
  try {
    output = execFileSync(
      "git",
      [
        "grep",
        "-I",
        "-i",
        ...(staged ? ["--cached"] : []),
        "-F",
        ...TOKENS.flatMap((token) => ["-e", token]),
        "--",
        ...ROOTS.map((sourceRoot) => `${sourceRoot}/**/*.ts`),
        ...EXCLUDE,
      ],
      { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
    );
  } catch (error) {
    if ((error as { status?: number }).status !== 1) {
      throw error;
    }
  }
  const counts = new Map<string, number>();
  for (const row of output.split("\n")) {
    const separator = row.indexOf(":");
    const file = row.slice(0, separator);
    if (separator <= 0 || OWNER.test(file)) {
      continue;
    }
    const found = countSessionIdentityPins(row.slice(separator + 1), file);
    if (found > 0) {
      counts.set(file, (counts.get(file) ?? 0) + found);
    }
  }
  if (counts.has(CRABBOX_RUNTIME)) {
    const count = loadRatchetSnapshot(root, CRABBOX_RUNTIME, staged, (source) =>
      countSource(source, CRABBOX_RUNTIME),
    );
    if (count > 0) {
      counts.set(CRABBOX_RUNTIME, count);
    } else {
      counts.delete(CRABBOX_RUNTIME);
    }
  }
  return counts;
}

export function main(root = process.cwd(), argv = process.argv.slice(2)) {
  return runPerFileCountRatchet(root, argv, {
    baselinePath: BASELINE_PATH,
    baselineHeader: BASELINE_HEADER,
    renameSourceRoots: ROOTS,
    approvedTransfers: new Map([
      ["src/agents/subagents/registry/subagent-requester-turn-custody.ts", 2],
      ["src/gateway/server-methods/chat-send-local-input.ts", 2],
    ]),
    approvedAdditions: STAGE_B_CONTINUATION_ALLOWANCES,
    collectCurrent: ({ staged }) => collectCurrent(root, staged),
    countAtRef: (ref, filePath) =>
      OWNER.test(filePath)
        ? 0
        : (loadRatchetReference(root, ref, filePath, (text) => countSource(text, filePath)) ?? 0),
    messages: {
      increaseTitle: "Session identity pins exceed the per-file allowlist:",
      expansionTitle: "The session identity allowlist may only shrink:",
      guidance:
        "Address a chat by its key (ChatRef). Only a live writer holds a transcript, through TranscriptLease, and a view precondition uses the prefix rule. Do not compare session ids, lifecycle revisions, run ids, generations or leaf ids, and do not refuse with a 'changed'/'replaced'/'no longer active' message.",
      countNoun: "pins",
      successTitle: "Session identity ratchet OK",
    },
  });
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  process.exitCode = main();
}
