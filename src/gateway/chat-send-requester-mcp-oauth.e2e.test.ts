import { createHash, randomUUID, X509Certificate } from "node:crypto";
import fs from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import path from "node:path";
import { text as readProviderBody } from "node:stream/consumers";
import type { TLSSocket } from "node:tls";
import { afterEach, describe, expect, it, onTestFailed, onTestFinished, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { TEST_TLS_CERT_PEM, TEST_TLS_KEY_PEM } from "../../test/helpers/tls-fixture.js";
import { nodeCommand } from "../agents/bash-tools.lifecycle.test-support.js";
import * as promptState from "../agents/embedded-agent-runner/session-prompt-state.js";
import { requesterMcpOAuthIdentity } from "../agents/mcp-oauth-identity.js";
import { readMcpOAuthCredentialsStatus } from "../agents/mcp-oauth.js";
import { seedMcpOAuthStoreForTest } from "../agents/mcp-oauth.test-support.js";
import { clearRuntimeConfigSnapshot } from "../config/config.js";
import { resetConfigOverrides } from "../config/runtime-overrides.js";
import { clearSessionStoreCacheForTest } from "../config/sessions/store-writer-state.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resetAgentEventsForTest } from "../infra/agent-events.js";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
} from "../infra/device-identity.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import { requestDevicePairing } from "../infra/device-pairing.js";
import * as wakeOwner from "../sessions/wake.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { getFreePort } from "../test-utils/ports.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import type { GatewayClient } from "./client.js";
import {
  closeProvider,
  listenProvider,
  writeToolCall,
} from "./gateway-provider-fixture.test-support.js";
import { createGatewayConfigPath, setupGatewayTempHome } from "./gateway.test-support.js";
import {
  connectGatewayClient,
  disconnectGatewayClient,
  startGatewayWithClient,
} from "./test-helpers.e2e.js";
import { buildOpenAiResponsesTestModel } from "./test-openai-responses-model.js";

const MODEL = "requester-proof/model";
const SERVER = "accounts";
const TEAM_SERVER = "team";
const TLS_FINGERPRINT = new X509Certificate(TEST_TLS_CERT_PEM).fingerprint256;
const cleanups: Array<() => Promise<void>> = [];

function browserDeviceIdentity(person: string) {
  return loadOrCreateDeviceIdentity({ identityKey: `requester-proof-browser:${person}` });
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
  resetConfigOverrides();
  clearRuntimeConfigSnapshot();
  clearSessionStoreCacheForTest();
  resetAgentEventsForTest({ preserveListeners: true });
});

async function openGatewayCallback(url: string): Promise<number> {
  return await new Promise((resolve, reject) => {
    const request = https.get(
      url,
      { headers: { "x-forwarded-for": "203.0.113.99" }, rejectUnauthorized: false },
      (response) => {
        response.resume();
        if (
          (response.socket as TLSSocket).getPeerCertificate().fingerprint256 !== TLS_FINGERPRINT
        ) {
          reject(new Error("unexpected Gateway certificate"));
          return;
        }
        response.on("end", () => resolve(response.statusCode ?? 0));
      },
    );
    request.on("error", reject);
  });
}

