import fs from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createNoisyPngBuffer,
  createSolidPngBuffer,
} from "../../../test/helpers/image-fixtures.js";
import { makeTextToolResult } from "../../../test/helpers/text-tool-result.js";
import { makeUserMessage } from "../../../test/helpers/user-message.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { CliHistoryBoundary } from "../../config/sessions/cli-history-boundary.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { McpLoopbackRequestContext } from "../../gateway/mcp-grant-store.js";
import {
  resolveMcpLoopbackPolicyTools,
  resolveMcpLoopbackScopedTools,
} from "../../gateway/mcp-http.runtime.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { saveMediaBuffer } from "../../media/store.js";
import type {
  CliBackendExecuteContext,
  CliBackendPlugin,
} from "../../plugins/cli-backend.types.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-helpers.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { testing as cliBackendsTesting } from "../cli-backends.test-support.js";
import { runPreparedCliAgent } from "../cli-runner.js";
import {
  createCliRunnerPrepareFixture,
  createTestMcpLoopbackClientGrant,
} from "../cli-runner.test-helpers.js";
import { FailoverError } from "../failover-error.js";
import { SessionManager } from "../sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../test-helpers/agent-message-fixtures.js";
import { executePreparedCliRun } from "./execute.js";
import {
  createManagedRun,
  createSuccessfulProcessExit,
  supervisorSpawnMock,
} from "./execute.test-support.js";
import type { CliModelRequestPayload } from "./model-request-hook.js";
import { prepareCliRunContext } from "./prepare.js";
import {
  resetCliRunnerPrepareTestDeps,
  setCliRunnerPrepareTestDeps,
} from "./prepare.test-support.js";
import { captureCliRunStartTime } from "./types.js";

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
        config: {
          ...backend.config,
          command: process.execPath,
          modelAliases: {
            ...backend.config.modelAliases,
            "windowed-opus[1m]": "claude-opus-4-7[1m]",
            "claude-opus-4-7": "opus",
          },
        },
        // Only provider I/O is replaced; preparation and execution run their production paths.
        runtimeArtifact: undefined,
        validateExecution: undefined,
        prepareExecution: async (context) => ({
          ...(await backend.prepareExecution?.(context)),
          async *execute(input: CliBackendExecuteContext) {
            sent.push(input);
            if (input.args.includes("missing-picture")) {
              throw new FailoverError("Missing checkpoint", { reason: "session_expired" });
            }
            const sessionId = input.args.includes("--fork-session")
              ? "fork-successor"
              : nativeSessionId;
            yield {
              type: "assistant",
              uuid: `reply-${sent.length}`,
              session_id: sessionId,
              message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
            };
            yield { type: "result", subtype: "success", result: "ok", session_id: sessionId };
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
  vi.stubEnv("HOME", fixture.session.dir);
});

afterEach(async () => {
  await fixture.cleanup();
  resetCliRunnerPrepareTestDeps();
  cliBackendsTesting.resetDepsForTest();
  clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
});

async function run(config: OpenClawConfig, overrides: Parameters<typeof fixture.prepare>[0]) {
  const context = await fixture.prepare({
    config,
    sessionKey: fixture.session.sessionTarget.sessionKey,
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
}

it("reuses the selected reply's prompt and context window only on its model", async () => {
  const config: OpenClawConfig = { plugins: { enabled: false } };
  setRuntimeConfigSnapshot(config);
  await run(config, {
    model: "opus",
    nativeModelId: "claude-opus-5-5[1m]",
    extraSystemPrompt: "First instructions",
  });
  await run(config, {
    model: "windowed-opus[1m]",
    extraSystemPrompt: "Later instructions",
    contextWindow: "200k",
  });
  const fork = {
    controlOperation: "fork",
    forkCliSessionOnResume: true,
    cliSessionResumeAt: "reply-1",
  } as const;
  await run(config, { ...fork, model: "opus[1m]", nativeModelId: "claude-opus-5-5[1m]" });
  await run(config, { ...fork, cliSessionResumeAt: "reply-2", model: "windowed-opus[1m]" });
  await run(config, { ...fork, model: "haiku" });
  const [first, second, bare, capped, override] = sent;
  expect(first?.systemPrompt).toContain("First instructions");
  expect(bare).toMatchObject({ systemPrompt: first?.systemPrompt, modelId: "opus" });
  expect(bare?.env.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBeUndefined();
  expect(capped).toMatchObject({
    systemPrompt: second?.systemPrompt,
    modelId: "claude-opus-4-7",
    env: { CLAUDE_CODE_DISABLE_1M_CONTEXT: "1", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000" },
  });
  expect(override?.modelId).toBe("haiku");
  expect(override?.systemPrompt).toContain("claude-cli/haiku");

  await run(config, { model: "opus-4.7[1m]" });
  await run(config, {
    ...fork,
    cliSessionResumeAt: `reply-${sent.length}`,
    model: "opus-4.7",
  });
  expect(sent.at(-1)).toMatchObject({
    modelId: "claude-opus-4-7[1m]",
    env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1000000" },
  });

  const node = await fixture.prepare({
    ...fork,
    config,
    provider: "claude-cli",
    model: "opus-5-5",
    cliSessionId: nativeSessionId,
    sessionEntry: { sessionId: "session-test", updatedAt: 1, execHost: "node", execNode: "node-a" },
  });
  try {
    expect(node.systemPrompt).toBe("");
    expect(node.params.contextWindow).toBeUndefined();
  } finally {
    await node.preparedBackend.cleanup?.();
  }
});

it("restores saved screenshots in fresh and retried plugin forks", async ({ onTestFinished }) => {
  const { dir } = fixture.session;
  vi.stubEnv("OPENCLAW_STATE_DIR", dir);
  setRuntimeConfigSnapshot({});
  const manager = SessionManager.inMemory(dir);
  const png = createSolidPngBuffer(1, 1, { r: 15, g: 125, b: 255 });
  const saved = await saveMediaBuffer(png, "image/png");
  const append = (text: string, id: string, senderName?: string) => {
    const message = {
      ...makeUserMessage(text, 1),
      __openclaw: {
        senderName,
        media: [{ kind: "image", url: `media://inbound/${id}` }],
        mediaImageLayout: { slots: [{ kind: "inline", factIndex: 0 }] },
      },
    };
    return manager.appendMessageAsync(message);
  };
  const blue = createSolidPngBuffer(1, 1, { r: 0, g: 0, b: 255 });
  await append("Discarded caption", saved.id);
  await append(
    "x".repeat(16_000) + "Partial caption",
    (await saveMediaBuffer(blue, "image/png")).id,
  );
  await append("Missing callout", "missing.png");
  await manager.appendMessageAsync(makeUserMessage("Earlier text only.", 0));
  await append("", saved.id);
  const sessionId = manager.getSessionId();
  const prepare = async (
    cliHistoryBoundary?: CliHistoryBoundary,
    overrides?: Parameters<typeof fixture.prepare>[0],
  ) => {
    const context = await fixture.prepare({
      provider: "claude-cli",
      model: "opus",
      cliToolAvailability: { native: [], openClaw: [] },
      sessionManager: manager,
      cliForkHistorySource: { sessionId, cliHistoryBoundary },
      ...overrides,
    });
    onTestFinished(() => context.preparedBackend.cleanup?.());
    return context;
  };
  const selected = await prepare();
  expect(selected.forkImages).toEqual([
    { type: "image", data: png.toString("base64"), mimeType: "image/png" },
  ]);
  expect(selected.openClawHistoryPrompt).toMatch(
    /User: Earlier text only\.[\s\S]*User: \[Image message 1\]/u,
  );
  await expect(
    prepare({ sessionId, version: 1, state: "known", authFingerprint: "a".repeat(64) }),
  ).rejects.toThrow("The current Claude account cannot read the selected conversation.");

  const recover = async (boundary?: CliHistoryBoundary) => {
    const context = await prepare(boundary, {
      controlOperation: "fork",
      sessionKey: "agent:main:fork",
      cliSessionBinding: { sessionId: nativeSessionId, resumeCheckpointId: "missing-picture" },
      forkCliSessionOnResume: true,
      cliSessionResumeAt: "missing-picture",
    });
    return runPreparedCliAgent({
      ...context,
      ...captureCliRunStartTime(),
      contextWindowInfo: { tokens: 32_000, source: "modelsConfig" },
    });
  };
  await recover();
  const retry = sent.at(-1);
  expect(retry?.promptContext?.forkInputImages?.map((image) => image.data)).toEqual([
    blue.toString("base64"),
    png.toString("base64"),
  ]);
  expect(retry?.prompt.includes("Discarded caption")).toBe(false);
  expect(retry?.prompt).toMatch(
    /Partial caption\n\[Screenshot 2\][\s\S]*Missing callout\n\[Screenshot 3\][\s\S]*\[Screenshot 4\]/,
  );
  expect(retry?.promptContext?.appendContext).toContain("Attached screenshots in order: 2, 4.");
  await expect(recover({ sessionId, version: 1, state: "mixed" })).rejects.toThrow(
    "current Claude account cannot read",
  );
  expect(sent.map((input) => input.useResume)).toEqual([true, false, true]);

  await fs.promises.unlink(saved.path);
  const unavailable = (await prepare()).resumeContext;
  expect(unavailable).toContain('"images":[1]');
  expect(unavailable).toContain("[Some requester images could not be included.]");

  const screenshot = createNoisyPngBuffer(880, 880);
  const fitsWithoutHistory = createNoisyPngBuffer(895, 889);
  const thumbnail = createNoisyPngBuffer(160, 160);
  for (const image of [screenshot, fitsWithoutHistory, thumbnail]) {
    await append("Screenshot", (await saveMediaBuffer(image, "image/png")).id);
  }
  const expectedImages = [blue, screenshot, thumbnail].map((image) => sha256Hex(image));
  const inspect = vi.fn();
  const modelRequest = vi.fn();
  initializeGlobalHookRunner(
    createMockPluginRegistry([
      { hookName: "before_agent_run", handler: inspect, conversationAccessAllowed: true },
      { hookName: "before_model_request", handler: modelRequest },
    ]),
  );
  onTestFinished(resetGlobalHookRunner);
  for (const anchor of [
    makeAgentAssistantMessage({
      content: [{ type: "toolCall", id: "inspect", name: "read", arguments: { path: "note.txt" } }],
      stopReason: "toolUse",
    }),
    makeTextToolResult("inspect", "read", "Stored.", false, 2),
  ]) {
    await manager.appendMessageAsync(anchor);
    await runPreparedCliAgent(await prepare());
    const fresh = sent.at(-1)?.promptContext;
    expect(
      fresh?.forkInputImages?.map((image) => sha256Hex(Buffer.from(image.data, "base64"))),
      anchor.role,
    ).toEqual(expectedImages);
    expect(fresh?.appendContext).toContain("Attached screenshots in order: 2, 5, 7.");
    expect(inspect.mock.lastCall?.[0]).toMatchObject({ images: fresh?.forkInputImages });
    expect(modelRequest.mock.lastCall?.[0]).toMatchObject({ requestKind: "side_question" });
  }
  await append("Design for Ada", (await saveMediaBuffer(png, "image/png")).id, "Morgan");
  modelRequest.mockImplementationOnce(({ payload }: { payload: CliModelRequestPayload }) => ({
    payload: {
      ...payload,
      prompt: payload.prompt.replace("Ada", "[redacted]"),
      prependContext: payload.prependContext?.replace("Ada", "[redacted]"),
    },
  }));
  await runPreparedCliAgent(await prepare());
  const edited = sent.at(-1);
  expect(
    edited?.images?.map(({ data }) => data),
    "caption-only edit keeps the selected PNG",
  ).toEqual([png.toString("base64")]);
  expect(edited?.prompt).toContain("Design for [redacted]");
  expect(edited?.prompt, "selected screenshot retains its sender").toContain('"name":"Morgan"');
  expect(edited?.promptContext?.prependContext).not.toContain("Design for Ada");
  expect(edited?.promptContext?.appendContext).toContain("Attached screenshots in order: 1.");
  modelRequest.mockImplementationOnce(({ payload }: { payload: CliModelRequestPayload }) => ({
    payload: { prompt: payload.prompt.replace("Ada", "[redacted]") },
  }));
  await runPreparedCliAgent(await prepare());
  expect(sent.at(-1)?.prompt).toContain("Design for [redacted]");
  expect(sent.at(-1)?.images?.length ?? 0).toBe(0);
  await append("x".repeat(300_000) + "Final row", saved.id);
  expect((await prepare()).openClawHistoryPrompt).toContain("Final row");
  await recover();
  expect(sent.at(-1)?.promptContext?.appendContext).toContain(
    "Attached screenshots in order: none. Other numbered screenshots are unavailable.",
  );
});

it.each([
  ["default tools", false],
  ["workspace-only tools with a managed native tool", true],
])(
  "manual compaction resends the turn's cached prefix without tool authority (%s)",
  async (_name, workspaceOnly) => {
    const { dir, sessionTarget } = fixture.session;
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
    // Only the reply pipeline knows inbound metadata; compaction must still send it.
    await run(config, { prompt: "follow-up", extraSystemPrompt: "TURN-ONLY-INBOUND-METADATA" });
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
    await run(config, { prompt: "/compact", controlOperation: "compact" });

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
    expect(grantContexts.map((context) => context.toolExecutionAllow)).toEqual([undefined, []]);
  },
);
