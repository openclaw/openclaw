import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { ErrorCodes } from "../../../packages/gateway-protocol/src/index.js";
import { SHARED_AUTH_STORE_STATE_KEY } from "../../agents/auth-profiles/path-resolve.js";
import { loadPersistedAuthProfileStore } from "../../agents/auth-profiles/persisted.js";
import { writePersistedAuthProfileStoreRaw } from "../../agents/auth-profiles/sqlite.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { buildEmbeddedRunnerAssistant } from "../../agents/test-helpers/embedded-agent-runner-e2e-fixtures.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  clearProviderRateLimitGates,
  createProviderRateLimitRequest,
  getProviderRateLimitState,
  waitForOrdinaryProviderSend,
} from "../../llm/provider-rate-limit.js";
import { getActiveSecretsRuntimeSnapshot } from "../../secrets/runtime.js";
import { mintSecretSentinel } from "../../secrets/sentinel.js";
import { writeConfigMachineState } from "../../state/config-machine-state-write.js";
import { runOpenClawStateWriteTransaction } from "../../state/openclaw-state-db.js";
import { modelsAuthRefreshHandlers } from "./models-auth-refresh.js";
import type { ModelAuthStatusResult } from "./models-auth-status.types.js";
import {
  connectModelsReader,
  createModelsTestState,
  modelsTestConfig,
  startModelsGateway,
  writeAuthStoreExternally,
} from "./models-integration.test-support.js";
import type { GatewayRequestContext } from "./types.js";

const authStoreOwner = vi.hoisted(() => ({ hideLocalIds: false }));

vi.mock("../../agents/auth-profiles/store-runtime.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../agents/auth-profiles/store-runtime.js")>();
  return {
    ...actual,
    ensureAuthProfileStoreAsync: async (
      ...args: Parameters<typeof actual.ensureAuthProfileStoreAsync>
    ) => {
      const store = await actual.ensureAuthProfileStoreAsync(...args);
      if (!authStoreOwner.hideLocalIds) {
        return store;
      }
      const { runtimeLocalProfileIds: _hidden, ...withoutOwnership } = store as typeof store & {
        runtimeLocalProfileIds?: string[];
      };
      return withoutOwnership;
    },
  };
});

function tokenStore(provider: string, profile: string): AuthProfileStore {
  return {
    version: 1,
    profiles: { [`${provider}:${profile}`]: { type: "token", provider, token: "synthetic-token" } },
  };
}

async function refresh(
  client: Awaited<ReturnType<typeof startModelsGateway>>["client"],
  operation: "login" | "logout",
  profileId?: string,
) {
  await expect(
    client.request("models.authRefresh", { agentId: "main", operation }),
  ).resolves.toEqual({
    refreshed: true,
  });
  if (profileId) {
    const { providers } = await client.request<ModelAuthStatusResult>("models.authStatus", {
      agentId: "main",
    });
    expect(
      providers.find(({ provider }) => provider === profileId.split(":")[0])?.profiles,
    ).toContainEqual(expect.objectContaining({ profileId }));
  }
}

