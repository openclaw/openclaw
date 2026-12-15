import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentsCreateResult } from "../../packages/gateway-protocol/src/schema/agents-create.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { withinTest } from "../../test/helpers/promise.js";
import {
  noteCommittedSharedAuthStoreOwnership,
  SHARED_AUTH_STORE_STATE_KEY,
} from "../agents/auth-profiles/path-resolve.js";
import { upsertAuthProfileAsync } from "../agents/auth-profiles/profiles.js";
import { updateAuthProfileStoreWithLock } from "../agents/auth-profiles/store-runtime.js";
import { getRuntimeConfig } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { writeSecretStoreEntry } from "../secrets/store/secret-store.js";
import { createDeferredCore } from "../shared/deferred.js";
import { writeConfigMachineState } from "../state/config-machine-state-write.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { resetGatewayTestState } from "./gateway.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { createAuthorityGatewayTestEnv } from "./test-helpers.env.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

afterEach(() => {
  vi.restoreAllMocks();
  resetGatewayTestState();
});

async function runIsolatedAgentsCreateCase(params: {
  signal: AbortSignal;
  label: string;
  location: "state-db" | "legacy-main";
  mode: "token" | "api_key";
  includeUnavailableUnselected?: boolean;
  missingSelectedSecret?: boolean;
}) {
  const expectedSecret = `synthetic-shared-${params.mode}-${params.location}`;
  const secretId = `SHARED_${params.mode.toUpperCase()}_SECRET`;
  const secretRef = { source: "store", provider: "default", id: secretId } as const;
  const requests: Array<{ method?: string; url?: string; auth?: string }> = [];
  const providerWork: Promise<void>[] = [];
  const {
    listener: providerServer,
    claim,
    releaseListener,
  } = await reserveTestPortListener({
    offsets: [0],
    signal: params.signal,
    createListener: () =>
      createServer((request, response) => {
        const work = (async () => {
          for await (const chunk of request) {
            void chunk;
          }
          const auth =
            typeof request.headers.authorization === "string"
              ? request.headers.authorization
              : undefined;
          requests.push({ method: request.method, url: request.url, auth });
          if (auth !== `Bearer ${expectedSecret}`) {
            response.statusCode = 401;
            response.end("unauthorized");
            return;
          }
          writeOpenAiResponsesText(response, {
            text: "PONG",
            messageId: `msg_${randomUUID()}`,
            responseId: `resp_${randomUUID()}`,
          });
        })();
        providerWork.push(work);
        void work.catch((error: unknown) =>
          response.destroy(error instanceof Error ? error : new Error(String(error))),
        );
      }),
  });

  try {
    const address = providerServer.address();
    if (!address || typeof address === "string") {
      throw new Error("Synthetic provider did not bind");
    }
    const provider = buildMockOpenAiResponsesProvider(
      `http://127.0.0.1:${address.port}/v1`,
      "shared-secret-model",
    );
    const { apiKey: _unusedInlineKey, ...providerWithoutInlineKey } = provider.config;
    const profileId = `${provider.providerId}:shared`;

    await withOpenClawTestState(
      {
        label: params.label,
        env: createAuthorityGatewayTestEnv(),
      },
      async (state) => {
        writeConfigMachineState(SHARED_AUTH_STORE_STATE_KEY, { location: params.location });
        noteCommittedSharedAuthStoreOwnership({ location: params.location });

        if (!params.missingSelectedSecret) {
          await writeSecretStoreEntry({
            scope: { kind: "team" },
            name: secretId,
            value: expectedSecret,
            kind: "secret",
            updatedBy: "test",
          });
        }
        await upsertAuthProfileAsync({
          profileId,
          credential:
            params.mode === "token"
              ? { type: "token", provider: provider.providerId, tokenRef: secretRef }
              : { type: "api_key", provider: provider.providerId, keyRef: secretRef },
        });

        let extraProfiles: NonNullable<OpenClawConfig["auth"]>["profiles"];
        if (params.includeUnavailableUnselected) {
          extraProfiles = {
            "other:shadowed": { provider: "other", mode: "api_key" },
          };
          await upsertAuthProfileAsync({
            profileId: "other:shadowed",
            credential: {
              type: "api_key",
              provider: "other",
              keyRef: { source: "file", provider: "unconfigured-provider", id: "/broken" },
            },
          });
          await updateAuthProfileStoreWithLock({
            agentDir: state.agentDir("main"),
            sharedStoreWrite: false,
            updater(store) {
              store.profiles["other:shadowed"] = {
                type: "api_key",
                provider: "other",
                key: "synthetic-main-local-override",
              };
              return true;
            },
          });
        }

        const recoveryRestart = vi.fn(() => {
          throw new Error("Agent creation must complete without a recovery restart");
        });
        const introFinal = createDeferredCore();
        let onboardingSessionKey: string | undefined;
        const { client, server } = await startGatewayWithClient({
          configPath: state.configPath,
          token: "synthetic-gateway-token",
          scopes: ["operator.admin"],
          hotReloadRecovery: recoveryRestart,
          onEvent: (evt) => {
            if (evt.event !== "chat" || !evt.payload || typeof evt.payload !== "object") {
              return;
            }
            const payload = evt.payload as { sessionKey?: unknown; state?: unknown };
            if (
              payload.state === "final" &&
              typeof payload.sessionKey === "string" &&
              (onboardingSessionKey === undefined || payload.sessionKey === onboardingSessionKey)
            ) {
              introFinal.resolve();
            }
          },
          cfg: {
            gateway: { mode: "local", auth: { mode: "token", token: "synthetic-gateway-token" } },
            agents: {
              entries: { main: {} },
              defaults: {
                workspace: state.workspaceDir,
                skipBootstrap: true,
                model: provider.modelRef,
                models: {
                  [provider.modelRef]: { params: { transport: "sse", openaiWsWarmup: false } },
                },
              },
            },
            auth: {
              profiles: {
                [profileId]: { provider: provider.providerId, mode: params.mode },
                ...extraProfiles,
              },
            },
            models: {
              mode: "replace",
              catalogRefresh: { enabled: false },
              providers: {
                [provider.providerId]: {
                  ...providerWithoutInlineKey,
                  agentRuntime: { id: "openclaw" },
                  request: { allowPrivateNetwork: true },
                },
              },
            },
            plugins: { enabled: false, slots: { memory: "none" } },
            cron: { enabled: false },
            update: { checkOnStart: false },
          },
        });

        const agentId = `bot-${params.mode}-${params.location}`;
        const workspace = state.path(`${agentId}-workspace`);
        try {
          await server.startupSettled;

          if (params.missingSelectedSecret) {
            await expect(
              client.request<AgentsCreateResult>("agents.create", {
                agentId,
                name: "Unavailable Agent",
                workspace,
                onboarding: true,
              }),
            ).rejects.toThrow("secret reference was not materialized by the active runtime");
            expect(requests).toEqual([]);
            expect(getRuntimeConfig().agents?.entries).not.toHaveProperty(agentId);
            await expect(fs.access(workspace)).rejects.toMatchObject({ code: "ENOENT" });
            return;
          }

          const created = await client.request<AgentsCreateResult>("agents.create", {
            agentId,
            name: "Created Agent",
            workspace,
            onboarding: true,
          });
          expect(created, JSON.stringify(created)).toMatchObject({
            ok: true,
            agentId,
            onboarding: { status: "completed" },
          });
          expect(recoveryRestart).not.toHaveBeenCalled();
          onboardingSessionKey = created.onboarding!.sessionKey;
          // Pre-creation probe must have hit the real provider with the materialized shared secret.
          expect(requests.length).toBeGreaterThanOrEqual(1);
          expect(requests[0]).toEqual({
            method: "POST",
            url: "/v1/responses",
            auth: `Bearer ${expectedSecret}`,
          });
          expect(getRuntimeConfig().agents?.entries).toHaveProperty(agentId);

          // Wait for the detached onboarding intro turn started by agents.create to finish.
          await withinTest(introFinal.promise, params.signal);
          expect(requests.length).toBeGreaterThanOrEqual(2);
          expect(requests[1]).toEqual({
            method: "POST",
            url: "/v1/responses",
            auth: `Bearer ${expectedSecret}`,
          });

          // Send a real user chat turn on the newly created agent's session and wait for completion.
          const beforeTurn = requests.length;
          const runId = `turn-${randomUUID()}`;
          const sent = await client.request<{ runId?: string }>("chat.send", {
            sessionKey: onboardingSessionKey,
            message: "Reply with PONG",
            idempotencyKey: runId,
          });
          const terminal = await withinTest(
            client.request("agent.wait", { runId: sent.runId ?? runId, timeoutMs: 45_000 }),
            params.signal,
          );
          expect(terminal).toMatchObject({ status: "ok" });
          const turnRequests = requests.slice(beforeTurn);
          expect(turnRequests.length).toBeGreaterThanOrEqual(1);
          expect(turnRequests.at(-1)).toEqual({
            method: "POST",
            url: "/v1/responses",
            auth: `Bearer ${expectedSecret}`,
          });
        } finally {
          await disconnectGatewayClient(client);
          await server.close();
        }
      },
    );
  } finally {
    await Promise.allSettled(providerWork);
    await releaseListener();
    await claim.release();
  }
}

it.for([
  {
    name: "completes agents.create and a follow-up chat turn with a shared token SecretRef and ignores unselected broken shadowed shared refs (state-db)",
    label: "agents-create-shared-token-state-db",
    location: "state-db" as const,
    mode: "token" as const,
    includeUnavailableUnselected: true,
  },
  {
    name: "completes agents.create and a follow-up chat turn with a shared token SecretRef (legacy-main)",
    label: "agents-create-shared-token-legacy-main",
    location: "legacy-main" as const,
    mode: "token" as const,
  },
  {
    name: "completes agents.create and a follow-up chat turn with a shared api_key SecretRef (state-db)",
    label: "agents-create-shared-apikey-state-db",
    location: "state-db" as const,
    mode: "api_key" as const,
  },
  {
    name: "refuses agents.create when the selected shared token SecretRef is degraded/unavailable (state-db)",
    label: "agents-create-degraded-token-state-db",
    location: "state-db" as const,
    mode: "token" as const,
    missingSelectedSecret: true,
  },
])("$name", { timeout: 90_000 }, async (testCase, { signal }) => {
  await runIsolatedAgentsCreateCase({ ...testCase, signal });
});
