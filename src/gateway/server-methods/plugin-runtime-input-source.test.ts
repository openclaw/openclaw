import { describe, expect, it } from "vitest";
import { preparePluginRuntimeChatSend } from "./chat-send-handler.js";
import { prepareSessionCreateOpening } from "./session-create-spawn.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

function handler(sourceTool?: string): GatewayRequestHandlerOptions {
  return {
    params: { message: "hello", systemInputProvenance: { kind: "internal_system" } },
    client: sourceTool
      ? ({ internal: { pluginRuntimeInputSourceTool: sourceTool } } as never)
      : ({} as never),
  } as unknown as GatewayRequestHandlerOptions;
}

describe("principal-bound plugin input attribution", () => {
  it("replaces caller provenance with host-composed external-user attribution", () => {
    const ordinary = handler();
    expect(preparePluginRuntimeChatSend(ordinary)).toEqual({
      handler: ordinary,
      trustedSystemInput: false,
    });

    const attributed = preparePluginRuntimeChatSend(handler("plugin:mcp-relay:message.send"));
    expect(attributed.trustedSystemInput).toBe(true);
    expect(attributed.handler.params.systemInputProvenance).toEqual({
      kind: "external_user",
      sourceTool: "plugin:mcp-relay:message.send",
    });
  });

  it("carries the same attribution into a newly created session's initial turn", () => {
    const client = {
      internal: { pluginRuntimeInputSourceTool: "plugin:mcp-relay:message.send" },
    } as never;
    const opening = prepareSessionCreateOpening({
      client,
      context: {},
      creation: { via: "operator" } as never,
      session: {} as never,
      agentCreated: false,
      sourceAccepted: false,
      assertCurrent: () => {},
    });
    expect(opening).toMatchObject({
      client,
      internalInput: {
        suppressCommandInterpretation: false,
        systemInputProvenance: {
          kind: "external_user",
          sourceTool: "plugin:mcp-relay:message.send",
        },
      },
    });
  });
});