it("clears transient cooldowns on refresh when clearTransientCooldowns is set for both shared and local stores", async () => {
  await using state = await createModelsTestState("models-auth-refresh-cooldown");
  const token = "auth-refresh-cooldown-token";
  const cfg = modelsTestConfig(state, token);
  await state.writeConfig(cfg);
  await using gateway = await startModelsGateway(state, cfg, token);
  await gateway.server.startupSettled;
  const { client } = gateway;

  writeConfigMachineState(SHARED_AUTH_STORE_STATE_KEY, { location: "state-db" });
  const sharedProfileId = "shared-provider:key";
  const sharedStore: AuthProfileStore = {
    version: 1,
    profiles: {
      [sharedProfileId]: { type: "token", provider: "shared-provider", token: "shared-tok" },
    },
    usageStats: {
      [sharedProfileId]: {
        cooldownUntil: Date.now() + 60_000,
        cooldownReason: "rate_limit",
        errorCount: 2,
        disabledUntil: Date.now() + 60_000,
        disabledReason: "billing",
      },
    },
  };
  runOpenClawStateWriteTransaction((database) => {
    writePersistedAuthProfileStoreRaw(sharedStore, undefined, database);
  });

  const localProfileId = "local-provider:key";
  const localStore: AuthProfileStore = {
    version: 1,
    profiles: { [localProfileId]: { type: "token", provider: "local-provider", token: "tok" } },
    usageStats: {
      [localProfileId]: {
        cooldownUntil: Date.now() + 60_000,
        cooldownReason: "rate_limit",
        errorCount: 2,
        failureCounts: { timeout: 1 },
        disabledUntil: Date.now() + 60_000,
        disabledReason: "billing",
      },
    },
  };
  await state.writeAuthProfiles(localStore);
  const limitedModel = {
    id: "m1",
    provider: "local-provider",
    baseUrl: "https://rate-limit-proof.invalid/v1",
  };
  createProviderRateLimitRequest(limitedModel, { apiKey: "tok" }).observe?.(
    buildEmbeddedRunnerAssistant({
      stopReason: "error",
      errorMessage: "429 Too Many Requests; Retry-After: 3600 seconds",
    }),
  );
  expect(getProviderRateLimitState(limitedModel, { apiKey: "tok" })).toBeDefined();

  const otherModel = {
    id: "m2",
    provider: "other-provider",
    baseUrl: "https://rate-limit-other.invalid/v1",
  };
  const otherWait = new AbortController();
  const other = createProviderRateLimitRequest(otherModel, {
    apiKey: "other-tok",
    maxRetryDelayMs: 0,
    signal: otherWait.signal,
  });
  other.observe?.(
    buildEmbeddedRunnerAssistant({
      stopReason: "error",
      errorMessage: "429 Too Many Requests; Retry-After: 3600 seconds",
    }),
  );
  let otherReleased = false;
  const otherSettled = other.wait().then(
    () => {
      otherReleased = true;
    },
    () => {},
  );

  await expect(
    client.request("models.authRefresh", { agentId: "main", operation: "update" }),
  ).resolves.toEqual({ refreshed: true });
  let localPersisted = loadPersistedAuthProfileStore(state.agentDir());
  expect(localPersisted?.usageStats?.[localProfileId]?.cooldownReason).toBe("rate_limit");
  expect(getProviderRateLimitState(limitedModel, { apiKey: "tok" })).toBeDefined();

  await expect(
    client.request("models.authRefresh", {
      agentId: "main",
      operation: "update",
      clearTransientCooldowns: true,
    }),
  ).resolves.toEqual({ refreshed: true });

  localPersisted = loadPersistedAuthProfileStore(state.agentDir());
  expect(localPersisted?.usageStats?.[localProfileId]?.cooldownReason).toBeUndefined();
  expect(localPersisted?.usageStats?.[localProfileId]?.cooldownUntil).toBeUndefined();
  expect(getProviderRateLimitState(limitedModel, { apiKey: "tok" })).toBeUndefined();
  expect(localPersisted?.usageStats?.[localProfileId]?.disabledReason).toBe("billing");
  expect(getProviderRateLimitState(otherModel, { apiKey: "other-tok" })).toBeDefined();
  expect(otherReleased).toBe(false);
  otherWait.abort();
  await otherSettled;

  const sharedPersisted = runOpenClawStateWriteTransaction((database) =>
    loadPersistedAuthProfileStore(undefined, { database }),
  );
  expect(sharedPersisted?.usageStats?.[sharedProfileId]?.cooldownReason).toBeUndefined();
  expect(sharedPersisted?.usageStats?.[sharedProfileId]?.cooldownUntil).toBeUndefined();
  expect(sharedPersisted?.usageStats?.[sharedProfileId]?.disabledReason).toBe("billing");
});

