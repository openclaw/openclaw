import fs from "node:fs";
import path from "node:path";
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
import * as nodeRuntime from "../../gateway/node-agent-cli-runtime.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { saveMediaBuffer } from "../../media/store.js";
import { decodeClaudeCliNodeRunParams } from "../../node-host/invoke-agent-cli-claude-params.js";
import type {
  CliBackendExecuteContextV2,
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
import { resolveClaudeCliProjectDirForWorkspace } from "../command/claude-cli-project-dir.js";
import { FailoverError } from "../failover-error.js";
import { SessionManager } from "../sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../test-helpers/agent-message-fixtures.js";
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
import { captureCliRunStartTime } from "./types.js";

const { buildAnthropicCliBackend } = await loadBundledPluginFacade<{
  buildAnthropicCliBackend: () => CliBackendPlugin;
}>({ pluginId: "anthropic", artifactBasename: "api.js" });

const nativeSessionId = "8f0e7a52-5b8e-4f4e-9d47-3c1f0b9a2d61";
const sent: CliBackendExecuteContextV2[] = [];
const grantContexts: McpLoopbackRequestContext[] = [];
let fixture: ReturnType<typeof createCliRunnerPrepareFixture>;
const onExecute = vi.fn<() => Promise<void>>();
const afterAssistant = vi.fn<() => void>();
const forkSessionId = vi.fn(() => "fork-successor");

beforeEach(() => {
  sent.length = 0;
  onExecute.mockReset();
  afterAssistant.mockReset();
  forkSessionId.mockReset();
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
        runtimeArtifact: undefined,
        validateExecution: undefined,
        prepareExecution: async (context) => ({
          ...(await backend.prepareExecution?.(context)),
          async *executeV2(input: CliBackendExecuteContextV2) {
            sent.push(input);
            await onExecute();
            if (input.args.includes("missing-picture")) {
              throw new FailoverError("Missing checkpoint", { reason: "session_expired" });
            }
            const sessionId = input.args.includes("--fork-session")
              ? forkSessionId()
              : nativeSessionId;
            yield {
              type: "assistant",
              uuid: `reply-${sent.length}`,
              session_id: sessionId,
              message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
            };
            afterAssistant();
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
    activateMcpLoopbackClientGrantCapture: () => ({
      captureNativeToolAuthority: () => true,
      prepareWorkspaceBinding: () => {
        throw new Error("No child workspaces in this test.");
      },
    }),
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

async function run(
  config: OpenClawConfig,
  overrides: Parameters<typeof fixture.prepare>[0],
  onPromptPrepared?: () => void,
) {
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
    await executePreparedCliRun(context, overrides?.cliSessionId ?? nativeSessionId, {
      onPromptPrepared,
    });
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

it("carries silence guidance once on a chat turn and on a fork without a saved prompt", async () => {
  const config: OpenClawConfig = { plugins: { enabled: false } };
  setRuntimeConfigSnapshot(config);
  const chat = { chatType: "direct", messageChannel: "telegram" } as const;
  await run(config, chat);
  await run(config, {
    ...chat,
    controlOperation: "fork",
    forkCliSessionOnResume: true,
    cliSessionResumeAt: "reply-before-restart",
    runtimeFactsInTurn: true,
  });
  const [turn, fork] = sent;
  const requests = [
    [turn?.systemPrompt, turn?.promptContext?.appendContext],
    [fork?.systemPrompt, fork?.promptContext?.appendContext],
  ].map((parts) => parts.filter(Boolean).join("\n"));
  for (const request of requests) {
    for (const guidance of [
      "## Silent Replies",
      "With nothing to say, reply with exactly NO_REPLY",
      "- When a completion event asks for an update",
    ]) {
      expect(request.split(guidance)).toHaveLength(2);
    }
  }
  expect(turn?.systemPrompt).not.toContain("## Silent Replies");
  expect(fork?.systemPrompt).not.toContain("Runtime: ");
});

it.each([
  ["generic", 1, "or a default NO_REPLY."],
  ["none", 0, "or a silent placeholder."],
] as const)(
  "sends a saved-prompt fork its reply's %s silence guidance on resume and on a fresh retry",
  async (silentReplyPromptMode, silentSections, completionEnding) => {
    const config: OpenClawConfig = { plugins: { enabled: false } };
    setRuntimeConfigSnapshot(config);
    const chat = { chatType: "direct", messageChannel: "telegram" } as const;
    await run(config, { ...chat, silentReplyPromptMode });
    await run(config, {
      ...chat,
      silentReplyPromptMode: silentReplyPromptMode === "none" ? "generic" : "none",
    });
    const sessionManager = SessionManager.inMemory(fixture.session.dir);
    await sessionManager.appendMessageAsync(makeUserMessage("Earlier question", 1));
    await sessionManager.appendMessageAsync(
      makeAgentAssistantMessage({ content: [{ type: "text", text: "Earlier answer" }] }),
    );
    onExecute.mockRejectedValueOnce(
      new FailoverError("Missing checkpoint", { reason: "session_expired" }),
    );
    const context = await fixture.prepare({
      ...chat,
      config,
      sessionKey: fixture.session.sessionTarget.sessionKey,
      provider: "claude-cli",
      model: "opus",
      sessionManager,
      controlOperation: "fork",
      cliSessionId: nativeSessionId,
      cliSessionBinding: { sessionId: nativeSessionId },
      forkCliSessionOnResume: true,
      cliSessionResumeAt: "reply-1",
      runtimeFactsInTurn: true,
    });
    try {
      await runPreparedCliAgent({ ...context, ...captureCliRunStartTime() });
    } finally {
      await context.preparedBackend.cleanup?.();
    }
    const [selected, , resumed, fresh] = sent;
    expect(sent.map((input) => input.useResume)).toEqual([true, true, true, false]);
    expect(fresh?.prompt).toContain("Earlier answer");
    for (const request of [resumed, fresh]) {
      expect(request?.systemPrompt).toBe(selected?.systemPrompt);
      const text = [request?.systemPrompt, request?.promptContext?.appendContext].join("\n");
      expect(text.split("## Silent Replies")).toHaveLength(silentSections + 1);
      expect(text.split("- When a completion event asks for an update")).toHaveLength(2);
      expect(text).toContain(completionEnding);
      expect(text).not.toContain("\nRuntime: ");
    }
  },
);

it("restores saved screenshots in fresh and retried plugin forks", async ({ onTestFinished }) => {
  const { dir } = fixture.session;
  vi.stubEnv("OPENCLAW_STATE_DIR", dir);
  setRuntimeConfigSnapshot({});
  const manager = SessionManager.inMemory(dir);
  const png = createSolidPngBuffer(1, 1, { r: 15, g: 125, b: 255 });
  const saved = await saveMediaBuffer(png, "image/png");
  const append = (text: string, id: string) => {
    const message = {
      ...makeUserMessage(text, 1),
      __openclaw: {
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
  const reply = {
    ...makeAgentAssistantMessage({
      provider: "claude-cli",
      content: [{ type: "text", text: "Recorded" }],
    }),
    __openclaw: {
      importedFrom: "claude-cli",
      cliSessionId: nativeSessionId,
      externalId: "missing-picture",
    },
  };
  await manager.appendMessageAsync(reply);
  vi.stubEnv("CLAUDE_CONFIG_DIR", path.join(dir, ".claude"));
  const project = resolveClaudeCliProjectDirForWorkspace({ workspaceDir: dir });
  await fs.promises.mkdir(project, { recursive: true });
  const result = { type: "tool_result", tool_use_id: "read", name: "Read", content: "BLUE-412" };
  await fs.promises.writeFile(
    path.join(project, `${nativeSessionId}.jsonl`),
    [
      { type: "user", message: { role: "user", content: [result] } },
      { type: "assistant", uuid: "missing-picture", message: reply },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n"),
  );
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
    /User: Earlier text only\.[\s\S]*User: \[Image attachment\]/u,
  );
  await expect(
    prepare({ sessionId, version: 1, state: "known", authFingerprint: "a".repeat(64) }),
  ).rejects.toThrow("The current Claude account cannot read the selected conversation.");

  const currentScreenshot = createSolidPngBuffer(1, 1, { r: 255, g: 0, b: 0 });
  const recover = async (boundary?: CliHistoryBoundary) => {
    const context = await prepare(boundary, {
      controlOperation: "fork",
      images: [
        { type: "image", data: currentScreenshot.toString("base64"), mimeType: "image/png" },
      ],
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
    currentScreenshot.toString("base64"),
  ]);
  expect(retry?.prompt).toContain("Tool result (Read): BLUE-412");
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
  expect((await prepare()).resumeContext).toBe("[Some requester images could not be included.]");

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
});

it("compacts on a paired node through stdin without replaying a local prefix", async ({
  onTestFinished,
}) => {
  const config: OpenClawConfig = {
    agents: { defaults: { modelProfile: "openclaw/gpt-5" } },
    plugins: { enabled: false },
  };
  setRuntimeConfigSnapshot(config);
  await run(config, { prompt: "local turn", extraSystemPrompt: "LOCAL-PREFIX" });
  expect(sent[0]?.systemPrompt).toContain("LOCAL-PREFIX");

  const compact = "/compact keep decisions";
  const previousHash = sha256Hex("earlier profile");
  const invoke = vi
    .spyOn(nodeRuntime, "invokeNodeClaudeCliRun")
    .mockImplementation(async (request) => {
      const { argv, stdin, systemPrompt, env, clearEnv, timeoutMs, idleTimeoutMs } = request;
      const decoded = await decodeClaudeCliNodeRunParams(
        JSON.stringify({ argv, stdin, systemPrompt, env, clearEnv, timeoutMs, idleTimeoutMs }),
      );
      expect(decoded.stdin).toBe(compact);
      expect(decoded.argv).toEqual(expect.arrayContaining(["--resume", nativeSessionId]));
      expect(decoded.argv).not.toContain("--disable-slash-commands");
      expect(decoded.systemPrompt).toBeUndefined();
      for (const event of [
        { type: "system", subtype: "compact_boundary" },
        { type: "user", isSynthetic: true, isReplay: false, uuid: "summary-checkpoint" },
        { type: "result", subtype: "success", result: "" },
      ]) {
        request.onProgress(JSON.stringify({ ...event, session_id: nativeSessionId }) + "\n");
      }
      return {
        ok: true,
        payloadJSON: JSON.stringify({ exitCode: 0, stderrTail: "", truncated: false }),
      };
    });
  onTestFinished(() => invoke.mockRestore());
  const context = await fixture.prepare({
    config,
    sessionKey: fixture.session.sessionTarget.sessionKey,
    provider: "claude-cli",
    model: "opus",
    sessionEntry: { sessionId: "session-test", updatedAt: 1, execHost: "node", execNode: "node-a" },
    cliSessionId: nativeSessionId,
    cliSessionBinding: { sessionId: nativeSessionId, extraSystemPromptHash: previousHash },
    controlOperation: "compact",
    prompt: compact,
  });
  try {
    expect(context.extraSystemPromptHash).toBe(previousHash);
    expect(context.systemPromptReport.modelProfile).toBeUndefined();
    await expect(executePreparedCliRun(context, nativeSessionId)).resolves.toMatchObject({
      resumeCheckpointId: "summary-checkpoint",
    });
    expect(invoke).toHaveBeenCalledOnce();
  } finally {
    await context.preparedBackend.cleanup?.();
  }
});

async function runCompaction(
  config: OpenClawConfig,
  sessionId = nativeSessionId,
  onPromptPrepared?: () => void,
) {
  let compaction: { argv: string[]; systemPrompt: string } | undefined;
  supervisorSpawnMock.mockImplementationOnce(async (spawn) => {
    if (spawn.mode !== "child") {
      throw new Error("compaction must run as a child process");
    }
    const { argv } = spawn;
    const file = argv.indexOf("--system-prompt-file") + 1;
    compaction = { argv, systemPrompt: file ? fs.readFileSync(argv[file] ?? "", "utf8") : "" };
    const stdout = [
      { type: "system", subtype: "compact_boundary", session_id: sessionId },
      { type: "result", result: "", session_id: sessionId },
    ];
    return createManagedRun({
      ...createSuccessfulProcessExit(),
      stdout: stdout.map((record) => JSON.stringify(record)).join("\n"),
    });
  });
  await run(
    config,
    {
      prompt: "/compact",
      controlOperation: "compact",
      cliSessionId: sessionId,
      cliSessionBinding: { sessionId },
    },
    onPromptPrepared,
  );
  return compaction;
}

it("compacts with the last delivered prefix after a failed profile change", async () => {
  const config: OpenClawConfig = { plugins: { enabled: false } };
  setRuntimeConfigSnapshot(config);
  await run(config, { prompt: "first", extraSystemPrompt: "ACCEPTED-GUIDANCE" });
  onExecute.mockRejectedValueOnce(new Error("Test launch failed"));
  await expect(
    run(config, { prompt: "second", extraSystemPrompt: "REJECTED-GUIDANCE" }),
  ).rejects.toThrow("Test launch failed");
  expect(sent[0]?.systemPrompt).toContain("ACCEPTED-GUIDANCE");
  expect(sent[1]?.systemPrompt).toContain("REJECTED-GUIDANCE");
  expect((await runCompaction(config))?.systemPrompt).toBe(sent[0]?.systemPrompt);
});

it("keeps the delivered prefix if the stream fails after assistant output", async () => {
  const config: OpenClawConfig = { plugins: { enabled: false } };
  setRuntimeConfigSnapshot(config);
  await run(config, { prompt: "first", extraSystemPrompt: "EARLIER-GUIDANCE" });
  afterAssistant.mockImplementationOnce(() => {
    throw new Error("CLI stream interrupted");
  });
  await expect(
    run(config, { prompt: "second", extraSystemPrompt: "DELIVERED-GUIDANCE" }),
  ).rejects.toThrow("CLI stream interrupted");
  expect(sent[1]?.systemPrompt).toContain("DELIVERED-GUIDANCE");
  expect((await runCompaction(config))?.systemPrompt).toBe(sent[1]?.systemPrompt);
});

it("reads the accepted prefix when a queued compaction reaches the session", async () => {
  const config: OpenClawConfig = { plugins: { enabled: false } };
  setRuntimeConfigSnapshot(config);
  await run(config, { prompt: "first", extraSystemPrompt: "EARLIER-GUIDANCE" });
  const ready = Promise.withResolvers<void>();
  let queued: ReturnType<typeof runCompaction> | undefined;
  onExecute.mockImplementationOnce(async () => {
    queued = runCompaction(config, nativeSessionId, ready.resolve);
    await Promise.race([ready.promise, queued]);
  });
  await run(config, { prompt: "next", extraSystemPrompt: "QUEUED-GUIDANCE" });
  expect(sent[1]?.systemPrompt).toContain("QUEUED-GUIDANCE");
  expect((await queued)?.systemPrompt).toBe(sent[1]?.systemPrompt);
});

it("keeps the parent prefix when a fork never reports a successor", async () => {
  const config: OpenClawConfig = { plugins: { enabled: false } };
  setRuntimeConfigSnapshot(config);
  await run(config, { prompt: "parent", extraSystemPrompt: "PARENT-GUIDANCE" });
  forkSessionId.mockReturnValueOnce(nativeSessionId);
  const persist = vi.fn(async () => undefined);
  await expect(
    run(config, {
      prompt: "child",
      extraSystemPrompt: "UNCONFIRMED-GUIDANCE",
      forkCliSessionOnResume: true,
      claimCliSessionFork: async () => true,
      persistCliSessionForkSuccessor: persist,
    }),
  ).rejects.toThrow("forked CLI session did not report a successor session id");
  expect(persist).not.toHaveBeenCalled();
  expect((await runCompaction(config))?.systemPrompt).toBe(sent[0]?.systemPrompt);
});

it("keeps a fork's prefix separate from the resumed parent", async () => {
  const config: OpenClawConfig = { plugins: { enabled: false } };
  setRuntimeConfigSnapshot(config);
  await run(config, { prompt: "parent", extraSystemPrompt: "PARENT-GUIDANCE" });
  const persist = vi.fn(async () => undefined);
  await run(config, {
    prompt: "child",
    extraSystemPrompt: "SUCCESSOR-GUIDANCE",
    forkCliSessionOnResume: true,
    claimCliSessionFork: async () => true,
    persistCliSessionForkSuccessor: persist,
  });
  expect(persist).toHaveBeenCalledWith("fork-successor");
  expect(sent[1]?.systemPrompt).toContain("SUCCESSOR-GUIDANCE");
  expect((await runCompaction(config))?.systemPrompt).toBe(sent[0]?.systemPrompt);
  expect((await runCompaction(config, "fork-successor"))?.systemPrompt).toBe(sent[1]?.systemPrompt);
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
      agents: { defaults: { workspace: dir, modelProfile: "openclaw/gpt-5" } },
      session: { store: sessionTarget.storePath },
      plugins: workspaceOnly
        ? { enabled: false, entries: { anthropic: { config: { managedNativeTools } } } }
        : { enabled: false },
      tools: { allow: ["read"], ...(workspaceOnly ? { fs: { workspaceOnly: true } } : {}) },
    };
    setRuntimeConfigSnapshot(config);
    await run(config, { prompt: "follow-up", extraSystemPrompt: "TURN-ONLY-INBOUND-METADATA" });
    const compaction = await runCompaction(config);

    const [turn] = sent;
    expect(turn?.systemPrompt).toContain("TURN-ONLY-INBOUND-METADATA");
    expect(turn?.systemPrompt).toContain("<persona_latch>");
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
