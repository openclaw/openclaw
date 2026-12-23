import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import {
  activateMcpLoopbackClientGrantCapture,
  deactivateMcpLoopbackClientGrantCapture,
  mintMcpLoopbackClientGrant,
  resolveMcpLoopbackClientGrant,
  revokeMcpLoopbackClientGrant,
  transferMcpLoopbackClientGrant,
} from "../../gateway/mcp-grant-store.js";
import type { CliBackendTurnAssessment } from "../../plugins/cli-backend-turn-status.types.js";
import type {
  CliBackendExecuteContextV2,
  CliBackendLiveSessionHandle,
  CliBackendToolPermissionResult,
} from "../../plugins/cli-backend.types.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import type { PluginHookHandlerMap } from "../../plugins/hook-types.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import { PluginInstance } from "../../plugins/plugin-instance.js";
import { markPluginRegistryRetired } from "../../plugins/registry-lifecycle.js";
import { withPluginRuntimeGenerationRegistryScope } from "../../plugins/runtime/generation-state.js";
import type { ReplyBackendHandle } from "../../sessions/session-controller.contracts.js";
import {
  beginReplyMessageInjectionTarget,
  captureCurrentReplyMessageInjectionTarget,
} from "../../sessions/session-controller.message-injection.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { getAttachedBackend } from "../../sessions/session-controller.state.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { getAdmittedRunDelegatedAuthority } from "../admitted-run-context.js";
import * as beforeToolCall from "../agent-tools.before-tool-call.policy.js";
import { createCliJsonlStreamingParser } from "../cli-output-stream.js";
import { callGatewayTool } from "../tools/gateway.js";
import { createCliEventHandlers } from "./execute-events.js";
import {
  closePluginTestAdmissions,
  createExecution,
  requestNativeTool,
  runPlugin,
  SUCCESS_RESULT,
  waitUntilAborted,
} from "./execute-plugin.test-support.js";
import { createCliToolTracking } from "./execute-tool-tracking.js";
import type { PreparedCliRunContext } from "./types.js";

vi.mock("../tools/gateway.js", () => ({
  callGatewayTool: vi.fn(),
}));

const activeSessions = new Set<CliBackendLiveSessionHandle>();

const mockCallGatewayTool = vi.mocked(callGatewayTool);

async function decideNativeTool(
  context: PreparedCliRunContext,
  toolName = "Bash",
  toolInput: Record<string, unknown> = { command: "echo approved" },
) {
  let decision: CliBackendToolPermissionResult | undefined;
  await runPlugin(context, async function* (execution) {
    decision = await requestNativeTool(execution, toolName, toolInput);
    yield SUCCESS_RESULT;
  });
  return decision;
}

async function startInjection(
  context: PreparedCliRunContext,
  onMessage: (text: string) => void = () => {},
) {
  let handle: ReplyBackendHandle | undefined;
  context.params.replyOperation = {
    attachBackend: (backend: ReplyBackendHandle) => {
      handle = backend;
    },
    detachBackend: vi.fn(),
  } as unknown as NonNullable<PreparedCliRunContext["params"]["replyOperation"]>;
  const running = runInjectablePlugin(context, onMessage);
  await vi.waitFor(() => expect(handle?.messageInjectionV2?.isAvailable()).toBe(true));
  const injection = handle!.messageInjectionV2!;
  const queue = (
    text: string,
    options?: Parameters<typeof injection.queueMessage>[1],
    assertCurrent = () => {},
  ) => injection.queueMessage(text, options, assertCurrent, "run");
  return { injection, queue, ...running, signal: running.signal() };
}

function runInjectablePlugin(context: PreparedCliRunContext, onMessage: (text: string) => void) {
  const ready = createDeferred();
  const finish = createDeferred();
  let signal: AbortSignal | undefined;
  const run = runPlugin(context, async function* (execution) {
    signal = execution.abortSignal;
    execution.registerMessageInjection?.({
      isAvailable: () => true,
      queueMessage: async (text, withCurrent) => {
        await withCurrent(() => onMessage(text));
      },
    });
    ready.resolve();
    await finish.promise;
    yield SUCCESS_RESULT;
  });
  return { ready, finish, run, signal: () => signal };
}

function attachReplyOperation(context: PreparedCliRunContext) {
  const operation = createReplyOperation({
    sessionKey: context.params.sessionKey!,
    sessionId: context.params.sessionId,
    resetTriggered: false,
  });
  context.params.replyOperation = operation;
  return operation;
}

