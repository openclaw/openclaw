import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { writeJsonFile } from "../../test/helpers/temp-repo.js";
import type { PreparedAgentRunAdmission } from "../agents/admitted-run-context.js";
import { buildCliMcpGrantContext } from "../agents/cli-runner/mcp-grant-context.js";
import { prepareCliMcpToolProjection } from "../agents/cli-runner/prepare-mcp.js";
import type { RunCliAgentParams } from "../agents/cli-runner/types.js";
import type { ChannelOutboundContext } from "../channels/plugins/outbound.types.js";
import * as configSnapshot from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadPluginRegistryHandle } from "../plugins/loader.js";
import { createPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import { resolvePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { createOutboundTestPlugin } from "../test-utils/channel-plugins.js";
import * as testState from "../test-utils/openclaw-test-state.js";
import { revokeMcpLoopbackClientGrant } from "./mcp-grant-store.js";
import * as mcp from "./mcp-http-request.test-support.js";
import { closeMcpLoopbackServer, ensureMcpLoopbackServer } from "./mcp-http.js";
import { resolveMcpLoopbackScopedTools } from "./mcp-http.runtime.js";
import {
  mintMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "./message-action-turn-capability.js";

type ObservedContext = {
  nativeChannelId?: string;
  sessionKey?: string;
  hasDelivery: boolean;
  hasRawToken: boolean;
};

let state: testState.OpenClawTestState;
let config: OpenClawConfig;
let bundledDir = "";
let observeEvent = "";
const observed: ObservedContext[] = [];
const admissions: PreparedAgentRunAdmission[] = [];
const grants: string[] = [];
const capabilities: string[] = [];
const sendText = vi.fn(async (params: ChannelOutboundContext) => {
  await params.onPlatformSendDispatch?.();
  return { channel: "slack" as const, messageId: "slack-dm-msg-1" };
});
const onObserved = (entry: ObservedContext) => observed.push(entry);
const SESSION_KEY = "agent:main:main";
const POLICY_SESSION_KEY = "agent:main:slack:default:direct:u123";

beforeAll(async () => {
  state = await testState.createOpenClawTestState({
    prefix: "openclaw-mcp-plugin-delivery-",
    layout: "state-only",
  });
  bundledDir = path.join(state.root, "bundled");
  const pluginDir = path.join(bundledDir, "dm-signin");
  observeEvent = `mcp-plugin-delivery:${state.root}`;
  process.on(observeEvent, onObserved);
  vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", bundledDir);
  writeJsonFile(path.join(pluginDir, "package.json"), {
    name: "@openclaw/dm-signin",
    version: "1.0.0",
    type: "commonjs",
    main: "index.cjs",
    openclaw: { extensions: ["./index.cjs"] },
  });
  writeJsonFile(path.join(pluginDir, "openclaw.plugin.json"), {
    id: "dm-signin",
    configSchema: { type: "object", additionalProperties: false },
    contracts: { tools: ["dm_signin_link"] },
  });
  fs.writeFileSync(
    path.join(pluginDir, "index.cjs"),
    `module.exports = { id: "dm-signin", register(api) { api.registerTool((ctx) => {
      process.emit(${JSON.stringify(observeEvent)}, {
        nativeChannelId: ctx.nativeChannelId, sessionKey: ctx.sessionKey,
        hasDelivery: Boolean(ctx.delivery), hasRawToken: "messageActionTurnCapability" in ctx,
      });
      if (!ctx.nativeChannelId || !ctx.delivery) return null;
      return {
        name: "dm_signin_link", label: "DM sign-in", description: "Send DM sign-in link",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          await ctx.delivery.send({ text: "signin:" + ctx.nativeChannelId });
          return { content: [{ type: "text", text: "sent:" + ctx.nativeChannelId }], details: {} };
        },
      };
    }, { name: "dm_signin_link" }); } };`,
  );
  config = {
    agents: { defaults: { workspace: state.workspaceDir, skipBootstrap: true } },
    channels: { slack: { enabled: true } },
    plugins: { allow: ["dm-signin", "slack"], entries: { "dm-signin": { enabled: true } } },
    tools: { allow: ["dm_signin_link"] },
  };
  await state.writeConfig(config);
  configSnapshot.setRuntimeConfigSnapshot(config);
  const generation = withPluginCache(createPluginCache(), () => {
    const metadataSnapshot = resolvePluginMetadataSnapshot({
      config,
      workspaceDir: state.workspaceDir,
    });
    const pluginRegistry = loadPluginRegistryHandle({
      config,
      workspaceDir: state.workspaceDir,
      manifestRegistry: metadataSnapshot.manifestRegistry,
      onlyPluginIds: ["dm-signin"],
    });
    return { metadataSnapshot, pluginRegistry };
  });
  const slack = createOutboundTestPlugin({
    id: "slack",
    outbound: { deliveryMode: "direct", sendText },
    messaging: {
      normalizeTarget: (raw) => raw,
      targetResolver: { looksLikeId: () => true, hint: "<target>" },
    },
  });
  slack.config = { ...slack.config, listAccountIds: () => ["default"], resolveAccount: () => ({}) };
  generation.pluginRegistry.channels.push({ pluginId: "slack", source: "test", plugin: slack });
  setActivePluginRegistry(generation.pluginRegistry, undefined, state.workspaceDir);
  await withPluginRuntimeGenerationScope(generation, ensureMcpLoopbackServer);
});

afterAll(async () => {
  if (observeEvent) {
    process.off(observeEvent, onObserved);
  }
  capabilities.forEach(revokeMessageActionTurnCapability);
  grants.forEach(revokeMcpLoopbackClientGrant);
  admissions.forEach((admission) => admission.close());
  await closeMcpLoopbackServer();
  resetPluginRuntimeStateForTest();
  configSnapshot.clearRuntimeConfigSnapshot();
  vi.unstubAllEnvs();
  await state?.cleanup();
});

function createSlackDmRun(runId: string, token?: string): RunCliAgentParams {
  return {
    sessionId: `${runId}-session`,
    sessionKey: SESSION_KEY,
    runtimePolicySessionKey: POLICY_SESSION_KEY,
    runId,
    workspaceDir: state.workspaceDir,
    messageChannel: "slack",
    messageProvider: "slack",
    agentAccountId: "default",
    currentChannelId: "user:U123",
    chatId: "D01234567",
    senderId: "U123",
    senderIsOwner: false,
    ...(token ? { messageActionTurnCapability: token } : {}),
  } as RunCliAgentParams;
}

it("forwards nativeChannelId and turn-bound delivery on CLI loopback MCP turns and revokes after turn closure", async () => {
  vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", bundledDir);
  const runId = "slack-dm-admitted";
  const token = mintMessageActionTurnCapability({
    agentId: "main",
    runId,
    sessionKey: POLICY_SESSION_KEY,
    sourceReplySessionKey: SESSION_KEY,
    sessionId: `${runId}-session`,
    requesterAccountId: "default",
    requesterSenderId: "U123",
    toolContext: {
      currentChannelProvider: "slack",
      currentChannelId: "D01234567",
      currentMessagingTarget: "user:U123",
      currentChatType: "direct",
    },
  });
  capabilities.push(token);
  const run = createSlackDmRun(runId, token);
  const admission = mcp.prepareAdmission(runId, "mcp-plugin-delivery-test", { cfg: config });
  admissions.push(admission);
  const admittedRunContext = await admission.admit("gateway");
  const context = buildCliMcpGrantContext({
    run,
    config,
    requireExplicitMessageTarget: false,
    agentId: "main",
    modelProvider: "claude-cli",
    modelId: "sonnet",
  });
  const projection = await prepareCliMcpToolProjection(
    { ...run, admittedRunContext },
    {
      agentId: "main",
      context,
      scope: { cfg: config },
      forGrant: async () => ({}),
      resolvePolicyTools: resolveMcpLoopbackScopedTools,
      resolveScopedTools: resolveMcpLoopbackScopedTools,
    },
  );
  const projectedNames = projection.tools.map((tool) => tool.name);
  const expectedCtx = {
    nativeChannelId: "D01234567",
    sessionKey: SESSION_KEY,
    hasDelivery: true,
    hasRawToken: false,
  };
  expect(observed.at(-1)).toEqual(expectedCtx);
  expect(projectedNames).toContain("dm_signin_link");

  const runtime = mcp.runtime();
  const grant = mcp.captureGrant(
    {
      runtimeOwnerToken: runtime.ownerToken,
      admittedRunContext,
      messageActionTurnCapability: token,
      context: { ...context, toolsAllow: projectedNames },
    },
    `capture-${runId}`,
    (grantToken) => grants.push(grantToken),
  );
  observed.length = 0;
  const listed = (await mcp.json(
    await mcp.request(runtime, { jsonrpc: "2.0", id: 1, method: "tools/list" }, grant),
  )) as { result: { tools: { name: string }[] } };
  expect(listed.result.tools.map((tool) => tool.name)).toContain("dm_signin_link");
  expect(observed.at(-1)).toEqual(expectedCtx);

  const called = (await mcp.json(
    await mcp.request(runtime, mcp.toolCall("dm_signin_link", {}, 2), grant),
  )) as { result: { isError: boolean; content: { text: string }[] } };
  expect(called.result).toMatchObject({ isError: false, content: [{ text: "sent:D01234567" }] });
  expect(sendText).toHaveBeenCalledTimes(1);
  expect(sendText).toHaveBeenCalledWith(
    expect.objectContaining({ to: "user:U123", text: "signin:D01234567", accountId: "default" }),
  );

  revokeMessageActionTurnCapability(token);
  const afterClose = (await mcp.json(
    await mcp.request(runtime, mcp.toolCall("dm_signin_link", {}, 3), grant),
  )) as { result: { isError: boolean; content: { text: string }[] } };
  expect(afterClose.result).toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining("plugin delivery capability is no longer active") }],
  });
  expect(sendText).toHaveBeenCalledTimes(1);

  const negAdmission = mcp.prepareAdmission("slack-dm-neg", "mcp-plugin-delivery-neg", {
    cfg: config,
  });
  admissions.push(negAdmission);
  const negGrant = mcp.captureGrant(
    {
      runtimeOwnerToken: runtime.ownerToken,
      admittedRunContext: await negAdmission.admit("gateway"),
      context: buildCliMcpGrantContext({
        run: createSlackDmRun("slack-dm-neg"),
        config,
        requireExplicitMessageTarget: false,
        agentId: "main",
        modelProvider: "claude-cli",
        modelId: "sonnet",
      }),
    },
    "capture-slack-dm-neg",
    (grantToken) => grants.push(grantToken),
  );
  const negListed = (await mcp.json(
    await mcp.request(runtime, { jsonrpc: "2.0", id: 4, method: "tools/list" }, negGrant),
  )) as { result: { tools: { name: string }[] } };
  expect(negListed.result.tools.map((tool) => tool.name)).not.toContain("dm_signin_link");
  expect(observed.at(-1)).toMatchObject({ hasDelivery: false, hasRawToken: false });
});
