#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { asSafeIntegerInRange } from "../packages/normalization-core/src/number-coercion.ts";
import { isRecord as isUnknownRecord } from "../packages/normalization-core/src/record-coerce.ts";
import { parsePermissiveBooleanToken } from "./lib/arg-utils.mts";
import { RUNTIME_POSTBUILD_STAMP_FILE } from "./lib/local-build-metadata-paths.mts";
import { spawnPnpmRunner, type PnpmRunnerParams } from "./pnpm-runner.mts";
import {
  createVitestProcessCompletion,
  installVitestProcessGroupCleanup,
  shouldUseDetachedVitestProcessGroup,
} from "./vitest-process-group.mts";

const LIVE_TEST_SUFFIX = ".live.test.ts";
const OPENAI_LONG_CONTEXT_FILE = "src/gateway/gateway-openai-long-context.live.test.ts";
const OPENAI_PROFILE_SUITE = "native-live-src-gateway-profiles-openai";
const OPTIONAL_LIVE_SHARD_FILE_ENVS = new Map([
  ["extensions/agentsapi/agentsapi-harness.live.test.ts", ["OPENCLAW_LIVE_AGENTSAPI"]],
  ["extensions/comfy/comfy.live.test.ts", ["COMFY_LIVE_TEST"]],
  ["extensions/anthropic/cli-output.compaction.live.test.ts", ["OPENCLAW_LIVE_CLAUDE_COMPACTION"]],
  [
    "extensions/codex/src/app-server/approval-requester.real-binary.live.test.ts",
    ["OPENCLAW_LIVE_CODEX_APPROVAL_REQUESTER"],
  ],
  [
    "extensions/codex/src/app-server/async-questions.real-binary.live.test.ts",
    ["OPENCLAW_LIVE_CODEX_ASYNC_QUESTIONS"],
  ],
  [
    "extensions/codex/src/app-server/thread-lifecycle.restricted-mcp.real-binary.live.test.ts",
    ["OPENCLAW_LIVE_CODEX_RESTRICTED_MCP"],
  ],
  [
    "extensions/codex/src/app-server/thread-lifecycle.multi-agent-version.real-binary.live.test.ts",
    ["OPENCLAW_LIVE_CODEX_MULTI_AGENT_VERSION"],
  ],
  ["extensions/ollama/ollama.live.test.ts", ["OPENCLAW_LIVE_OLLAMA"]],
  ["extensions/twitch/src/plugin.live.test.ts", ["TWITCH_LIVE_TEST"]],
  [
    "extensions/codex/src/app-server/native-subagent-monitor.live.test.ts",
    ["OPENCLAW_LIVE_CODEX_NATIVE_SUBAGENT"],
  ],
  [
    "extensions/codex/src/native-thread-coexistence.live.test.ts",
    ["OPENCLAW_LIVE_CODEX_THREAD_COEXISTENCE"],
  ],
  ["src/agents/agent-mcp-style.cache.live.test.ts", ["OPENCLAW_LIVE_CACHE_TEST"]],
  ["src/agents/cli-runner/bundle-mcp.gemini.live.test.ts", ["OPENCLAW_LIVE_CLI_MCP_GEMINI"]],
  [
    "src/agents/cli-runner/execute.compaction-watchdog.claude.live.test.ts",
    ["OPENCLAW_LIVE_CLAUDE_COMPACTION"],
  ],
  ["src/agents/embedded-agent-runner.cache.live.test.ts", ["OPENCLAW_LIVE_CACHE_TEST"]],
  ["src/agents/live-cache-regression.live.test.ts", ["OPENCLAW_LIVE_CACHE_TEST"]],
  ["src/agents/provider-headers.live.test.ts", ["OPENCLAW_LIVE_CACHE_TEST"]],
  ["src/agents/subagent-announce.live.test.ts", ["OPENCLAW_LIVE_SUBAGENT_E2E"]],
  [
    "src/agents/sessions/agent-session.openai-compaction.live.test.ts",
    ["OPENCLAW_LIVE_OPENAI_COMPACTION"],
  ],
  ["src/agents/subagents/announce/subagent-announce.live.test.ts", ["OPENCLAW_LIVE_SUBAGENT_E2E"]],
  ["test/gateway-agentsapi.live.test.ts", ["OPENCLAW_LIVE_AGENTS_API"]],
  [
    "src/agents/subagents/announce/subagent-continuation.live.test.ts",
    ["OPENCLAW_LIVE_SUBAGENT_E2E"],
  ],
  [
    "src/agents/subagents/announce/subagent-followup-yield.live.test.ts",
    ["OPENCLAW_LIVE_SUBAGENT_E2E"],
  ],
  [
    "src/agents/subagents/announce/subagent-late-reply.live.test.ts",
    ["OPENCLAW_LIVE_SUBAGENT_STRESS"],
  ],
  [
    "src/agents/subagents/announce/subagent-yield-pause.live.test.ts",
    ["OPENCLAW_LIVE_SUBAGENT_STRESS"],
  ],
  [
    "src/agents/subagents/announce/subagent-yield-resume.live.test.ts",
    ["OPENCLAW_LIVE_SUBAGENT_STRESS"],
  ],
  ["src/agents/tools/sessions-send-peer.live.test.ts", ["OPENCLAW_LIVE_SUBAGENT_STRESS"]],
  ["src/agents/tools/image-tool.ollama.live.test.ts", ["OPENCLAW_LIVE_OLLAMA_IMAGE"]],
  ["src/agents/tools/image-tool.providers.live.test.ts", ["OPENCLAW_LIVE_IMAGE_TOOL_TEST"]],
  ["test/e2e/mxc-protected-skill.live.test.ts", ["OPENCLAW_E2E_MXC"]],
  ["extensions/openai/realtime-meeting.live.test.ts", ["OPENCLAW_LIVE_GPT_LIVE"]],
  [
    "extensions/openai/realtime-quicksilver-gateway-bridge.live.test.ts",
    ["OPENCLAW_LIVE_GPT_LIVE"],
  ],
  ["extensions/openai/realtime-quicksilver.live.test.ts", ["OPENCLAW_LIVE_GPT_LIVE"]],
  ["extensions/openai/realtime-talk-defaults.live.test.ts", ["OPENCLAW_LIVE_GPT_LIVE"]],
  ["src/system-agent/rescue-channel.live.test.ts", ["OPENCLAW_LIVE_SYSTEM_AGENT_RESCUE_CHANNEL"]],
  [
    "src/commands/agent-exec-sandbox-interrupt.windows.live.test.ts",
    ["OPENCLAW_LIVE_WINDOWS_RELEASE_CLI"],
  ],
  ["src/gateway/android-node.capabilities.live.test.ts", ["OPENCLAW_LIVE_ANDROID_NODE"]],
  ["src/gateway/gateway-acp-bind.live.test.ts", ["OPENCLAW_LIVE_ACP_BIND"]],
  ["src/gateway/gateway-acp-spawn-defaults.live.test.ts", ["OPENCLAW_LIVE_ACP_SPAWN_DEFAULTS"]],
  ["src/gateway/gateway-cli-backend.live.test.ts", ["OPENCLAW_LIVE_CLI_BACKEND"]],
  ["src/gateway/gateway-codex-bind.live.test.ts", ["OPENCLAW_LIVE_CODEX_BIND"]],
  ["src/gateway/gateway-codex-harness.live.test.ts", ["OPENCLAW_LIVE_CODEX_HARNESS"]],
  ["src/gateway/gateway-codex-subagent-shell.live.test.ts", ["OPENCLAW_LIVE_CODEX_SUBAGENT_SHELL"]],
  [
    "src/gateway/gateway-personal-native-child-abort.live.test.ts",
    ["OPENCLAW_LIVE_CODEX_HARNESS_PERSONAL_STOP"],
  ],
  ["src/gateway/gateway-trajectory-export.live.test.ts", ["OPENCLAW_LIVE_CODEX_HARNESS"]],
  ["src/gateway/node-plugin-tool-inventory.live.test.ts", ["OPENCLAW_LIVE_NODE_INVENTORY"]],
  ["src/infra/push-apns-http2.live.test.ts", ["OPENCLAW_LIVE_APNS_REACHABILITY"]],
  ["test/e2e/mxc-autoreview-duplex.live.test.ts", ["OPENCLAW_E2E_MXC_AUTOREVIEW"]],
  ["test/e2e/mxc-autoreview-git.live.test.ts", ["OPENCLAW_E2E_MXC_AUTOREVIEW_GIT"]],
  ["test/e2e/crabbox-sandbox.live.test.ts", ["OPENCLAW_E2E_CRABBOX"]],
  ["test/e2e/mxc-duplex.live.test.ts", ["OPENCLAW_E2E_MXC"]],
  ["test/e2e/mxc-plugin-command.live.test.ts", ["OPENCLAW_E2E_MXC"]],
  ["test/image-generation.infer-cli.live.test.ts", ["OPENCLAW_LIVE_INFER_CLI_TEST"]],
]);
const SKIPPED_ASSERTION_STATUSES = new Set(["disabled", "pending", "skipped", "todo"]);
const DECISION_FILE = "test/decision-index-providers.live.test.ts";
const DECISION_OPT_OUT_TITLE = "Decision provider live coverage disabled (opt-in)";
const QA_RUNTIME_LIVE_TEST = "extensions/qa-lab/src/matrix-channel-driver.lifecycle.live.test.ts";
const QA_RUNTIME_ARTIFACT = "dist/extensions/qa-lab/runtime-api.js";
const SOURCE_PERFORMANCE_ARTIFACT = `dist/${RUNTIME_POSTBUILD_STAMP_FILE}`;
type LiveShardPreparation = {
  env: NodeJS.ProcessEnv;
  profile: string;
  requiredArtifact: string;
  runtimeEnv?: NodeJS.ProcessEnv;
};