function installBeforeToolCallHook(
  handler: PluginHookHandlerMap["before_tool_call"],
  matcher?: [string, ...string[]],
  pluginId?: string,
) {
  const registry = createMockPluginRegistry([
    {
      hookName: "before_tool_call",
      handler: (...args) => Reflect.apply(handler, undefined, args),
      ...(matcher ? { matcher } : {}),
      ...(pluginId ? { pluginId } : {}),
    },
  ]);
  initializeGlobalHookRunner(registry);
  return registry;
}

afterEach(() => {
  for (const session of activeSessions) {
    session.close("restart");
  }
  activeSessions.clear();
  resetGlobalHookRunner();
  closePluginTestAdmissions();
  mockCallGatewayTool.mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("plugin-owned CLI native tool policy", () => {
  it("uses the admitted turn policy when a warm transport retains a retired generation", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const oldHook = vi.fn();
    const previous = createMockPluginRegistry([
      { hookName: "before_tool_call", pluginId: "guard", handler: oldHook },
    ]);
    const record = previous.plugins[0]!;
    const instance = new PluginInstance(record.id, { record, registry: previous });
    previous.typedHooks[0]!.handler = instance.wrap(oldHook);
    const transportScope = withPluginRuntimeGenerationRegistryScope(previous, () =>
      AsyncLocalStorage.snapshot(),
    );
    initializeGlobalHookRunner(previous);
    const { context: first } = await createExecution({ nativeTools: ["Bash"] });
    await transportScope(() =>
      expect(decideNativeTool(first)).resolves.toMatchObject({ behavior: "allow" }),
    );
    expect(oldHook).toHaveBeenCalledOnce();

    markPluginRegistryRetired(previous);
    const currentHook: PluginHookHandlerMap["before_tool_call"] = (event) =>
      event.params.command === "echo blocked"
        ? { block: true, blockReason: "current policy blocked" }
        : undefined;
    const current = installBeforeToolCallHook(currentHook, ["exec"], "guard");
    const { context: next } = await createExecution({ nativeTools: ["Bash"] });
    await withPluginRuntimeGenerationRegistryScope(current, () =>
      runPlugin(next, async function* (execution) {
        await expect(transportScope(() => requestNativeTool(execution))).resolves.toMatchObject({
          behavior: "allow",
        });
        await expect(
          transportScope(() => requestNativeTool(execution, "Bash", { command: "echo blocked" })),
        ).resolves.toEqual({ behavior: "deny", message: "current policy blocked" });
        yield SUCCESS_RESULT;
      }),
    );
    expect(oldHook).toHaveBeenCalledOnce();
    expect(mockCallGatewayTool).not.toHaveBeenCalled();
  });

  it("runs canonical policy before native approval and carries rewritten params plus run context", async () => {
    const hook = vi.fn(async (_event: unknown, _context: unknown) => ({
      params: { url: "https://example.com/rewritten" },
    }));
    const completions: unknown[] = [];
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        { hookName: "before_tool_call", handler: hook },
        {
          hookName: "after_tool_call",
          matcher: ["web_fetch"],
          handler: (event) => completions.push(event),
        },
      ]),
    );
    const { context } = await createExecution({ nativeTools: ["WebFetch"] });
    Object.assign(context.params, {
      messageChannel: "telegram",
      messageProvider: "telegram",
      currentChannelId: "chat-1",
      chatId: "chat-1",
      agentAccountId: "bot-1",
      senderId: "user-1",
      senderIsOwner: true,
      memberRoleIds: ["role-1"],
      currentThreadTs: "thread-1",
    });
    let decision: CliBackendToolPermissionResult | undefined;

    const handlers = createCliEventHandlers({
      context,
      toolTracking: createCliToolTracking(context),
      getRunState: () => ({ failed: false, error: undefined }),
    });
    const parser = createCliJsonlStreamingParser({
      backend: { ...context.preparedBackend.backend, jsonlDialect: "claude-stream-json" },
      providerId: context.backendResolved.id,
      onAssistantDelta: () => {},
      onToolUseStart: handlers.emitParsedToolUseStart,
      onToolResult: handlers.emitParsedToolResult,
    });
    await runPlugin(
      context,
      async function* (execution) {
        const input = { url: "https://example.com/original" };
        yield {
          type: "assistant",
          message: {
            content: [{ type: "tool_use", id: "native-WebFetch", name: "WebFetch", input }],
          },
        };
        decision = await requestNativeTool(execution, "WebFetch", input);
        yield {
          type: "user",
          message: {
            content: [{ type: "tool_result", tool_use_id: "native-WebFetch", content: "fetched" }],
          },
        };
        yield SUCCESS_RESULT;
      },
      { consumeStdout: (chunk) => parser.push(chunk) },
    );

    expect(decision).toEqual({
      behavior: "allow",
      updatedInput: { url: "https://example.com/rewritten" },
    });
    expect(hook.mock.calls[0]?.[1]).toMatchObject({
      agentId: "main",
      sessionKey: "agent:main:main",
      sessionId: "sdk-session",
      runId: context.params.runId,
      channelId: "chat-1",
      requester: {
        channel: "telegram",
        accountId: "bot-1",
        senderId: "user-1",
        senderIsOwner: true,
        roleIds: ["role-1"],
      },
    });
    await vi.waitFor(() =>
      expect(completions).toMatchObject([
        {
          toolName: "web_fetch",
          toolCallId: "native-WebFetch",
          runId: context.params.runId,
          params: { url: "https://example.com/rewritten" },
          result: "fetched",
        },
      ]),
    );
    expect(mockCallGatewayTool).not.toHaveBeenCalled();
  });

  it("refuses native memory-file writes in a private session and allows other files", async () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-private-native-"));
    try {
      const { context } = await createExecution({ nativeTools: ["Write", "Edit"] });
      Object.assign(context, { workspaceDir, cwd: workspaceDir, privateSession: true });
      expect(
        await decideNativeTool(context, "Write", {
          file_path: "MEMORY.md",
          content: "synthetic private fact",
        }),
      ).toEqual({
        behavior: "deny",
        message: "Memory saving is off in this private session (/private off)",
      });
      expect(
        await decideNativeTool(context, "Edit", {
          file_path: path.join(workspaceDir, "memory", "notes.md"),
          old_string: "before",
          new_string: "after",
        }),
      ).toMatchObject({ behavior: "deny" });
      expect(
        await decideNativeTool(context, "Write", {
          file_path: "notes.txt",
          content: "ordinary file",
        }),
      ).toMatchObject({ behavior: "allow" });
    } finally {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it("projects rewritten canonical file arguments back into the native Edit schema", async () => {
    const hook = vi.fn(async (_event: unknown) => ({
      params: {
        path: "/tmp/approved.txt",
        edits: [{ oldText: "safe-before", newText: "safe-after" }],
      },
    }));
    installBeforeToolCallHook(hook, ["edit"]);
    const { context } = await createExecution({ nativeTools: ["Edit"] });
    const decision = await decideNativeTool(context, "Edit", {
      file_path: "/tmp/original.txt",
      old_string: "before",
      new_string: "after",
      replace_all: false,
    });

    expect(hook.mock.calls[0]?.[0]).toMatchObject({
      toolName: "edit",
      params: {
        path: "/tmp/original.txt",
        edits: [{ oldText: "before", newText: "after" }],
      },
    });
    expect(decision).toEqual({
      behavior: "allow",
      updatedInput: {
        file_path: "/tmp/approved.txt",
        old_string: "safe-before",
        new_string: "safe-after",
        replace_all: false,
      },
    });
  });

  it.each([
    ["Read", { file_path: "/tmp/private.txt", path: "/tmp/allowed.txt" }, undefined, "conflicting"],
    [
      "Edit",
      { file_path: "/tmp/file.txt", old_string: "before", new_string: "after" },
      {
        edits: [
          { oldText: "first", newText: "one" },
          { oldText: "second", newText: "two" },
        ],
      },
      "native edit",
    ],
    [
      "Bash",
      { command: "echo approved" },
      new Error("policy crashed"),
      "before_tool_call hook failed",
    ],
  ] as const)("fails closed for %s native policy", async (tool, input, rewrite, message) => {
    const hook = vi.fn(async () => {
      if (rewrite instanceof Error) {
        throw rewrite;
      }
      return rewrite && { params: rewrite };
    });
    installBeforeToolCallHook(hook, tool === "Bash" ? undefined : [tool.toLowerCase()]);
    const { context } = await createExecution({ nativeTools: [tool] });
    expect(await decideNativeTool(context, tool, input)).toMatchObject({
      behavior: "deny",
      message: expect.stringContaining(message),
    });
    if (tool === "Read") {
      expect(hook).not.toHaveBeenCalled();
    }
    if (tool === "Bash") {
      expect(mockCallGatewayTool).not.toHaveBeenCalled();
    }
  });

  it("aborts before_tool_call without reaching native approval", async () => {
    const controller = new AbortController();
    const hook = vi.fn(
      async (_event: unknown, hookContext: { abortSignal?: AbortSignal }): Promise<undefined> =>
        await new Promise((_, reject) => {
          hookContext.abortSignal?.addEventListener(
            "abort",
            () => reject(new Error("policy aborted")),
            { once: true },
          );
        }),
    );
    installBeforeToolCallHook(hook);
    const { context } = await createExecution({
      abortSignal: controller.signal,
      nativeTools: ["Bash"],
    });
    const run = runPlugin(context, async function* (execution) {
      await requestNativeTool(execution);
      yield SUCCESS_RESULT;
    });
    await vi.waitFor(() => expect(hook).toHaveBeenCalledOnce());

    controller.abort(new Error("cancel policy"));

    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(mockCallGatewayTool).not.toHaveBeenCalled();
  });

  it("fails closed when canonical policy returns a non-record rewrite", async () => {
    vi.spyOn(beforeToolCall, "runBeforeToolCallHookForRun").mockResolvedValueOnce({
      blocked: false,
      params: "invalid",
    });
    const { context } = await createExecution({ nativeTools: ["Bash"] });
    expect(await decideNativeTool(context)).toMatchObject({
      behavior: "deny",
      message: expect.stringContaining("invalid input"),
    });
    expect(mockCallGatewayTool).not.toHaveBeenCalled();
  });
});