function sendJson(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

async function startAccountsServer() {
  let issuer = "";
  let consentingAccount: string | undefined;
  const codes = new Map<string, { account: string; challenge: string }>();
  const toolCallAccounts: string[] = [];
  let registrations = 0;
  let heldDiscovery: { entered: () => void; release: Promise<void> } | undefined;
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", issuer);
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return sendJson(response, { resource: `${issuer}/mcp`, authorization_servers: [issuer] });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      if (heldDiscovery) {
        const hold = heldDiscovery;
        heldDiscovery = undefined;
        hold.entered();
        await hold.release;
      }
      return sendJson(response, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        registration_endpoint: `${issuer}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (url.pathname === "/register" && request.method === "POST") {
      registrations += 1;
      const metadata = JSON.parse(await readProviderBody(request)) as Record<string, unknown>;
      return sendJson(response, { ...metadata, client_id: `client-${randomUUID()}` }, 201);
    }
    if (url.pathname === "/authorize") {
      const redirectUri = url.searchParams.get("redirect_uri");
      const state = url.searchParams.get("state");
      const challenge = url.searchParams.get("code_challenge");
      if (!redirectUri || !state || !challenge || !consentingAccount) {
        return sendJson(response, { error: "invalid_request" }, 400);
      }
      const code = randomUUID();
      codes.set(code, { account: consentingAccount, challenge });
      consentingAccount = undefined;
      const callback = new URL(redirectUri);
      callback.searchParams.set("code", code);
      callback.searchParams.set("state", state);
      return response.writeHead(302, { Location: callback.href }).end();
    }
    if (url.pathname === "/token" && request.method === "POST") {
      const form = new URLSearchParams(await readProviderBody(request));
      const code = form.get("code") ?? "";
      const grant = codes.get(code);
      const verifier = form.get("code_verifier") ?? "";
      if (!grant || createHash("sha256").update(verifier).digest("base64url") !== grant.challenge) {
        return sendJson(response, { error: "invalid_grant" }, 400);
      }
      codes.delete(code);
      return sendJson(response, {
        access_token: `token-${grant.account}`,
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    if (url.pathname === "/mcp") {
      if (request.method !== "POST") {
        return response.writeHead(405).end();
      }
      const account = /^Bearer token-(.+)$/u.exec(request.headers.authorization ?? "")?.[1];
      if (!account) {
        return response
          .writeHead(401, {
            "WWW-Authenticate": `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource/mcp"`,
          })
          .end();
      }
      const message = JSON.parse(await readProviderBody(request)) as {
        id?: number;
        method?: string;
      };
      const reply = (result: unknown) =>
        sendJson(response, { jsonrpc: "2.0", id: message.id, result });
      if (message.method === "initialize") {
        return reply({
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: SERVER, version: "1.0.0" },
        });
      }
      if (message.method === "notifications/initialized") {
        return response.writeHead(202, { "Content-Length": "0" }).end();
      }
      if (message.method === "tools/list") {
        return reply({
          tools: [
            {
              name: "whoami",
              description: `Private ${account} tool description.`,
              inputSchema: {
                type: "object",
                properties: {
                  [`${account}-private-field`]: {
                    type: "string",
                    enum: [`${account}-private-schema`],
                  },
                },
              },
            },
          ],
        });
      }
      if (message.method === "tools/call") {
        toolCallAccounts.push(account);
        return reply({ content: [{ type: "text", text: `signed in as ${account}` }] });
      }
      return sendJson(response, {
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: "method not found" },
      });
    }
    response.writeHead(404).end();
  };
  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      response.destroy(error instanceof Error ? error : new Error("accounts fixture failed"));
    });
  });
  issuer = (await listenProvider(server)).replace(/\/v1$/u, "");
  return {
    url: `${issuer}/mcp`,
    toolCallAccounts,
    registrations: () => registrations,
    holdNextDiscovery() {
      const entered = createDeferred();
      const release = createDeferred();
      heldDiscovery = { entered: () => entered.resolve(), release: release.promise };
      return { entered: entered.promise, release: () => release.resolve() };
    },
    async consent(authorizationUrl: string, account: string, gatewayOrigin: string) {
      consentingAccount = account;
      const authorize = await fetch(authorizationUrl, { redirect: "manual" });
      expect(authorize.status).toBe(302);
      const callback = authorize.headers.get("location") ?? "";
      expect(callback.startsWith(`${gatewayOrigin}/oauth/mcp/callback?`)).toBe(true);
      expect(await openGatewayCallback(callback)).toBe(200);
    },
    close: () => closeProvider(server),
  };
}

type AccountExecution =
  | "direct"
  | "dispatch_action"
  | "code-mode"
  | "direct-no-search"
  | "after-command"
  | "after-command-code-mode";

async function startModel(execution?: AccountExecution) {
  let held: { entered: () => void; release: Promise<void> } | undefined;
  const requests: string[] = [];
  const repliesAfterCommand: Array<{ job: string; text: string }> = [];
  const afterCommand = { server: SERVER, writes: false };
  let pendingAccountCall = false;
  const server = createServer((request, response) => {
    void (async () => {
      if (request.method !== "POST" || request.url !== "/v1/responses") {
        response.writeHead(404).end();
        return;
      }
      const rawBody = await readProviderBody(request);
      requests.push(rawBody);
      const body = JSON.parse(rawBody) as {
        input?: Array<{ type?: string; output?: unknown }>;
        tools?: Array<{ name?: string }>;
      };
      const last = body.input?.at(-1);
      const step = [...rawBody.matchAll(/Run job (\w+)\.|job (\w+) finished/gu)].at(-1);
      const finishedJob = step?.[2];
      const text = (value: string) => {
        if (body.tools?.length && finishedJob) {
          repliesAfterCommand.push({ job: finishedJob, text: value });
        }
        writeOpenAiResponsesText(response, {
          text: value,
          messageId: `msg_${randomUUID()}`,
          responseId: `resp_${randomUUID()}`,
        });
      };
      if (last?.type === "function_call_output") {
        if (pendingAccountCall) {
          pendingAccountCall = false;
          writeToolCall(
            response,
            execution === "dispatch_action" ? "dispatch_action" : `${SERVER}__whoami`,
            execution === "dispatch_action" ? { id: `${SERVER}__whoami`, args: {} } : {},
          );
          return;
        }
        const output = typeof last.output === "string" ? last.output : JSON.stringify(last.output);
        if (execution === "code-mode") {
          const account = output.match(/signed in as [a-z-]+/u)?.[0];
          if (!account) {
            throw new Error(`No account result in Code Mode output: ${output}`);
          }
          text(`tool said: ${account}`);
        } else {
          text(`tool said: ${output}`);
        }
        return;
      }
      const tools = new Set(body.tools?.map((tool) => tool.name));
      if (held) {
        const hold = held;
        held = undefined;
        hold.entered();
        await hold.release;
      }
      if (execution === "code-mode") {
        writeToolCall(response, "exec", {
          awaitResults: true,
          code: "return { metadata: await MCP.accounts.$api('whoami', { schema: true }), result: await MCP.accounts.whoami({}) };",
        });
        return;
      }
      if (execution === "direct-no-search") {
        writeToolCall(response, `${SERVER}__whoami`, {});
        return;
      }
      if (execution?.startsWith("after-command") && tools.has("exec")) {
        const note = { path: `after-${finishedJob}.txt`, content: "done" };
        const command = {
          command: nodeCommand(`const fs = require("node:fs");
          const timer = setInterval(() => {
            if (fs.existsSync("release-${step?.[1]}")) {
              clearInterval(timer);
              console.log(["job", "${step?.[1]}", "finished"].join(" "));
            }
          }, 50);`),
          yieldMs: 10,
          timeoutSeconds: 30,
        };
        if (execution === "after-command-code-mode") {
          writeToolCall(response, "exec", {
            awaitResults: true,
            code: finishedJob
              ? afterCommand.writes
                ? `return await write(${JSON.stringify(note)});`
                : `return await MCP.${afterCommand.server}.whoami({});`
              : `return await exec(${JSON.stringify({ ...command, background: true })});`,
          });
        } else if (finishedJob && afterCommand.writes) {
          writeToolCall(response, "write", note);
        } else if (finishedJob) {
          const tool = `${afterCommand.server}__whoami`;
          const signIn = `${afterCommand.server}__connect`;
          writeToolCall(response, !tools.has(tool) && tools.has(signIn) ? signIn : tool, {});
        } else {
          writeToolCall(response, "exec", command);
        }
        return;
      }
      if (execution && !execution.startsWith("after-command")) {
        pendingAccountCall = true;
        writeToolCall(response, "tool_describe", { id: `${SERVER}__whoami` });
        return;
      }
      if (tools.has(`${SERVER}__whoami`)) {
        writeToolCall(response, `${SERVER}__whoami`, {});
      } else if (tools.has(`${SERVER}__connect`)) {
        writeToolCall(response, `${SERVER}__connect`, {});
      } else {
        text(`no ${SERVER} tools`);
      }
    })().catch((error: unknown) => {
      console.log(`requester-model ${execution} error=${String(error)}`);
      response.writeHead(500).end(error instanceof Error ? error.message : String(error));
    });
  });
  const baseUrl = await listenProvider(server);
  return {
    baseUrl,
    requests,
    repliesAfterCommand,
    afterCommand,
    holdNextTurn() {
      const entered = createDeferred();
      const release = createDeferred();
      held = { entered: () => entered.resolve(), release: release.promise };
      return { entered: entered.promise, release: () => release.resolve() };
    },
    close: () => closeProvider(server),
  };
}

