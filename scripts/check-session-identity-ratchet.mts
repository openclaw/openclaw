import { execFileSync } from "node:child_process";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import { loadRatchetReference, runPerFileCountRatchet } from "./lib/shrink-ratchet.mts";

const BASELINE_PATH = "config/session-identity-allowlist.txt";
const BASELINE_HEADER = [
  "# Identity class A: per-file counts of id compares, pin names and inference refusals.",
  "# Ratchet: counts may only shrink. Address chats by ChatRef; fence writers by TranscriptLease.",
  "# Format: repo-relative path, tab, positive count. Zero-count files are omitted.",
  "",
].join("\n");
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
  return source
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
