import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import type { QaBusStateSnapshot } from "../../plugin-sdk/qa-channel-protocol.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createAgentRuntimeApprovalAuthorityValidator } from "../agent-runtime-approval-authority.js";
import {
  mintMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "../message-action-turn-capability.js";
import { sendHandlers } from "./send.js";
import { createAgentRuntimeGatewayClientForTests } from "./send.test-helpers.js";
import { makeContext } from "./send.test-support.js";
import type { RespondFn } from "./types.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8k8AAAAASUVORK5CYII=";

type QaBusState = { getSnapshot: () => QaBusStateSnapshot };

afterEach(() => resetPluginRuntimeStateForTest());

async function runOutsideMediaSendCase(toolsConfig?: OpenClawConfig["tools"]) {
  let response: Parameters<RespondFn> | undefined;
  let busMessages: QaBusStateSnapshot["messages"] = [];
  await withOpenClawTestState({ prefix: "gateway-outside-media-" }, async (state) => {
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-outside-media-src-"));
    const outsidePng = path.join(outsideDir, "report.png");
    await fs.writeFile(outsidePng, Buffer.from(TINY_PNG_BASE64, "base64"));
    const { qaChannelPlugin } = await loadBundledPluginFacade<{ qaChannelPlugin: ChannelPlugin }>({
      pluginId: "qa-channel",
      artifactBasename: "api.js",
    });
    const { createQaBusState, startQaBusServer } = await loadBundledPluginFacade<{
      createQaBusState: () => QaBusState;
      startQaBusServer: (params: { state: QaBusState }) => Promise<{
        baseUrl: string;
        stop: () => Promise<void>;
      }>;
    }>({ pluginId: "qa-lab", artifactBasename: "api.js" });
    const busState = createQaBusState();
    const bus = await startQaBusServer({ state: busState });
    await using resources = new AsyncDisposableStack();
    resources.defer(() => fs.rm(outsideDir, { recursive: true, force: true }));
    resources.defer(() => bus.stop());

    const identity = {
      agentId: "main",
      runId: "outside-media-run",
      sessionId: "outside-media-session",
      sessionKey: "agent:main:qa-channel:direct:alice",
    };
    const scope = {
      ...identity,
      storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
    };
    const cfg: OpenClawConfig = {
      agents: { defaults: { workspace: state.workspaceDir } },
      ...(toolsConfig ? { tools: toolsConfig } : {}),
      session: { store: scope.storePath },
      channels: {
        "qa-channel": { enabled: true, baseUrl: bus.baseUrl },
      },
    };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg, cfg);
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "qa-channel",
          source: "test",
          plugin: {
            ...qaChannelPlugin,
            actions: {
              ...qaChannelPlugin.actions,
              supportsAction: ({ action }) => action !== "send",
            },
          },
        },
      ]),
    );
    await replaceSessionEntry(scope, { sessionId: identity.sessionId, updatedAt: 1 });
    const operationalRunInstance = createOperationalRunInstanceRef(identity.runId);
    const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
    resources.defer(() => releaseAgentRunDelegatedAuthority(authority));
    const capability = mintMessageActionTurnCapability({
      ...identity,
      requesterAccountId: "default",
      toolContext: {
        currentChannelProvider: "qa-channel",
        currentChannelId: "alice",
        currentMessagingTarget: "dm:alice",
        currentChatType: "direct",
      },
    });
    resources.defer(() => revokeMessageActionTurnCapability(capability));

    const context = makeContext(() => cfg);
    context.validateAgentRuntimeApprovalAuthority = createAgentRuntimeApprovalAuthorityValidator();
    const handler = expectDefined(sendHandlers["message.action"], "Gateway message.action handler");
    const respond = vi.fn<RespondFn>();
    await handler({
      req: { type: "req", id: "outside-media-send", method: "message.action" },
      params: {
        channel: "qa-channel",
        action: "send",
        params: {
          to: "dm:alice",
          message: "attached report",
          media: outsidePng,
        },
        sessionKey: identity.sessionKey,
        sessionId: identity.sessionId,
        idempotencyKey: `outside-media-${Date.now()}`,
      },
      context,
      client: createAgentRuntimeGatewayClientForTests({
        kind: "agentRuntime",
        agentId: identity.agentId,
        sessionKey: identity.sessionKey,
        operationalRunInstance,
        delegatedAuthority: { kind: "local", ...authority },
        messageActionContext: {
          expiresAtMs: Date.now() + 60_000,
          turnCapability: capability,
          sessionId: identity.sessionId,
          requesterAccountId: "default",
          toolContext: {
            currentChannelProvider: "qa-channel",
            currentChannelId: "alice",
            currentMessagingTarget: "dm:alice",
            currentChatType: "direct",
          },
        },
      }),
      isWebchatConnect: () => false,
      respond,
    });
    expect(respond).toHaveBeenCalledOnce();
    response = expectDefined(respond.mock.calls[0], "Gateway message.action response");
    busMessages = busState.getSnapshot().messages;
  });
  return { response, busMessages };
}

describe("Gateway message.action outbound media access (#189759)", () => {
  it("delivers outside-workspace media when workspaceOnly is unset", async () => {
    const { response, busMessages } = await runOutsideMediaSendCase();
    expect(response?.[0]).toBe(true);
    expect(response?.[2]).toBeUndefined();
    expect(busMessages).toHaveLength(1);
    expect(busMessages[0]?.attachments).toHaveLength(1);
  });

  it("still rejects outside-workspace media when tools.fs.workspaceOnly is true", async () => {
    const { response, busMessages } = await runOutsideMediaSendCase({
      fs: { workspaceOnly: true },
    });
    expect(response?.[0]).toBe(false);
    expect(response?.[2]?.message).toMatch(/not under an allowed directory/i);
    expect(busMessages).toEqual([]);
  });

  it("still rejects outside-workspace media when the read tool is denied", async () => {
    const { response, busMessages } = await runOutsideMediaSendCase({
      deny: ["read"],
    });
    expect(response?.[0]).toBe(false);
    expect(response?.[2]?.message).toMatch(/not under an allowed directory/i);
    expect(busMessages).toEqual([]);
  });
});