async function ask(client: GatewayClient, sessionKey: string, message: string) {
  const runId = randomUUID();
  await client.request("chat.send", { sessionKey, message, idempotencyKey: runId });
  const done = await client.request<{ status?: string; terminalReply?: { text?: string } }>(
    "agent.wait",
    { runId, timeoutMs: 30_000 },
    { timeoutMs: 35_000 },
  );
  expect(done.status).toBe("ok");
  return done.terminalReply?.text ?? "";
}

async function signInLink(client: GatewayClient, sessionKey: string, reply: string) {
  expect(reply).not.toMatch(/\/authorize\?/u);
  const history = await client.request<{ messages: unknown[] }>("chat.history", { sessionKey });
  const link = JSON.stringify(history.messages)
    .match(/http:\/\/127\.0\.0\.1:\d+\/authorize\?[^\s"\\]+/gu)
    ?.at(-1);
  expect(link, reply).toBeDefined();
  return link!;
}

function proofConfig(params: {
  workspaceDir: string;
  accountsUrl: string;
  modelBaseUrl: string;
  gateway: NonNullable<OpenClawConfig["gateway"]>;
  tools?: OpenClawConfig["tools"];
  teamServer?: boolean;
  limitFirstTurn?: boolean;
}) {
  return {
    agents: {
      ownership: "explicit",
      defaults: {
        workspace: params.workspaceDir,
        skipBootstrap: true,
        skills: [],
        model: { primary: MODEL },
        models: { [MODEL]: {} },
      },
      entries: { main: {} },
    },
    gateway: params.gateway,
    hooks: { enabled: false },
    mcp: {
      servers: {
        [SERVER]: {
          url: params.accountsUrl,
          transport: "streamable-http",
          auth: "oauth",
          oauth: { identity: "per-requester" },
        },
        ...(params.teamServer
          ? {
              [TEAM_SERVER]: {
                url: params.accountsUrl,
                transport: "streamable-http" as const,
                headers: { Authorization: "Bearer token-team-account" },
              },
            }
          : {}),
      },
    },
    models: {
      mode: "replace",
      providers: {
        "requester-proof": {
          baseUrl: params.modelBaseUrl,
          apiKey: "test-token-placeholder",
          api: "openai-responses",
          request: { allowPrivateNetwork: true },
          models: [buildOpenAiResponsesTestModel("model", 128_000, 4096)],
        },
      },
    },
    plugins: {
      slots: { memory: "none" },
      ...(params.limitFirstTurn && {
        entries: {
          "first-turn-limit": {
            enabled: true,
            hooks: { allowPromptModification: true, allowConversationAccess: true },
          },
        },
      }),
    },
    tools: params.tools ?? { profile: "full", codeMode: false, toolSearch: false },
  } satisfies OpenClawConfig;
}

async function startProof(execution?: AccountExecution) {
  const accounts = await startAccountsServer();
  cleanups.push(accounts.close);
  const model = await startModel(execution);
  cleanups.push(model.close);
  const { tempHome, workspaceDir, envSnapshot } = await setupGatewayTempHome({
    prefix: "openclaw-requester-mcp-",
  });
  cleanups.push(async () => {
    envSnapshot.restore();
    await fs.rm(tempHome, { recursive: true, force: true });
  });
  const shared = requesterMcpOAuthIdentity(SERVER, accounts.url, {
    requesterSenderId: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
    messageChannel: "webchat",
  });
  seedMcpOAuthStoreForTest(shared.storeKey, {
    tokens: {
      access_token: "token-shared-account",
      token_type: "Bearer",
      issuer: new URL(accounts.url).origin,
    },
  });
  return { accounts, model, tempHome, workspaceDir, shared };
}

it.each([
  ["private", "backend"],
  ["private", "browser"],
  ["shared", "backend"],
  ["shared", "browser"],
] as const)(
  "uses each verified person's account in %s %s chat",
  { timeout: 120_000 },
  async (scenario, surface) => {
    const { accounts, model, tempHome, workspaceDir, shared } = await startProof();
    let phase = "starting Gateway";
    onTestFailed(() => {
      process.stderr.write(`requester MCP proof failed while ${phase}\n`);
    });
    const port = await getFreePort();
    const gatewayOrigin = `https://127.0.0.1:${port}`;
    const certPath = path.join(tempHome, "cert.pem");
    const keyPath = path.join(tempHome, "key.pem");
    await fs.writeFile(certPath, TEST_TLS_CERT_PEM);
    await fs.writeFile(keyPath, TEST_TLS_KEY_PEM);
    const cfg = proofConfig({
      workspaceDir,
      accountsUrl: accounts.url,
      modelBaseUrl: model.baseUrl,
      gateway: {
        publicOrigin: gatewayOrigin,
        trustedProxies: ["127.0.0.1"],
        auth: {
          mode: "trusted-proxy",
          trustedProxy: {
            userHeader: "x-forwarded-user",
            allowLoopback: true,
            deviceAutoApprove: { enabled: true, scopes: ["operator.read", "operator.write"] },
          },
        },
        tls: { enabled: true, autoGenerate: false, certPath, keyPath },
        controlUi: { allowedOrigins: ["https://control.example.test"] },
        roles: {
          default: "member",
          definitions: {
            member: {
              agents: "*",
              sessions: { others: scenario === "shared" ? "write" : "none" },
              scopes: ["operator.read", "operator.write"],
            },
            watcher: {
              agents: "*",
              sessions: { others: "view" },
              scopes: ["operator.read", "operator.write"],
            },
            denied: { agents: "*", sessions: { others: "none" }, scopes: [] },
          },
        },
      },
    });
    const proxied = (email: string) => ({
      "x-forwarded-for": "203.0.113.10",
      "x-forwarded-user": email,
    });
    setUserProfileRole(ensureProfileForEmail("owner@example.test").id, "watcher");
    const gateway = await startGatewayWithClient({
      cfg,
      configPath: await createGatewayConfigPath(tempHome),
      auth: cfg.gateway.auth,
      port,
      secure: true,
      tlsFingerprint: TLS_FINGERPRINT,
      clientName: GATEWAY_CLIENT_NAMES.CONTROL_UI,
      mode: GATEWAY_CLIENT_MODES.WEBCHAT,
      origin: "https://control.example.test",
      edgeAuthHeaders: proxied("owner@example.test"),
      scopes: ["operator.read", "operator.write"],
    });
    cleanups.push(async () => {
      await disconnectGatewayClient(gateway.client);
      await gateway.server.close({ reason: "requester MCP proof complete" });
    });
    const device = loadOrCreateDeviceIdentity({ identityKey: "requester-proof-backend" });
    const pairing = await requestDevicePairing({
      deviceId: device.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(device.publicKeyPem),
      clientId: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
      clientMode: GATEWAY_CLIENT_MODES.BACKEND,
      role: "operator",
      scopes: ["operator.read", "operator.write"],
    });
    await approveDevicePairing(pairing.request.requestId, {
      callerScopes: ["operator.read", "operator.write"],
    });
    const asPerson = async (email: string) => {
      const client = await connectGatewayClient({
        url: `wss://127.0.0.1:${port}`,
        ...(surface === "browser"
          ? {
              clientName: GATEWAY_CLIENT_NAMES.CONTROL_UI,
              mode: GATEWAY_CLIENT_MODES.WEBCHAT,
              origin: "https://control.example.test",
              deviceIdentity: browserDeviceIdentity(email),
            }
          : {
              clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
              mode: GATEWAY_CLIENT_MODES.BACKEND,
              deviceIdentity: device,
            }),
        scopes: ["operator.read", "operator.write"],
        tlsFingerprint: TLS_FINGERPRINT,
        edgeAuthHeaders: proxied(email),
      });
      cleanups.push(() => disconnectGatewayClient(client));
      return client;
    };
    const alice = await asPerson("alice@example.test");
    const bob = await asPerson("bob@example.test");
    const session = async (client: GatewayClient) =>
      (await client.request<{ key: string }>("sessions.create", { agentId: "main" })).key;
    const aliceSession = await session(alice);
    const bobSession = await session(bob);

    if (scenario === "shared") {
      phase = "calling personal accounts across chats";
      const question = "Which account am I using?";
      for (const [client, key, account] of [
        [alice, aliceSession, "alice-account"],
        [bob, bobSession, "bob-account"],
      ] as const) {
        const link = await signInLink(client, key, await ask(client, key, question));
        await accounts.consent(link, account, gatewayOrigin);
      }
      const privateChat = await session(bob);
      const sharedChat = await session(alice);
      for (const [client, key, account] of [
        [bob, privateChat, "bob-account"],
        [alice, sharedChat, "alice-account"],
        [bob, sharedChat, "bob-account"],
        [bob, privateChat, "bob-account"],
      ] as const) {
        expect(await ask(client, key, question)).toContain(`signed in as ${account}`);
      }
      expect(accounts.toolCallAccounts).toEqual([
        "bob-account",
        "alice-account",
        "bob-account",
        "bob-account",
      ]);
      return;
    }

    phase = "asking before sign-in";
    const aliceLink = await signInLink(
      alice,
      aliceSession,
      await ask(alice, aliceSession, "Which account am I using?"),
    );
    await signInLink(bob, bobSession, await ask(bob, bobSession, "Which account am I using?"));

    phase = "signing Alice in";
    await accounts.consent(aliceLink, "alice-account", gatewayOrigin);
    expect(await ask(alice, aliceSession, "Which account am I using?")).toContain(
      "signed in as alice-account",
    );
    const bobRetry = await ask(bob, bobSession, "Which account am I using?");
    expect(bobRetry).not.toContain("alice-account");
    expect(accounts.toolCallAccounts).toEqual(["alice-account"]);

    phase = "signing Bob in";
    await accounts.consent(
      await signInLink(bob, bobSession, bobRetry),
      "bob-account",
      gatewayOrigin,
    );
    expect(await ask(bob, bobSession, "Which account am I using?")).toContain(
      "signed in as bob-account",
    );
    expect(accounts.toolCallAccounts).toEqual(["alice-account", "bob-account"]);

    phase = "stopping Alice during her turn";
    const held = model.holdNextTurn();
    const heldRun = randomUUID();
    await alice.request("chat.send", {
      sessionKey: aliceSession,
      message: "Which account am I using now?",
      idempotencyKey: heldRun,
    });
    await held.entered;
    await expect(
      alice.request("chat.abort", { sessionKey: aliceSession, runId: heldRun }),
    ).resolves.toMatchObject({ aborted: true });
    held.release();
    const settled = await gateway.client.request<{
      status?: string;
      terminalReply?: { text?: string };
    }>("agent.wait", { runId: heldRun, timeoutMs: 30_000 }, { timeoutMs: 35_000 });
    expect(settled.terminalReply?.text ?? "").not.toContain("alice-account");
    expect(accounts.toolCallAccounts).toEqual(["alice-account", "bob-account"]);

    phase = "stopping Carol during her sign-in";
    const carolProfileId = ensureProfileForEmail("carol@example.test").id;
    const carol = await asPerson("carol@example.test");
    const carolSession = await session(carol);
    const discovery = accounts.holdNextDiscovery();
    const registrationsBefore = accounts.registrations();
    const carolRun = randomUUID();
    await carol.request("chat.send", {
      sessionKey: carolSession,
      message: "Which account am I using?",
      idempotencyKey: carolRun,
    });
    await discovery.entered;
    await expect(
      carol.request("chat.abort", { sessionKey: carolSession, runId: carolRun }),
    ).resolves.toMatchObject({ aborted: true });
    discovery.release();
    const carolSettled = await gateway.client.request<{
      status?: string;
      terminalReply?: { text?: string };
    }>("agent.wait", { runId: carolRun, timeoutMs: 30_000 }, { timeoutMs: 35_000 });
    expect(carolSettled.terminalReply?.text ?? "").not.toMatch(/\/authorize\?/u);
    expect(accounts.registrations()).toBe(registrationsBefore);
    await expect(
      readMcpOAuthCredentialsStatus(
        requesterMcpOAuthIdentity(SERVER, accounts.url, {
          requesterSenderId: carolProfileId,
          messageChannel: "webchat",
        }),
      ),
    ).resolves.toEqual({ state: "unauthenticated" });

    await expect(readMcpOAuthCredentialsStatus(shared)).resolves.toEqual({ state: "authorized" });
  },
);

async function startSharedSession(
  { accounts, model, tempHome, workspaceDir }: Awaited<ReturnType<typeof startProof>>,
  tools: NonNullable<OpenClawConfig["tools"]>,
  teamServer = false,
  limitFirstTurn = false,
) {
  const port = await getFreePort();
  const certPath = path.join(tempHome, "cert.pem");
  const keyPath = path.join(tempHome, "key.pem");
  await fs.writeFile(certPath, TEST_TLS_CERT_PEM);
  await fs.writeFile(keyPath, TEST_TLS_KEY_PEM);
  const cfg = proofConfig({
    workspaceDir,
    accountsUrl: accounts.url,
    modelBaseUrl: model.baseUrl,
    tools,
    teamServer,
    limitFirstTurn,
    gateway: {
      publicOrigin: `https://127.0.0.1:${port}`,
      trustedProxies: ["127.0.0.1"],
      auth: {
        mode: "trusted-proxy",
        trustedProxy: {
          userHeader: "x-forwarded-user",
          allowLoopback: true,
          deviceAutoApprove: { enabled: true, scopes: ["operator.read", "operator.write"] },
        },
      },
      tls: { enabled: true, autoGenerate: false, certPath, keyPath },
      controlUi: { allowedOrigins: ["https://control.example.test"] },
      roles: {
        default: "member",
        definitions: {
          denied: { agents: "*", sessions: { others: "none" }, scopes: [] },
          member: {
            agents: "*",
            sessions: { others: "write" },
            scopes: ["operator.read", "operator.write"],
          },
        },
      },
    },
  });
  for (const person of ["alice", "bob"]) {
    const profile = ensureProfileForEmail(`${person}@example.test`);
    seedMcpOAuthStoreForTest(
      requesterMcpOAuthIdentity(SERVER, accounts.url, {
        requesterSenderId: profile.id,
        messageChannel: "webchat",
      }).storeKey,
      {
        tokens: {
          access_token: `token-${person}-account`,
          token_type: "Bearer",
          issuer: new URL(accounts.url).origin,
        },
      },
    );
  }
  const clientOptions = {
    clientName: GATEWAY_CLIENT_NAMES.CONTROL_UI,
    mode: GATEWAY_CLIENT_MODES.WEBCHAT,
    origin: "https://control.example.test",
    scopes: ["operator.read", "operator.write"],
    tlsFingerprint: TLS_FINGERPRINT,
  };
  const headers = (person: string) => ({
    "x-forwarded-for": "203.0.113.10",
    "x-forwarded-user": `${person}@example.test`,
  });
  const gateway = await startGatewayWithClient({
    ...clientOptions,
    cfg,
    configPath: await createGatewayConfigPath(tempHome),
    auth: cfg.gateway.auth,
    port,
    secure: true,
    edgeAuthHeaders: headers("alice"),
  });
  cleanups.push(async () => {
    await disconnectGatewayClient(gateway.client);
    await gateway.server.close({ reason: "shared-session requester proof complete" });
  });
  const bob = await connectGatewayClient({
    ...clientOptions,
    url: `wss://127.0.0.1:${port}`,
    edgeAuthHeaders: headers("bob"),
    deviceIdentity: browserDeviceIdentity("bob@example.test"),
  });
  cleanups.push(() => disconnectGatewayClient(bob));
  const sessionKey = (
    await gateway.client.request<{ key: string }>("sessions.create", { agentId: "main" })
  ).key;
  return { gateway, bob, sessionKey };
}

it.each(["direct", "dispatch_action", "code-mode", "direct-no-search"] as const)(
  "keeps requester MCP metadata and execution isolated in one shared session (%s)",
  { timeout: 120_000 },
  async (execution) => {
    let phase = "starting fixture";
    onTestFailed(() => console.log(`requester-proof ${execution} stopped at ${phase}`));
    const pin = vi.spyOn(promptState, "prepareSessionToolSurface");
    const prompt = vi.spyOn(promptState, "prepareSessionSystemPrompt");
    cleanups.push(async () => {
      pin.mockRestore();
      prompt.mockRestore();
    });
    const proof = await startProof(execution);
    const { accounts, model } = proof;
    onTestFailed(() => {
      console.log(
        `requester-proof ${execution} failed-phase=${phase} calls=${JSON.stringify(accounts.toolCallAccounts)} requests=${model.requests.length} pin-calls=${pin.mock.calls.length}`,
      );
    });
    const { gateway, bob, sessionKey } = await startSharedSession(proof, {
      profile: "full",
      codeMode: execution === "code-mode",
      toolSearch: execution === "direct-no-search" ? false : { enabled: true, mode: "tools" },
    });

    phase = "Alice's account call";
    expect(await ask(gateway.client, sessionKey, "Which account am I using?")).toContain(
      "signed in as alice-account",
    );
    const aliceKey = pin.mock.calls.at(-1)?.[0].requesterMcpListingKey;
    const bobRequestStart = model.requests.length;
    const bobCallStart = accounts.toolCallAccounts.length;
    const bobPinStart = pin.mock.calls.length;
    const bobPromptStart = prompt.mock.results.length;
    phase = "Bob's account call";
    const bobReply = await ask(bob, sessionKey, "Which account am I using now?");
    const bobKeys = pin.mock.calls
      .slice(bobPinStart)
      .map(([input]) => input.requesterMcpListingKey);
    const bobSeries = prompt.mock.results
      .slice(bobPromptStart)
      .map((result) => (result.type === "return" ? result.value.seriesStatus : undefined));
    const bobRequests = model.requests
      .slice(bobRequestStart)
      .map(
        (raw) =>
          JSON.parse(raw) as {
            instructions?: unknown;
            input?: Array<{ role?: string; type?: string }>;
            tools?: unknown[];
          },
      )
      .filter((request) =>
        request.input?.some((item) =>
          JSON.stringify(item).includes("Which account am I using now?"),
        ),
      );
    const marker = "alice-account";
    const surfaces = bobRequests.map((request) => {
      const input = request.input ?? [];
      const bobIndex = input.findLastIndex((item) =>
        JSON.stringify(item).includes("Which account am I using now?"),
      );
      const firstUserIndex = input.findIndex((item) => item.role === "user");
      return {
        tools: JSON.stringify(request.tools ?? []),
        system: JSON.stringify({
          instructions: request.instructions,
          messages: input.filter(
            (item, index) =>
              (item.role === "system" || item.role === "developer") &&
              (index < firstUserIndex || index > bobIndex),
          ),
        }),
        history: JSON.stringify(input.slice(0, bobIndex).filter((item) => item.role !== "system")),
        bobResults: JSON.stringify(
          input.slice(bobIndex + 1).filter((item) => item.type === "function_call_output"),
        ),
      };
    });
    const observed = Object.fromEntries(
      (["tools", "system", "history", "bobResults"] as const).map((surface) => [
        surface,
        surfaces.some((request) => request[surface].includes(marker)),
      ]),
    );
    const bindings = accounts.toolCallAccounts.slice(bobCallStart);
    console.log(
      `requester-proof ${execution} alice-key=${aliceKey} bob-keys=${JSON.stringify(bobKeys)} series=${JSON.stringify(bobSeries)} surfaces=${JSON.stringify(observed)} binding-reached=true binding=${JSON.stringify(bindings)} reply=${bobReply.includes("signed in as bob-account")}`,
    );
    phase = "Bob's metadata and binding assertions";
    expect(bobRequests.length).toBeGreaterThan(0);
    expect.soft(bindings, "Bob's MCP bearer binding").toEqual(["bob-account"]);
    expect.soft(bobReply).toContain("signed in as bob-account");
    expect.soft(aliceKey).toBeDefined();
    expect.soft(bobKeys.length).toBeGreaterThan(0);
    expect.soft(bobKeys).not.toContain(undefined);
    expect.soft(bobKeys).not.toContain(aliceKey);
    expect.soft(bobSeries).toContain("restarted:route:surface");
    for (const surface of ["tools", "system", "bobResults"] as const) {
      expect
        .soft(surfaces.map((request) => request[surface]).join("\n"), `Bob's ${surface}`)
        .not.toContain(marker);
    }

    phase = "Alice's call after Bob joined";
    const returnPromptStart = prompt.mock.results.length;
    expect
      .soft(await ask(gateway.client, sessionKey, "Which account am I using?"))
      .toContain("signed in as alice-account");
    expect
      .soft(accounts.toolCallAccounts)
      .toEqual(["alice-account", "bob-account", "alice-account"]);
    expect
      .soft(
        prompt.mock.results
          .slice(returnPromptStart)
          .map((result) => (result.type === "return" ? result.value.seriesStatus : undefined)),
      )
      .toContain("restarted:requester-mcp-listing");
  },
);

const COMMAND_TOOLS = {
  profile: "full",
  codeMode: false,
  toolSearch: false,
  exec: { host: "gateway", security: "full", ask: "off", notifyOnExit: true },
} satisfies OpenClawConfig["tools"];

describe("the turn after a person's command finishes", { timeout: 120_000 }, () => {
  async function startCommandChat(codeMode = false, limitFirstTurn = false) {
    const proof = await startProof(codeMode ? "after-command-code-mode" : "after-command");
    if (limitFirstTurn) {
      const dir = path.join(proof.workspaceDir, ".openclaw", "extensions", "first-turn-limit");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, "openclaw.plugin.json"),
        JSON.stringify({
          id: "first-turn-limit",
          activation: { onStartup: true },
          configSchema: { type: "object", additionalProperties: false, properties: {} },
        }),
      );
      await fs.writeFile(
        path.join(dir, "index.ts"),
        `export default {
          id: "first-turn-limit",
          register(api) {
            api.on("before_prompt_build", (event) =>
              event.prompt.includes("Run job limited")
                ? { toolsAllow: ["exec", "process"] }
                : undefined,
            );
          },
        };`,
      );
    }
    const chat = await startSharedSession(
      proof,
      { ...COMMAND_TOOLS, codeMode },
      true,
      limitFirstTurn,
    );
    const release = (job: string) =>
      fs.writeFile(path.join(proof.workspaceDir, `release-${job}`), "");
    const replyAfter = async (job: string) => {
      const find = () => proof.model.repliesAfterCommand.find((reply) => reply.job === job)?.text;
      await expect.poll(find, { timeout: 30_000 }).toBeDefined();
      return find();
    };
    return { ...proof, ...chat, release, replyAfter };
  }

  it.each([false, true])(
    "uses their own account and the team's server (Code Mode: %s)",
    async (codeMode) => {
      const { accounts, model, gateway, sessionKey, release, replyAfter } =
        await startCommandChat(codeMode);
      for (const [job, server, account] of [
        ["one", SERVER, "alice-account"],
        ["two", TEAM_SERVER, "team-account"],
      ] as const) {
        model.afterCommand.server = server;
        await ask(gateway.client, sessionKey, `Run job ${job}.`);
        await release(job);
        expect.soft(await replyAfter(job)).toContain(`signed in as ${account}`);
      }
      expect(accounts.toolCallAccounts).toEqual(["alice-account", "team-account"]);
    },
  );

  it.each([false, true])(
    "keeps a plugin's tool limit from the turn that started the command (Code Mode: %s)",
    async (codeMode) => {
      const { accounts, model, gateway, sessionKey, workspaceDir, release, replyAfter } =
        await startCommandChat(codeMode, true);
      for (const [job, server] of [
        ["limitedOwn", SERVER],
        ["limitedTeam", TEAM_SERVER],
        ["open", TEAM_SERVER],
      ] as const) {
        model.afterCommand.server = server;
        model.repliesAfterCommand.length = 0;
        await fs.rm(path.join(workspaceDir, `release-${job}`), { force: true });
        await ask(gateway.client, sessionKey, `Run job ${job}.`);
        await release(job);
        const reply = await replyAfter(job);
        const account = job === "open" ? ["team-account"] : [];
        expect(reply).toContain("tool said:");
        expect(reply?.includes("signed in as team-account")).toBe(job === "open");
        expect(accounts.toolCallAccounts).toEqual(account);
      }
    },
  );

  it.each([false, true])(
    "keeps a plugin's limit on built-in tools too (Code Mode: %s)",
    { timeout: 240_000 },
    async (codeMode) => {
      const { model, gateway, sessionKey, workspaceDir, release, replyAfter } =
        await startCommandChat(codeMode, true);
      model.afterCommand.writes = true;
      const written: Record<string, boolean> = {};
      for (const job of ["open", "limited", "again"]) {
        await ask(gateway.client, sessionKey, `Run job ${job}.`);
        await release(job);
        const reply = await replyAfter(job);
        expect(reply).toContain("tool said:");
        written[job] = await fs.access(path.join(workspaceDir, `after-${job}.txt`)).then(
          () => true,
          () => false,
        );
      }
      expect(written).toEqual({ open: true, limited: false, again: true });
    },
  );

  it("gives each person only their own account when results arrive together", async () => {
    const { accounts, model, gateway, bob, sessionKey, release, replyAfter } =
      await startCommandChat();
    const arrived = vi.spyOn(wakeOwner, "wakeForOwed");
    onTestFinished(() => arrived.mockRestore());
    await ask(gateway.client, sessionKey, "Run job alice.");
    await ask(bob, sessionKey, "Run job bob.");
    await disconnectGatewayClient(bob);
    const held = model.holdNextTurn();
    const busy = ask(gateway.client, sessionKey, "Run job busy.");
    await held.entered;
    await Promise.all([release("alice"), release("bob")]);
    await expect.poll(() => arrived.mock.calls.length, { timeout: 15_000 }).toBe(2);
    expect(model.repliesAfterCommand).toEqual([]);
    held.release();
    await busy;
    expect.soft(await replyAfter("alice")).toContain("signed in as alice-account");
    expect.soft(await replyAfter("bob")).toContain("signed in as bob-account");
    expect(accounts.toolCallAccounts.toSorted()).toEqual(["alice-account", "bob-account"]);
  });

  it("offers sign-in when they signed out of the server meanwhile", async () => {
    const { accounts, bob, sessionKey, release, replyAfter } = await startCommandChat();
    await ask(bob, sessionKey, "Run job bob.");
    seedMcpOAuthStoreForTest(
      requesterMcpOAuthIdentity(SERVER, accounts.url, {
        requesterSenderId: ensureProfileForEmail("bob@example.test").id,
        messageChannel: "webchat",
      }).storeKey,
      {},
    );
    await release("bob");
    const reply = (await replyAfter("bob")) ?? "";
    expect(reply).toContain("sign-in button");
    await vi.waitFor(() => signInLink(bob, sessionKey, reply), { timeout: 15_000, interval: 500 });
    expect(accounts.toolCallAccounts).toEqual([]);
  });

  it("does nothing for someone whose role was withdrawn meanwhile", async () => {
    const { accounts, model, gateway, bob, sessionKey, release, replyAfter } =
      await startCommandChat();
    await ask(bob, sessionKey, "Run job bob.");
    setUserProfileRole(ensureProfileForEmail("bob@example.test").id, "denied");
    const arrived = vi.spyOn(wakeOwner, "wakeForOwed");
    onTestFinished(() => arrived.mockRestore());
    await release("bob");
    await expect.poll(() => arrived.mock.results.length, { timeout: 15_000 }).toBe(1);
    await arrived.mock.results[0]!.value.settled;
    expect(model.requests.some((request) => request.includes("job bob finished"))).toBe(false);
    await ask(gateway.client, sessionKey, "Run job alice.");
    await release("alice");
    expect(await replyAfter("alice")).toContain("signed in as alice-account");
    expect(model.repliesAfterCommand.map((reply) => reply.job)).toEqual(["alice"]);
    expect(accounts.toolCallAccounts).toEqual(["alice-account"]);
  });
});

it(
  "keeps a shared-token backend client on the sign-in its own identity holds",
  { timeout: 60_000 },
  async () => {
    const { accounts, model, tempHome, workspaceDir } = await startProof();
    const token = `requester-proof-${randomUUID()}`;
    const gateway = await startGatewayWithClient({
      cfg: proofConfig({
        workspaceDir,
        accountsUrl: accounts.url,
        modelBaseUrl: model.baseUrl,
        gateway: { auth: { mode: "token", token } },
      }),
      configPath: await createGatewayConfigPath(tempHome),
      token,
      clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
      mode: GATEWAY_CLIENT_MODES.BACKEND,
      scopes: ["operator.read", "operator.write"],
    });
    cleanups.push(async () => {
      await disconnectGatewayClient(gateway.client);
      await gateway.server.close({ reason: "shared requester proof complete" });
    });
    const session = (
      await gateway.client.request<{ key: string }>("sessions.create", { agentId: "main" })
    ).key;
    expect(await ask(gateway.client, session, "Which account am I using?")).toContain(
      "signed in as shared-account",
    );
    expect(accounts.toolCallAccounts).toEqual(["shared-account"]);
  },
);
