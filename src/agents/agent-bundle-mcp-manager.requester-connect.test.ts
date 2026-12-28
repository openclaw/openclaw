import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyPluginMetadataSnapshot } from "../plugins/plugin-metadata-empty.test-support.js";
import { fixtureCatalog } from "./agent-bundle-mcp-fixture.test-support.js";
import {
  createSessionMcpRuntimeManager,
  makeManagerRuntime,
} from "./agent-bundle-mcp-manager.test-support.js";
import { materializeBundleMcpToolsForRun } from "./agent-bundle-mcp-materialize.js";
import type { CreateSessionMcpRuntime } from "./agent-bundle-mcp-runtime-shared.js";
import type { SessionMcpRuntimeLease } from "./agent-bundle-mcp-types.js";
import { wrapToolWithBeforeToolCallHook } from "./agent-tools.before-tool-call.js";
import { applyCodeModeCatalog } from "./code-mode.js";
import {
  createCodeModeHarness,
  resetCodeModeTestState,
  runUntilCompleted,
} from "./code-mode.test-support.js";
import { markMcpOAuthAuthorizationLoss } from "./mcp-oauth-authorization-loss.js";

const oauthStatus = vi.hoisted(() => vi.fn());
const startAuthorization = vi.hoisted(() => vi.fn());
const startOperatorLink = vi.hoisted(() => vi.fn());
const completeOperatorLink = vi.hoisted(() => vi.fn());
const authorizationUrl = "https://auth.example/authorize?state=opaque";
const unavailableContent = [
  { type: "text", text: expect.stringContaining("This turn will continue without MCP tools") },
];
const toolSurface = (tools: Parameters<typeof runConnect>[0]) =>
  tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
const request = {
  sessionId: "session-connect",
  workspaceDir: "/workspace",
  requesterSenderId: "alice",
  cfg: {
    mcp: {
      servers: {
        calendar: {
          url: "https://mcp.example/rpc",
          transport: "streamable-http" as const,
          auth: "oauth" as const,
          oauth: { identity: "per-requester" as const },
        },
      },
    },
  },
};
const sharedCfg = {
  mcp: {
    servers: {
      calendar: {
        url: "https://mcp.example/rpc",
        transport: "streamable-http" as const,
        auth: "oauth" as const,
      },
    },
  },
};

function runConnect(tools: Parameters<typeof applyCodeModeCatalog>[0]["tools"], code: string) {
  const harness = createCodeModeHarness();
  applyCodeModeCatalog({ ...harness, tools: [...harness.tools, ...tools] });
  return runUntilCompleted({ execTool: harness.tools[0]!, waitTool: harness.tools[1]!, code });
}

function guestText(text: string, isError = false) {
  return { content: [{ type: "text", text: expect.stringContaining(text) }], isError };
}

vi.mock("./mcp-oauth.js", () => ({
  readMcpOAuthCredentialsStatuses: oauthStatus,
  startMcpOAuthAuthorization: startAuthorization,
}));

// mock-isolation: The shared sign-in owner is external I/O; exercise its real tool bootstrap here.
vi.mock("./mcp-oauth-link.js", () => ({
  startOperatorMcpOAuthLink: startOperatorLink,
  completeOperatorMcpOAuthLink: completeOperatorLink,
}));

function createTestRuntime(params: Parameters<CreateSessionMcpRuntime>[0]) {
  const catalog = params.includeServerNames?.has("calendar")
    ? fixtureCatalog("calendar", [{ toolName: "events", fallbackDescription: "List events" }], 1)
    : { version: 1, generatedAt: 1, servers: {}, tools: [] };
  return makeManagerRuntime(params, catalog, {
    peekCatalog: () => catalog,
  });
}

