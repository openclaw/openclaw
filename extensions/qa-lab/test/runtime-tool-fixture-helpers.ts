import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { closeQaRuntimeStores } from "openclaw/plugin-sdk/qa-runtime";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { resolveStorePath, upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { appendSessionTranscriptMessageByIdentity } from "openclaw/plugin-sdk/session-transcript-runtime";
import { appendSqliteTrajectoryRuntimeEvents } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { vi } from "vitest";
import { createQaBusState } from "../src/bus-state.js";
import { createQaChannelTransport } from "../src/qa-channel-transport.js";
import { runRuntimeToolFixture } from "../src/runtime-tool-fixture.js";
import * as suiteRuntimeAgentMedia from "../src/suite-runtime-agent-media.js";
import * as suiteRuntimeAgentProcess from "../src/suite-runtime-agent-process.js";
import * as suiteRuntimeAgentSession from "../src/suite-runtime-agent-session.js";
import * as suiteRuntimeGateway from "../src/suite-runtime-gateway.js";
import type { QaSuiteRuntimeEnv } from "../src/suite-runtime-types.js";

let suiteRoot: string | undefined;
let fixtureIndex = 0;
const tempRoots: string[] = [];

async function makeEnv(overrides: Partial<QaSuiteRuntimeEnv> = {}): Promise<QaSuiteRuntimeEnv> {
  // openclaw-temp-dir: allow suite-owned session stores drain once before removal
  suiteRoot ??= await fs.mkdtemp(
    path.join(realpathSync.native(os.tmpdir()), "runtime-tool-fixture-"),
  );
  const tempRoot = path.join(suiteRoot, `case-${++fixtureIndex}`);
  const workspaceDir = path.join(tempRoot, "workspace");
  await fs.mkdir(workspaceDir, { recursive: true });
  tempRoots.push(tempRoot);
  return {
    outputDir: tempRoot,
    repoRoot: tempRoot,
    providerMode: "mock-openai",
    primaryModel: "openai/gpt-5.6-luna",
    alternateModel: "openai/gpt-5.6-luna",
    mock: null,
    cfg: {},
    transport: createQaChannelTransport(createQaBusState()),
    gateway: {
      baseUrl: "http://127.0.0.1:1",
      tempRoot,
      workspaceDir,
      runtimeEnv: {},
      call: vi.fn(),
    },
    ...overrides,
  };
}

type RuntimeToolFixtureConfig = Parameters<typeof runRuntimeToolFixture>[1];
type RuntimeToolFixtureDeps = {
  createSession: typeof suiteRuntimeAgentSession.createSession;
  readEffectiveTools: typeof suiteRuntimeAgentSession.readEffectiveTools;
  runAgentPrompt: (
    ...args: Parameters<typeof suiteRuntimeAgentProcess.runAgentPrompt>
  ) => Promise<unknown>;
  fetchJson: (url: string) => Promise<unknown>;
  ensureImageGenerationConfigured: (env: QaSuiteRuntimeEnv) => Promise<unknown>;
};

function runRuntimeToolFixtureWithDeps(
  env: QaSuiteRuntimeEnv,
  config: RuntimeToolFixtureConfig,
  deps: RuntimeToolFixtureDeps,
  onSessionKeys?: Parameters<typeof runRuntimeToolFixture>[2],
) {
  vi.spyOn(suiteRuntimeAgentSession, "createSession").mockImplementation(deps.createSession);
  vi.spyOn(suiteRuntimeAgentSession, "readEffectiveTools").mockImplementation(
    deps.readEffectiveTools,
  );
  vi.spyOn(suiteRuntimeAgentProcess, "runAgentPrompt").mockImplementation(async (...args) => {
    await deps.runAgentPrompt(...args);
    return { started: {}, waited: {} };
  });
  vi.spyOn(suiteRuntimeGateway, "fetchJson").mockImplementation(deps.fetchJson);
  vi.spyOn(suiteRuntimeAgentMedia, "ensureImageGenerationConfigured").mockImplementation(
    async (envArg) => {
      await deps.ensureImageGenerationConfigured(envArg);
    },
  );
  return runRuntimeToolFixture(env, config, onSessionKeys);
}

function transcriptToolCall(
  toolName: string,
  phase: "happy" | "failure",
  input: Record<string, unknown>,
) {
  return {
    role: "assistant",
    content: [
      {
        type: "tool_use",
        id: `call-${toolName}-${phase}`,
        name: toolName,
        input,
      },
    ],
  };
}

function transcriptToolResult(
  toolName: string,
  phase: "happy" | "failure",
  content: string,
  isError?: boolean,
) {
  return {
    role: "tool",
    toolName,
    tool_call_id: `call-${toolName}-${phase}`,
    ...(isError === undefined ? {} : { isError }),
    content,
  };
}

function runLiveRuntimeToolFixture(
  env: QaSuiteRuntimeEnv,
  params: {
    toolName?: string;
    config?: RuntimeToolFixtureConfig;
    tools?: Iterable<string>;
    runAgentPrompt?: RuntimeToolFixtureDeps["runAgentPrompt"];
    onSessionKeys?: Parameters<typeof runRuntimeToolFixture>[2];
  } = {},
) {
  const toolName = params.toolName ?? "read";
  return runRuntimeToolFixtureWithDeps(
    env,
    params.config ?? runtimeToolFixtureConfig(toolName),
    runtimeToolFixtureDeps({
      tools: params.tools ?? [toolName],
      runAgentPrompt: params.runAgentPrompt,
    }),
    params.onSessionKeys,
  );
}

const MOCK_BASE_URL = "http://127.0.0.1:9999";

function runtimeToolFixtureConfig(
  toolName: string,
  overrides: RuntimeToolFixtureConfig = {},
): RuntimeToolFixtureConfig {
  return {
    toolName,
    toolCoverage: {
      bucket: "openclaw-dynamic-integration",
      expectedLayer: "openclaw-dynamic",
      capabilityLayer: "openclaw-dynamic-direct",
    },
    ...overrides,
  };
}

function runtimeToolFixtureDeps(
  params: {
    tools?: Iterable<string>;
    fetchJson?: RuntimeToolFixtureDeps["fetchJson"];
    runAgentPrompt?: RuntimeToolFixtureDeps["runAgentPrompt"];
  } = {},
): RuntimeToolFixtureDeps {
  return {
    createSession: vi.fn(async (_env, _label, key) => key!),
    readEffectiveTools: vi.fn(async () => new Set(params.tools)),
    runAgentPrompt: params.runAgentPrompt ?? vi.fn(async () => ({})),
    fetchJson: params.fetchJson ?? vi.fn(),
    ensureImageGenerationConfigured: vi.fn(),
  };
}

function mockRequestLog(requests: Array<Record<string, unknown>>) {
  return vi.fn().mockResolvedValueOnce({ cursor: 0 }).mockResolvedValueOnce(requests);
}

function mockToolRequests(params: {
  toolName?: string;
  happyArgs?: Record<string, unknown>;
  happyOutput?: string;
  failureArgs?: Record<string, unknown>;
  failureOutput?: string;
  happyCallId?: string;
  happyOutputCallId?: string;
  failureCallId?: string;
  failureOutputCallId?: string;
  omitHappyOutput?: boolean;
  omitFailureOutput?: boolean;
}) {
  const toolName = params.toolName ?? "read";
  const happyCallId = params.happyCallId ?? `call-${toolName}-happy`;
  const failureCallId = params.failureCallId ?? `call-${toolName}-failure`;
  return [
    {
      allInputText: `target=${toolName}`,
      plannedToolCallId: happyCallId,
      plannedToolName: toolName,
      plannedToolArgs: params.happyArgs ?? { path: "README.md" },
    },
    ...(params.omitHappyOutput
      ? []
      : [
          {
            allInputText: `target=${toolName}`,
            toolOutputCallId: params.happyOutputCallId ?? happyCallId,
            toolOutput: params.happyOutput ?? "README contents",
          },
        ]),
    {
      allInputText: `failure target=${toolName}`,
      plannedToolCallId: failureCallId,
      plannedToolName: toolName,
      plannedToolArgs: params.failureArgs ?? { path: "/missing" },
    },
    ...(params.omitFailureOutput
      ? []
      : [
          {
            allInputText: `failure target=${toolName}`,
            toolOutputCallId: params.failureOutputCallId ?? failureCallId,
            toolOutput: params.failureOutput ?? "ENOENT: no such file or directory",
          },
        ]),
  ];
}

async function runMockRuntimeToolFixture(params: {
  env?: QaSuiteRuntimeEnv;
  toolName?: string;
  requests: Array<Record<string, unknown>>;
  config?: RuntimeToolFixtureConfig;
  tools?: Iterable<string>;
  runAgentPrompt?: RuntimeToolFixtureDeps["runAgentPrompt"];
  forceCodex?: boolean;
  onSessionKeys?: Parameters<typeof runRuntimeToolFixture>[2];
}) {
  const toolName = params.toolName ?? "read";
  const env = params.env ?? (await makeEnv({ mock: { baseUrl: MOCK_BASE_URL } }));
  if (params.forceCodex) {
    env.runtimeId = "codex";
  }
  return runRuntimeToolFixtureWithDeps(
    env,
    runtimeToolFixtureConfig(toolName, {
      promptSnippet: `target=${toolName}`,
      failurePromptSnippet: `failure target=${toolName}`,
      ...params.config,
    }),
    runtimeToolFixtureDeps({
      tools: params.tools ?? [toolName],
      fetchJson: mockRequestLog(params.requests),
      runAgentPrompt: params.runAgentPrompt,
    }),
    params.onSessionKeys,
  );
}

async function simulateRuntimePatchHappyTurn(
  env: Pick<QaSuiteRuntimeEnv, "gateway">,
  params: { sessionKey: string },
  contents: string | null = "runtime patch\n",
) {
  if (params.sessionKey.endsWith(":happy") && contents !== null) {
    await fs.writeFile(
      path.join(env.gateway.workspaceDir, "runtime-tool-fixture-patch.txt"),
      contents,
      "utf8",
    );
  }
  return {};
}

function runtimePatchAddInput(file = "runtime-tool-fixture-patch.txt") {
  return `*** Begin Patch\n*** Add File: ${file}\n+runtime patch\n*** End Patch\n`;
}

function runtimePatchUpdateInput(
  file = "../runtime-tool-fixture-denied.txt",
  context = "runtime-tool-fixture-denied-original",
) {
  return `*** Begin Patch\n*** Update File: ${file}\n@@\n-${context}\n+runtime patch outside the workspace\n*** End Patch\n`;
}

export async function writeQaSessionTranscript(
  env: QaSuiteRuntimeEnv,
  sessionKey: string,
  messages: Array<Record<string, unknown>>,
) {
  const sessionId = sessionKey.replace(/[^a-z0-9]+/giu, "-");
  const sessionEnv = {
    ...process.env,
    OPENCLAW_STATE_DIR: path.join(env.gateway.tempRoot, "state"),
  };
  // The real transcript readers need the same authored config as the isolated writer.
  setRuntimeConfigSnapshot(env.cfg);
  await upsertSessionEntry({
    agentId: "qa",
    env: sessionEnv,
    sessionKey,
    entry: { sessionId, updatedAt: Date.now() },
  });
  for (const message of messages) {
    await appendSessionTranscriptMessageByIdentity({
      agentId: "qa",
      env: sessionEnv,
      sessionId,
      sessionKey,
      message,
    });
  }
}

export async function writeRuntimeToolTranscripts(
  env: QaSuiteRuntimeEnv,
  toolName: string,
  happyMessages: Array<Record<string, unknown>>,
  failureMessages: Array<Record<string, unknown>>,
) {
  await writeQaSessionTranscript(env, `agent:qa:runtime-tool:${toolName}:happy`, happyMessages);
  await writeQaSessionTranscript(env, `agent:qa:runtime-tool:${toolName}:failure`, failureMessages);
}

export function writeToolSearchDiscoveryEvidence(
  env: QaSuiteRuntimeEnv,
  toolName: string,
  phase: "happy" | "failure",
  targetCallId = `call-${toolName}-${phase}`,
  options?: {
    callStatus?: string | null;
    catalog?: { toolIds?: string[]; runId?: string; seq?: number };
  },
) {
  const sessionKey = `agent:qa:runtime-tool:${toolName}:${phase}`;
  const sessionId = sessionKey.replace(/[^a-z0-9]+/giu, "-");
  const sessionEnv = {
    ...process.env,
    OPENCLAW_STATE_DIR: path.join(env.gateway.tempRoot, "state"),
  };
  const storePath = resolveStorePath(undefined, { agentId: "qa", env: sessionEnv });
  if (options?.catalog) {
    const common = {
      traceSchema: "openclaw-trajectory" as const,
      schemaVersion: 1 as const,
      traceId: sessionId,
      source: "runtime" as const,
      ts: new Date().toISOString(),
      sessionId,
      sessionKey,
      runId: `run-${phase}`,
    };
    const events = [
      {
        ...common,
        type: "tool.search.result",
        seq: options.catalog.seq ?? 1,
        runId: options.catalog.runId ?? common.runId,
        data: {
          parentToolCallId: `search-${phase}`,
          toolIds: options.catalog.toolIds ?? [`openclaw:core:${toolName}`],
        },
      },
      {
        ...common,
        type: "tool.call",
        seq: 2,
        data: { toolCallId: targetCallId, name: toolName },
      },
    ].toSorted((left, right) => left.seq - right.seq);
    appendSqliteTrajectoryRuntimeEvents(
      { agentId: "qa", env: sessionEnv, sessionId, storePath },
      events,
    );
    return;
  }
  appendSqliteTrajectoryRuntimeEvents({ agentId: "qa", env: sessionEnv, sessionId, storePath }, [
    {
      traceSchema: "openclaw-trajectory",
      schemaVersion: 1,
      traceId: sessionId,
      source: "runtime",
      type: "tool.search.discovery",
      ts: new Date().toISOString(),
      seq: 1,
      sessionId,
      sessionKey,
      runId: `run-${phase}`,
      data: {
        threadId: `thread-${phase}`,
        turnId: `turn-${phase}`,
        search: {
          callId: `search-${phase}`,
          callExecution: "client",
          ...(options?.callStatus === null
            ? {}
            : { callStatus: options?.callStatus ?? "completed" }),
          outputExecution: "client",
          outputStatus: "completed",
          tools: [{ namespace: "openclaw", name: toolName }],
        },
        target: {
          callId: targetCallId,
          namespace: "openclaw",
          name: toolName,
          success: phase === "happy",
        },
      },
    },
  ]);
}

export async function cleanupRuntimeToolFixtureTempRoots() {
  if (!suiteRoot) {
    return;
  }
  await Promise.all(tempRoots.map((root) => closeQaRuntimeStores(root)));
  clearRuntimeConfigSnapshot();
  await fs.rm(suiteRoot, { recursive: true, force: true });
  tempRoots.length = 0;
  suiteRoot = undefined;
}

export {
  makeEnv,
  MOCK_BASE_URL,
  mockToolRequests,
  runLiveRuntimeToolFixture,
  runMockRuntimeToolFixture,
  runRuntimeToolFixtureWithDeps,
  runtimePatchAddInput,
  runtimePatchUpdateInput,
  runtimeToolFixtureConfig,
  runtimeToolFixtureDeps,
  simulateRuntimePatchHappyTurn,
  transcriptToolCall,
  transcriptToolResult,
};
export type { RuntimeToolFixtureConfig, RuntimeToolFixtureDeps };