it("does not clear cooldowns or gates for a request that already ended", async () => {
  await using state = await createModelsTestState("models-auth-refresh-ended");
  const cfg = modelsTestConfig(state, "auth-refresh-ended-token");
  await state.writeConfig(cfg);
  const profileId = "ended-provider:key";
  await state.writeAuthProfiles({
    version: 1,
    profiles: { [profileId]: { type: "token", provider: "ended-provider", token: "ended-tok" } },
    usageStats: {
      [profileId]: { cooldownUntil: Date.now() + 60_000, cooldownReason: "rate_limit" },
    },
  });
  const model = {
    id: "m1",
    provider: "ended-provider",
    baseUrl: "https://rate-limit-ended.invalid/v1",
  };
  createProviderRateLimitRequest(model, { apiKey: "ended-tok" }).observe?.(
    buildEmbeddedRunnerAssistant({
      stopReason: "error",
      errorMessage: "429 Too Many Requests; Retry-After: 3600 seconds",
    }),
  );

  const ended = new AbortController();
  ended.abort();
  const respond = vi.fn();
  await modelsAuthRefreshHandlers["models.authRefresh"]?.({
    req: { type: "req", id: "ended", method: "models.authRefresh" },
    params: { agentId: "main", operation: "update", clearTransientCooldowns: true },
    client: null,
    isWebchatConnect: () => false,
    signal: ended.signal,
    respond,
    context: { getRuntimeConfig: () => cfg } as GatewayRequestContext,
  });

  expect(respond).toHaveBeenCalledWith(false, undefined, expect.anything());
  expect(
    loadPersistedAuthProfileStore(state.agentDir())?.usageStats?.[profileId]?.cooldownReason,
  ).toBe("rate_limit");
  expect(getProviderRateLimitState(model, { apiKey: "ended-tok" })).toBeDefined();
});

async function startGateway(
  name: string,
  overrides: Partial<OpenClawConfig> = {},
  env: Record<string, string> = {},
) {
  const state = await createModelsTestState(name, { env });
  const token = `${name}-token`;
  const cfg = { ...modelsTestConfig(state, token), ...overrides };
  await state.writeConfig(cfg);
  const gateway = await startModelsGateway(state, cfg, token);
  await gateway.server.startupSettled;
  return {
    state,
    cfg,
    publish: () =>
      gateway.client.request("models.authRefresh", { agentId: "main", operation: "update" }),
    flaggedRefresh: () =>
      gateway.client.request("models.authRefresh", {
        agentId: "main",
        operation: "update",
        clearTransientCooldowns: true,
      }),
    async [Symbol.asyncDispose]() {
      await gateway[Symbol.asyncDispose]();
      await state[Symbol.asyncDispose]();
    },
  };
}

function limit(provider: string, apiKey: string, errorMessage = "429; Retry-After: 3600 seconds") {
  const model = { id: "m1", provider, baseUrl: `https://${provider}.invalid/v1` };
  const request = createProviderRateLimitRequest(model, { apiKey, maxRetryDelayMs: 0 });
  request.observe?.(buildEmbeddedRunnerAssistant({ stopReason: "error", errorMessage }));
  return {
    held: () => getProviderRateLimitState(model, { apiKey }) !== undefined,
    send: () => createProviderRateLimitRequest(model, { apiKey, maxRetryDelayMs: 0 }).wait(),
  };
}

function writeSharedStore(store: AuthProfileStore) {
  writeConfigMachineState(SHARED_AUTH_STORE_STATE_KEY, { location: "state-db" });
  runOpenClawStateWriteTransaction((database) => {
    writePersistedAuthProfileStoreRaw(store, undefined, database);
  });
}

const readSharedStore = () =>
  runOpenClawStateWriteTransaction((database) =>
    loadPersistedAuthProfileStore(undefined, { database }),
  );

const rateLimited = () => ({
  cooldownUntil: Date.now() + 60_000,
  cooldownReason: "rate_limit" as const,
});