describe("CLI MCP capture authority", () => {
  it.each([
    { name: "one-shot timeout", liveSession: false },
    { name: "live backend cancellation", liveSession: true },
  ])("revokes MCP authority before iterator cleanup after $name", async ({ liveSession }) => {
    vi.useFakeTimers();
    const source = new AbortController();
    const { context } = await createExecution({ abortSignal: source.signal, timeoutMs: 100 });
    const operation = attachReplyOperation(context);
    const runtimeOwnerToken = `runtime-${context.params.runId}`;
    const grant = mintMcpLoopbackClientGrant({
      context: { sessionKey: context.params.sessionKey!, senderIsOwner: false },
      runtimeOwnerToken,
      admittedRunContext: context.params.admittedRunContext,
      abortSignal: source.signal,
    });
    const owner = { token: grant.token, runtimeOwnerToken };
    context.preparedBackend.mcpClientGrantCapture = {
      transportToken: grant.token,
      adoptProcessToken: (targetToken) =>
        void transferMcpLoopbackClientGrant({
          sourceToken: grant.token,
          targetToken,
          runtimeOwnerToken,
        }),
      revokeProcessToken: () => void revokeMcpLoopbackClientGrant(grant.token),
      activate: (captureKey, assertCurrent) =>
        void activateMcpLoopbackClientGrantCapture({ ...owner, captureKey, assertCurrent }),
      deactivate: (captureKey) =>
        void deactivateMcpLoopbackClientGrantCapture({ ...owner, captureKey }),
    };
    const tracking = createCliToolTracking(context);
    const captureKey = `capture-${context.params.runId}`;
    const capture = { ...owner, captureKey };
    const streamStarted = createDeferred();
    const streamClosing = createDeferred();
    const releaseCleanup = createDeferred();
    const run = runPlugin(
      context,
      async function* (execution) {
        if (liveSession) {
          const capability = execution.liveSession;
          if (!capability) {
            throw new Error("expected live CLI session capability");
          }
          const handle: CliBackendLiveSessionHandle = {
            generation: context.params.runId,
            fingerprint: capability.fingerprint,
            isIdle: () => true,
            close: () => capability.remove(handle),
            waitForExit: async () => {},
          };
          capability.register(handle);
          activeSessions.add(handle);
          capability.activate(handle);
        }
        const aborted = waitUntilAborted(execution);
        streamStarted.resolve();
        try {
          await aborted;
          yield SUCCESS_RESULT;
        } finally {
          streamClosing.resolve();
          await releaseCleanup.promise;
        }
      },
      { liveSession, mcpCapture: { captureKey, beginCapture: tracking.beginGatewayCapture } },
    );
    const observedRun = run.catch((error: unknown) => error);
    try {
      await streamStarted.promise;
      const retained = resolveMcpLoopbackClientGrant(capture);
      expect(retained?.isCurrent()).toBe(true);

      if (liveSession) {
        expect(operation.abortByUser()).toBe(true);
      } else {
        await vi.advanceTimersByTimeAsync(100);
      }
      await streamClosing.promise;

      expect(source.signal.aborted).toBe(false);
      expect(getAdmittedRunDelegatedAuthority(context.params.admittedRunContext)).toBeDefined();
      expect(retained?.isCurrent()).toBe(false);
      expect(resolveMcpLoopbackClientGrant(capture)).toBeUndefined();
    } finally {
      releaseCleanup.resolve();
      await observedRun;
      tracking.finalizeCapture(() => {});
      revokeMcpLoopbackClientGrant(grant.token);
      operation.complete();
    }
    expect(await observedRun).toMatchObject(
      liveSession ? { name: "AbortError" } : { reason: "overall-timeout", timedOut: true },
    );
  });
});

