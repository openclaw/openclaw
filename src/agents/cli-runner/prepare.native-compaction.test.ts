import fs from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { McpLoopbackRequestContext } from "../../gateway/mcp-grant-store.js";
import {
  resolveMcpLoopbackPolicyTools,
  resolveMcpLoopbackScopedTools,
} from "../../gateway/mcp-http.runtime.js";
import type {
  CliBackendExecuteContext,
  CliBackendPlugin,
} from "../../plugins/cli-backend.types.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { testing as cliBackendsTesting } from "../cli-backends.test-support.js";
import {
  createCliRunnerPrepareFixture,
  createTestMcpLoopbackClientGrant,
} from "../cli-runner.test-helpers.js";
import { loadPersistedSessionEntry } from "../command/session-store.test-support.js";
import { compactNativeCliSession } from "../embedded-agent-runner/compact.js";
import { executePreparedCliRun } from "./execute.js";
import {
  createManagedRun,
  createSuccessfulProcessExit,
  supervisorSpawnMock,
} from "./execute.test-support.js";
import { prepareCliRunContext } from "./prepare.js";
import {
  resetCliRunnerPrepareTestDeps,
  setCliRunnerPrepareTestDeps,
} from "./prepare.test-support.js";

const { buildAnthropicCliBackend } = await loadBundledPluginFacade<{
  buildAnthropicCliBackend: () => CliBackendPlugin;
}>({ pluginId: "anthropic", artifactBasename: "api.js" });

const nativeSessionId = "8f0e7a52-5b8e-4f4e-9d47-3c1f0b9a2d61";
const sent: CliBackendExecuteContext[] = [];
const grantContexts: McpLoopbackRequestContext[] = [];
let fixture: ReturnType<typeof createCliRunnerPrepareFixture>;

beforeEach(() => {
  sent.length = 0;
  grantContexts.length = 0;
  const backend = buildAnthropicCliBackend();
  cliBackendsTesting.setDepsForTest({
    resolvePluginSetupCliBackend: () => undefined,
    resolveRuntimeCliBackends: () => [
      {
        ...backend,
        pluginId: "anthropic",
        config: { ...backend.config, command: process.execPath },
        // Only provider I/O is replaced; preparation and execution run their production paths.
        runtimeArtifact: undefined,
        prepareExecution: async (context) => ({
          ...(await backend.prepareExecution?.(context)),
          async *execute(input: CliBackendExecuteContext) {
            sent.push(input);
            yield { type: "result", subtype: "success", result: "ok", session_id: nativeSessionId };
          },
        }),
      },
    ],
  });
  setCliRunnerPrepareTestDeps({
    isWorkspaceBootstrapPending: async () => false,
    resolveBootstrapContextForRun: async () => ({ bootstrapFiles: [], contextFiles: [] }),
    getActiveMcpLoopbackRuntime: () => ({
      port: 31783,
      ownerToken: "fixture-owner",
    }),
    mintMcpLoopbackClientGrant: (grant: { context: McpLoopbackRequestContext }) => {
      grantContexts.push(grant.context);
      return createTestMcpLoopbackClientGrant(grant);
    },
    bindMcpLoopbackClientGrantAdmission: () => true,
    activateMcpLoopbackClientGrantCapture: () => ({ captureNativeToolAuthority: () => true }),
    revokeMcpLoopbackClientGrant: () => true,
    revokeMintedMcpLoopbackClientGrant: () => true,
    resolveMcpLoopbackPolicyTools,
    resolveMcpLoopbackScopedTools,
    resolveOpenClawReferencePaths: async () => ({ docsPath: null, sourcePath: null }),
    getCliLiveSessionGeneration: () => undefined,
    loadManifestModelCatalog: () => [],
  });
  fixture = createCliRunnerPrepareFixture(prepareCliRunContext);
});

afterEach(async () => {
  supervisorSpawnMock.mockReset();
  await fixture.cleanup();
  resetCliRunnerPrepareTestDeps();
  cliBackendsTesting.resetDepsForTest();
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
});

