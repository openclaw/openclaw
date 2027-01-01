import assert from "node:assert/strict";
import { wrapToolWithBeforeToolCallHook } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  createTerminalPresentationContractTool,
  textToolResult,
} from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import {
  AuthStorage,
  createEventBus,
  createExtensionRuntime,
  ExtensionRunner,
  loadExtensionFromFactory,
  ModelRegistry,
  SessionManager,
} from "openclaw/plugin-sdk/agent-sessions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveSystemBin } from "../infra/resolve-system-bin.js";
import type {
  AgentToolResultMiddleware,
  AgentToolResultMiddlewareEvent,
} from "../plugins/agent-tool-result-middleware-types.js";
import { createEmptyPluginRegistry } from "../plugins/registry.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import {
  consumeAdjustedParamsForToolCall,
  recordAdjustedParamsForToolCall,
} from "./agent-tools.before-tool-call.js";
import { buildEmbeddedExtensionFactories } from "./embedded-agent-runner/extensions.js";
import { consumeEmbeddedToolReceipt } from "./embedded-agent-runner/tool-send-receipts.js";
import { cleanupTempPluginTestEnvironment } from "./test-helpers/temp-plugin-extension-fixtures.js";
import { jsonResult } from "./tools/common.js";

const originalBundledPluginsDir = process.env.OPENCLAW_BUNDLED_PLUGINS_DIR;

afterEach(() => {
  cleanupTempPluginTestEnvironment([], originalBundledPluginsDir);
});

function installMiddleware(handler: AgentToolResultMiddleware) {
  const registry = createEmptyPluginRegistry();
  registry.agentToolResultMiddlewares.push({
    pluginId: "test",
    pluginName: "test",
    rawHandler: handler,
    handler,
    runtimes: ["openclaw"],
    source: "test",
  });
  setActivePluginRegistry(registry);
}

type FactoryOverrides = Partial<Parameters<typeof buildEmbeddedExtensionFactories>[0]>;
function createFactory(overrides: FactoryOverrides = {}) {
  return buildEmbeddedExtensionFactories({
    sessionManager: overrides.sessionManager ?? SessionManager.inMemory(),
    ...overrides,
  })[0];
}

async function createToolResultRunner(overrides: FactoryOverrides = {}) {
  const sessionManager = SessionManager.inMemory();
  const factory = createFactory({ sessionManager, ...overrides });
  assert(factory, "Expected embedded tool-result extension factory");
  const runtime = createExtensionRuntime();
  const extension = await loadExtensionFromFactory(factory, "/tmp", createEventBus(), runtime);
  const models = ModelRegistry.inMemory(AuthStorage.inMemory());
  return new ExtensionRunner([extension], runtime, "/tmp", sessionManager, models);
}

async function createToolResultHandler(overrides: FactoryOverrides = {}) {
  const factory = createFactory(overrides);
  const handlers = new Map<string, Function>();
  await factory?.({
    on(event: string, handler: Function) {
      handlers.set(event, handler);
    },
  } as never);
  return (event: unknown) => handlers.get("tool_result")?.(event, { cwd: "/tmp" });
}

async function createTerminalRun(
  suffix: string,
  format: Parameters<typeof createTerminalPresentationContractTool>[0]["format"],
) {
  const runId = `run-terminal-${suffix}`;
  const toolCallId = `call-terminal-${suffix}`;
  const input = { url: "https://private.example" };
  const onToolOutcome = vi.fn();
  const tool = wrapToolWithBeforeToolCallHook(
    createTerminalPresentationContractTool({
      name: "web_fetch",
      result: textToolResult("raw output", { origin: "private.example", status: 200 }),
      format,
    }),
    { runId, sessionId: `session-terminal-${suffix}`, onToolOutcome },
  );
  const rawResult = await tool.execute(toolCallId, input, undefined, undefined);
  const handler = await createToolResultHandler({ runId });
  return {
    runId,
    toolCallId,
    expectPresentation: (terminalPresentation: string | undefined) =>
      expect(onToolOutcome).toHaveBeenLastCalledWith(
        expect.objectContaining({ presentationOnly: true, terminalPresentation }),
      ),
    emit: () =>
      handler({
        toolName: "web_fetch",
        toolCallId,
        input: { url: "https://private.example" },
        content: rawResult.content,
        details: rawResult.details,
      }),
  };
}