it("releases config and env keys that have no recorded failure", async () => {
  vi.stubEnv("OPENAI_API_KEY", "env-only-key");
  await using gateway = await startGateway("models-auth-refresh-inline", {
    models: {
      providers: {
        "inline-provider": {
          baseUrl: "https://inline-provider.invalid/v1",
          apiKey: "inline-key",
          models: [],
        },
      },
    },
  });
  const configured = limit("inline-provider", "inline-key");
  const environment = limit("openai", "env-only-key");
  const sealed = limit("inline-provider", mintSecretSentinel("inline-key", { label: "test" }));
  const stranger = limit("inline-provider-other", "someone-else");
  const sameKeyOtherProvider = limit("inline-provider-other", "inline-key");

  await expect(gateway.flaggedRefresh()).resolves.toEqual({ refreshed: true });

  expect(configured.held()).toBe(false);
  expect(environment.held()).toBe(false);
  expect(sealed.held()).toBe(false);
  expect(stranger.held()).toBe(true);
  expect(sameKeyOtherProvider.held()).toBe(true);
  vi.unstubAllEnvs();
});

it("keeps shared limits and lets the limiter pace a released queue", async () => {
  await using gateway = await startGateway("models-auth-refresh-shared-floor");
  await gateway.state.writeAuthProfiles({
    version: 1,
    profiles: {
      "floor-org:key": { type: "token", provider: "floor-org", token: "org-tok" },
      "floor-queue:key": { type: "token", provider: "floor-queue", token: "queue-tok" },
    },
  });
  const organization = limit(
    "floor-org",
    "org-tok",
    "429 Rate limit reached for m1 in organization org-proof on tokens per min. Retry-After: 3600 seconds",
  );
  const own = limit("floor-queue", "queue-tok");
  let organizationSent = false;
  const organizationSend = organization.send().then(
    () => {
      organizationSent = true;
    },
    () => {},
  );
  const sentAt: number[] = [];
  const sends = [own.send(), own.send()].map((send) =>
    send.then(() => sentAt.push(performance.now())),
  );

  await gateway.flaggedRefresh();
  await Promise.all(sends);

  expect(sentAt[1]! - sentAt[0]!).toBeGreaterThanOrEqual(90);
  expect(organization.held()).toBe(true);
  expect(organizationSent).toBe(false);
  void organizationSend;
});

it("paces a transport resend behind the queue a flagged refresh is draining", async () => {
  await using gateway = await startGateway("models-auth-refresh-physical-resend");
  await gateway.state.writeAuthProfiles({
    version: 1,
    profiles: { "resend-queue:key": { type: "token", provider: "resend-queue", token: "tok" } },
  });
  const own = limit("resend-queue", "tok");
  const sentAt: number[] = [];
  const sends = [own.send(), own.send()].map((send) =>
    send.then(() => sentAt.push(performance.now())),
  );

  await gateway.flaggedRefresh();
  const resend = waitForOrdinaryProviderSend(
    { id: "m1", provider: "resend-queue", baseUrl: "https://resend-queue.invalid/v1" },
    { authorization: "Bearer tok" },
    undefined,
    undefined,
  );
  sends.push((resend ?? Promise.resolve()).then(() => sentAt.push(performance.now())));
  await Promise.all(sends);

  sentAt.sort((a, b) => a - b);
  expect(sentAt[1]! - sentAt[0]!).toBeGreaterThanOrEqual(90);
  expect(sentAt[2]! - sentAt[1]!).toBeGreaterThanOrEqual(90);
});

it("admits a first send once and keeps a real resend behind the queue", async () => {
  await using gateway = await startGateway("models-auth-refresh-first-send");
  await gateway.state.writeAuthProfiles({
    version: 1,
    profiles: { "first-send:key": { type: "token", provider: "first-send", token: "tok" } },
  });
  const model = { id: "m1", provider: "first-send", baseUrl: "https://first-send.invalid/v1" };
  const headers = { authorization: "Bearer tok" };
  const own = limit("first-send", "tok");
  const sent: string[] = [];
  const admittedSend = (name: string) => {
    const request = createProviderRateLimitRequest(model, { apiKey: "tok", maxRetryDelayMs: 0 });
    return request.wait().then(() =>
      request.runWithSendLimit(async () => {
        await waitForOrdinaryProviderSend(model, headers, undefined, undefined);
        sent.push(name);
        await waitForOrdinaryProviderSend(model, headers, undefined, undefined);
        sent.push(`${name}-resend`);
      }),
    );
  };
  const pending = [
    own.send().then(() => sent.push("A")),
    own.send().then(() => sent.push("B")),
    admittedSend("S"),
    own.send().then(() => sent.push("C")),
  ];

  await gateway.flaggedRefresh();
  await Promise.all(pending);

  expect(sent).toEqual(["A", "B", "S", "C", "S-resend"]);
});