it("recovers manual compaction from a fork checkpoint lost to parent compaction", async () => {
  const { dir, sessionTarget } = fixture.session;
  vi.stubEnv("HOME", dir);
  const { sessionKey, storePath } = sessionTarget;
  const config = {
    agents: { defaults: { workspace: dir } },
    session: { store: storePath },
    plugins: { enabled: false },
  };
  setRuntimeConfigSnapshot(config);
  const pin = "11111111-2222-3333-4444-555555555555";
  const child = "22222222-2222-3333-4444-555555555555";
  const binding = {
    sessionId: nativeSessionId,
    resumeCheckpointId: pin,
    forkNextResume: true as const,
  };
  await patchSessionEntryCore(sessionTarget, () => ({
    cliSessionBindings: { "claude-cli": binding },
  }));
  fixture.appendTranscript({
    id: "fork-point",
    parentId: null,
    timestamp: "2026-01-01T00:00:00Z",
    message: { role: "user", content: "the blue notebook", timestamp: 1 },
  });
  const reply = (records: object[], exitCode = 0) =>
    createManagedRun({
      ...createSuccessfulProcessExit(),
      exitCode,
      stdout: records.map((r) => JSON.stringify(r)).join("\n"),
    });
  supervisorSpawnMock.mockImplementation(async (spawn) => {
    if (spawn.mode !== "child") {
      throw new Error("expected a child process");
    }
    const { argv } = spawn;
    if (argv.includes(nativeSessionId)) {
      expect(argv).toContain("--fork-session");
      expect(argv[argv.indexOf("--resume-session-at") + 1]).toBe(pin);
      return reply(
        [
          {
            type: "result",
            subtype: "error_during_execution",
            is_error: true,
            num_turns: 0,
            session_id: "rejected-launch",
            errors: [`No message found with message.uuid of: ${pin}`],
          },
        ],
        1,
      );
    }
    if (!argv.includes("--resume")) {
      expect(spawn.input).toContain("the blue notebook");
      expect(argv[argv.indexOf("--tools") + 1]).toBe("");
      return reply([
        {
          type: "assistant",
          uuid: "seed-row",
          session_id: child,
          message: { role: "assistant", content: [{ type: "text", text: "OK" }] },
        },
        { type: "result", subtype: "success", result: "OK", session_id: child },
      ]);
    }
    expect(argv[argv.indexOf("--resume") + 1]).toBe(child);
    expect(argv).not.toContain("--fork-session");
    expect(argv.at(-1)).toBe("/compact keep decisions");
    return reply([
      { type: "system", subtype: "compact_boundary", session_id: child },
      {
        type: "user",
        isSynthetic: true,
        isReplay: false,
        uuid: "child-summary",
        session_id: child,
      },
      { type: "result", subtype: "success", result: "", session_id: child },
    ]);
  });
  const compact = async () => {
    const entry = loadPersistedSessionEntry(storePath, sessionKey);
    const result = await compactNativeCliSession({
      runtime: "claude-cli",
      runControlOperation: (run) => run(entry),
      compactParams: {
        sessionTarget,
        sessionId: sessionTarget.sessionId,
        sessionKey,
        sessionFile: sessionKey,
        workspaceDir: dir,
        agentId: "main",
        provider: "anthropic",
        model: "opus",
        trigger: "manual",
        skillsSnapshot: { prompt: "", skills: [] },
        config,
        customInstructions: "keep decisions",
        cliSessionBinding: entry?.cliSessionBindings?.["claude-cli"],
      },
    });
    if (!result?.ok) {
      throw new Error(
        `Compaction failed after ${supervisorSpawnMock.mock.calls.length} CLI launches. ${result?.reason?.split("failed to compact its native session: ").at(-1)}`,
      );
    }
    expect(result.compacted).toBe(true);
  };
  await compact();
  const saved = loadPersistedSessionEntry(storePath, sessionKey)?.cliSessionBindings?.[
    "claude-cli"
  ];
  expect(saved).toMatchObject({
    sessionId: child,
    resumeCheckpointId: "child-summary",
    reseedReceipt: { omittedAssistantId: "seed-row", omittedSummaryId: "child-summary" },
  });
  expect(saved?.forkNextResume).toBeUndefined();
  await compact();
  expect(supervisorSpawnMock).toHaveBeenCalledTimes(4);
});

