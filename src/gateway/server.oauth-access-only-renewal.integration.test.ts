import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { promisify } from "node:util";
import { expect, test, vi } from "vitest";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "../../test/helpers/openai-responses-sse.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { readAuthProfileAuthorizationLifetimes } from "../agents/auth-profiles/authorization-lifetime.js";
import { captureAuthProfileAuthorization } from "../agents/auth-profiles/authorization.js";
import { reloadSharedAuthStoreOwnership } from "../agents/auth-profiles/path-resolve.async.js";
import { SHARED_AUTH_STORE_STATE_KEY } from "../agents/auth-profiles/path-resolve.js";
import {
  readPersistedAuthProfileStoreRaw,
  readPersistedSharedAuthProfileStoreRaw,
} from "../agents/auth-profiles/sqlite.js";
import type { OAuthCredential } from "../agents/auth-profiles/types.js";
import { upsertAuthProfileWithLockOrThrow } from "../agents/auth-profiles/upsert-with-lock.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { writeConfigMachineState } from "../state/config-machine-state-write.js";
import { closeProvider, listenProvider } from "./gateway-provider-fixture.test-support.js";
import type { ModelAuthStatusResult } from "./server-methods/models-auth-status.types.js";
import { createProductState, productModelConfig } from "./server.chat-product.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

const execFileAsync = promisify(execFile);

type RenewalGate = {
  entered: ReturnType<typeof createDeferred<void>>;
  release: ReturnType<typeof createDeferred<void>>;
};

function writeToolCallSse(response: ServerResponse, name: string, args: Record<string, unknown>) {
  const item = {
    type: "function_call",
    id: `fc_${randomUUID()}`,
    call_id: `call_${randomUUID()}`,
    name,
    arguments: JSON.stringify(args),
    status: "completed",
  };
  writeOpenAiResponsesSse(response, [
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    {
      type: "response.function_call_arguments.done",
      item_id: item.id,
      output_index: 0,
      arguments: item.arguments,
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: `resp_${randomUUID()}`,
        status: "completed",
        output: [item],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      },
    },
  ]);
}

async function runExternalBrokerUpsert(payload: {
  profileId: string;
  agentDir: string;
  credential: Record<string, unknown>;
  continueAccessOnlyOAuthAuthorization?: boolean;
}) {
  const script = [
    'const { upsertAuthProfileWithLockOrThrow } = await import("./src/agents/auth-profiles/upsert-with-lock.ts");',
    "const params = JSON.parse(process.env.OPENCLAW_TEST_BROKER_PAYLOAD);",
    "await upsertAuthProfileWithLockOrThrow(params);",
  ].join("\n");
  await execFileAsync(
    process.execPath,
    ["--import", "./scripts/tsx.mjs", "--input-type=module", "-e", script],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        OPENCLAW_TEST_BROKER_PAYLOAD: JSON.stringify(payload),
      },
      timeout: 30_000,
    },
  );
}