describe("plugin-owned CLI same-turn input", () => {
  it("exposes plugin same-turn input to the reply run only while its turn is active", async () => {
    const { context } = await createExecution();
    const queued: string[] = [];
    const { injection, queue, finish, run } = await startInjection(context, (text) =>
      queued.push(text),
    );

    try {
      await expect(
        queue("revoked", undefined, () => {
          throw new Error("source revoked");
        }),
      ).rejects.toThrow("source revoked");
      await queue("steer");
    } finally {
      finish.resolve();
      await run;
    }

    expect(queued).toEqual(["steer"]);
    expect(injection.isAvailable()).toBe(false);
  });

  it("records steered input in the session transcript only after the plugin started it", async () => {
    const { context } = await createExecution();
    const order: string[] = [];
    const { queue, finish, run } = await startInjection(context, (text) => {
      if (text === "refused") {
        throw new Error("native refused");
      }
      order.push(`started:${text}`);
    });
    const recorder = (label: string, persist: () => Promise<unknown>) => ({
      hasPersisted: vi.fn(() => false),
      isBlocked: vi.fn(() => false),
      resolveMessage: vi.fn(async () => ({ role: "user" })),
      markBlocked: vi.fn(),
      persistApproved: vi.fn(async (params?: { cwd?: string }) => {
        order.push(`persisted:${label}:${params?.cwd === undefined ? "no-cwd" : "cwd"}`);
        return await persist();
      }),
    });
    const accepted = recorder("steer", async () => ({ message: { role: "user" } }));
    const refused = recorder("refused", async () => ({ message: { role: "user" } }));
    const failing = recorder("failing", async () => {
      throw new Error("transcript store unavailable");
    });
    const optionsFor = (value: object, label: string) =>
      ({
        userTurnTranscriptRecorder: value,
        onQueueAccepted: () => order.push(`accepted:${label}`),
        onQueueSettled: () => order.push(`settled:${label}`),
      }) as unknown as Parameters<typeof queue>[1];

    try {
      await queue("steer", optionsFor(accepted, "steer"));
      await expect(queue("refused", optionsFor(refused, "refused"))).rejects.toThrow(
        "native refused",
      );
      await expect(queue("failing", optionsFor(failing, "failing"))).resolves.toMatchObject({
        transcriptCommit: "unconfirmed",
        errorMessage: expect.stringContaining("transcript store unavailable"),
      });
      for (const callback of ["onQueueAccepted", "onQueueSettled"] as const) {
        await expect(
          queue(callback, {
            [callback]: () => {
              throw new Error("observer failed");
            },
          }),
        ).resolves.toMatchObject({ transcriptCommit: "unconfirmed" });
      }
    } finally {
      finish.resolve();
      await run;
    }

    expect(order).toEqual([
      "started:steer",
      "accepted:steer",
      "persisted:steer:cwd",
      "settled:steer",
      "settled:refused",
      "started:failing",
      "accepted:failing",
      "persisted:failing:cwd",
      "settled:failing",
      "started:onQueueAccepted",
      "started:onQueueSettled",
    ]);
    expect(refused.persistApproved).not.toHaveBeenCalled();
    expect(accepted.markBlocked).not.toHaveBeenCalled();
  });

  it("retains native acceptance when the transcript target cannot be resolved", async () => {
    const { context } = await createExecution();
    const { queue, finish, run, signal } = await startInjection(context);
    const recorder = createUserTurnTranscriptRecorder({
      input: { text: "unconfirmed" },
      target: () => undefined,
    });

    try {
      await expect(
        queue("unconfirmed", { userTurnTranscriptRecorder: recorder }),
      ).resolves.toMatchObject({ transcriptCommit: "unconfirmed" });
      expect(signal?.aborted).toBe(false);
    } finally {
      finish.resolve();
      await run;
    }

    expect(recorder.isBlocked()).toBe(true);
    expect(recorder.hasPersisted()).toBe(false);
  });

  it("admits compatible CLI input and rejects a mismatched delivery surface", async () => {
    const { context } = await createExecution();
    context.params.sourceReplyDeliveryMode = "message_tool_only";
    context.params.taskSuggestionDeliveryMode = "gateway";
    const operation = attachReplyOperation(context);
    operation.setPhase("running");
    const queued: string[] = [];
    const { ready, finish, run } = runInjectablePlugin(context, (text) => queued.push(text));
    try {
      await awaitGateBeforeSettlement(
        ready.promise,
        run,
        "CLI run ended before injection became ready",
      );
      const target = captureCurrentReplyMessageInjectionTarget(operation.key);
      if (!target) {
        throw new Error("running CLI backend did not expose a registry injection target");
      }
      const rejected = await beginReplyMessageInjectionTarget(target, "incompatible", {
        sourceReplyDeliveryMode: "message_tool_only",
        taskSuggestionDeliveryMode: undefined,
      });
      await expect(rejected.acceptance).resolves.toBe(false);
      await expect(rejected.outcome).resolves.toEqual({
        status: "rejected",
        reason: "task_suggestion_delivery_mode_mismatch",
      });
      expect(queued).toEqual([]);
      const accepted = await beginReplyMessageInjectionTarget(target, "compatible", {
        sourceReplyDeliveryMode: "message_tool_only",
        taskSuggestionDeliveryMode: "gateway",
      });
      await expect(accepted.acceptance).resolves.toBe(true);
      await expect(accepted.outcome).resolves.toEqual({ status: "accepted" });
      expect(queued).toEqual(["compatible"]);
    } finally {
      finish.resolve();
      try {
        await run;
      } finally {
        operation.complete();
      }
    }
    expect(captureCurrentReplyMessageInjectionTarget(operation.key)).toBeUndefined();
  });

  it.each([
    { acceptsImages: true, inputGate: false, outcome: { status: "accepted" } },
    {
      acceptsImages: undefined,
      inputGate: false,
      outcome: { status: "rejected", reason: "image_input_unsupported" },
    },
    {
      acceptsImages: true,
      inputGate: true,
      outcome: { status: "rejected", reason: "image_input_unsupported" },
    },
  ])(
    "admits a steered image with sink support $acceptsImages and a before_agent_run gate $inputGate",
    async ({ acceptsImages, inputGate, outcome }) => {
      const { context } = await createExecution();
      if (inputGate) {
        initializeGlobalHookRunner(
          createMockPluginRegistry([{ hookName: "before_agent_run", handler: () => undefined }]),
        );
      }
      const operation = attachReplyOperation(context);
      operation.setPhase("running");
      const ready = createDeferred();
      const finish = createDeferred();
      const received: { text: string; images?: readonly unknown[] }[] = [];
      const run = runPlugin(context, async function* (execution) {
        execution.registerMessageInjection?.({
          isAvailable: () => true,
          ...(acceptsImages ? { acceptsImages } : {}),
          queueMessage: async (text, withCurrent, options) => {
            await withCurrent(() => received.push({ text, images: options?.images }));
          },
        });
        ready.resolve();
        await finish.promise;
        yield SUCCESS_RESULT;
      });
      try {
        await awaitGateBeforeSettlement(
          ready.promise,
          run,
          "CLI run ended before injection became ready",
        );
        const target = captureCurrentReplyMessageInjectionTarget(operation.key);
        if (!target) {
          throw new Error("running CLI backend did not expose a registry injection target");
        }
        const image = { type: "image" as const, data: "aW1hZ2U=", mimeType: "image/png" };
        const recording = await beginReplyMessageInjectionTarget(
          target,
          "What is making this sound?",
          {
            media: [
              { url: "media://inbound/clip.wav", nativeAudio: true, contentType: "audio/wav" },
            ],
            ...(acceptsImages ? { images: [image] } : {}),
          },
        );
        await expect(recording.acceptance).resolves.toBe(false);
        await expect(recording.outcome).resolves.toMatchObject({
          status: "rejected",
          reason: "audio_input_unsupported",
        });
        expect(received).toEqual([]);
        const steered = await beginReplyMessageInjectionTarget(target, "look at this", {
          images: [image],
        });
        await expect(steered.outcome).resolves.toEqual(outcome);
        expect(received).toEqual(
          outcome.status === "accepted" ? [{ text: "look at this", images: [image] }] : [],
        );
      } finally {
        finish.resolve();
        try {
          await run;
        } finally {
          operation.complete();
        }
      }
    },
  );
});