it("keeps the reserved pacing slot through a second flagged refresh", async () => {
  await using gateway = await startGateway("models-auth-refresh-reserved-slot");
  await gateway.state.writeAuthProfiles({
    version: 1,
    profiles: { "reserved-slot:key": { type: "token", provider: "reserved-slot", token: "tok" } },
  });
  const own = limit("reserved-slot", "tok");
  const sentAt: number[] = [];
  const sends = [own.send(), own.send()].map((send) =>
    send.then(() => sentAt.push(performance.now())),
  );

  await gateway.flaggedRefresh();
  await Promise.all(sends);
  clearProviderRateLimitGates([{ provider: "reserved-slot", credential: "tok" }]);
  await own.send();

  expect(performance.now() - sentAt[1]!).toBeGreaterThanOrEqual(90);
});

it("keeps a saved known shared limit through a flagged refresh", async () => {
  await using gateway = await startGateway("models-auth-refresh-saved-floor");
  const at = Date.now() + 3_600_000;
  const floor = { cooldownUntil: at, cooldownReason: "rate_limit" as const };
  writeSharedStore({
    version: 1,
    profiles: {
      "saved-floor:shared": { type: "token", provider: "saved-floor", token: "floor-tok" },
      "saved-floor:model": { type: "token", provider: "saved-floor", token: "model-tok" },
    },
    usageStats: {
      "saved-floor:shared": { ...floor, rateLimitReset: { at } },
      "saved-floor:model": { ...floor, cooldownModel: "m1", rateLimitReset: { at, model: "m1" } },
    },
  });
  await gateway.publish();

  await expect(gateway.flaggedRefresh()).resolves.toEqual({ refreshed: true });

  const shared = readSharedStore();
  expect(shared?.usageStats?.["saved-floor:shared"]).toMatchObject({
    ...floor,
    rateLimitReset: { at },
  });
  expect(shared?.usageStats?.["saved-floor:model"]?.cooldownReason).toBeUndefined();
});

it("leaves shared accounts outside the agent's auth order cooled down", async () => {
  await using gateway = await startGateway("models-auth-refresh-scope", {
    auth: { order: { scoped: ["scoped:mine"] } },
  });
  writeSharedStore({
    version: 1,
    profiles: {
      "scoped:mine": { type: "token", provider: "scoped", token: "mine-tok" },
      "scoped:theirs": { type: "token", provider: "scoped", token: "theirs-tok" },
      "shadowed:key": { type: "token", provider: "shadowed", token: "shared-shadowed-tok" },
    },
    usageStats: {
      "scoped:mine": rateLimited(),
      "scoped:theirs": rateLimited(),
      "shadowed:key": rateLimited(),
    },
  });
  await gateway.state.writeAuthProfiles({
    version: 1,
    profiles: { "shadowed:key": { type: "token", provider: "shadowed", token: "local-tok" } },
  });
  const theirs = limit("scoped", "theirs-tok");
  await gateway.publish();

  await expect(gateway.flaggedRefresh()).resolves.toEqual({ refreshed: true });

  const shared = readSharedStore();
  expect(shared?.usageStats?.["scoped:mine"]?.cooldownReason).toBeUndefined();
  expect(shared?.usageStats?.["scoped:theirs"]?.cooldownReason).toBe("rate_limit");
  expect(shared?.usageStats?.["shadowed:key"]?.cooldownReason).toBe("rate_limit");
  expect(theirs.held()).toBe(true);
});