test(
  "continues an embedded run across external access-only OAuth renewal, retires on ambiguous replacement, and preserves unchanged identity-less access-only profiles",
  { timeout: 120_000 },
  async () => {
    const state = await createProductState("oauth-access-only-renewal");
    vi.stubEnv("OPENCLAW_TEST_FAST", "0");

    const gates = new Map<string, RenewalGate>([
      ["renew", { entered: createDeferred(), release: createDeferred() }],
      ["expired", { entered: createDeferred(), release: createDeferred() }],
      ["ambiguous", { entered: createDeferred(), release: createDeferred() }],
    ]);
    const gateServer = createServer((req, res) => {
      const tag = (req.url ?? "").replace(/^\//u, "");
      const gate = gates.get(tag);
      if (!gate) {
        res.writeHead(404).end("unknown gate");
        return;
      }
      gate.entered.resolve();
      void gate.release.promise.then(() => {
        res.writeHead(200, { "content-type": "text/plain" }).end(`released:${tag}`);
      });
    });
    const gateBaseUrl = (await listenProvider(gateServer)).replace(/\/v1$/u, "");
    const gateExecCommand = (tag: string) =>
      `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
        `fetch(${JSON.stringify(`${gateBaseUrl}/${tag}`)}).then(r=>r.text()).then(t=>process.stdout.write(t))`,
      )}`;

    const providerErrors: unknown[] = [];
    const receivedAuthorizations: string[] = [];
    const providerServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        try {
          receivedAuthorizations.push(String(req.headers.authorization ?? ""));
          const rawBody = Buffer.concat(chunks).toString("utf8");
          const body = JSON.parse(rawBody) as {
            input?: Array<{ type?: string; output?: unknown }>;
          };
          const last = body.input?.at(-1);
          if (last?.type === "function_call_output") {
            writeOpenAiResponsesText(res, {
              text: "Second provider request succeeded.",
              messageId: `msg_${randomUUID()}`,
              responseId: `resp_${randomUUID()}`,
            });
            return;
          }
          if (rawBody.includes("SCENARIO_RENEW")) {
            writeToolCallSse(res, "exec", { command: gateExecCommand("renew") });
            return;
          }
          if (rawBody.includes("SCENARIO_EXPIRED")) {
            writeToolCallSse(res, "exec", { command: gateExecCommand("expired") });
            return;
          }
          if (rawBody.includes("SCENARIO_AMBIGUOUS")) {
            writeToolCallSse(res, "exec", { command: gateExecCommand("ambiguous") });
            return;
          }
          writeOpenAiResponsesText(res, {
            text: "First provider request succeeded.",
            messageId: `msg_${randomUUID()}`,
            responseId: `resp_${randomUUID()}`,
          });
        } catch (error) {
          providerErrors.push(error);
          res.writeHead(500).end("provider failed");
        }
      });
    });

    let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
    try {
      const provider = buildMockOpenAiResponsesProvider(
        await listenProvider(providerServer),
        "oauth-renewal-model",
      );
      const { apiKey: _staticKey, ...providerConfigWithoutStaticKey } = provider.config;
      const anonProviderId = "mock-openai-anon";
      const anonModelRef = `${anonProviderId}/${provider.modelId}`;
      const model = productModelConfig(state.workspaceDir, provider);
      const brokerProfileId = `${provider.providerId}:broker-account`;
      const anonProfileId = `${anonProviderId}:anon-account`;

      const cfg = {
        agents: {
          ownership: "explicit",
          defaults: {
            ...model.defaults,
            models: {
              ...model.defaults.models,
              [anonModelRef]: {
                agentRuntime: { id: "openclaw" },
                params: { transport: "sse", openaiWsWarmup: false },
              },
            },
            utilityModel: "",
          },
          entries: {
            main: {
              workspace: state.workspaceDir,
              tools: {
                allow: ["exec"],
                codeMode: { enabled: false },
                exec: { host: "gateway", security: "full", ask: "off" },
              },
            },
            anon: {
              workspace: state.workspaceDir,
              model: { primary: anonModelRef },
              tools: { allow: [], codeMode: { enabled: false } },
            },
          },
        },
        tools: { toolSearch: false },
        auth: {
          profiles: {
            [brokerProfileId]: { provider: provider.providerId, mode: "oauth" },
            [anonProfileId]: { provider: anonProviderId, mode: "oauth" },
          },
          order: {
            [provider.providerId]: [brokerProfileId],
            [anonProviderId]: [anonProfileId],
          },
        },
        models: {
          mode: "replace",
          providers: {
            [provider.providerId]: {
              ...providerConfigWithoutStaticKey,
              request: { allowPrivateNetwork: true },
            },
            [anonProviderId]: {
              ...providerConfigWithoutStaticKey,
              request: { allowPrivateNetwork: true },
            },
          },
        },
        plugins: { enabled: false, slots: { memory: "none" } },
        gateway: { auth: { mode: "token", token: "synthetic-oauth-renewal-proof" } },
      } satisfies OpenClawConfig;

      writeConfigMachineState(SHARED_AUTH_STORE_STATE_KEY, { location: "state-db" });
      await reloadSharedAuthStoreOwnership(process.env);

      const mainAgentDir = resolveAgentDir(cfg, "main");
      const anonAgentDir = resolveAgentDir(cfg, "anon");
      const originalExpires = Date.now() + 600_000;
      const initialCredential = {
        type: "oauth" as const,
        provider: provider.providerId,
        access: "bearer-v1",
        expires: originalExpires,
        accountId: "acct-broker-1",
        email: "user@example.com",
      } as OAuthCredential;
      await upsertAuthProfileWithLockOrThrow({
        agentDir: mainAgentDir,
        profileId: brokerProfileId,
        credential: initialCredential,
      });
      const preBootEnrolled = await captureAuthProfileAuthorization({
        profileId: brokerProfileId,
        agentDir: mainAgentDir,
        cfg,
        assertCurrent() {},
      });
      preBootEnrolled.dispose();
      const readBrokerRaw = () => {
        const shared = readPersistedSharedAuthProfileStoreRaw(process.env);
        if (
          shared &&
          typeof shared === "object" &&
          "profiles" in shared &&
          shared.profiles &&
          typeof shared.profiles === "object" &&
          brokerProfileId in shared.profiles
        ) {
          return { source: "shared" as const, raw: shared };
        }
        return { source: "agent" as const, raw: readPersistedAuthProfileStoreRaw(mainAgentDir) };
      };
      const initialStore = readBrokerRaw();
      const initialLifetime = readAuthProfileAuthorizationLifetimes(initialStore.raw)[
        brokerProfileId
      ];
      expect(initialLifetime).toEqual(expect.any(String));

      await upsertAuthProfileWithLockOrThrow({
        agentDir: anonAgentDir,
        profileId: anonProfileId,
        credential: {
          type: "oauth",
          provider: anonProviderId,
          access: "bearer-anonymous-no-id",
          expires: Date.now() + 900_000,
        } as OAuthCredential,
      });

      gateway = await startGatewayWithClient({
        cfg,
        configPath: state.configPath,
        token: "synthetic-oauth-renewal-proof",
        scopes: ["operator.admin", "operator.read", "operator.write"],
      });
      await gateway.server.startupSettled;
      const client = gateway.client;

      const renewSession = await client.request<{ key: string }>("sessions.create", {
        key: "agent:main:oauth-renew-run",
        agentId: "main",
      });
      const renewSent = await client.request<{ runId: string; status: string }>("chat.send", {
        sessionKey: renewSession.key,
        message: "SCENARIO_RENEW",
        deliver: false,
        idempotencyKey: randomUUID(),
      });
      expect(renewSent.status).toBe("started");

      await gates.get("renew")!.entered.promise;
      expect(receivedAuthorizations).toEqual(["Bearer bearer-v1"]);

      const renewedExpires = originalExpires + 1_200_000;
      await runExternalBrokerUpsert({
        profileId: brokerProfileId,
        agentDir: mainAgentDir,
        credential: {
          type: "oauth",
          provider: provider.providerId,
          access: "bearer-v2",
          expires: originalExpires + 600_000,
          accountId: "acct-broker-1",
        },
        continueAccessOnlyOAuthAuthorization: true,
      });
      expect(readAuthProfileAuthorizationLifetimes(readBrokerRaw().raw)[brokerProfileId]).toBe(
        initialLifetime,
      );

      await runExternalBrokerUpsert({
        profileId: brokerProfileId,
        agentDir: mainAgentDir,
        credential: {
          ...initialCredential,
          access: "bearer-v3",
          expires: renewedExpires,
        },
        continueAccessOnlyOAuthAuthorization: true,
      });
      const afterRenewalStore = readBrokerRaw();
      const afterRenewalLifetime = readAuthProfileAuthorizationLifetimes(afterRenewalStore.raw)[
        brokerProfileId
      ];
      expect(afterRenewalLifetime).toBe(initialLifetime);

      const refreshed = await client.request<ModelAuthStatusResult>("models.authStatus", {
        agentId: "main",
        refresh: true,
      });
      expect(refreshed).toBeDefined();

      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(originalExpires + 5_000);
      try {
        gates.get("renew")!.release.resolve();
        const renewWaited = await client.request<{ status: string }>(
          "agent.wait",
          { runId: renewSent.runId, timeoutMs: 45_000 },
          { timeoutMs: 50_000 },
        );
        expect(renewWaited).toMatchObject({ status: "ok" });
      } finally {
        nowSpy.mockRestore();
      }
      expect(receivedAuthorizations).toEqual(["Bearer bearer-v1", "Bearer bearer-v3"]);

      const expiredSession = await client.request<{ key: string }>("sessions.create", {
        key: "agent:main:oauth-expired-run",
        agentId: "main",
      });
      const expiredSent = await client.request<{ runId: string; status: string }>("chat.send", {
        sessionKey: expiredSession.key,
        message: "SCENARIO_EXPIRED",
        deliver: false,
        idempotencyKey: randomUUID(),
      });
      expect(expiredSent.status).toBe("started");

      await gates.get("expired")!.entered.promise;
      expect(receivedAuthorizations).toEqual([
        "Bearer bearer-v1",
        "Bearer bearer-v3",
        "Bearer bearer-v3",
      ]);

      const pastRenewedSpy = vi.spyOn(Date, "now").mockReturnValue(renewedExpires + 5_000);
      try {
        gates.get("expired")!.release.resolve();
        const expiredWaited = await client.request<{ status: string }>(
          "agent.wait",
          { runId: expiredSent.runId, timeoutMs: 45_000 },
          { timeoutMs: 50_000 },
        );
        expect(expiredWaited).toMatchObject({ status: "error" });
      } finally {
        pastRenewedSpy.mockRestore();
      }
      expect(receivedAuthorizations).toEqual([
        "Bearer bearer-v1",
        "Bearer bearer-v3",
        "Bearer bearer-v3",
      ]);

      const ambiguousSession = await client.request<{ key: string }>("sessions.create", {
        key: "agent:main:oauth-ambiguous-run",
        agentId: "main",
      });
      const ambiguousSent = await client.request<{ runId: string; status: string }>("chat.send", {
        sessionKey: ambiguousSession.key,
        message: "SCENARIO_AMBIGUOUS",
        deliver: false,
        idempotencyKey: randomUUID(),
      });
      expect(ambiguousSent.status).toBe("started");

      await gates.get("ambiguous")!.entered.promise;
      expect(receivedAuthorizations).toEqual([
        "Bearer bearer-v1",
        "Bearer bearer-v3",
        "Bearer bearer-v3",
        "Bearer bearer-v3",
      ]);

      await runExternalBrokerUpsert({
        profileId: brokerProfileId,
        agentDir: mainAgentDir,
        credential: {
          type: "oauth",
          provider: provider.providerId,
          access: "bearer-ambiguous-account",
          expires: renewedExpires + 600_000,
          email: "user@example.com",
        },
        continueAccessOnlyOAuthAuthorization: true,
      });
      const afterAmbiguousStore = readBrokerRaw();
      const afterAmbiguousLifetime = readAuthProfileAuthorizationLifetimes(afterAmbiguousStore.raw)[
        brokerProfileId
      ];
      expect(afterAmbiguousLifetime).not.toBe(initialLifetime);

      await client.request<ModelAuthStatusResult>("models.authStatus", {
        agentId: "main",
        refresh: true,
      });

      gates.get("ambiguous")!.release.resolve();
      const ambiguousWaited = await client.request<{ status: string }>(
        "agent.wait",
        { runId: ambiguousSent.runId, timeoutMs: 45_000 },
        { timeoutMs: 50_000 },
      );
      expect(ambiguousWaited).toMatchObject({ status: "error" });
      expect(receivedAuthorizations).toEqual([
        "Bearer bearer-v1",
        "Bearer bearer-v3",
        "Bearer bearer-v3",
        "Bearer bearer-v3",
      ]);

      const anonSession = await client.request<{ key: string }>("sessions.create", {
        key: "agent:anon:oauth-anonymous-run",
        agentId: "anon",
      });
      const anonSent = await client.request<{ runId: string; status: string }>("chat.send", {
        sessionKey: anonSession.key,
        message: "SCENARIO_ANONYMOUS",
        deliver: false,
        idempotencyKey: randomUUID(),
      });
      expect(anonSent.status).toBe("started");
      const anonWaited = await client.request<{ status: string }>(
        "agent.wait",
        { runId: anonSent.runId, timeoutMs: 45_000 },
        { timeoutMs: 50_000 },
      );
      expect(anonWaited).toMatchObject({ status: "ok" });
      expect(receivedAuthorizations).toEqual([
        "Bearer bearer-v1",
        "Bearer bearer-v3",
        "Bearer bearer-v3",
        "Bearer bearer-v3",
        "Bearer bearer-anonymous-no-id",
      ]);
      expect(providerErrors).toEqual([]);
    } finally {
      try {
        if (gateway) {
          await disconnectGatewayClient(gateway.client);
          await gateway.server.close({ reason: "oauth access-only renewal proof complete" });
        }
      } finally {
        await closeProvider(providerServer);
        await closeProvider(gateServer);
        vi.unstubAllEnvs();
        await state.cleanup();
      }
    }
  },
);
