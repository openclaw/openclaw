import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { prepareSystemAgentRunAdmission } from "../agents/admitted-run-context.js";
import {
  buildCliMcpGrantContext,
  finalizeCliMcpGrant,
} from "../agents/cli-runner/mcp-grant-context.js";
import { buildThreadingToolContext } from "../auto-reply/reply/agent-runner-utils.js";
import type { ChannelOutboundAdapter, ChannelPlugin } from "../channels/plugins/types.public.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { mintMcpLoopbackClientGrant, revokeMcpLoopbackClientGrant } from "./mcp-grant-store.js";
import { closeMcpLoopbackServer } from "./mcp-http.js";
import {
  captureGrant,
  readOkMcpPayload,
  sendLoopbackToolCall,
  startLoopbackServerForTest,
} from "./mcp-http.test-support.js";
import {
  mintMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "./message-action-turn-capability.js";

const runtimeConfig = vi.hoisted(() => ({ value: {} as OpenClawConfig }));
vi.mock("../config/io.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/io.js")>()),
  getRuntimeConfig: () => runtimeConfig.value,
}));

const topic = "Current topic";
const identity = {
  agentId: "main",
  runId: "cli-message-threading",
  sessionKey: "agent:main:test:threading",
  sessionId: "cli-message-threading-session",
};
const sendText = vi.fn<NonNullable<ChannelOutboundAdapter["sendText"]>>(async () => ({
  channel: "zulip",
  messageId: "sent",
}));
const plugin: ChannelPlugin = {
  ...createChannelTestPluginBase({
    id: "zulip",
    capabilities: { chatTypes: ["channel"], threads: true },
  }),
  messaging: {
    normalizeTarget: (target) => target,
    targetResolver: {
      looksLikeId: (target) => target.startsWith("stream:"),
      hint: "stream:<id or name>",
    },
  },
  threading: {
    threadAddressing: "address",
    buildToolContext: ({ context, hasRepliedRef }) => ({
      currentChannelId: context.To,
      currentMessagingTarget: `stream:team:${context.MessageThreadId}`,
      currentThreadTs: String(context.MessageThreadId),
      currentMessageId: context.CurrentMessageId,
      replyToMode: "off",
      hasRepliedRef,
    }),
    resolveAutoThreadId: ({ to, toolContext }) => {
      if (toolContext?.currentChannelProvider !== "zulip") {
        return undefined;
      }
      return [toolContext.currentChannelId, toolContext.currentMessagingTarget].some(
        (current) => current === `${to}:${toolContext.currentThreadTs}`,
      )
        ? toolContext.currentThreadTs
        : undefined;
    },
  },
  outbound: {
    deliveryMode: "direct",
    resolveTarget: ({ to }) => ({ ok: true, to: to ?? "" }),
    sendText,
  },
};
let state: OpenClawTestState;
let registry: ReturnType<typeof captureActivePluginRegistrySnapshot> | undefined;
let runtimeOwnerToken: string;
const captureKey = "cli-message-threading-capture";

beforeAll(async () => {
  state = await createOpenClawTestState({
    prefix: "openclaw-cli-message-threading-",
    layout: "state-only",
    env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
  });
  runtimeConfig.value = {
    agents: { defaults: { workspace: state.workspaceDir, skipBootstrap: true } },
    tools: { allow: ["message"] },
  };
  setRuntimeConfigSnapshot(runtimeConfig.value);
  registry = captureActivePluginRegistrySnapshot();
  setActivePluginRegistry(createTestRegistry([{ pluginId: "zulip", plugin, source: "test" }]));
  const { runtime } = await startLoopbackServerForTest();
  runtimeOwnerToken = runtime.ownerToken;
});

beforeEach(() => {
  sendText.mockClear();
  setActivePluginRegistry(createTestRegistry([{ pluginId: "zulip", plugin, source: "test" }]));
});

afterAll(async () => {
  try {
    await closeMcpLoopbackServer();
  } finally {
    try {
      clearRuntimeConfigSnapshot();
      if (registry) {
        restoreActivePluginRegistrySnapshot(registry);
      }
    } finally {
      await state?.cleanup();
    }
  }
});

