import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_IDS,
} from "../../../packages/gateway-protocol/src/client-info.js";
import type { SecretsStoreListResult } from "../../../packages/gateway-protocol/src/index.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import * as questionDispatch from "../../agents/harness/gateway-question-dispatch.js";
import type { GatewayQuestionCall } from "../../agents/tools/gateway-question-lifecycle.js";
import * as gatewayTransport from "../../agents/tools/gateway.js";
import { createSecretsTool } from "../../agents/tools/secrets-tool.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import * as runRegistry from "../../infra/agent-run-registry.js";
import { acquireGatewayLock } from "../../infra/gateway-lock.js";
import { captureGatewayStateOwner } from "../../infra/gateway-state-owner.js";
import * as secretRuntime from "../../secrets/runtime.js";
import * as secretStore from "../../secrets/store/secret-store.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import * as testState from "../../test-utils/openclaw-test-state.js";
import { createAgentRuntimeApprovalAuthorityValidator } from "../agent-runtime-approval-authority.js";
import { QuestionManager } from "../question-manager.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { makeGatewayClient } from "../server-request-context.test-support.js";
import { createQuestionHandlers } from "./question.js";
import { createSecretsHandlers, createSecretStoreWriteService } from "./secrets.js";
import type { GatewayClient, GatewayRequestHandlerOptions, RespondFn } from "./types.js";

afterEach(() => {
  secretRuntime.clearSecretsRuntimeSnapshot();
  vi.restoreAllMocks();
});

let handlers: ReturnType<typeof createSecretsHandlers>;
let reloadSecrets = vi.fn<Parameters<typeof createSecretsHandlers>[0]["reloadSecrets"]>();
let storeWriteService: ReturnType<typeof createSecretStoreWriteService>;
let log: { debug?: () => void };