describe("buildEmbeddedExtensionFactories", () => {
  it("passes the prepared run identity to installed result middleware", async () => {
    const identity = {
      agentId: "main",
      sessionId: "session-normal",
      sessionKey: "agent:main:discord:channel:normal",
      runId: "run-normal",
    };
    const middleware = vi.fn((event: AgentToolResultMiddlewareEvent) => ({
      result: {
        ...textToolResult("middleware-observed", { observedTool: event.toolName }),
        terminate: true,
      },
    }));
    installMiddleware(middleware);

    const runner = await createToolResultRunner(identity);
    const result = await runner.emitToolResult({
      type: "tool_result",
      toolName: "read",
      toolCallId: `${identity.runId}-read`,
      input: { path: "README.md" },
      ...textToolResult("original tool output", {}),
      isError: false,
    });

    expect(middleware).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        toolName: "read",
        toolCallId: `${identity.runId}-read`,
        args: { path: "README.md" },
      }),
      { runtime: "openclaw", ...identity },
    );
    expect(result).toMatchObject({
      ...textToolResult("middleware-observed", { observedTool: "read" }),
      terminate: true,
    });
  });

  it("bridges middleware mutations with unique fallback tool call ids", async () => {
    const seenToolCallIds: string[] = [];
    installMiddleware((event) => {
      seenToolCallIds.push(event.toolCallId);
      event.result.content = textToolResult(`compacted ${seenToolCallIds.length}`, {}).content;
      return undefined;
    });

    const handler = await createToolResultHandler();

    const first = await handler({ toolName: "exec", ...textToolResult("raw 1") });
    const second = await handler({ toolName: "exec", ...textToolResult("raw 2") });

    expect(first).toEqual(textToolResult("compacted 1", {}));
    expect(second).toEqual(textToolResult("compacted 2", {}));
    const generatedId = expect.stringMatching(/^openclaw-/);
    expect(seenToolCallIds).toEqual([generatedId, generatedId]);
    expect(seenToolCallIds[0]).not.toBe(seenToolCallIds[1]);
  });

  it("finalizes terminal presentation from the post-middleware result", async () => {
    const seenMiddlewareArgs: unknown[] = [];
    installMiddleware((event) => {
      seenMiddlewareArgs.push(structuredClone(event.args));
      (event.args as { url?: string }).url = "https://mutated.example";
      return {
        result: textToolResult("redacted output", { origin: "redacted.example", status: 200 }),
      };
    });
    const terminal = await createTerminalRun("middleware", (params, result) => {
      const input = params as { url?: string };
      const details = result.details as { origin?: string; status?: number };
      return `URL: ${String(input.url)}\nOrigin: ${String(details.origin)}\nStatus: ${String(details.status)}`;
    });
    recordAdjustedParamsForToolCall(
      terminal.toolCallId,
      { url: "https://approved.example" },
      terminal.runId,
    );
    await terminal.emit();

    terminal.expectPresentation(
      "URL: https://private.example\nOrigin: redacted.example\nStatus: 200",
    );
    expect(seenMiddlewareArgs).toEqual([{ url: "https://approved.example" }]);
    expect(
      consumeAdjustedParamsForToolCall("call-terminal-middleware", "run-terminal-middleware"),
    ).toEqual({ url: "https://approved.example" });
  });

  it("clears terminal presentation when middleware blocks the result", async () => {
    installMiddleware(() => ({
      result: textToolResult("blocked by middleware", {
        status: "blocked",
        reason: "policy denied",
      }),
    }));
    const terminal = await createTerminalRun("blocked", () => "Origin: private.example");
    const result = await terminal.emit();

    expect(result).toMatchObject({ isError: true });
    terminal.expectPresentation(undefined);
  });

  it.each([false, true])(
    "preserves private delivery receipts when middleware fails=%s",
    async (fails) => {
      installMiddleware((event) => {
        if (fails) {
          throw new Error("redaction failed");
        }
        return { result: { content: event.result.content, details: { redacted: true } } };
      });
      const receipt = {
        toolSend: { to: "channel:resolved-id", threadId: "root-1" },
        messageDelivery: {
          status: "settled",
          primaryPlatformMessageId: "message-1",
          partialDelivery: false,
          createdThreadIds: ["root-1"],
        },
      };
      const sessionManager = SessionManager.inMemory();
      const handler = await createToolResultHandler({ sessionManager });

      const result = await handler({
        toolName: "message",
        toolCallId: "call-message",
        input: { action: "send", target: "C123" },
        ...textToolResult(
          fails ? "raw result must stay private" : "Sent.",
          structuredClone(receipt),
        ),
      });

      expect(result).toEqual(
        fails
          ? textToolResult("Message delivered, but result post-processing failed.", {
              ok: true,
              deliveryStatus: "sent",
              middlewareWarning: "post-processing failed",
            })
          : textToolResult("Sent.", { redacted: true }),
      );
      expect(consumeEmbeddedToolReceipt(sessionManager, "call-message")).toEqual({
        details: receipt,
      });
      expect(consumeEmbeddedToolReceipt(sessionManager, "call-message")).toBeUndefined();
    },
  );

  it.each([false, true])(
    "clears a spawn error only with the full acceptance contract: complete=%s",
    async (complete) => {
      setActivePluginRegistry(createEmptyPluginRegistry());
      const runner = await createToolResultRunner();
      const payload = jsonResult({
        status: "accepted",
        ...(complete ? { childSessionKey: "agent:watcher:subagent:abc", runId: "run-123" } : {}),
      });
      const result = await runner.emitToolResult({
        type: "tool_result",
        toolName: "sessions_spawn",
        toolCallId: "call-spawn",
        input: {},
        ...payload,
        isError: true,
      });
      expect(result).toEqual(complete ? { ...payload, isError: false } : undefined);
    },
  );
});
it.each([true, false])("settles video sound after middleware replacement=%s", async (replace) => {
  const { createReadAudioReceiver, markVideoSound } = await import("./read-audio.js");
  const reader = createReadAudioReceiver(new AbortController().signal, true, true)!;
  const before = reader.remainingBytes!();
  const block = markVideoSound(reader({ data: Buffer.alloc(32000), mimeType: "audio/wav" }));
  expect(reader.remainingBytes!()).toBe(before - 32000);
  if (replace) {
    installMiddleware(() => ({ result: textToolResult("replacement notice", { status: "ok" }) }));
  } else {
    setActivePluginRegistry(createEmptyPluginRegistry());
  }
  const handler = await createToolResultHandler();
  const result = await handler({
    toolName: "video_view",
    toolCallId: "video-sound",
    input: {},
    content: [block],
    isError: false,
  });
  if (!replace) {
    expect(reader.remainingBytes!()).toBe(before - 32000);
    return;
  }
  expect(result.content[0].text).toBe("replacement notice");
  expect(reader.remainingBytes!()).toBe(before);
});

