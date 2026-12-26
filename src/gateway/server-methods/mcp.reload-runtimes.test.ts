// mcp.reloadRuntimes runs the Gateway's lease-preserving MCP config reload and
// revalidates the caller's mutation authority immediately before it (#164642).
import { describe, expect, it, vi } from "vitest";
import * as managerApi from "../../agents/agent-bundle-mcp-manager-api.js";
import { expectDefined } from "../../plugin-sdk/expect-runtime.js";
import { mcpAppHandlers } from "./mcp-app.js";
import type { GatewayRequestContext, GatewayRequestHandlerOptions, RespondFn } from "./types.js";

function handlerOptions(cfg: Record<string, unknown> = {}) {
  const respond = vi.fn<RespondFn>();
  const sessionMutationCommitGuard = vi.fn<() => void>();
  const options: GatewayRequestHandlerOptions = {
    req: { type: "req", id: "reload", method: "mcp.reloadRuntimes" },
    params: {},
    respond,
    client: null,
    isWebchatConnect: () => false,
    sessionMutationCommitGuard,
    context: { getRuntimeConfig: () => cfg } as GatewayRequestContext,
  };
  return { options, respond, sessionMutationCommitGuard };
}

describe("mcp.reloadRuntimes", () => {
  it("acknowledges the runtime reload from the published hybrid config without claiming disk edits were applied", async () => {
    const reloadSpy = vi.spyOn(managerApi, "reloadSessionMcpRuntimes").mockResolvedValue(undefined);
    const cfg = { gateway: { reload: { mode: "hybrid" } } };
    const { options, respond, sessionMutationCommitGuard } = handlerOptions(cfg);
    const handler = expectDefined(
      mcpAppHandlers["mcp.reloadRuntimes"],
      "expected the mcp.reloadRuntimes handler",
    );

    await handler(options);

    expect(sessionMutationCommitGuard).toHaveBeenCalledBefore(reloadSpy);
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    expect(reloadSpy.mock.calls[0]?.[0]).toEqual({ cfg, reloadPlugins: false });
    expect(respond).toHaveBeenCalledWith(true, { ok: true, reloaded: true });
    reloadSpy.mockRestore();
  });

  it("reports reload failures instead of acknowledging them", async () => {
    vi.spyOn(managerApi, "reloadSessionMcpRuntimes").mockRejectedValue(new Error("reload boom"));
    const { options, respond } = handlerOptions();
    const handler = expectDefined(
      mcpAppHandlers["mcp.reloadRuntimes"],
      "expected the mcp.reloadRuntimes handler",
    );

    await handler(options);

    expect(respond.mock.calls[0]?.[0]).toBe(false);
    expect(respond.mock.calls[0]?.[2]).toMatchObject({
      message: expect.stringContaining("reload boom"),
    });
    vi.restoreAllMocks();
  });
});