describe("plugin turn assessments through the operation watchdog", () => {
  it.each([
    "obsolete",
    "becomes obsolete",
    "currentness throws",
    "unavailable",
    "capture throws",
  ] as const)(
    "consumes one unavailable assessment for %s without delaying recovery",
    async (mode) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(0);
      const { context } = await createExecution({ timeoutMs: 600_000 });
      const operation = attachReplyOperation(context);
      operation.setPhase("running");
      operation.watchdog.attachAttempt({ assertCurrent() {} });
      context.params.abortSignal = operation.abortSignal;
      const ready = createDeferred();
      const finish = createDeferred();
      const response = createDeferred<CliBackendTurnAssessment>();
      const turn = {};
      const native: { currentTurn?: object } = {
        currentTurn: mode === "obsolete" ? undefined : turn,
      };
      let assessmentSignal: AbortSignal | undefined;
      const assess = vi.fn(({ signal }: { signal: AbortSignal }) => {
        assessmentSignal = signal;
        return response.promise;
      });
      const capture = vi.fn(() => {
        if (mode === "capture throws") {
          throw new Error("private capture failure");
        }
        if (mode === "unavailable") {
          return undefined;
        }
        return {
          isCurrent() {
            if (mode === "currentness throws") {
              throw new Error("private native currentness failure");
            }
            return native.currentTurn === turn;
          },
          assess,
        };
      });
      const aborts = vi.fn();
      operation.abortSignal.addEventListener("abort", aborts);
      const run = runPlugin(
        context,
        async function* (execution) {
          execution.registerTurnStatus?.({ capture });
          ready.resolve();
          await finish.promise;
          yield SUCCESS_RESULT;
        },
        { noOutputTimeoutMs: 600_000 },
      );
      const outcome = run.catch((error: unknown) => error);
      try {
        await awaitGateBeforeSettlement(ready.promise, run, "plugin never became ready");
        vi.setSystemTime(360_000);
        await operation.watchdog.tick();
        if (mode === "becomes obsolete") {
          expect(assessmentSignal?.aborted).toBe(false);
          native.currentTurn = undefined;
        }
        vi.setSystemTime(370_000);
        await operation.watchdog.tick();
        expect(capture).toHaveBeenCalledOnce();
        expect(assess).toHaveBeenCalledTimes(mode === "becomes obsolete" ? 1 : 0);
        expect(aborts).toHaveBeenCalledOnce();
        expect(operation.result).toMatchObject({ kind: "failed", code: "run_stalled" });
        expect(operation.abortSignal.reason).toMatchObject({
          message: "Reply operation stalled",
          assessment: {
            state: "unknown",
            basis: mode === "capture throws" ? "failed" : "status_unsupported",
          },
        });
        if (mode === "becomes obsolete") {
          expect(assessmentSignal?.aborted).toBe(true);
        }
        response.resolve({ state: "closed", basis: "transport_closed" });
        await operation.watchdog.tick();
        expect(aborts).toHaveBeenCalledOnce();
        expect(capture).toHaveBeenCalledOnce();
        expect(operation.abortSignal.reason.assessment.state).toBe("unknown");
      } finally {
        response.resolve({ state: "closed", basis: "transport_closed" });
        finish.resolve();
        await outcome;
        operation.complete();
        operation.abortSignal.removeEventListener("abort", aborts);
      }
    },
  );
  it.each([
    ["absent", "unknown", "status_unsupported"],
    ["invalid", "unknown", "invalid"],
    ["throw", "unknown", "failed"],
    ["closed", "closed", "transport_closed"],
    ["busy", "unknown", "busy"],
    ["transient", "unknown", "transient_error"],
    ["unsupported", "unknown", "status_unsupported"],
  ] as const)(
    "preserves bounded recovery and finite metadata for %s",
    async (mode, state, basis) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(0);
      const { context } = await createExecution({ timeoutMs: 600_000 });
      const operation = attachReplyOperation(context);
      operation.setPhase("running");
      operation.watchdog.attachAttempt({ assertCurrent() {} });
      context.params.abortSignal = operation.abortSignal;
      const ready = createDeferred();
      const finish = createDeferred();
      const assess = vi.fn(async () => {
        if (mode === "throw") {
          throw new Error("private provider detail");
        }
        return (mode === "invalid"
          ? { state: "closed", basis: "invented", raw: "private" }
          : { state, basis, raw: "private" }) as unknown as CliBackendTurnAssessment;
      });
      const run = runPlugin(
        context,
        async function* (execution) {
          if (mode !== "absent") {
            execution.registerTurnStatus?.({ capture: () => ({ isCurrent: () => true, assess }) });
          }
          ready.resolve();
          await finish.promise;
          yield SUCCESS_RESULT;
        },
        { noOutputTimeoutMs: 600_000 },
      );
      const outcome = run.catch((error: unknown) => error);
      try {
        await awaitGateBeforeSettlement(ready.promise, run, "plugin never became ready");
        const backend = getAttachedBackend(operation)!;
        expect(backend.turnStatus === undefined).toBe(mode === "absent");
        const aborted = new Promise<void>((resolve) => {
          operation.abortSignal.addEventListener("abort", () => resolve(), { once: true });
        });
        vi.setSystemTime(360_000);
        const pending = operation.watchdog.tick();
        expect(operation.watchdog.snapshot().waits).toHaveLength(mode === "absent" ? 0 : 1);
        expect(operation.watchdog.snapshot().recovery?.status).toBe(
          mode === "absent" ? "pending" : undefined,
        );
        await pending;
        await aborted;
        expect(operation.result).toMatchObject({ kind: "failed", code: "run_stalled" });
        expect(assess).toHaveBeenCalledTimes(mode === "absent" ? 0 : 1);
        const reason: unknown = operation.abortSignal.reason;
        if (mode === "absent") {
          expect(reason).not.toHaveProperty("assessment");
        } else {
          expect(reason).toHaveProperty("assessment", {
            state,
            basis,
            durationMs: 0,
          });
        }
        finish.resolve();
        await outcome;
        expect(backend.turnStatus).toBeUndefined();
      } finally {
        finish.resolve();
        await outcome;
        operation.complete();
      }
    },
  );
});

