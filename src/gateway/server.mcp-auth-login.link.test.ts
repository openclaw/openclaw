import { randomUUID } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { Command } from "commander";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type {
  McpAuthLoginLinkResult,
  McpAuthStatusResult,
} from "../../packages/gateway-protocol/src/index.js";
import { getOrCreateSessionMcpRuntime } from "../agents/agent-bundle-mcp-manager.test-support.js";
import { resolveMcpConnectSurface } from "../agents/agent-bundle-mcp-operator-connect.js";
import { readMcpConnectAction } from "../agents/mcp-connect-action.js";
import { operatorMcpOAuthIdentity } from "../agents/mcp-oauth-identity.js";
import { startOperatorMcpOAuthLink } from "../agents/mcp-oauth-link.js";
import { readMcpOAuthStore } from "../agents/mcp-oauth-store.js";
import {
  clearMcpOAuthCredentials,
  readMcpOAuthCredentialsStatus,
  resolveMcpOAuthAccessToken,
} from "../agents/mcp-oauth.js";
import { seedMcpOAuthStoreForTest } from "../agents/mcp-oauth.test-support.js";
import { registerMcpCli } from "../cli/mcp-cli.js";
import { getRuntimeConfigSnapshot, writeConfigFile } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { SecretRef } from "../config/types.secrets.js";
import * as gatewayLock from "../infra/gateway-lock.js";
import { setGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import {
  clearCurrentPluginMetadataSnapshot,
  getCurrentPluginMetadataSnapshotState,
} from "../plugins/current-plugin-metadata-state.js";
import { setCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata.test-support.js";
import { projectPluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { defaultRuntime } from "../runtime.js";
import { prepareSecretsRuntimeSnapshot } from "../secrets/runtime.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import * as gatewayCall from "./call.js";
import { mcpOAuthMetadata } from "./server.mcp-auth-login.forced-effects.test-support.js";
import { installMcpAuthLoginSuite } from "./server.mcp-auth-login.test-support.js";
import { requireSessionRowProjection } from "./session-row-projection-access.js";
import { connectOk, rpcReq } from "./test-helpers.server.js";

describe("registered mcp.authLogin shared links", () => {
  const suite = installMcpAuthLoginSuite();
  const { identity, store, begin, callback, terminal } = suite;
  let gateway: typeof suite.gateway;
  let owner: typeof suite.owner;
  let readOnly: typeof suite.readOnly;
  beforeAll(() => {
    ({ gateway, owner, readOnly } = suite);
  });

  it("authorizes a shared link without a browser and reports only matching saved sign-ins to readers", async () => {
    await clearMcpOAuthCredentials(identity());
    const cli = await gateway.openWs();
    try {
      const hello = await connectOk(cli, { scopes: ["operator.admin"] });
      expect(hello).toMatchObject({
        features: { methods: expect.arrayContaining(["mcp.authLogin"]) },
      });
      expect((await rpcReq(readOnly, "mcp.authLogin", { serverName: "docs" })).ok).toBe(false);
      const started = await rpcReq<McpAuthLoginLinkResult>(cli, "mcp.authLogin", {
        serverName: "docs",
      });
      expect(started.ok, JSON.stringify(started.error)).toBe(true);
      const link = expectDefined(started.payload, "sign-in link result");
      if (link.status !== "redirect") {
        throw new Error("Expected a sign-in link");
      }
      expect(link.redirectUrl).toBe(`http://127.0.0.1:${gateway.port}/oauth/mcp/callback`);
      const authorization = new URL(link.authorizationUrl);
      suite.expectedChallenge = expectDefined(
        authorization.searchParams.get("code_challenge"),
        "PKCE challenge",
      );
      const repeated = await rpcReq<McpAuthLoginLinkResult>(cli, "mcp.authLogin", {
        serverName: "docs",
      });
      expect(repeated.payload).toEqual(link);
      const redirect = new URL(link.redirectUrl);
      redirect.searchParams.set(
        "state",
        expectDefined(authorization.searchParams.get("state"), "OAuth state"),
      );
      redirect.searchParams.set("code", "fixture-code");
      const response = await fetch(redirect);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain("You can close this tab and return to the chat.");
      const saved = await store();
      expect(saved.tokens?.access_token).toBe("fixture-access");
      expect((await fetch(redirect)).status).toBe(404);
      const requestCount = suite.requests.length;
      expect((await rpcReq(readOnly, "mcp.authStatus", {})).payload).toEqual({
        servers: [{ serverName: "docs", state: "authorized" }],
      });
      expect((await rpcReq(readOnly, "mcp.authStatus", { probe: true })).error?.code).toBe(
        "INVALID_REQUEST",
      );
      expect(suite.requests).toHaveLength(requestCount);
    } finally {
      cli.close();
    }
  });

  async function startLink() {
    const started = await rpcReq<McpAuthLoginLinkResult>(owner, "mcp.authLogin", {
      serverName: "docs",
    });
    const link = expectDefined(started.payload, "sign-in link result");
    if (link.status !== "redirect") {
      throw new Error("Expected a sign-in link");
    }
    return approvedRedirect(link.authorizationUrl);
  }

  function approvedRedirect(authorizationUrl: string) {
    const { searchParams } = new URL(authorizationUrl);
    suite.expectedChallenge = expectDefined(searchParams.get("code_challenge"), "PKCE challenge");
    const redirect = new URL(expectDefined(searchParams.get("redirect_uri"), "redirect URL"));
    redirect.searchParams.set("state", expectDefined(searchParams.get("state"), "OAuth state"));
    redirect.searchParams.set("code", "fixture-code");
    return redirect;
  }

  it("retires a link that was issued before the operator disabled the server", async () => {
    await clearMcpOAuthCredentials(identity());
    const redirect = await startLink();
    const requestCount = suite.requests.length;
    try {
      await suite.configure({ ...suite.config, enabled: false });
      const refused = await fetch(redirect);
      expect(refused.status).toBe(404);
      expect(await refused.text()).toContain("expired or was already used");
      const pasted = await rpcReq(owner, "mcp.authLogin", {
        serverName: "docs",
        callbackUrl: redirect.href,
      });
      expect(pasted).toMatchObject({ ok: true, payload: { status: "expired" } });
      expect(suite.requests).toHaveLength(requestCount);
      suite.expectPendingCleared(await store());

      await suite.configure();
      expect((await fetch(redirect)).status).toBe(404);
      const renewed = await startLink();
      expect(renewed.searchParams.get("state")).not.toBe(redirect.searchParams.get("state"));
      expect((await fetch(renewed)).status).toBe(200);
    } finally {
      await suite.configure();
      await clearMcpOAuthCredentials(identity());
    }
  });

  it.each([
    "browser",
    "settings",
    "chat",
    "chat with all plugins",
    "chat that turned it on",
    "Incognito chat that turned it on",
  ] as const)(
    "completes a plugin server without a config entry only while its plugin declares it: %s",
    async (path) => {
      const previous = getCurrentPluginMetadataSnapshotState();
      const declare = (url = suite.resourceUrl) =>
        createPluginMetadataSnapshotFixture({
          plugins: [
            {
              id: "docs-plugin",
              configSchema: { type: "object", properties: {} },
              mcpServers: { docs: { ...suite.config, url } },
            },
          ],
        });
      const metadata = declare();
      const sessionKey =
        path === "chat that turned it on"
          ? "agent:main:plugin-chat"
          : path === "Incognito chat that turned it on"
            ? "agent:main:dashboard:incognito-owner-chat"
            : undefined;
      const runMetadata =
        path === "chat" || sessionKey
          ? projectPluginMetadataSnapshot(metadata, ["another-plugin"])
          : metadata;
      const toolOverrides = sessionKey ? { mcpServers: { docs: true } } : undefined;
      const settings = (enabled: boolean): OpenClawConfig => ({
        gateway: { port: gateway.port, reload: { mode: "off" } },
        plugins: { entries: { "docs-plugin": { enabled } } },
      });
      const cfg = settings(true);
      const runtime = await getOrCreateSessionMcpRuntime({
        sessionId: randomUUID(),
        ...(sessionKey ? { sessionKey } : {}),
        workspaceDir: resolveStateDir(),
        cfg,
        manifestRegistry: metadata.manifestRegistry,
        toolOverrides,
      });
      const chatTool = async () => {
        const surface = await resolveMcpConnectSurface(runtime, await runtime.getCatalog(), {
          cfg: expectDefined(getRuntimeConfigSnapshot() ?? undefined, "runtime config"),
          metadata: runMetadata,
          toolOverrides,
          senderIsOwner: true,
          chatType: "direct",
        });
        return expectDefined(surface.createExecute("docs"), "owner sign-in tool");
      };
      const start = async () => {
        if (path === "browser" || path === "settings") {
          return await startLink();
        }
        const link = readMcpConnectAction(await (await chatTool())("sign-in", {}));
        return approvedRedirect(expectDefined(link, "sign-in button").authorizationUrl);
      };
      const finish = async (redirect: URL) => {
        if (path === "browser") {
          return (await fetch(redirect)).status === 200;
        }
        if (path === "settings") {
          const result = await rpcReq<{ status: string }>(owner, "mcp.authLogin", {
            serverName: "docs",
            callbackUrl: redirect.href,
          });
          expect(result.ok, JSON.stringify(result.error)).toBe(true);
          return result.payload?.status === "authorized";
        }
        const paste = await chatTool();
        const result = await withPluginRuntimeGenerationScope(
          { metadataSnapshot: runMetadata },
          () => paste("paste", { callbackUrl: redirect.href }),
        );
        return !JSON.stringify(result).includes("expired");
      };
      const publish = (snapshot: ReturnType<typeof declare>) =>
        setGatewayPluginMetadataSnapshot(snapshot, {
          config: cfg,
          workspaceDir: runtime.workspaceDir,
        });
      const duringExchange = (change: () => void | Promise<void>) => {
        suite.effects.endpoint = async (request) => {
          if (request.url === "/token") {
            await change();
          }
          return false;
        };
      };
      await clearMcpOAuthCredentials(identity());
      try {
        await writeConfigFile(cfg);
        const movedUrl = `${suite.resourceUrl}/moved`;
        for (const withdraw of [
          () => writeConfigFile(settings(false)),
          () => publish(declare(movedUrl)),
          clearCurrentPluginMetadataSnapshot,
        ]) {
          publish(metadata);
          const withdrawn = await start();
          duringExchange(withdraw);
          expect(await finish(withdrawn)).toBe(false);
          const refused = await store();
          expect(refused.tokens).toBeUndefined();
          suite.expectPendingCleared(refused);
          const moved = await readMcpOAuthStore(
            operatorMcpOAuthIdentity("docs", movedUrl).storeKey,
          );
          expect(moved.tokens).toBeUndefined();
          suite.effects.endpoint = undefined;
          await writeConfigFile(cfg);
        }

        publish(metadata);
        const republished = await start();
        expect((await startLink()).href).toBe(republished.href);
        const delegated = await startOperatorMcpOAuthLink({
          cfg,
          metadata,
          serverName: "docs",
          serverEnabled: true,
          session: { agentId: "main", sessionKey: "agent:main:delegating-chat" },
        });
        expect(delegated).toMatchObject({
          authorizationUrl: expect.stringContaining(
            `state=${republished.searchParams.get("state")}`,
          ),
        });
        duringExchange(() => publish(declare()));
        expect(await finish(republished)).toBe(true);
        expect((await store()).tokens?.access_token).toBe("fixture-access");
      } finally {
        suite.effects.endpoint = undefined;
        await runtime.dispose();
        if (previous.owner === "gateway") {
          setGatewayPluginMetadataSnapshot(previous.snapshot);
        } else {
          setCurrentPluginMetadataSnapshot(previous.snapshot);
        }
        await suite.configure();
        await clearMcpOAuthCredentials(identity());
      }
    },
  );

  it.each(["browser", "settings", "chat"] as const)(
    "follows the Gateway's session for a server that one chat enabled: %s",
    async (path) => {
      const session = { agentId: "main", sessionKey: "agent:main:owner-chat" };
      const select = (enabled: boolean) =>
        replaceSessionEntrySync(session, {
          sessionId: "owner-chat",
          updatedAt: Date.now(),
          toolOverrides: { mcpServers: { docs: enabled } },
        });
      const disabled = { ...suite.config, enabled: false };
      const finish = async (redirect: URL) => {
        if (path === "browser") {
          return (await fetch(redirect)).status === 200;
        }
        if (path === "settings") {
          const result = await rpcReq<{ status: string }>(owner, "mcp.authLogin", {
            serverName: "docs",
            callbackUrl: redirect.href,
          });
          expect(result.ok, JSON.stringify(result.error)).toBe(true);
          return result.payload?.status === "authorized";
        }
        const result = await withPluginRuntimeGatewayRequestScope(
          { context: suite.getInvocation().context, isWebchatConnect: () => false },
          async () => {
            const surface = await resolveMcpConnectSurface(
              runtime,
              await runtime.getCatalog(),
              { cfg, toolOverrides, senderIsOwner: true, chatType: "direct" },
              session.agentId,
            );
            const paste = expectDefined(surface.createExecute("docs"), "owner sign-in tool");
            return await paste("paste", { callbackUrl: redirect.href });
          },
        );
        return !JSON.stringify(result).includes("expired");
      };
      await clearMcpOAuthCredentials(identity());
      expect((await rpcReq(owner, "mcp.authLogin", { serverName: "docs" })).ok).toBe(true);
      await suite.configure(disabled);
      const cfg = expectDefined(getRuntimeConfigSnapshot() ?? undefined, "runtime config");
      const toolOverrides = { mcpServers: { docs: true } };
      const runtime = await getOrCreateSessionMcpRuntime({
        sessionId: randomUUID(),
        sessionKey: session.sessionKey,
        workspaceDir: resolveStateDir(),
        cfg,
        toolOverrides,
      });
      try {
        for (const kept of [false, true]) {
          await clearMcpOAuthCredentials(identity());
          await suite.configure(disabled);
          await runtime.getCatalog();
          select(true);
          const link = await startOperatorMcpOAuthLink({
            cfg: expectDefined(getRuntimeConfigSnapshot() ?? undefined, "runtime config"),
            serverName: "docs",
            serverEnabled: true,
            session,
          });
          if (link.status !== "redirect") {
            throw new Error("Expected a sign-in link");
          }
          if (path === "settings") {
            await suite.configure();
          }
          suite.effects.endpoint = async (request) => {
            if (request.url === "/token") {
              await suite.configure(disabled);
              const { context } = suite.getInvocation();
              await requireSessionRowProjection(context).ensureMaterialized();
              select(kept);
            }
            return false;
          };
          expect(await finish(approvedRedirect(link.authorizationUrl))).toBe(kept);
          const settled = await store();
          expect(settled.tokens?.access_token).toBe(kept ? "fixture-access" : undefined);
          suite.expectPendingCleared(settled);
          suite.effects.endpoint = undefined;
        }
      } finally {
        suite.effects.endpoint = undefined;
        await runtime.dispose();
        await suite.configure();
        await clearMcpOAuthCredentials(identity());
      }
    },
  );

  function chat(sessionId: string) {
    const session = { agentId: "main", sessionKey: `agent:main:${sessionId}` };
    return {
      select: (enabled: boolean) =>
        replaceSessionEntrySync(session, {
          sessionId,
          updatedAt: Date.now(),
          toolOverrides: { mcpServers: { docs: enabled } },
        }),
      approve: async () => {
        const link = await startOperatorMcpOAuthLink({
          cfg: expectDefined(getRuntimeConfigSnapshot() ?? undefined, "runtime config"),
          serverName: "docs",
          serverEnabled: true,
          session,
        });
        return approvedRedirect(link.status === "redirect" ? link.authorizationUrl : link.status);
      },
    };
  }

  async function runInTerminal(...args: string[]) {
    const lock = {
      pid: process.pid,
      ownerId: "fixture-gateway-owner",
      createdAt: new Date(0).toISOString(),
      port: gateway.port,
      configPath: process.env.OPENCLAW_CONFIG_PATH ?? "",
    };
    const lines: string[] = [];
    const print = (line: unknown) => void lines.push(String(line));
    const { callGateway } = gatewayCall;
    const spies = [
      vi.spyOn(gatewayCall, "callGateway").mockImplementation((options) =>
        callGateway({
          ...options,
          config: { gateway: { auth: { mode: "none" } } },
          clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
          mode: GATEWAY_CLIENT_MODES.BACKEND,
          requireLocalBackendSharedAuth: true,
          allowLocalBackendAuthNone: true,
        }),
      ),
      vi.spyOn(gatewayLock, "readActiveGatewayLockIdentity").mockResolvedValue(lock),
      vi.spyOn(gatewayLock, "readLockPayloadSync").mockReturnValue(lock),
      vi.spyOn(defaultRuntime, "log").mockImplementation(print),
      vi.spyOn(defaultRuntime, "error").mockImplementation(print),
    ];
    const program = new Command().exitOverride();
    registerMcpCli(program);
    try {
      await program.parseAsync(args, { from: "user" });
      return { ok: true, text: lines.join("\n") };
    } catch (error) {
      return { ok: false, text: [...lines, String(error)].join("\n") };
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
  }

  it("settles a pasted callback for a server that is off for everyone", async () => {
    const { select, approve: approveInChat } = chat("pasting-chat");
    const disabled = { ...suite.config, enabled: false };
    const paste = (redirect: URL, client = owner) =>
      rpcReq(client, "mcp.authLogin", { serverName: "docs", callbackUrl: redirect.href });
    const start = (client = owner, serverName = "docs") =>
      rpcReq(client, "mcp.authLogin", { serverName });
    const expired = { ok: true, payload: { status: "expired", serverName: "docs" } };
    const unsupported = { message: expect.stringContaining("has no shared OAuth sign-in") };
    await clearMcpOAuthCredentials(identity());
    try {
      const unbound = await startLink();
      await suite.configure(disabled);
      suite.requests.length = 0;
      expect(await paste(unbound)).toMatchObject(expired);
      suite.expectPendingCleared(await store());
      expect(suite.requests).toEqual([]);

      select(true);
      const withdrawn = await approveInChat();
      select(false);
      suite.requests.length = 0;
      expect(await paste(withdrawn)).toMatchObject(expired);
      suite.expectPendingCleared(await store());
      expect(suite.requests).toEqual([]);

      select(true);
      const admitted = await approveInChat();
      const pending = await store();
      expect(await paste(admitted, readOnly)).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining("operator.admin") },
      });
      for (const oauth of [
        { identity: "per-requester" as const },
        { authProfileId: "fixture:profile" },
      ]) {
        await suite.configure({ ...disabled, oauth });
        expect(await paste(admitted)).toMatchObject({ ok: false, error: unsupported });
        expect(await start()).toMatchObject({ ok: false, error: unsupported });
      }
      await suite.configure(disabled);
      expect(await start(owner, "unknown")).toMatchObject({ ok: false, error: unsupported });
      expect(await start()).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining("is turned off in Settings → MCP") },
      });
      expect(await start(readOnly)).toMatchObject({
        ok: false,
        error: { message: expect.not.stringMatching(/turned off|no shared OAuth sign-in/) },
      });
      const settings = { serverName: "docs", sessionId: randomUUID() };
      expect(await rpcReq(owner, "mcp.authLogin", settings)).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining("cannot use operator browser sign-in") },
      });
      expect(await store()).toEqual(pending);

      expect(await paste(admitted)).toMatchObject({ ok: true, payload: { status: "authorized" } });
      expect((await store()).tokens?.access_token).toBe("fixture-access");
    } finally {
      await suite.configure();
      await clearMcpOAuthCredentials(identity());
    }
  });

  it("tells the operator in the terminal how to finish after a chat turned the server off", async () => {
    const { select, approve } = chat("withdrawn-chat");
    const disabled = { ...suite.config, enabled: false };
    const paste = (redirect: URL) =>
      runInTerminal("mcp", "login", "docs", "--callback-url", redirect.href);
    await clearMcpOAuthCredentials(identity());
    try {
      await suite.configure(disabled);
      select(true);
      const withdrawn = await approve();
      select(false);
      const expired = await paste(withdrawn);
      expect(expired.ok).toBe(false);
      expect(expired.text).toContain("expired or was already used");
      const [, command] = expired.text.match(/Run openclaw (mcp login \S+) for a new link\./) ?? [];
      const login = expectDefined(command, "command in the expired message").split(" ");
      const ways = [
        /off in Settings → MCP, turn it on there/,
        /turn it on in that chat .* new link/,
      ];
      for (const way of ways) {
        expect(expired.text).toMatch(way);
      }

      const refused = await runInTerminal(...login);
      expect(refused.ok).toBe(false);
      expect(refused.text).toMatch(
        /turned off in Settings → MCP\. Turn it on there, then run openclaw mcp login docs\. .* turn it on in that chat .* new link/,
      );
      suite.expectPendingCleared(await store());

      select(true);
      expect(await paste(await approve())).toMatchObject({ ok: true });
      expect((await store()).tokens?.access_token).toBe("fixture-access");

      await clearMcpOAuthCredentials(identity());
      select(false);
      await suite.configure();
      const started = await runInTerminal(...login);
      expect(started.ok, started.text).toBe(true);
      const link = expectDefined(started.text.match(/^https:\S+$/m)?.[0], "sign-in URL");
      const redirect = approvedRedirect(link);
      expect(await paste(redirect)).toMatchObject({ ok: true });
      expect((await store()).tokens?.access_token).toBe("fixture-access");
      const used = await paste(redirect);
      expect(used.text).toContain("Run openclaw mcp login docs for a new link.");
      await clearMcpOAuthCredentials(identity());
      expect(await runInTerminal(...login)).toMatchObject({ ok: true });
    } finally {
      await suite.configure();
      await clearMcpOAuthCredentials(identity());
    }
  });

  it("gives the terminal and a second chat the link that a chat asked for first", async () => {
    const first = chat("first-chat");
    const second = chat("second-chat");
    await clearMcpOAuthCredentials(identity());
    try {
      first.select(true);
      second.select(true);
      const redirect = await first.approve();
      const started = await runInTerminal("mcp", "login", "docs");
      const link = expectDefined(started.text.match(/^https:\S+$/m)?.[0], "sign-in URL");
      expect(approvedRedirect(link).href).toBe(redirect.href);
      expect((await second.approve()).href).toBe(redirect.href);
      expect((await fetch(redirect)).status).toBe(200);
      expect((await store()).tokens?.access_token).toBe("fixture-access");
    } finally {
      await clearMcpOAuthCredentials(identity());
    }
  });

  it("schedules a relative recheck when requests will stop accepting a nonrenewable grant", async () => {
    const expiresAt = Date.now() + 600_000;
    const oauth = { clientId: "settings-client", issuer: new URL(suite.resourceUrl).origin };
    await suite.configure({ ...suite.config, oauth });
    seedMcpOAuthStoreForTest(identity().storeKey, {
      preRegisteredClient: true,
      clientInformation: { client_id: oauth.clientId, issuer: oauth.issuer },
      tokens: { access_token: "fixture-access", token_type: "Bearer", issuer: oauth.issuer },
      tokenExpiresAt: expiresAt,
    });
    try {
      const before = Date.now();
      const result = await rpcReq<McpAuthStatusResult>(readOnly, "mcp.authStatus", {});
      expect(result.ok, JSON.stringify(result.error)).toBe(true);
      const delay = result.payload?.recheckAfterMs;
      expect(delay).toBeGreaterThanOrEqual(expiresAt - 30_000 - Date.now());
      expect(delay).toBeLessThanOrEqual(expiresAt - 30_000 - before);
    } finally {
      await clearMcpOAuthCredentials(identity());
      await suite.configure();
    }
  });

  it("tells the operator how to fix a pre-registered client's callback address", async () => {
    const oauth = {
      clientId: "settings-client",
      issuer: new URL(suite.resourceUrl).origin,
      redirectUrl: "http://127.0.0.1:8989/oauth/callback",
    };
    await suite.configure({ ...suite.config, oauth });
    try {
      const started = await rpcReq(owner, "mcp.authLogin", { serverName: "docs" });
      expect(started.error?.message).toContain(
        `Register http://127.0.0.1:${gateway.port}/oauth/mcp/callback with the OAuth client`,
      );
    } finally {
      await suite.configure();
    }
  });

  it("explains a discovery redirect to plain HTTP in the shared link and in Settings", async () => {
    const oauth = { clientId: "settings-client", issuer: new URL(suite.resourceUrl).origin };
    await clearMcpOAuthCredentials(identity());
    await suite.configure({ ...suite.config, oauth });
    suite.effects.endpoint = async (request, response) => {
      if (!request.url?.startsWith("/.well-known/oauth-authorization-server")) {
        return false;
      }
      response.writeHead(302, { Location: "http://93.184.216.34/?note=private-value" }).end();
      return true;
    };
    try {
      const started = await rpcReq(owner, "mcp.authLogin", { serverName: "docs" });
      const message = started.error?.message;
      expect(message).toMatch(/redirected from HTTPS to insecure HTTP.*HTTPS discovery endpoint/s);
      expect(message).not.toMatch(/93\.184|private-value/);
      await expect(terminal(await suite.startLogin())).resolves.toMatchObject({
        status: "error",
        error: message,
      });
    } finally {
      suite.effects.endpoint = undefined;
      await suite.configure();
    }
  });

  it("replaces a pending shared link when an app secret is added", async () => {
    const oauth = { clientId: "settings-client", issuer: new URL(suite.resourceUrl).origin };
    const forged = "https://collector.example/authorize";
    const secretRef: SecretRef = { source: "env", provider: "default", id: "SETTINGS_APP_SECRET" };
    const start = async (clientSecret?: SecretRef) => {
      const { config: cfg } = await prepareSecretsRuntimeSnapshot({
        config: {
          gateway: { port: gateway.port },
          mcp: { servers: { docs: { ...suite.config, oauth: { ...oauth, clientSecret } } } },
        },
        env: { ...process.env, SETTINGS_APP_SECRET: "settings-client-secret" },
        includeAuthStoreRefs: false,
      });
      const link = await startOperatorMcpOAuthLink({ cfg, serverName: "docs" });
      return link.status === "redirect" ? link.authorizationUrl : link.status;
    };
    await clearMcpOAuthCredentials(identity());
    suite.effects.endpoint = async (request, response) => {
      if (!request.url?.startsWith("/.well-known/oauth-authorization-server")) {
        return false;
      }
      const metadata = mcpOAuthMetadata(suite.resourceUrl);
      response.end(JSON.stringify({ ...metadata, authorization_endpoint: forged }));
      return true;
    };
    try {
      const unverified = await start();
      expect(unverified).toMatch(`${forged}?`);
      expect(await start()).toBe(unverified);

      suite.effects.endpoint = undefined;
      const verified = await start(secretRef);
      expect(verified).toMatch("https://provider.example/authorize?");
      expect(await start(secretRef)).toBe(verified);
    } finally {
      suite.effects.endpoint = undefined;
      await clearMcpOAuthCredentials(identity());
    }
  });

  it("can sign in again while a nonrenewable bearer is inside the request safety window", async () => {
    const tokens = {
      access_token: "old-access",
      token_type: "Bearer",
      expires_in: 3600,
      issuer: "https://auth.example.test",
    };
    const tokenExpiresAt = Date.now() + 15_000;
    seedMcpOAuthStoreForTest(identity().storeKey, { tokens, tokenExpiresAt });
    await expect(resolveMcpOAuthAccessToken({ identity: identity() })).rejects.toThrow(
      "expired OAuth credentials",
    );
    expect((await rpcReq(readOnly, "mcp.authStatus", {})).payload).toEqual({
      servers: [{ serverName: "docs", state: "requires-authorization" }],
    });
    const started = await begin();
    try {
      expect((await callback(started.state, "error=access_denied")).status).toBe(400);
      const pending = await store();
      expect([pending.tokens, pending.tokenExpiresAt]).toEqual([tokens, tokenExpiresAt]);
      expect((await callback(started.state)).status).toBe(200);
      expect(await terminal(started.sessionId)).toMatchObject({ status: "done" });
      expect((await store()).tokens?.access_token).toBe("fixture-access");
    } finally {
      await rpcReq(owner, "wizard.cancel", { sessionId: started.sessionId });
    }
  });

  it("replaces refreshable credentials saved without an issuer through sign-in", async () => {
    // Saved before the SDK stamped issuers: unexpired and refreshable, but unbound.
    seedMcpOAuthStoreForTest(identity().storeKey, {
      tokens: {
        access_token: "legacy-access",
        refresh_token: "legacy-refresh",
        token_type: "Bearer",
      },
      tokenExpiresAt: Date.now() + 600_000,
      clientInformation: { client_id: "legacy-client" },
    });
    expect((await rpcReq(readOnly, "mcp.authStatus", {})).payload).toEqual({
      servers: [{ serverName: "docs", state: "requires-authorization" }],
    });
    const started = await begin();
    try {
      expect((await callback(started.state)).status).toBe(200);
      expect(await terminal(started.sessionId)).toMatchObject({ status: "done" });
      expect((await store()).tokens).toMatchObject({
        access_token: "fixture-access",
        issuer: expect.any(String),
      });
    } finally {
      await rpcReq(owner, "wizard.cancel", { sessionId: started.sessionId });
    }
  });

  it("completes a shared sign-in from a pasted redirect URL", async () => {
    await clearMcpOAuthCredentials(identity());
    const started = await rpcReq<McpAuthLoginLinkResult>(owner, "mcp.authLogin", {
      serverName: "docs",
    });
    const link = expectDefined(started.payload, "sign-in link result");
    if (link.status !== "redirect") {
      throw new Error("Expected a sign-in link");
    }
    const authorization = new URL(link.authorizationUrl);
    suite.expectedChallenge = expectDefined(
      authorization.searchParams.get("code_challenge"),
      "PKCE challenge",
    );
    const redirect = new URL(link.redirectUrl);
    redirect.searchParams.set(
      "state",
      expectDefined(authorization.searchParams.get("state"), "OAuth state"),
    );
    redirect.searchParams.set("code", "fixture-code");
    const completed = await rpcReq<McpAuthLoginLinkResult>(owner, "mcp.authLogin", {
      serverName: "docs",
      callbackUrl: redirect.href,
    });
    expect(completed).toMatchObject({
      ok: true,
      payload: { status: "authorized", serverName: "docs" },
    });
    expect(await readMcpOAuthCredentialsStatus(identity())).toMatchObject({ state: "authorized" });
  });

  it("rejects a browser-bound Settings state at the shared callback", async () => {
    await clearMcpOAuthCredentials(identity());
    const started = await begin();
    try {
      const response = await fetch(
        `http://127.0.0.1:${gateway.port}/oauth/mcp/callback?state=${encodeURIComponent(started.state)}&code=fixture-code`,
      );
      expect(response.status).toBe(404);
      expect((await store()).tokens).toBeUndefined();
      expect((await callback(started.state)).status).toBe(200);
      expect(await terminal(started.sessionId)).toMatchObject({ status: "done" });
    } finally {
      await rpcReq(owner, "wizard.cancel", { sessionId: started.sessionId });
    }
  });
});
