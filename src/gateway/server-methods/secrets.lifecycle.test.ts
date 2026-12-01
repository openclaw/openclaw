import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import * as questionDispatch from "../../agents/harness/gateway-question-dispatch.js";
import type { GatewayQuestionCall } from "../../agents/tools/gateway-question-lifecycle.js";
import * as gatewayTransport from "../../agents/tools/gateway.js";
import { createSecretsTool } from "../../agents/tools/secrets-tool.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import * as runRegistry from "../../infra/agent-run-registry.js";
import { readGatewayLockProcessNamespace } from "../../infra/gateway-lock-payload.js";
import { acquireGatewayLock } from "../../infra/gateway-lock.js";
import { gatewayOwnerPayload } from "../../infra/gateway-owner-payload.test-support.js";
import * as gatewayStateOwner from "../../infra/gateway-state-owner.js";
import * as secretRuntime from "../../secrets/runtime.js";
import * as secretStore from "../../secrets/store/secret-store.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import * as testState from "../../test-utils/openclaw-test-state.js";
import { createAgentRuntimeApprovalAuthorityValidator } from "../agent-runtime-approval-authority.js";
import { QuestionManager } from "../question-manager.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { createQuestionHandlers } from "./question.js";
import { createSecretsHandlers, createSecretStoreWriteService } from "./secrets.js";
import type { GatewayClient, RespondFn } from "./types.js";

afterEach(() => {
  secretRuntime.clearSecretsRuntimeSnapshot();
  vi.restoreAllMocks();
});

let handlers: ReturnType<typeof createSecretsHandlers>;
let reloadSecrets = vi.fn<Parameters<typeof createSecretsHandlers>[0]["reloadSecrets"]>();
let storeWriteService: ReturnType<typeof createSecretStoreWriteService>;
let log: { debug?: () => void };
let stateOwnerId: (() => string | undefined) | undefined;

async function invoke(
  method: string,
  params: Record<string, unknown>,
  client: GatewayClient | null = null,
) {
  const responses: Parameters<RespondFn>[] = [];
  await handlers[method]!({
    req: { type: "req", id: "store-rpc", method },
    params,
    client,
    respond: (...args) => {
      responses.push(args);
    },
    isWebchatConnect: () => false,
    context: createDirectChatContext({
      validateAgentRuntimeApprovalAuthority: createAgentRuntimeApprovalAuthorityValidator(),
    }),
  });
  return responses[0];
}

const resolveSecrets = async () => ({ assignments: [], diagnostics: [], inactiveRefPaths: [] });
const scope = { kind: "team" } as const;
const readSecret = (name: string) => secretStore.readSecretStoreValue({ scope, name });
const seedSecret = (name: string, value: string) =>
  secretStore.writeSecretStoreEntry({ scope, name, value, kind: "secret", updatedBy: "test" });

function withState(run: (state: testState.OpenClawTestState) => Promise<void>) {
  return testState.withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    setRuntimeConfigSnapshot({});
    reloadSecrets = vi.fn(async () => ({ warningCount: 0 }));
    log = {};
    stateOwnerId = undefined;
    storeWriteService = createSecretStoreWriteService({ reloadSecrets });
    handlers = createSecretsHandlers({
      reloadSecrets,
      resolveSecrets,
      storeWriteService,
      getStateOwnerId: () => stateOwnerId?.(),
      log,
    });
    await run(state);
  });
}

function claimRun(name: string) {
  const runId = `${name}-run`;
  const authority = runRegistry.claimAgentRunDelegatedAuthority({
    instanceId: `${name}-instance`,
    runId,
  });
  const identity = {
    kind: "agentRuntime" as const,
    agentId: "main",
    sessionKey: "agent:main:main",
    operationalRunInstance: authority.operationalRunInstance,
    delegatedAuthority: { kind: "local" as const, ...authority },
  };
  return {
    authority,
    identity,
    client: { internal: { agentRuntimeIdentity: identity } } as GatewayClient,
    close: () => {
      runRegistry.releaseAgentRunDelegatedAuthority(authority);
      runRegistry.clearAgentRunContext(runId);
    },
  };
}