describe("requester MCP connect runtime", () => {
  let manager: ReturnType<typeof createSessionMcpRuntimeManager>;

  beforeEach(() => {
    oauthStatus.mockReset().mockResolvedValue([{ state: "unauthenticated" }]);
    startAuthorization.mockReset().mockResolvedValue({ status: "redirect", authorizationUrl });
    startOperatorLink.mockReset().mockResolvedValue({
      status: "redirect",
      serverName: "calendar",
      authorizationUrl,
      redirectUrl: "http://127.0.0.1:18789/oauth/mcp/callback",
      usesPublicOrigin: false,
    });
    completeOperatorLink.mockReset().mockResolvedValue("authorized");
    manager = createSessionMcpRuntimeManager({ createRuntime: createTestRuntime });
  });

  afterEach(async () => {
    await manager.disposeAll();
    await resetCodeModeTestState();
  });

  it("offers a stable shared connect tool to the owner without a SenderId", async () => {
    const cfg = sharedCfg;
    const input = { sessionId: "shared-connect", workspaceDir: "/workspace", cfg };
    const acquire = () => manager.acquire(input);
    const metadata = createEmptyPluginMetadataSnapshot();
    const operatorConnect = {
      cfg,
      metadata,
      senderIsOwner: true,
      chatType: "direct",
    };
    const first = await materializeBundleMcpToolsForRun({ ...(await acquire()), operatorConnect });
    expect(first.tools.map((tool) => tool.name)).toEqual(["calendar__connect"]);
    expect(first.tools[0]?.parameters).toMatchObject({
      properties: { callbackUrl: { type: "string" } },
    });
    const result = await first.tools[0]!.execute("shared-connect", {});
    expect(result.content).toEqual([
      { type: "text", text: expect.stringContaining("sign-in button for calendar") },
    ]);
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining("paste the address from their browser here"),
    });
    expect(JSON.stringify(result.content)).not.toContain(authorizationUrl);
    expect(result.details).toMatchObject({
      mcpConnect: { serverName: "calendar", authorizationUrl },
    });
    expect(startOperatorLink).toHaveBeenCalledWith(
      expect.objectContaining({ cfg, metadata, serverName: "calendar" }),
    );
    const surface = toolSurface(first.tools);
    await first.dispose();
    const next = await materializeBundleMcpToolsForRun({ ...(await acquire()), operatorConnect });
    expect(toolSurface(next.tools)).toEqual(surface);
    const callbackUrl = "http://127.0.0.1:18789/oauth/mcp/callback?state=opaque&code=single-use";
    const completed = await next.tools[0]!.execute("paste-redirect", { callbackUrl });
    expect(completed.content[0]).toMatchObject({
      text: expect.stringContaining('"calendar" is connected'),
    });
    expect(completeOperatorLink).toHaveBeenCalledExactlyOnceWith({
      cfg,
      metadata,
      serverName: "calendar",
      callbackUrl,
    });
    expect(startOperatorLink).toHaveBeenCalledTimes(1);
    completeOperatorLink.mockResolvedValueOnce("expired");
    expect(await next.tools[0]!.execute("expired-redirect", { callbackUrl })).toMatchObject({
      details: { status: "error" },
      content: [{ type: "text", text: expect.stringContaining("expired") }],
    });
    await next.dispose();

    for (const denied of [
      { senderIsOwner: false },
      { senderIsOwner: undefined },
      { chatType: "group" },
      { chatType: "channel" },
      { chatType: undefined },
    ]) {
      const turn = await materializeBundleMcpToolsForRun({
        ...(await acquire()),
        operatorConnect: { ...operatorConnect, ...denied },
      });
      expect(turn.tools).toEqual([]);
      await turn.dispose();
    }
    oauthStatus.mockResolvedValue([{ state: "authorized" }]);
    const authorized = await materializeBundleMcpToolsForRun({
      ...(await acquire()),
      operatorConnect,
    });
    expect(authorized.tools).toEqual([]);
    await authorized.dispose();
  });

  it("retries shared sign-in in an owner DM without exposing the authorization URL", async () => {
    const cfg = sharedCfg;
    const turn = await materializeBundleMcpToolsForRun({
      ...(await manager.acquire({ sessionId: "shared-retry", workspaceDir: "/workspace", cfg })),
      operatorConnect: { cfg, senderIsOwner: true, chatType: "direct" },
    });
    expect(turn.tools.map((tool) => tool.name)).toEqual(["calendar__connect"]);
    const connect = wrapToolWithBeforeToolCallHook(turn.tools[0]!);
    startOperatorLink.mockRejectedValueOnce(
      new Error("MCP sign-in could not be started. Try connecting again."),
    );
    await expect(connect.execute("first-connect", {})).rejects.toThrow("could not be started");
    const retried = await connect.execute("second-connect", {});
    expect(retried.details).toMatchObject({ mcpConnect: { authorizationUrl } });
    expect(JSON.stringify(retried.content)).not.toContain(authorizationUrl);
    await turn.dispose();
  });

  it.each([
    { scenario: "offers sign-in after losing it", offersSignIn: true },
    { scenario: "keeps error while authorized", recoveryState: "authorized" },
    { scenario: "keeps error for non-owners", senderIsOwner: false },
    { scenario: "keeps error outside direct chats", chatType: "group" },
    { scenario: "keeps error on abort in call", abortDuring: "call" },
    { scenario: "keeps error on abort in lookup", abortDuring: "lookup" },
    { scenario: "keeps error on abort in sign-in", abortDuring: "link" },
    { scenario: "keeps error if lookup fails", failing: "lookup" },
    { scenario: "keeps error if sign-in fails", failing: "link" },
    { scenario: "keeps the tool's own error result", outcome: "error result" },
    { scenario: "keeps the tool's own rejection", outcome: "rejection" },
  ])(
    "$scenario",
    async ({
      outcome = "authorization loss",
      offersSignIn = false,
      recoveryState = "requires-authorization",
      senderIsOwner = true,
      chatType = "direct",
      abortDuring,
      failing,
    }) => {
      const cfg = sharedCfg;
      oauthStatus.mockResolvedValue([{ state: "authorized" }]);
      const catalog = fixtureCatalog(
        "calendar",
        [{ toolName: "events", fallbackDescription: "List events" }],
        1,
      );
      const controller = new AbortController();
      const reach = (stage: string) => {
        if (abortDuring === stage) {
          controller.abort();
        }
        if (failing === stage) {
          throw new Error(`${stage} failed`);
        }
      };
      const originalError = new Error("Tool call failed", {
        cause:
          outcome === "authorization loss"
            ? markMcpOAuthAuthorizationLoss(new Error("Sign in again."))
            : new Error("Sign in again."),
      });
      const callTool = vi.fn(async () => {
        reach("call");
        if (outcome !== "error result") {
          throw originalError;
        }
        return { content: [{ type: "text" as const, text: "Tool call failed" }], isError: true };
      });
      const runtime = makeManagerRuntime(
        { sessionId: "shared-recovery", workspaceDir: "/workspace", cfg },
        catalog,
        { peekCatalog: () => catalog, callTool },
      );
      const turn = await materializeBundleMcpToolsForRun({
        runtime,
        operatorConnect: { cfg, senderIsOwner, chatType },
      });
      expect(turn.tools.map((tool) => tool.name)).toEqual(["calendar__events"]);
      oauthStatus.mockClear();
      oauthStatus.mockImplementation(async () => {
        reach("lookup");
        return [{ state: recoveryState }];
      });
      startOperatorLink.mockImplementation(async () => {
        reach("link");
        return { status: "redirect", serverName: "calendar", authorizationUrl };
      });

      const execution = turn.tools[0]!.execute("events", {}, controller.signal);

      if (offersSignIn) {
        const result = await execution;
        expect(result.content).toEqual([
          { type: "text", text: expect.stringContaining("sign-in button for calendar") },
        ]);
        expect(result.details).toMatchObject({
          status: "error",
          mcpServer: "calendar",
          mcpTool: "events",
          mcpConnect: { serverName: "calendar", authorizationUrl },
        });
      } else if (outcome !== "error result") {
        await expect(execution).rejects.toBe(originalError);
      } else {
        const result = await execution;
        expect(result.content).toEqual([{ type: "text", text: "Tool call failed" }]);
        expect(result.details).toMatchObject({
          status: "error",
          mcpServer: "calendar",
          mcpTool: "events",
        });
        expect(result.details).not.toHaveProperty("mcpConnect");
      }
      const startsLink = offersSignIn || abortDuring === "link" || failing === "link";
      expect(startOperatorLink).toHaveBeenCalledTimes(startsLink ? 1 : 0);
      if (outcome !== "authorization loss") {
        expect(oauthStatus).not.toHaveBeenCalled();
      }
      expect(callTool).toHaveBeenCalledOnce();
      await turn.dispose();
    },
  );

  it("keeps per-requester OAuth absent on owner Control UI turns without a SenderId", async () => {
    const cfg = request.cfg;
    const turn = await materializeBundleMcpToolsForRun({
      ...(await manager.acquire({
        sessionId: "requester-no-sender",
        workspaceDir: "/workspace",
        cfg,
      })),
      operatorConnect: { cfg, senderIsOwner: true, chatType: "direct" },
    });
    expect(turn.tools).toEqual([]);
    expect(startOperatorLink).not.toHaveBeenCalled();
    await turn.dispose();
  });

  it("materializes connect before authorization and real tools on the next message", async () => {
    const input = {
      ...request,
      messageChannel: "telegram",
      agentAccountId: "bot",
      cfg: { ...request.cfg, gateway: { publicOrigin: "https://gateway.example" } },
    };
    const disconnectedRuntime = await manager.getOrCreate(input);
    const disconnected = await materializeBundleMcpToolsForRun({ runtime: disconnectedRuntime });
    expect(disconnected.tools.map((tool) => tool.name)).toEqual(["calendar__connect"]);
    expect(startAuthorization).not.toHaveBeenCalled();
    const { RegistrationRejectedError } = await import("@modelcontextprotocol/client");
    startAuthorization.mockRejectedValueOnce(
      new RegistrationRejectedError({
        status: 400,
        body: JSON.stringify({
          error: "invalid_redirect_uri",
          error_description: "private provider detail",
        }),
        submittedMetadata: { redirect_uris: ["https://private.example/callback"] },
      }),
    );
    await expect(disconnected.tools[0]!.execute("failed-registration", {})).rejects.toThrow(
      new Error(
        "The service declined OpenClaw's registration (HTTP 400, invalid_redirect_uri). There is no sign-in link to open yet. Ask the provider to approve the callback address OpenClaw uses for this connection.",
      ),
    );
    startAuthorization
      .mockResolvedValueOnce({ status: "redirect", authorizationUrl })
      .mockResolvedValueOnce({ status: "authorized" });
    const guest = await runConnect(
      disconnected.tools,
      "return { signIn: await MCP.calendar.connect(), connected: await MCP.calendar.connect() };",
    );
    expect(guest.status, JSON.stringify(guest)).toBe("completed");
    expect(guest.value).toEqual({
      signIn: guestText("sign-in button for calendar"),
      connected: guestText('"calendar" is connected'),
    });
    expect(disconnected.tools[0]?.resultContentSource).toBeUndefined();
    await disconnected.dispose();

    oauthStatus.mockResolvedValue([{ state: "authorized" }]);
    const connectedRuntime = await manager.getOrCreate(input);
    const connected = await materializeBundleMcpToolsForRun({ runtime: connectedRuntime });

    expect(connected.tools.map((tool) => tool.name)).toEqual(["calendar__events"]);
    await connected.dispose();
  });

  it.each(
    ["embedded", "requester"].flatMap((consumer) =>
      ["none", "removal", "origin", "retirement"].map((change) => ({ consumer, change })),
    ),
  )(
    "keeps refused sign-in schemas unavailable after $change ($consumer)",
    async ({ consumer, change }) => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const held: SessionMcpRuntimeLease[] = [];
      try {
        const input = {
          ...request,
          cfg: {
            ...request.cfg,
            mcp: {
              servers: {
                ...request.cfg.mcp.servers,
                mail: { ...request.cfg.mcp.servers.calendar, url: "https://mail.example/mcp" },
              },
            },
            gateway: { publicOrigin: "https://gateway.example" },
          },
        };
        oauthStatus.mockResolvedValue([{ state: "authorized" }, { state: "unauthenticated" }]);
        const acquire = async () =>
          consumer === "embedded"
            ? await manager.acquire(input)
            : (await manager.acquireRequesterScoped(input))!;
        const first = await materializeBundleMcpToolsForRun(await acquire());
        const surface = toolSurface(first.tools);
        expect(surface.map((tool) => tool.name)).toEqual(["calendar__events", "mail__connect"]);
        await first.dispose();
        for (let index = 0; index < 256; index++) {
          held.push(
            await manager.acquire({
              sessionId: `busy-${index}`,
              workspaceDir: "/workspace",
              cfg: { mcp: { servers: { fixture: { command: "true" } } } },
            }),
          );
        }
        const refused = await materializeBundleMcpToolsForRun(await acquire());
        expect(toolSurface(refused.tools)).toEqual(surface);
        const connect = refused.tools[1]!.execute;
        if (change === "removal") {
          await manager.reloadConfig({
            cfg: { ...input.cfg, mcp: { servers: { calendar: input.cfg.mcp.servers.calendar } } },
          });
        } else if (change === "origin") {
          await manager.reloadConfig({
            cfg: { ...input.cfg, gateway: { publicOrigin: "https://replacement.example" } },
          });
        } else if (change === "retirement") {
          await manager.disposeSession(input.sessionId);
        }
        const result = await connect("connect", {});
        expect(startAuthorization).not.toHaveBeenCalled();
        expect(result).toMatchObject({
          details: { status: "error", mcpServer: "mail", mcpTool: "connect" },
          content: unavailableContent,
        });
        await refused.dispose();
      } finally {
        held.forEach((lease) => lease.releaseLease());
        vi.useRealTimers();
      }
    },
  );

  it("returns requester connection configuration failures as failed MCP guest results", async () => {
    const runtime = await manager.getOrCreate({
      ...request,
      sessionId: "session-connect-missing-origin",
    });
    const materialized = await materializeBundleMcpToolsForRun({ runtime });
    const direct = await materialized.tools[0]!.execute("connect-direct", {});
    expect(direct.details).toMatchObject({ status: "error", mcpServer: "calendar" });
    expect(startAuthorization).not.toHaveBeenCalled();

    const guest = await runConnect(materialized.tools, "return await MCP.calendar.connect();");
    expect(guest.status, JSON.stringify(guest)).toBe("completed");
    expect(guest.value).toEqual(guestText("gateway.publicOrigin", true));
    expect(guest.value).not.toHaveProperty("details");
    await materialized.dispose();
  });
});