export const RELEASE_LIVE_TEST_SHARDS = Object.freeze([
  "native-live-src-agents",
  "native-live-src-agents-zai-coding",
  "native-live-src-gateway-core",
  "native-live-src-gateway-profiles",
  "native-live-src-gateway-backends",
  "native-live-src-infra",
  "native-live-test",
  "native-live-extensions-a-k",
  "native-live-extensions-l-n",
  "native-live-extensions-moonshot",
  "native-live-extensions-openai",
  "native-live-extensions-o-z-other",
  "native-live-extensions-xai",
  "native-live-extensions-media-audio",
  "native-live-extensions-media-music-google",
  "native-live-extensions-media-music-minimax",
  "native-live-extensions-media-video",
]);

export const LIVE_TEST_SHARDS = Object.freeze([
  ...RELEASE_LIVE_TEST_SHARDS,
  "native-live-extensions-o-z",
  "native-live-extensions-media",
  "native-live-extensions-media-music",
]);

function walkFiles(rootDir: string) {
  const files: string[] = [];
  if (!fs.existsSync(rootDir)) {
    return files;
  }
  const stack = [rootDir];
  for (let current = stack.pop(); current; current = stack.pop()) {
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (
          entry.name === "node_modules" ||
          entry.name === "dist" ||
          entry.name === "vendor" ||
          entry.name === "fixtures"
        ) {
          continue;
        }
        stack.push(fullPath);
        continue;
      }
      if (entry.isFile()) {
        files.push(fullPath);
      }
    }
  }
  return files;
}