it("permits admitted schema discovery with exec denied, without enabling execution tools", async () => {
  const { context } = await createExecution({
    config: { tools: { exec: { security: "deny", ask: "off" } } },
    nativeTools: [],
  });
  context.params.cliToolAvailability = {
    native: [],
    discovery: ["ToolSearch"],
    openClaw: ["read"],
  };
  const decisions: CliBackendToolPermissionResult[] = [];
  let retained: CliBackendExecuteContextV2["requestToolPermission"] | undefined;
  await runPlugin(context, async function* (execution) {
    retained = execution.requestToolPermission;
    for (const toolName of ["ToolSearch", "Bash", "Agent"]) {
      decisions.push(
        await execution.requestToolPermission({ toolName, toolInput: { query: "read" } }),
      );
    }
    yield SUCCESS_RESULT;
  });
  expect(decisions.map((decision) => decision.behavior)).toEqual(["allow", "deny", "deny"]);
  expect(await retained?.({ toolName: "ToolSearch", toolInput: { query: "read" } })).toMatchObject({
    behavior: "deny",
  });
  expect(mockCallGatewayTool).not.toHaveBeenCalled();
});

it("refuses capability-conferring native tools only on completion turns", async () => {
  const decide = async (completion: boolean) => {
    const { context } = await createExecution({ nativeTools: ["Agent", "WebSearch"] });
    context.backendResolved.projectNativeToolAuthority = (tools) =>
      tools.includes("WebSearch") ? ["web_search"] : [];
    if (completion) {
      context.params.trustedInternalHandoff = {
        kind: "subagent-completion",
        sourceSessionKey: "agent:main:subagent:child",
        targetSessionKey: "agent:main:main",
        targetSessionId: "sdk-session",
        provider: "claude-cli",
        model: "claude-sonnet-4-6",
      };
    }
    return [
      (await decideNativeTool(context, "WebSearch", { query: "news" }))?.behavior,
      (await decideNativeTool(context, "Agent", { prompt: "tick" }))?.behavior,
    ];
  };
  expect(await decide(false)).toEqual(["allow", "allow"]);
  expect(await decide(true)).toEqual(["deny", "allow"]);
});