describe("secret store mutation lifecycle", () => {
  it("rejects sentinel writes without replacing credentials", async () => {
    await withState(async () => {
      const name = "OPENCLAW_GATEWAY_TOKEN";
      const value = "synthetic-gateway-token";
      await seedSecret(name, value);

      expect(
        await invoke("secrets.store.set", {
          name,
          value: "__OPENCLAW_REDACTED__",
          kind: "secret",
        }),
      ).toMatchObject([
        false,
        undefined,
        { code: "INVALID_REQUEST", message: expect.stringContaining(name) },
      ]);
      expect(await readSecret(name)).toEqual({ ok: true, value });
      expect(reloadSecrets).not.toHaveBeenCalled();
    });
  });

  it("reports committed operator policy without secrets", async () => {
    await withState(async () => {
      const run = claimRun("tool");
      const client = {
        ...run.client,
        connect: { scopes: ["operator.admin"] },
      } as GatewayClient;
      const scheduler = createTestGatewayScheduler();
      const manager = new QuestionManager(scheduler);
      handlers = {
        ...createQuestionHandlers(manager, storeWriteService, scheduler),
        ...handlers,
      };
      try {
        const gatewayCall: GatewayQuestionCall = async (method, _options, params) => {
          const response = await invoke(method, params as Record<string, unknown>, client);
          if (!response?.[0]) {
            throw new Error("synthetic question RPC failed");
          }
          if (method === "question.request") {
            const { id } = response[1] as { id: string };
            expect(
              await invoke("question.resolve", {
                id,
                answers: { answers: { secret_value: ["test-secret-operator-only"] } },
                secretStoreAllowedHosts: ["approved.example.test"],
              }),
            ).toMatchObject([true, { status: "answered" }, undefined]);
          }
          return response[1];
        };
        vi.spyOn(gatewayTransport, "callGatewayTool").mockImplementation(gatewayCall);
        vi.spyOn(questionDispatch, "resolveAgentQuestionGatewayCall").mockReturnValue(gatewayCall);
        const tool = createSecretsTool({
          agentId: "main",
          sessionKey: "agent:main:main",
          runId: "tool-run",
        });
        const result = await tool.execute("policy-change", {
          action: "request",
          name: "APPROVED_POLICY_KEY",
          allowedHosts: ["proposed.example.test"],
        });
        expect(await secretStore.listSecretStoreEntries({ scope })).toMatchObject([
          { name: "APPROVED_POLICY_KEY", allowedHosts: ["approved.example.test"] },
        ]);
        expect(result.details).toEqual({
          status: "stored",
          name: "APPROVED_POLICY_KEY",
          kind: "secret",
          ref: { source: "store", provider: "default", id: "APPROVED_POLICY_KEY" },
          currentPolicy: { status: "available", allowedHosts: ["approved.example.test"] },
        });
        expect(JSON.stringify(result)).not.toContain("proposed.example.test");
        expect(JSON.stringify(result)).not.toContain("test-secret-operator-only");
      } finally {
        manager.close();
        await manager.drain();
        await scheduler.stop();
        run.close();
      }
    });
  });

  it.each(["api_key", "token"] as const)(
    "refreshes auth-profile %s refs on create, rotate, and delete",
    async (type) => {
      await withState(async (state) => {
        const name = "AUTH_PROFILE_ONLY_KEY";
        const ref = { source: "store", provider: "default", id: name } as const;
        const profileId = "custom:store";
        const store: AuthProfileStore = {
          version: 1,
          profiles: {
            [profileId]:
              type === "api_key"
                ? { type, provider: "custom", keyRef: ref }
                : { type, provider: "custom", tokenRef: ref },
          },
        };
        const runtimeOptions = {
          config: {},
          env: { OPENCLAW_STATE_DIR: state.stateDir },
          agentDirs: [state.agentDir()],
          includeConfigRefs: false,
          loadAuthStore: () => store,
          manifestRegistry: { plugins: [] },
          allowUnavailableSecretOwners: true,
        };
        secretRuntime.activateSecretsRuntimeSnapshot(
          await secretRuntime.prepareSecretsRuntimeSnapshot(runtimeOptions),
        );
        const currentCredential = () => {
          const profile =
            secretRuntime.getActiveSecretsRuntimeSnapshot()?.authStores[0]?.store.profiles[
              profileId
            ];
          return profile?.type === "api_key"
            ? profile.key
            : profile?.type === "token"
              ? profile.token
              : undefined;
        };
        const expectCold = () => {
          expect(currentCredential()).toBeUndefined();
          expect(secretRuntime.getActiveSecretsRuntimeSnapshot()?.degradedOwners).toMatchObject([
            { ownerKind: "account", degradationState: "cold" },
          ]);
        };
        expectCold();
        reloadSecrets.mockImplementation(
          async (options?: { forceColdRefKeys?: ReadonlySet<string> }) => {
            const snapshot = await secretRuntime.prepareSecretsRuntimeSnapshot({
              ...runtimeOptions,
              forceColdRefKeys: options?.forceColdRefKeys,
            });
            secretRuntime.activateSecretsRuntimeSnapshot(snapshot);
            return { warningCount: snapshot.warnings.length };
          },
        );
        for (const value of ["test-secret-created", "test-secret-rotated"]) {
          expect(await invoke("secrets.store.set", { name, value, kind: "secret" })).toMatchObject([
            true,
            { ok: true, reloaded: true },
          ]);
          expect(currentCredential()).toBe(value);
        }
        expect(reloadSecrets).toHaveBeenLastCalledWith({
          forceColdRefKeys: new Set([`store:default:${name}`]),
          joinInFlight: false,
        });
        expect(await invoke("secrets.store.delete", { name })).toMatchObject([
          true,
          { ok: true, reloaded: true },
        ]);
        expectCold();
        // Environment entries remain an operator-owned write path, and unrelated
        // names must not refresh every auth profile on the Gateway.
        expect(
          await invoke("secrets.store.set", {
            name: "UNRELATED_SETTING",
            value: "enabled",
            kind: "env",
          }),
        ).toMatchObject([true, { ok: true, reloaded: false }]);
        expect(reloadSecrets).toHaveBeenCalledTimes(3);
        expect(await readSecret("UNRELATED_SETTING")).toEqual({ ok: true, value: "enabled" });
      });
    },
  );

  it("imports mixed entries atomically, preserves existing protected kind and allowedHosts, and rejects bad batches or stale owners", async () => {
    await withState(async (state) => {
      const stateOwner = gatewayStateOwner.acquireGatewayStateOwner({
        databasePath: resolveOpenClawStateSqlitePath(state.env),
        payload: gatewayOwnerPayload(state, readGatewayLockProcessNamespace),
      });
      stateOwnerId = () => stateOwner.ownerId;
      await using _ = {
        [Symbol.asyncDispose]: () => state.restoreEnv().finally(stateOwner.release),
      };

      // Seed a custom-named protected secret whose name does not match sensitive-name heuristics.
      await secretStore.writeSecretStoreEntry({
        scope,
        name: "CUSTOM_HANDLE",
        value: "initial-protected-value",
        kind: "secret",
        allowedHosts: ["api.example.com", "uploads.example.com"],
        updatedBy: "test",
      });

      const captureSpy = vi.spyOn(gatewayStateOwner, "captureGatewayStateOwner");
      const listResponse = await invoke("secrets.store.list", {});
      expect(listResponse?.[0]).toBe(true);
      const listPayload = listResponse?.[1] as {
        entries: Array<{ name: string; kind: string; allowedHosts?: string[] }>;
        ownerId?: string;
      };
      expect(listPayload.ownerId).toBe(stateOwner.ownerId);
      expect(listPayload.ownerId).toBeTruthy();
      expect(captureSpy).not.toHaveBeenCalled();
      captureSpy.mockRestore();
      const ownerId = listPayload.ownerId!;

      // Re-importing CUSTOM_HANDLE with kind: "env" and inheritExistingKind: true keeps kind: "secret" and allowedHosts.
      expect(
        await invoke("secrets.store.import", {
          expectedOwnerId: ownerId,
          inheritExistingKind: true,
          entries: [
            { name: "CUSTOM_HANDLE", value: "rotated-protected-value", kind: "env" },
            { name: "NEW_API_KEY", value: "fresh-secret-value", kind: "secret" },
            { name: "PUBLIC_REGION", value: "eu-central-1", kind: "env" },
          ],
        }),
      ).toMatchObject([true, { ok: true, reloaded: false }]);

      const afterImport = await secretStore.listSecretStoreEntries({ scope });
      expect(afterImport.find((entry) => entry.name === "CUSTOM_HANDLE")).toMatchObject({
        kind: "secret",
        allowedHosts: ["api.example.com", "uploads.example.com"],
      });
      expect(afterImport.find((entry) => entry.name === "NEW_API_KEY")).toMatchObject({
        kind: "secret",
        allowedHosts: [],
      });
      expect(afterImport.find((entry) => entry.name === "PUBLIC_REGION")).toMatchObject({
        kind: "env",
        valuePreview: "eu-central-1",
      });
      expect(await readSecret("CUSTOM_HANDLE")).toEqual({
        ok: true,
        value: "rotated-protected-value",
      });

      // A rejected entry inside a batch writes 0 entries atomically.
      expect(
        await invoke("secrets.store.import", {
          expectedOwnerId: ownerId,
          inheritExistingKind: true,
          entries: [
            { name: "SHOULD_NOT_COMMIT", value: "must-roll-back", kind: "env" },
            { name: "CUSTOM_HANDLE", value: "", kind: "env" },
          ],
        }),
      ).toMatchObject([false, undefined, { code: "INVALID_REQUEST" }]);
      expect((await readSecret("SHOULD_NOT_COMMIT")).ok).toBe(false);
      expect(await readSecret("CUSTOM_HANDLE")).toEqual({
        ok: true,
        value: "rotated-protected-value",
      });

      // A mismatched expectedOwnerId is rejected with STATE_OWNER_CHANGED and writes 0 entries.
      expect(
        await invoke("secrets.store.import", {
          expectedOwnerId: "stale-owner-id",
          inheritExistingKind: true,
          entries: [{ name: "STALE_OWNER_KEY", value: "never-written", kind: "env" }],
        }),
      ).toMatchObject([
        false,
        undefined,
        {
          code: "UNAVAILABLE",
          details: { reason: "STATE_OWNER_CHANGED", mutationAccepted: false },
        },
      ]);
      expect((await readSecret("STALE_OWNER_KEY")).ok).toBe(false);

      // secrets.store.allowedHosts rejects a mismatched ownerId without changing hosts.
      expect(
        await invoke("secrets.store.allowedHosts", {
          expectedOwnerId: "stale-owner-id",
          name: "CUSTOM_HANDLE",
          allowedHosts: ["other.example.com"],
        }),
      ).toMatchObject([
        false,
        undefined,
        {
          code: "UNAVAILABLE",
          details: { reason: "STATE_OWNER_CHANGED", mutationAccepted: false },
        },
      ]);

      // secrets.store.allowedHosts updates hosts on an existing protected secret without changing its value.
      expect(
        await invoke("secrets.store.allowedHosts", {
          expectedOwnerId: ownerId,
          name: "CUSTOM_HANDLE",
          allowedHosts: ["hooks.example.com"],
        }),
      ).toMatchObject([true, { ok: true, reloaded: false }]);
      expect(
        (await secretStore.listSecretStoreEntries({ scope })).find(
          (entry) => entry.name === "CUSTOM_HANDLE",
        ),
      ).toMatchObject({ kind: "secret", allowedHosts: ["hooks.example.com"] });
      expect(await readSecret("CUSTOM_HANDLE")).toEqual({
        ok: true,
        value: "rotated-protected-value",
      });
    });
  });

  it("reads ownerId from the retained Gateway lock handle without request-time realpath probes and clears it on release", async () => {
    await withState(async (state) => {
      const lock = await acquireGatewayLock({
        env: state.env,
        allowInTests: true,
        timeoutMs: 0,
      });
      expect(lock).not.toBeNull();
      const retainedLock = lock!;
      expect(retainedLock.ownerId).toBeTruthy();
      stateOwnerId = () => retainedLock.ownerId;
      let released = false;
      try {
        // Warm SQLite once before verifying repeated list requests perform zero owner realpath probes.
        expect(await invoke("secrets.store.list", {})).toMatchObject([
          true,
          { entries: [], ownerId: retainedLock.ownerId },
        ]);
        const captureSpy = vi.spyOn(gatewayStateOwner, "captureGatewayStateOwner");
        const realpathSpy = vi.spyOn(fs, "realpathSync");
        const secondList = await invoke("secrets.store.list", {});
        expect(secondList).toMatchObject([true, { entries: [], ownerId: retainedLock.ownerId }]);
        expect(captureSpy).not.toHaveBeenCalled();
        expect(realpathSpy).not.toHaveBeenCalled();
        captureSpy.mockRestore();
        realpathSpy.mockRestore();

        await retainedLock.release();
        released = true;
        expect(retainedLock.ownerId).toBeUndefined();
        const afterRelease = await invoke("secrets.store.list", {});
        expect(afterRelease?.[0]).toBe(true);
        expect((afterRelease?.[1] as { ownerId?: string } | undefined)?.ownerId).toBeUndefined();
      } finally {
        if (!released) {
          await retainedLock.release();
        }
      }
    });
  });
});