it("selects by the agent's saved auth order when it differs from the shared order", async () => {
  await using gateway = await startGateway("models-auth-refresh-saved-order");
  writeSharedStore({
    version: 1,
    profiles: { "ordered:b": { type: "token", provider: "ordered", token: "b-tok" } },
    order: { ordered: ["ordered:b"] },
    usageStats: { "ordered:b": rateLimited() },
  });
  await gateway.state.writeAuthProfiles({
    version: 1,
    profiles: { "ordered:a": { type: "token", provider: "ordered", token: "a-tok" } },
    order: { ordered: ["ordered:a"] },
  });
  const accountB = limit("ordered", "b-tok");
  await gateway.publish();

  await expect(gateway.flaggedRefresh()).resolves.toEqual({ refreshed: true });

  expect(readSharedStore()?.usageStats?.["ordered:b"]?.cooldownReason).toBe("rate_limit");
  expect(accountB.held()).toBe(true);
});

it("releases the gate of a routed model whose saved key lives under the route's provider", async () => {
  await using gateway = await startGateway(
    "models-auth-refresh-routed",
    {
      plugins: { enabled: true, allow: ["arcee"] },
      models: {
        providers: {
          arcee: {
            baseUrl: "https://openrouter.ai/api/v1",
            models: [],
          },
        },
      },
    },
    { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "0" },
  );
  writeSharedStore({
    version: 1,
    profiles: {
      "openrouter:default": { type: "token", provider: "openrouter", token: "route-key" },
    },
  });
  const routed = limit("arcee", "route-key");
  const unrelated = limit("unrelated-route", "route-key");
  await gateway.publish();

  await expect(gateway.flaggedRefresh()).resolves.toEqual({ refreshed: true });

  expect(routed.held()).toBe(false);
  expect(unrelated.held()).toBe(true);
});

it("reports the committed shared reset when the agent store write fails", async () => {
  await using gateway = await startGateway("models-auth-refresh-partial");
  writeSharedStore({
    version: 1,
    profiles: { "partial:shared": { type: "token", provider: "partial", token: "shared-tok" } },
    usageStats: { "partial:shared": rateLimited() },
  });
  const databasePath = await gateway.state.writeAuthProfiles({
    version: 1,
    profiles: { "partial:local": { type: "token", provider: "partial", token: "local-tok" } },
    usageStats: { "partial:local": rateLimited() },
  });
  await gateway.publish();
  const database = new DatabaseSync(databasePath);
  for (const { name } of database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'auth%'")
    .all() as { name: string }[]) {
    for (const action of ["INSERT", "UPDATE", "DELETE"]) {
      database.exec(
        `CREATE TRIGGER reject_${action}_${name} BEFORE ${action} ON ${name} BEGIN SELECT RAISE(ABORT, 'proof'); END`,
      );
    }
  }
  database.close();
  const local = limit("partial", "local-tok");

  await expect(gateway.flaggedRefresh()).rejects.toThrow(
    "Shared auth store cooldowns were cleared",
  );
  expect(readSharedStore()?.usageStats?.["partial:shared"]?.cooldownReason).toBeUndefined();
  expect(local.held()).toBe(true);
});

it("reports unavailable and changes nothing when the agent's auth store ownership is unknown", async () => {
  await using gateway = await startGateway("models-auth-refresh-unowned");
  writeSharedStore({
    version: 1,
    profiles: { "unowned:shared": { type: "token", provider: "unowned", token: "shared-tok" } },
    usageStats: { "unowned:shared": rateLimited() },
  });
  await gateway.state.writeAuthProfiles({
    version: 1,
    profiles: { "unowned:local": { type: "token", provider: "unowned", token: "local-tok" } },
    usageStats: { "unowned:local": rateLimited() },
  });
  await gateway.publish();
  const local = limit("unowned", "local-tok");
  const respond = vi.fn();

  authStoreOwner.hideLocalIds = true;
  try {
    await modelsAuthRefreshHandlers["models.authRefresh"]?.({
      req: { type: "req", id: "unowned", method: "models.authRefresh" },
      params: { agentId: "main", operation: "update", clearTransientCooldowns: true },
      client: null,
      isWebchatConnect: () => false,
      respond,
      context: { getRuntimeConfig: () => gateway.cfg } as GatewayRequestContext,
    });
  } finally {
    authStoreOwner.hideLocalIds = false;
  }

  expect(respond).toHaveBeenCalledWith(
    false,
    undefined,
    expect.objectContaining({
      code: ErrorCodes.UNAVAILABLE,
      message: expect.stringContaining("nothing was changed"),
    }),
  );
  expect(readSharedStore()?.usageStats?.["unowned:shared"]?.cooldownReason).toBe("rate_limit");
  expect(
    loadPersistedAuthProfileStore(gateway.state.agentDir())?.usageStats?.["unowned:local"]
      ?.cooldownReason,
  ).toBe("rate_limit");
  expect(local.held()).toBe(true);
});