export function collectAllLiveTestFiles(repoRoot = process.cwd()) {
  const externalFiles = listExternalLiveTestFiles(repoRoot);
  const files =
    externalFiles ??
    ["src", "test", "extensions"]
      .flatMap((dir) => walkFiles(path.join(repoRoot, dir)))
      .map((file) => path.relative(repoRoot, file).split(path.sep).join("/"))
      .filter((file) => file.endsWith(LIVE_TEST_SUFFIX));
  return files
    .filter((file) => file !== "src/gateway/gateway-thinking-probe.live.test.ts")
    .toSorted((a, b) => a.localeCompare(b));
}

function listExternalLiveTestFiles(repoRoot: string) {
  return listGitLiveTestFiles(repoRoot) ?? listFindLiveTestFiles(repoRoot);
}

function listGitLiveTestFiles(repoRoot: string) {
  const result = spawnSync("git", ["ls-files", "--", "src", "test", "extensions"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 4,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.status !== 0) {
    return null;
  }
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((file) => file.endsWith(LIVE_TEST_SUFFIX))
    .toSorted((a, b) => a.localeCompare(b));
}

function listFindLiveTestFiles(repoRoot: string) {
  const roots = ["src", "test", "extensions"].map((dir) => path.join(repoRoot, dir));
  const result = spawnSync(
    "find",
    [
      ...roots,
      "(",
      "-name",
      "node_modules",
      "-o",
      "-name",
      "dist",
      "-o",
      "-name",
      "vendor",
      "-o",
      "-name",
      "fixtures",
      ")",
      "-prune",
      "-o",
      "-type",
      "f",
      "-name",
      `*${LIVE_TEST_SUFFIX}`,
      "-print",
    ],
    {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 1024 * 1024 * 4,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  if (result.status !== 0) {
    return null;
  }
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((file) => file.length > 0)
    .map((file) => path.relative(repoRoot, file).split(path.sep).join("/"))
    .toSorted((a, b) => a.localeCompare(b));
}

function extensionKey(file: string) {
  const relative = file.slice("extensions/".length);
  return relative.split("/", 1)[0]?.toLowerCase() ?? "";
}

function isExtensionInRange(file: string, start: string, end: string) {
  if (!file.startsWith("extensions/")) {
    return false;
  }
  const key = extensionKey(file);
  if (!key) {
    return false;
  }
  const first = key[0];
  return first !== undefined && first >= start && first <= end;
}

function isSourceGatewayLiveTest(file: string) {
  return file.startsWith("src/gateway/") || file.startsWith("src/system-agent/");
}

function isGatewayBackendLiveTest(file: string) {
  return (
    file === "src/gateway/gateway-acp-bind.live.test.ts" ||
    file === "src/gateway/gateway-cli-backend.live.test.ts" ||
    file === "src/gateway/gateway-codex-bind.live.test.ts" ||
    file === "src/gateway/gateway-codex-harness.live.test.ts"
  );
}

function isGatewayProfilesLiveTest(file: string) {
  return (
    file === "src/gateway/gateway-models.profiles.live.test.ts" || file === OPENAI_LONG_CONTEXT_FILE
  );
}

function isExtensionMediaLiveTest(file: string) {
  return (
    file === "extensions/music-generation-providers.live.test.ts" ||
    file === "extensions/minimax/minimax.live.test.ts" ||
    file === "extensions/openai/openai-tts.live.test.ts" ||
    file === "extensions/tts-local-cli/speech-provider.live.test.ts" ||
    file === "extensions/video-generation-providers.live.test.ts" ||
    file === "extensions/volcengine/tts.live.test.ts" ||
    file === "extensions/vydra/vydra.live.test.ts"
  );
}

function isExtensionMediaMusicLiveTest(file: string) {
  return file === "extensions/music-generation-providers.live.test.ts";
}

function isExtensionMediaVideoLiveTest(file: string) {
  return file === "extensions/video-generation-providers.live.test.ts";
}

function isExtensionMediaAudioLiveTest(file: string) {
  return (
    isExtensionMediaLiveTest(file) &&
    !isExtensionMediaMusicLiveTest(file) &&
    !isExtensionMediaVideoLiveTest(file)
  );
}

function isXaiLiveTest(file: string) {
  return file.startsWith("extensions/xai/");
}

function isMoonshotLiveTest(file: string) {
  return file.startsWith("extensions/moonshot/");
}

export function selectLiveShardFiles(
  shard: string,
  files = collectAllLiveTestFiles(),
  suiteId?: string,
) {
  switch (shard) {
    case "native-live-src-agents":
      return files.filter(
        (file) =>
          file.startsWith("src/agents/") ||
          file.startsWith("src/auto-reply/") ||
          file.startsWith("src/decisions/") ||
          file.startsWith("src/llm/") ||
          file.startsWith("src/skills/"),
      );
    case "native-live-src-agents-zai-coding":
      return files.filter((file) => file === "src/agents/zai.live.test.ts");
    case "native-live-src-gateway":
      return files.filter(isSourceGatewayLiveTest);
    case "native-live-src-gateway-core":
      return files.filter(
        (file) =>
          isSourceGatewayLiveTest(file) &&
          !isGatewayBackendLiveTest(file) &&
          !isGatewayProfilesLiveTest(file),
      );
    case "native-live-src-gateway-profiles":
      return files.filter(
        (file) =>
          isGatewayProfilesLiveTest(file) &&
          (file !== OPENAI_LONG_CONTEXT_FILE || !suiteId || suiteId === OPENAI_PROFILE_SUITE),
      );
    case "native-live-src-gateway-backends":
      return files.filter(isGatewayBackendLiveTest);
    case "native-live-src-infra":
      return files.filter(
        (file) =>
          file.startsWith("src/infra/") ||
          file.startsWith("src/cli/") ||
          file.startsWith("src/commands/"),
      );
    case "native-live-test":
      return files.filter((file) => file.startsWith("test/"));
    case "native-live-extensions-a-k":
      return files.filter((file) => isExtensionInRange(file, "a", "k"));
    case "native-live-extensions-l-n":
      return files.filter(
        (file) =>
          isExtensionInRange(file, "l", "n") &&
          !file.startsWith("extensions/openai/") &&
          !isMoonshotLiveTest(file) &&
          !isExtensionMediaLiveTest(file),
      );
    case "native-live-extensions-moonshot":
      return files.filter(isMoonshotLiveTest);
    case "native-live-extensions-openai":
      return files.filter(
        (file) => file.startsWith("extensions/openai/") && !isExtensionMediaLiveTest(file),
      );
    case "native-live-extensions-o-z":
      return files.filter(
        (file) =>
          isExtensionInRange(file, "o", "z") &&
          !file.startsWith("extensions/openai/") &&
          !isExtensionMediaLiveTest(file),
      );
    case "native-live-extensions-o-z-other":
      return files.filter(
        (file) =>
          isExtensionInRange(file, "o", "z") &&
          !file.startsWith("extensions/openai/") &&
          !isExtensionMediaLiveTest(file) &&
          !isXaiLiveTest(file),
      );
    case "native-live-extensions-xai":
      return files.filter(isXaiLiveTest);
    case "native-live-extensions-media":
      return files.filter(isExtensionMediaLiveTest);
    case "native-live-extensions-media-audio":
      return files.filter(isExtensionMediaAudioLiveTest);
    case "native-live-extensions-media-music":
    case "native-live-extensions-media-music-google":
    case "native-live-extensions-media-music-minimax":
      return files.filter(isExtensionMediaMusicLiveTest);
    case "native-live-extensions-media-video":
      return files.filter(isExtensionMediaVideoLiveTest);
    default:
      throw new Error(
        `Unknown live test shard '${shard}'. Expected one of: ${LIVE_TEST_SHARDS.join(", ")}`,
      );
  }
}

function usage(stream: NodeJS.WritableStream = process.stderr) {
  stream.write(
    `Usage: node scripts/test-live-shard.mjs <${LIVE_TEST_SHARDS.join("|")}> [--list]\n`,
  );
}

export function parseLiveShardArgs(args: string[]) {
  const separatorIndex = args.indexOf("--");
  const optionArgs = separatorIndex >= 0 ? args.slice(0, separatorIndex) : args;
  const passthroughArgs = separatorIndex >= 0 ? args.slice(separatorIndex + 1) : [];
  let shard = "";
  let listOnly = false;
  for (const arg of optionArgs) {
    if (arg === "--list") {
      listOnly = true;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
    if (shard) {
      throw new Error(`Unexpected argument: ${arg}`);
    }
    shard = arg;
  }
  return { shard, listOnly, passthroughArgs };
}

export function buildLiveShardPnpmArgs(files: string[], passthroughArgs: string[]) {
  return ["test:live", "--", ...files, ...passthroughArgs];
}

export function resolveLiveShardPreparation(
  files: string[],
  suiteId?: string,
): LiveShardPreparation | null {
  const gatewayProfiles = files.some(isGatewayProfilesLiveTest);
  if (
    files.some(isSourceGatewayLiveTest) ||
    files.some((file) => file.startsWith("test/e2e/qa-lab/runtime/")) ||
    files.includes("src/infra/session-event-wake.live.test.ts") ||
    files.includes("src/agents/tools/image-tool.providers.live.test.ts") ||
    files.includes("extensions/openai/openai.live.test.ts")
  ) {
    return {
      env: {},
      profile: "sourcePerformance",
      requiredArtifact: SOURCE_PERFORMANCE_ARTIFACT,
      ...(gatewayProfiles
        ? {
            runtimeEnv: {
              ...(suiteId === OPENAI_PROFILE_SUITE && files.includes(OPENAI_LONG_CONTEXT_FILE)
                ? {
                    OPENCLAW_LIVE_OPENAI_LONG_CONTEXT: "1",
                    OPENCLAW_LIVE_OPENAI_LONG_CONTEXT_PROFILE: "full",
                  }
                : {}),
              OPENCLAW_DISABLE_BONJOUR: "1",
              OPENCLAW_GATEWAY_STARTUP_TRACE: "1",
              OPENCLAW_LIVE_TEST_QUIET: "0",
              OPENCLAW_LOG_LEVEL: "info",
              OPENCLAW_PLUGIN_LIFECYCLE_TRACE: "1",
            },
          }
        : {}),
    };
  }
  if (files.includes(QA_RUNTIME_LIVE_TEST)) {
    return {
      env: { OPENCLAW_BUILD_PRIVATE_QA: "1" },
      profile: "qaRuntime",
      requiredArtifact: QA_RUNTIME_ARTIFACT,
    };
  }
  return null;
}

export function buildLiveShardReportPath(shard: string, env = process.env) {
  const reportDir = env.OPENCLAW_LIVE_SHARD_REPORT_DIR || ".artifacts/live-shards";
  return path.join(reportDir, `${shard}.vitest.json`);
}

export function addLiveShardReportArgs(passthroughArgs: string[], reportPath: string) {
  return [
    ...passthroughArgs,
    "--reporter=default",
    "--reporter=json",
    `--outputFile.json=${reportPath}`,
  ];
}

function readNonNegativeInt(value: unknown, label: string) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Vitest report ${label} must be a non-negative integer.`);
  }
  return value;
}

function normalizeReportFilePath(value: unknown, repoRoot = process.cwd()) {
  const text = typeof value === "string" ? value : "";
  const repoRelative = path.isAbsolute(text) ? path.relative(repoRoot, path.resolve(text)) : text;
  if (path.isAbsolute(repoRelative) || repoRelative.startsWith("..") || repoRelative === "") {
    return text.split(path.sep).join("/");
  }
  return repoRelative.split(path.sep).join("/");
}

function isDisabledOptInAssertion(assertion: Record<string, unknown>) {
  if (assertion.status !== "passed") {
    return false;
  }
  const fields = [
    assertion.fullName,
    assertion.title,
    ...(Array.isArray(assertion.ancestorTitles) ? assertion.ancestorTitles : []),
  ];
  const text = fields
    .filter((value) => typeof value === "string")
    .join(" ")
    .toLowerCase();
  return text.includes("disabled") && text.includes("opt-in");
}

function buildFilePassEvidence(result: Record<string, unknown>) {
  const statuses: string[] = [];
  const disabledOptInTitles: unknown[] = [];
  const evidence = {
    disabledOptInTitles,
    passed: 0,
    statuses,
  };
  if (Array.isArray(result.assertionResults)) {
    for (const assertionValue of result.assertionResults) {
      const assertion = isUnknownRecord(assertionValue) ? assertionValue : {};
      const status = typeof assertion.status === "string" ? assertion.status : "";
      if (status) {
        evidence.statuses.push(status);
      }
      if (status === "passed") {
        evidence.passed += 1;
        if (isDisabledOptInAssertion(assertion)) {
          disabledOptInTitles.push(assertion.title);
        }
      }
    }
    return evidence;
  }
  evidence.passed =
    asSafeIntegerInRange(result.numPassingTests, { min: 0 }) ??
    asSafeIntegerInRange(result.numPassedTests, { min: 0 }) ??
    0;
  return evidence;
}

type FilePassEvidence = ReturnType<typeof buildFilePassEvidence>;

function mergeFilePassEvidence(left: FilePassEvidence, right: FilePassEvidence) {
  return {
    disabledOptInTitles: [...left.disabledOptInTitles, ...right.disabledOptInTitles],
    passed: left.passed + right.passed,
    statuses: [...left.statuses, ...right.statuses],
  };
}

function collectReportedLiveTestFileEvidence(payload: unknown, repoRoot = process.cwd()) {
  if (!isUnknownRecord(payload) || !Array.isArray(payload.testResults)) {
    return null;
  }
  const evidenceByFile = new Map<string, FilePassEvidence>();
  for (const result of payload.testResults) {
    if (!isUnknownRecord(result)) {
      continue;
    }
    const name = normalizeReportFilePath(result.name, repoRoot);
    if (!name) {
      continue;
    }
    const evidence = buildFilePassEvidence(result);
    const existing = evidenceByFile.get(name);
    evidenceByFile.set(name, existing ? mergeFilePassEvidence(existing, evidence) : evidence);
  }
  return evidenceByFile;
}

function isDisabledOptionalLiveShardFile(
  file: string,
  evidence: FilePassEvidence | undefined,
  env: NodeJS.ProcessEnv = process.env,
) {
  const optInEnvNames = OPTIONAL_LIVE_SHARD_FILE_ENVS.get(file);
  const titles = evidence?.disabledOptInTitles;
  const optedOut =
    file === DECISION_FILE
      ? titles?.length === 1 && titles[0] === DECISION_OPT_OUT_TITLE
      : optInEnvNames &&
        !optInEnvNames.some((name) => parsePermissiveBooleanToken(env[name]) === true);
  if (!optedOut) {
    return false;
  }
  const statuses = evidence?.statuses ?? [];
  const nonSentinelStatuses = statuses.filter((status) => status !== "passed");
  return (
    statuses.length > 0 &&
    evidence?.passed === titles?.length &&
    nonSentinelStatuses.every((status) => SKIPPED_ASSERTION_STATUSES.has(status))
  );
}

function countEnabledLivePasses(evidence: FilePassEvidence | undefined) {
  return Math.max(0, (evidence?.passed ?? 0) - (evidence?.disabledOptInTitles.length ?? 0));
}

export function removeLiveShardReportFile(reportPath: fs.PathLike) {
  fs.rmSync(reportPath, { force: true });
}

const DECISION_PROVIDERS = ["celeris", "fastino", "nace", "perplexity-decisions"];

// The frozen native harness registers exactly one runIf case per provider. Never
// treat absent credentials as passing evidence or relax the other file guards.
function isUnexercisedDecisionCoverage(
  payload: Record<string, unknown>,
  repoRoot: string,
  env: NodeJS.ProcessEnv,
) {
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.OPENCLAW_LIVE_SUITE_ID !== "native-live-test" ||
    (env.OPENCLAW_LIVE_TEST && env.OPENCLAW_LIVE_TEST !== "1") ||
    env.CELERIS_API_KEY ||
    env.FASTINO_API_KEY ||
    env.NACE_API_KEY ||
    env.PERPLEXITY_API_KEY ||
    payload.success !== true ||
    payload.numFailedTests !== 0 ||
    payload.numFailedTestSuites !== 0 ||
    !Array.isArray(payload.testResults)
  ) {
    return false;
  }
  const results = payload.testResults
    .filter(isUnknownRecord)
    .filter((result) => normalizeReportFilePath(result.name, repoRoot) === DECISION_FILE);
  const [result] = results;
  if (
    results.length !== 1 ||
    result?.status !== "passed" ||
    !Array.isArray(result.assertionResults)
  ) {
    return false;
  }
  const skipped = new Set(
    result.assertionResults
      .filter(isUnknownRecord)
      .filter((assertion) => assertion.status === "skipped")
      .map((assertion) => assertion.title),
  );
  if (
    result.assertionResults.length !== DECISION_PROVIDERS.length ||
    !DECISION_PROVIDERS.every((provider) =>
      skipped.has(`evaluates a synthetic batch through native ${provider}`),
    )
  ) {
    return false;
  }
  const manifest: unknown = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"),
  );
  return (
    isUnknownRecord(manifest) && manifest.name === "openclaw" && manifest.version === "2026.11.34"
  );
}

export function validateLiveShardReportPayload(
  payload: unknown,
  expectedFiles: string[] = [],
  repoRoot = process.cwd(),
  env = process.env,
) {
  if (!isUnknownRecord(payload)) {
    return { ok: false, reason: "Vitest report is not an object." };
  }
  let passed;
  let total;
  try {
    passed = readNonNegativeInt(payload.numPassedTests, "numPassedTests");
    total = readNonNegativeInt(payload.numTotalTests, "numTotalTests");
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  if (passed > total) {
    return { ok: false, reason: "Vitest report numPassedTests exceeds numTotalTests." };
  }
  if (passed < 1) {
    return { ok: false, reason: "Vitest report has no passing live tests." };
  }
  if (expectedFiles.length > 0) {
    const fileEvidence = collectReportedLiveTestFileEvidence(payload, repoRoot);
    if (!fileEvidence) {
      return { ok: false, reason: "Vitest report is missing testResults file evidence." };
    }
    const normalizedFiles = expectedFiles.map((file) => normalizeReportFilePath(file, repoRoot));
    const missingFiles = normalizedFiles.filter((file) => !fileEvidence.has(file));
    if (missingFiles.length > 0) {
      return {
        ok: false,
        reason: `Vitest report missing selected live test file evidence: ${missingFiles.join(", ")}`,
      };
    }
    if (!normalizedFiles.some((file) => countEnabledLivePasses(fileEvidence.get(file)) > 0)) {
      return {
        ok: false,
        reason: "Vitest report has no enabled selected live test files with passing assertions.",
      };
    }
    const noPassFiles = normalizedFiles.filter((file) => {
      const evidence = fileEvidence.get(file);
      return (
        countEnabledLivePasses(evidence) < 1 &&
        !isDisabledOptionalLiveShardFile(file, evidence, env)
      );
    });
    if (
      noPassFiles.length === 1 &&
      noPassFiles[0] === DECISION_FILE &&
      isUnexercisedDecisionCoverage(payload, repoRoot, env)
    ) {
      return { ok: true, unexercised: DECISION_FILE };
    }
    if (noPassFiles.length > 0) {
      return {
        ok: false,
        reason: `Vitest report selected live test files had no passing assertions: ${noPassFiles.join(", ")}`,
      };
    }
  }
  return { ok: true };
}

function validateLiveShardReport(
  reportPath: fs.PathOrFileDescriptor,
  expectedFiles: string[] = [],
) {
  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const displayPath =
      typeof reportPath === "string"
        ? reportPath
        : typeof reportPath === "number"
          ? String(reportPath)
          : Buffer.isBuffer(reportPath)
            ? reportPath.toString()
            : fileURLToPath(reportPath);
    return { ok: false, reason: `Unable to read Vitest report ${displayPath}: ${message}` };
  }
  return validateLiveShardReportPayload(payload, expectedFiles);
}

export function buildLiveShardSpawnParams(
  env = process.env,
  platform = process.platform,
  runtimeEnv?: NodeJS.ProcessEnv,
) {
  return {
    detached: shouldUseDetachedVitestProcessGroup(platform),
    env: { ...env, ...runtimeEnv },
    stdio: "inherit",
  } satisfies Pick<PnpmRunnerParams, "detached" | "env" | "stdio">;
}

export function resolveLiveShardBuildEntrypoint(exists = fs.existsSync): string[] {
  if (exists("scripts/build-all.mts")) {
    return ["--import", "tsx", "scripts/build-all.mts"];
  }
  if (exists("scripts/build-all.mjs")) {
    return ["scripts/build-all.mjs"];
  }
  throw new Error("Live test shard cannot find scripts/build-all.{mts,mjs}");
}

export function resolveLiveShardBuildProfile(profile: string, helpOutput: string): string {
  return helpOutput.split("\n").includes(`  ${profile}`) ? profile : "full";
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rawArgs = process.argv.slice(2);
  const separatorIndex = rawArgs.indexOf("--");
  const optionArgs = separatorIndex >= 0 ? rawArgs.slice(0, separatorIndex) : rawArgs;
  if (optionArgs.includes("--help") || optionArgs.includes("-h")) {
    usage(process.stdout);
    process.exit(0);
  }

  let parsedArgs;
  try {
    parsedArgs = parseLiveShardArgs(rawArgs);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    usage();
    process.exit(2);
  }
  const { shard, listOnly, passthroughArgs } = parsedArgs;
  if (!shard) {
    usage();
    process.exit(2);
  }

  const suiteId = process.env.OPENCLAW_LIVE_SUITE_ID;
  let files;
  try {
    files = selectLiveShardFiles(shard, undefined, suiteId);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    usage();
    process.exit(2);
  }
  if (files.length === 0) {
    console.error(`Live test shard '${shard}' selected no files.`);
    process.exit(2);
  }

  if (listOnly) {
    for (const file of files) {
      console.log(file);
    }
    process.exit(0);
  }

  const preparation = resolveLiveShardPreparation(files, suiteId);
  if (preparation) {
    console.log(
      `[test:live:shard] preparing ${preparation.profile} for ${preparation.requiredArtifact}`,
    );
    const buildEntrypoint = resolveLiveShardBuildEntrypoint();
    const help = spawnSync(process.execPath, [...buildEntrypoint, "--help"], {
      env: { ...process.env, ...preparation.env },
      encoding: "utf8",
    });
    if (help.error) {
      console.error(help.error);
      process.exit(1);
    }
    if (help.signal) {
      process.kill(process.pid, help.signal);
      process.exit(1);
    }
    if ((help.status ?? 1) !== 0) {
      process.exit(help.status ?? 1);
    }
    const buildProfile = resolveLiveShardBuildProfile(preparation.profile, help.stdout);
    if (buildProfile !== preparation.profile) {
      console.log(
        `[test:live:shard] ${preparation.profile} is unavailable; preparing full build instead`,
      );
    }
    const result = spawnSync(process.execPath, [...buildEntrypoint, buildProfile], {
      env: { ...process.env, ...preparation.env },
      stdio: "inherit",
    });
    if (result.error) {
      console.error(result.error);
      process.exit(1);
    }
    if (result.signal) {
      process.kill(process.pid, result.signal);
      process.exit(1);
    }
    if ((result.status ?? 1) !== 0) {
      process.exit(result.status ?? 1);
    }
    if (!fs.existsSync(preparation.requiredArtifact)) {
      console.error(
        `[test:live:shard] ${preparation.profile} did not produce ${preparation.requiredArtifact}`,
      );
      process.exit(1);
    }
  }

  console.log(`[test:live:shard] ${shard}: ${files.length} file(s)`);
  const reportPath = buildLiveShardReportPath(shard, process.env);
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  removeLiveShardReportFile(reportPath);
  const spawnParams = buildLiveShardSpawnParams(
    process.env,
    process.platform,
    preparation?.runtimeEnv,
  );
  const child = spawnPnpmRunner({
    pnpmArgs: buildLiveShardPnpmArgs(files, addLiveShardReportArgs(passthroughArgs, reportPath)),
    ...spawnParams,
  });
  const cleanup = installVitestProcessGroupCleanup({
    child,
    forceSignal: "SIGKILL",
    forceSignalDelayMs: 100,
  });
  createVitestProcessCompletion({ child, detached: spawnParams.detached })
    .finally(cleanup.teardown)
    .then(
      ({ code, signal }) => {
        const forwardedSignal = cleanup.getForwardedSignal();
        if (forwardedSignal) {
          process.kill(process.pid, forwardedSignal);
          return;
        }
        if (signal) {
          process.kill(process.pid, signal as NodeJS.Signals);
          return;
        }
        if ((code ?? 1) === 0) {
          const validation = validateLiveShardReport(reportPath, files);
          if ("unexercised" in validation && validation.unexercised) {
            process.stderr.write(
              `::warning file=${validation.unexercised}::2026.11.34 Decision coverage unexercised: all four provider credentials absent; four skipped cases, no provider proof.\n`,
            );
          }
          if (!validation.ok) {
            process.stderr.write(`[test:live:shard] ${validation.reason}\n`);
            process.exit(1);
          }
        }
        process.exit(code ?? 1);
      },
      (error: unknown) => {
        console.error(error);
        process.exit(1);
      },
    );
}