async function sendMessage(args: Record<string, unknown>, options?: { revokeTurn: boolean }) {
  const toolContext = buildThreadingToolContext({
    config: runtimeConfig.value,
    sessionCtx: {
      Provider: "zulip",
      To: `stream:18:${topic}`,
      MessageThreadId: topic,
      ThreadLabel: `#team > ${topic}`,
    },
    hasRepliedRef: { value: false },
  });
  const admission = prepareSystemAgentRunAdmission(
    runtimeConfig.value,
    identity.runId,
    identity.agentId,
    "cli-message-threading-test",
  );
  let capability: string | undefined;
  let token: string | undefined;
  try {
    capability = mintMessageActionTurnCapability({ ...identity, toolContext });
    const admittedRunContext = await admission.admit("gateway");
    const context = buildCliMcpGrantContext({
      run: {
        ...identity,
        sessionFile: state.path("session.jsonl"),
        workspaceDir: state.workspaceDir,
        provider: "claude-cli",
        prompt: "Send an update",
        timeoutMs: 1000,
        messageProvider: "zulip",
        currentChannelId: toolContext.currentChannelId,
        currentMessagingTarget: toolContext.currentMessagingTarget,
        currentThreadTs: toolContext.currentThreadTs,
      },
      config: runtimeConfig.value,
      requireExplicitMessageTarget: false,
      agentId: "main",
      modelProvider: "claude-cli",
      modelId: "test",
    });
    const prepared = finalizeCliMcpGrant(context, ["message"], false, {
      admittedRunContext,
      messageActionTurnCapability: capability,
    });
    if (!prepared) {
      throw new Error("Expected CLI grant");
    }

    token = mintMcpLoopbackClientGrant({ ...prepared, runtimeOwnerToken }).token;
    captureGrant(token, captureKey, runtimeOwnerToken);
    if (options?.revokeTurn) {
      expect(revokeMessageActionTurnCapability(capability)).toBe(true);
    }
    return await readOkMcpPayload(
      await sendLoopbackToolCall({
        token,
        name: "message",
        args: { action: "send", message: "Update", ...args },
        headers: { "x-openclaw-cli-capture-key": captureKey },
      }),
    );
  } finally {
    if (token) {
      revokeMcpLoopbackClientGrant(token);
    }
    revokeMessageActionTurnCapability(capability);
    admission.close();
  }
}

it.each([
  ["named alias", { target: "stream:team", channel: "zulip" }, topic],
  ["numeric stream", { target: "stream:18", channel: "zulip" }, topic],
  ["named alias without channel", { target: "stream:team" }, topic],
  ["numeric stream without channel", { target: "stream:18" }, topic],
  ["different named stream", { target: "stream:other", channel: "zulip" }, undefined],
  ["different numeric stream", { target: "stream:19", channel: "zulip" }, undefined],
  [
    "explicit thread",
    { target: "stream:team", channel: "zulip", threadId: "Chosen topic" },
    "Chosen topic",
  ],
  ["explicit top level", { target: "stream:team", channel: "zulip", topLevel: true }, undefined],
  ["explicit null thread", { target: "stream:team", channel: "zulip", threadId: null }, undefined],
])("preserves %s across CLI MCP delivery", async (_name, args, expectedThread) => {
  const payload = await sendMessage(args);
  expect(payload.result?.isError, JSON.stringify(payload)).toBe(false);
  expect(sendText).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ to: args.target, threadId: expectedThread }),
  );
});

it("uses the named topic once when the CLI omits the destination", async () => {
  const payload = await sendMessage({});
  expect(payload.result?.isError, JSON.stringify(payload)).toBe(false);
  expect(sendText).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ to: `stream:team:${topic}`, threadId: undefined }),
  );
});

it("shows accepted message ids when a CLI send fails partway", async () => {
  sendText.mockImplementationOnce(async ({ onDeliveryResult }) => {
    await onDeliveryResult?.({ channel: "zulip", messageId: "accepted-1" });
    throw new Error("attachment rejected");
  });
  const payload = await sendMessage({ channel: "zulip", target: "stream:18" });
  expect(payload.result?.isError).toBe(true);
  expect(JSON.parse(payload.result?.content?.[0]?.text ?? "")).toMatchObject({
    ok: false,
    deliveryStatus: "partial_failed",
    acceptedMessageIds: ["accepted-1"],
    remainderUnconfirmed: true,
  });
  expect(sendText).toHaveBeenCalledOnce();
});

it("rejects a revoked capability instead of using the projected fallback", async () => {
  const payload = await sendMessage(
    { channel: "zulip", target: "stream:18" },
    { revokeTurn: true },
  );
  expect(payload.result?.isError).toBe(true);
  expect(payload.result?.content?.[0]?.text).toContain(
    "message action turn capability is no longer active",
  );
  expect(sendText).not.toHaveBeenCalled();
});