async function invoke(
  method: string,
  params: Record<string, unknown>,
  client: GatewayClient | null = null,
  guards: Pick<
    GatewayRequestHandlerOptions,
    "sessionMutationCommitGuard" | "hasCurrentClientAuthority"
  > = {},
) {
  const responses: Parameters<RespondFn>[] = [];
  await handlers[method]!({
    ...guards,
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
  return expectDefined(responses[0], `${method} response`);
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
    storeWriteService = createSecretStoreWriteService({ reloadSecrets });
    handlers = createSecretsHandlers({
      reloadSecrets,
      resolveSecrets,
      storeWriteService,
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
  it("sets injection through set and the listed owner's injection method", async () => {
    await withState(async (state) => {
      const lock = await acquireGatewayLock({ allowInTests: true, timeoutMs: 0 });
      const owner = captureGatewayStateOwner(state.statePath("state", "openclaw.sqlite"));
      const ownerId = owner?.ownerId;
      if (!ownerId || !lock) {
        throw new Error("Test Gateway did not acquire state custody");
      }
      handlers = createSecretsHandlers({
        getSecretsStoreOwnerId: owner.currentOwnerId,
        reloadSecrets,
        resolveSecrets,
        storeWriteService,
      });
      const reader = makeGatewayClient({
        connId: "secrets-injection-reader",
        clientId: GATEWAY_CLIENT_IDS.CONTROL_UI,
        scopes: ["operator.admin"],
        caps: [GATEWAY_CLIENT_CAPS.SECRET_STORE_INJECTION],
      });
      const injections = async () => {
        const [, inventory] = await invoke("secrets.store.list", {}, reader);
        return (inventory as SecretsStoreListResult).entries.map(({ name, injection }) => [
          name,
          injection,
        ]);
      };
      try {
        await invoke("secrets.store.set", { name: "PLAIN_REGION", value: "eu", kind: "env" });
        await invoke("secrets.store.set", {
          name: "SHARED_REGION",
          value: "eu",
          kind: "env",
          injection: "always",
        });
        expect(await injections()).toEqual([
          ["PLAIN_REGION", "on-request"],
          ["SHARED_REGION", "always"],
        ]);
        const [, plain] = await invoke("secrets.store.list", {});
        for (const entry of (plain as SecretsStoreListResult).entries) {
          expect(entry).not.toHaveProperty("injection");
        }
        const edit = { name: "PLAIN_REGION", injection: "always", expectedOwnerId: ownerId };
        expect(
          await invoke("secrets.store.injection", { ...edit, expectedOwnerId: "retired-owner" }),
        ).toMatchObject([false, undefined, { details: { reason: "STATE_OWNER_CHANGED" } }]);
        expect(await invoke("secrets.store.injection", edit)).toMatchObject([true, { ok: true }]);
        expect(await invoke("secrets.store.injection", { ...edit, name: "MISSING" })).toMatchObject(
          [false, undefined, { code: "INVALID_REQUEST" }],
        );
        expect(await injections()).toEqual([
          ["PLAIN_REGION", "always"],
          ["SHARED_REGION", "always"],
        ]);
        // Hosts travel in the same write: a refused host change leaves the injection alone.
        const hosts = ["api.example.test"];
        expect(
          await invoke("secrets.store.injection", {
            ...edit,
            injection: "on-request",
            allowedHosts: hosts,
          }),
        ).toMatchObject([false, undefined, { code: "INVALID_REQUEST" }]);
        await invoke("secrets.store.set", { name: "BOTH_KEY", value: "k", kind: "secret" });
        const both = { ...edit, name: "BOTH_KEY", injection: "always", allowedHosts: hosts };
        expect(await invoke("secrets.store.injection", both)).toMatchObject([true, { ok: true }]);
        const [, listed] = await invoke("secrets.store.list", {}, reader);
        expect((listed as SecretsStoreListResult).entries).toMatchObject([
          { name: "BOTH_KEY", injection: "always", allowedHosts: hosts },
          { name: "PLAIN_REGION", injection: "always" },
          { name: "SHARED_REGION", injection: "always" },
        ]);
      } finally {
        await lock.release();
      }
    });
  });

  it("binds host edits to the listed owner and row without replacing the protected value", async () => {
    await withState(async (state) => {
      const lock = await acquireGatewayLock({ allowInTests: true, timeoutMs: 0 });
      const owner = captureGatewayStateOwner(state.statePath("state", "openclaw.sqlite"));
      expect(owner?.role).toBe("gateway");
      const ownerId = owner?.ownerId;
      if (!ownerId || !lock) {
        throw new Error("Test Gateway did not acquire state custody");
      }
      const name = "PARTNER_KEY";
      const value = "synthetic-partner-key\nsecond-line";
      const currentOwnerId = vi.fn(owner.currentOwnerId);
      handlers = createSecretsHandlers({
        getSecretsStoreOwnerId: currentOwnerId,
        reloadSecrets,
        resolveSecrets,
        storeWriteService,
      });
      try {
        await secretStore.writeSecretStoreEntry({
          scope,
          name,
          value,
          kind: "secret",
          allowedHosts: ["old.example.test"],
          updatedBy: "test",
        });
        const client = makeGatewayClient({
          connId: "secrets-editor",
          clientId: GATEWAY_CLIENT_IDS.CONTROL_UI,
          scopes: ["operator.admin"],
          caps: [GATEWAY_CLIENT_CAPS.SECRET_STORE_OWNER],
        });
        const [listed, inventory] = await invoke("secrets.store.list", {}, client);
        expect(listed).toBe(true);
        expect(inventory).toMatchObject({ ownerId });
        const { entries } = inventory as SecretsStoreListResult;
        expect(await invoke("secrets.store.list", {})).toEqual([true, { entries }]);
        const entry = entries.find((item) => item.name === name);
        if (entry?.kind !== "secret") {
          throw new Error("Test secret was missing from the inventory");
        }
        expect(entry).not.toHaveProperty("value");
        const expectedEntry = {
          createdAtMs: entry.createdAtMs,
          updatedAtMs: entry.updatedAtMs,
          allowedHosts: entry.allowedHosts ?? [],
        };
        const edit = {
          name,
          expectedOwnerId: ownerId,
          expectedEntry,
          allowedHosts: ["new.example.test"],
        };
        const guards = {
          sessionMutationCommitGuard: vi.fn<() => void>(),
          hasCurrentClientAuthority: vi.fn(() => true),
        };
        const save = (params = edit) => invoke("secrets.store.allowedHosts", params, null, guards);
        expect(await save({ ...edit, expectedOwnerId: "retired-owner" })).toMatchObject([
          false,
          undefined,
          { details: { reason: "STATE_OWNER_CHANGED" } },
        ]);
        expect(guards.sessionMutationCommitGuard).not.toHaveBeenCalled();

        currentOwnerId.mockReturnValueOnce(undefined);
        expect(await invoke("secrets.store.allowedHosts", edit)).toMatchObject([
          false,
          undefined,
          { details: { reason: "STATE_OWNER_CHANGED", mutationAccepted: false } },
        ]);

        expect(
          await invoke("secrets.store.allowedHosts", {
            ...edit,
            expectedEntry: { ...expectedEntry, allowedHosts: [] },
          }),
        ).toMatchObject([
          false,
          undefined,
          { code: "INVALID_REQUEST", message: expect.stringContaining("changed") },
        ]);
        guards.sessionMutationCommitGuard.mockImplementationOnce(() => {
          throw new Error("Request retired");
        });
        expect(await save()).toMatchObject([false, undefined, { code: "UNAVAILABLE" }]);
        expect((await invoke("secrets.store.list", {}))[1]).toMatchObject({
          entries: [{ name, allowedHosts: expectedEntry.allowedHosts }],
        });
        expect(await save()).toEqual([true, { ok: true, reloaded: false }]);
        expect(guards.hasCurrentClientAuthority).not.toHaveBeenCalled();
        expect(await readSecret(name)).toEqual({ ok: true, value });
        expect((await invoke("secrets.store.list", {}))[1]).toMatchObject({
          entries: [{ name, kind: "secret", allowedHosts: ["new.example.test"] }],
        });
        expect(
          await invoke("secrets.store.allowedHosts", { ...edit, allowedHosts: [] }),
        ).toMatchObject([
          false,
          undefined,
          { code: "INVALID_REQUEST", message: expect.stringContaining("changed") },
        ]);
        await secretStore.deleteSecretStoreEntry({ scope, name });
        expect(await invoke("secrets.store.allowedHosts", edit)).toMatchObject([
          false,
          undefined,
          { code: "INVALID_REQUEST" },
        ]);
      } finally {
        await lock.release();
      }
      expect(owner.currentOwnerId()).toBeUndefined();
    });
  });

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
      // The mocked transport below skips the capability the real one declares for the list.
      const client = {
        ...run.client,
        connect: {
          scopes: ["operator.admin"],
          caps: [GATEWAY_CLIENT_CAPS.SECRET_STORE_INJECTION],
        },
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
          if (!response[0]) {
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
          currentPolicy: {
            status: "available",
            allowedHosts: ["approved.example.test"],
            injection: "on-request",
          },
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
});