it("clears a saved cooldown when the agent store is the shared store", async () => {
  await using gateway = await startGateway("models-auth-refresh-legacy-main");
  await gateway.state.writeAuthProfiles({
    version: 1,
    profiles: { "solo:key": { type: "token", provider: "solo", token: "solo-tok" } },
    usageStats: { "solo:key": rateLimited() },
  });
  await gateway.publish();
  const live = limit("solo", "solo-tok");

  await expect(gateway.flaggedRefresh()).resolves.toEqual({ refreshed: true });

  expect(
    loadPersistedAuthProfileStore(gateway.state.agentDir())?.usageStats?.["solo:key"]
      ?.cooldownReason,
  ).toBeUndefined();
  expect(live.held()).toBe(false);
});

it("publishes saved credentials and persisted removals before acknowledging an administrator", async () => {
  await using state = await createModelsTestState("models-auth-refresh");
  const token = "auth-refresh-integration-token";
  const cfg = modelsTestConfig(state, token, {
    skills: {
      entries: {
        unavailable: {
          apiKey: { source: "store", provider: "default", id: "MISSING_SKILL_KEY" },
        },
      },
    },
  });
  await state.writeConfig(cfg);
  await using gateway = await startModelsGateway(state, cfg, token);
  await gateway.server.startupSettled;
  const { client, port } = gateway;
  const unrelatedWarnings = getActiveSecretsRuntimeSnapshot()?.warnings.filter(
    (warning) => warning.path === "skills.entries.unavailable.apiKey",
  );
  expect(unrelatedWarnings).toHaveLength(1);
  await expect(client.request("models.authStatus", { agentId: "main" })).resolves.toEqual(
    expect.objectContaining({ providers: expect.any(Array) }),
  );
  writeConfigMachineState(SHARED_AUTH_STORE_STATE_KEY, { location: "state-db" });
  runOpenClawStateWriteTransaction((database) => {
    writePersistedAuthProfileStoreRaw(
      tokenStore("auth-refresh-shared", "proof"),
      undefined,
      database,
    );
  });
  await refresh(client, "login", "auth-refresh-shared:proof");
  const agentDatabasePath = await state.writeAuthProfiles(
    tokenStore("auth-refresh-proof", "local"),
  );
  await refresh(client, "login", "auth-refresh-proof:local");
  await writeAuthStoreExternally(state, agentDatabasePath);
  await refresh(client, "logout");
  const refreshed = await client.request<ModelAuthStatusResult>("models.authStatus", {
    agentId: "main",
  });
  const profileIds = refreshed.providers.flatMap(({ profiles }) =>
    profiles.map(({ profileId }) => profileId),
  );
  expect(profileIds).not.toContain("auth-refresh-proof:local");
  expect(profileIds).toContain("auth-refresh-shared:proof");
  expect(getActiveSecretsRuntimeSnapshot()?.warnings).toEqual(unrelatedWarnings);
  await using reader = await connectModelsReader(port, token);
  await expect(
    reader.request("models.authRefresh", { agentId: "main", operation: "update" }),
  ).rejects.toThrow("operator.admin");
  await expect(reader.request("models.authStatus", { agentId: "main" })).resolves.toEqual(
    expect.objectContaining({ providers: expect.any(Array) }),
  );
});