it.each([
  ["default tools", false],
  ["workspace-only tools with a managed native tool", true],
])(
  "manual compaction resends the turn's cached prefix without tool authority (%s)",
  async (_name, workspaceOnly) => {
    const { dir, sessionTarget } = fixture.session;
    vi.stubEnv("HOME", dir);
    const managedNativeTools = { default: ["Agent"] };
    const config: OpenClawConfig = {
      agents: { defaults: { workspace: dir } },
      session: { store: sessionTarget.storePath },
      plugins: workspaceOnly
        ? { enabled: false, entries: { anthropic: { config: { managedNativeTools } } } }
        : { enabled: false },
      tools: { allow: ["read"], ...(workspaceOnly ? { fs: { workspaceOnly: true } } : {}) },
    };
    setRuntimeConfigSnapshot(config);
    const run = async (overrides: Parameters<typeof fixture.prepare>[0]) => {
      const context = await fixture.prepare({
        config,
        sessionKey: sessionTarget.sessionKey,
        provider: "claude-cli",
        model: "opus",
        cliSessionId: nativeSessionId,
        cliSessionBinding: { sessionId: nativeSessionId },
        ...overrides,
      });
      try {
        await executePreparedCliRun(context, nativeSessionId);
      } finally {
        await context.preparedBackend.cleanup?.();
      }
    };
    // Only the reply pipeline knows inbound metadata; compaction must still send it.
    await run({ prompt: "follow-up", extraSystemPrompt: "TURN-ONLY-INBOUND-METADATA" });
    // Compaction runs as its own resumed process; read what that process receives.
    let compaction: { argv: string[]; systemPrompt: string } | undefined;
    supervisorSpawnMock.mockImplementationOnce(async (spawn) => {
      if (spawn.mode !== "child") {
        throw new Error("compaction must run as a child process");
      }
      const { argv } = spawn;
      const file = argv.indexOf("--system-prompt-file") + 1;
      compaction = { argv, systemPrompt: file ? fs.readFileSync(argv[file] ?? "", "utf8") : "" };
      const stdout = [
        { type: "system", subtype: "compact_boundary", session_id: nativeSessionId },
        { type: "result", result: "", session_id: nativeSessionId },
      ];
      return createManagedRun({
        ...createSuccessfulProcessExit(),
        stdout: stdout.map((record) => JSON.stringify(record)).join("\n"),
      });
    });
    await run({ prompt: "/compact", controlOperation: "compact" });

    const [turn] = sent;
    expect(turn?.systemPrompt).toContain("TURN-ONLY-INBOUND-METADATA");
    // Turns replace Claude Code's prompt with OpenClaw's; the compaction process must too.
    expect(compaction?.systemPrompt).toBe(turn?.systemPrompt);
    expect(compaction?.argv).not.toContain("--append-system-prompt-file");
    expect(compaction?.argv.at(-1)).toBe("/compact");
    expect(compaction?.argv).toEqual(expect.arrayContaining(["--resume", nativeSessionId]));
    const tools = (args: readonly string[]) => args[args.indexOf("--tools") + 1];
    expect(tools(compaction?.argv ?? [])).toBe(tools(turn?.args ?? []));
    expect(turn?.args).toContain("--disable-slash-commands");
    expect(compaction?.argv).not.toContain("--disable-slash-commands");
    expect(grantContexts.map((context) => context.toolCallsRefused)).toEqual([undefined, true]);
  },
);