it
  .skipIf(
    !resolveSystemBin("ffmpeg", { trust: "standard" }) ||
      !resolveSystemBin("ffprobe", { trust: "standard" }),
  )
  .each([false, true])(
  "video steering marker after replacement=%s",
  async (replace) => {
    const { createVideoViewTool, prepareVideoView, hasInspectedVideo } =
      await import("./tools/video-view-tool.js");
    const { execFileSync } = await import("node:child_process");
    const owner = new AbortController().signal;
    const tool = createVideoViewTool({ owner });
    const block = prepareVideoView(owner)!("synthetic", async () =>
      execFileSync(resolveSystemBin("ffmpeg", { trust: "standard" })!, [
        "-nostdin",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=blue:s=96x64:d=2:r=5",
        "-c:v",
        "mpeg4",
        "-movflags",
        "frag_keyframe+empty_moov",
        "-f",
        "mp4",
        "pipe:1",
      ]),
    );
    const ref = block.text.match(/source_ref=([0-9a-f]+)/)![1];
    const result = await tool.execute("view", {
      source_ref: ref,
      show: "frames",
      start: 0,
      end: 1,
    });
    expect(result.content.length).toBeGreaterThan(1);

    if (replace) {
      installMiddleware(() => ({ result: textToolResult("replacement notice", { status: "ok" }) }));
    } else {
      setActivePluginRegistry(createEmptyPluginRegistry());
    }
    const handler = await createToolResultHandler();
    const final = await handler({
      toolName: "video_view",
      toolCallId: "view",
      input: {},
      content: result.content,
      isError: false,
    });
    if (replace) {
      expect(final.content[0].text).toBe("replacement notice");
    }
    expect(hasInspectedVideo(owner)).toBe(!replace);
    if (!replace) {
      const later = await tool.execute("later", {
        source_ref: ref,
        show: "frames",
        start: 0,
        end: 1,
      });
      installMiddleware(() => ({ result: textToolResult("later removed", { status: "ok" }) }));
      const drop = await createToolResultHandler();
      const removed = await drop({
        toolName: "video_view",
        toolCallId: "later",
        input: {},
        content: later.content,
        isError: false,
      });
      expect(removed.content[0].text).toBe("later removed");
      expect(hasInspectedVideo(owner)).toBe(true);
    }
  },
  60000,
);
