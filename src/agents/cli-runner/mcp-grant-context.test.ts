import { describe, expect, it } from "vitest";
import { buildCliMcpGrantContext } from "./mcp-grant-context.js";
import type { RunCliAgentParams } from "./types.js";

const session = { sessionId: "cli-session", updatedAt: 1 };
function buildGrant(overrides: Partial<RunCliAgentParams> = {}) {
  const run = {
    sessionKey: "agent:main:telegram:group:chat123",
    workspaceDir: "/workspace",
    inputProvenance: { kind: "inter_session", sourceTool: "subagent_announce" },
    sourceReplyDeliveryMode: "message_tool_only",
    messageProvider: "telegram",
    currentChannelId: "telegram:chat123",
    cliToolAvailability: { native: [], openClaw: ["message"] },
    ...overrides,
  } as RunCliAgentParams;

  return buildCliMcpGrantContext({
    run,
    config: {},
    explicitToolsAllow: run.toolsAllow,
    requireExplicitMessageTarget: false,
    agentId: "main",
    modelProvider: "openai",
    modelId: "gpt-5.6-luna",
  });
}

describe("buildCliMcpGrantContext", () => {
  it("captures original tool overrides separately from the projected catalog", () => {
    expect(buildGrant().localModelLeanPreserveToolNames).toEqual([]);
    const allow = ["browser"];
    const grant = buildGrant({ cliToolAvailability: undefined, toolsAllow: allow });
    allow.push("pdf");
    expect(grant.localModelLeanPreserveToolNames).toEqual(["browser"]);
  });
  it("snapshots host tool bindings into the grant", () => {
    const toolBindings = { voice_call: { kind: "active-call", callId: "call-1" } };
    const grant = buildGrant({ toolBindings });
    toolBindings.voice_call.callId = "later-call";

    expect(grant.toolBindings).toEqual({ voice_call: { kind: "active-call", callId: "call-1" } });
    expect(buildGrant()).not.toHaveProperty("toolBindings");
  });

  it.each([
    { run: { messageProvider: "voice" }, expected: "voice" },
    { run: { messageProvider: "Discord-Voice" }, expected: "discord-voice" },
    { run: { messageChannel: "discord", messageProvider: "voice" }, expected: "discord" },
    { run: { messageProvider: "cli" }, expected: undefined },
  ])("keeps the $expected tool-policy surface for $run", ({ run, expected }) => {
    expect(buildGrant(run).messageProvider).toBe(expected);
  });

  it("snapshots policy and logical model fields without copying private metadata", () => {
    const elevated = {
      enabled: false,
      allowed: false,
      defaultLevel: "off" as const,
      fullAccessAvailable: false,
      privateMetadata: "must not enter the grant",
    };
    const selected = { provider: "selected-provider", model: "selected-provider/literal-model" };
    const requesterModel = { ...selected, nativeModelId: "native-model[1m]" };
    const gatewayUiCommandTarget = { connId: "requester-tab", profileId: "requester" };
    const grant = buildGrant({ bashElevated: elevated, requesterModel, gatewayUiCommandTarget });
    elevated.enabled = true;
    requesterModel.model = "later-model";
    expect(grant.requesterModel).toEqual(selected);
    expect(grant.gatewayUiCommandTarget).toEqual(gatewayUiCommandTarget);
    expect(grant.bashElevated).toEqual({
      enabled: false,
      allowed: false,
      defaultLevel: "off",
      fullAccessAvailable: false,
    });
    expect(
      buildGrant({ bashElevated: { ...elevated, fullAccessAvailable: undefined } }).bashElevated,
    ).not.toHaveProperty("fullAccessAvailable");
  });

  it.each([
    ["read-only", undefined, "read-only"],
    ["workspace", "full", "full"],
    ["full", "allowlist", "guarded"],
  ] as const)(
    "maps persisted %s with execution override %s to %s permission",
    (persisted, mode, permissionMode) => {
      const grant = buildGrant({
        sessionEntry: { ...session, permissionMode: persisted, execHost: "gateway" },
        execOverrides: mode ? { mode } : undefined,
      });
      expect(grant.execSession).toMatchObject({ permissionMode, execHost: "gateway" });
      expect(grant.execOverrides).toEqual(mode ? { mode } : undefined);
    },
  );

  it("carries policy-neutral internal provenance for plugin tools", () => {
    const inputProvenance = {
      kind: "internal_system",
      sourceTool: "exec",
      runId: "owner-run",
    } as const;
    expect(buildGrant({ inputProvenance }).inputProvenance).toEqual(inputProvenance);
  });

  it("leaves the grant shape untouched for ordinary runs", () => {
    const grant = buildGrant();
    for (const field of [
      "inputProvenance",
      "bashElevated",
      "requesterModel",
      "nativeChannelId",
      "currentMessagingTarget",
    ]) {
      expect(grant).not.toHaveProperty(field);
    }
    expect(buildGrant({ chatId: " D01234567 " }).nativeChannelId).toBe("D01234567");
    expect(
      buildGrant({ currentMessagingTarget: " channel:thread-1 " }).currentMessagingTarget,
    ).toBe("channel:thread-1");
    expect(buildGrant()).not.toHaveProperty("progressCardVisibleInChat");
    expect(
      buildGrant({ messageProvider: "whatsapp", progressCardVisibleInChat: false })
        .progressCardVisibleInChat,
    ).toBe(false);
  });
});
