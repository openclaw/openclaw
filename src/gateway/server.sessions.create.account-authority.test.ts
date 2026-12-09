import fs from "node:fs/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { resolveAgentDir, resolveAgentWorkspaceDir } from "../agents/agent-scope-config.js";
import * as modelCatalogRuntime from "../agents/model-catalog.runtime.js";
import * as modelRuntimeChoice from "../agents/model-runtime-choice.js";
import { loadSessionEntry, upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { GatewayOperatorRoleDefinition } from "../config/types.gateway.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../state/openclaw-agent-db.js";
import * as profileAuthority from "../state/user-channel-identity-operations.js";
import { connectUserModelAccount, listUserProfileAuthLinks } from "../state/user-model-accounts.js";
import { linkEmail } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { ModelAccountConnectAuthorityError } from "./model-account-connect-errors.js";
import { createModelAccountConnectService } from "./model-account-connect.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "./server-methods.js";
import { initializeSessionReadContext } from "./server-methods/sessions-read-cache.test-support.js";
import { identifiedClient } from "./server-methods/sessions-sharing.test-support.js";
import type { GatewayClient, GatewayRequestHandlerOptions } from "./server-methods/types.js";
import {
  prepareSessionModelAccountAccess,
  prepareUserModelAccountAction,
} from "./server-methods/users-model-account-access.js";
import * as sessionCreationOwner from "./session-create-service.js";
import { testState } from "./test-helpers.js";
import {
  directSessionReq,
  getGatewayConfigModule,
  setupGatewaySessionsHandlerTestHarness,
} from "./test/server-sessions.test-helpers.js";

const { createSessionStoreDir } = setupGatewaySessionsHandlerTestHarness();
const model = "openai/gpt-4.1";
const catalogEntries = () => [{ id: "gpt-4.1", name: "GPT-4.1", provider: "openai" }];
const forbidden = { ok: false, error: { code: "FORBIDDEN" } };
afterEach(() => vi.useRealTimers());

function withFixture(
  options: Parameters<typeof createFixture>,
  run: (fixture: Awaited<ReturnType<typeof createFixture>>) => Promise<void>,
) {
  return withOpenClawTestState({ layout: "state-only" }, async () =>
    run(await createFixture(...options)),
  );
}

function accountAccess(fixture: Awaited<ReturnType<typeof createFixture>>) {
  return prepareSessionModelAccountAccess(
    {
      ...fixture,
      req: { type: "req", id: "account-authority", method: "sessions.create" },
      params: {},
      isWebchatConnect: () => false,
    },
    model,
  );
}

function directContext(context: GatewayRequestHandlerOptions["context"]) {
  return {
    getRuntimeConfig: context.getRuntimeConfig,
    getClientConnIds: context.getClientConnIds,
  };
}

function sessionCreation(
  client: GatewayClient,
  context: GatewayRequestHandlerOptions["context"],
  key: string,
  storePath: string,
  id: string,
) {
  const respond = vi.fn();
  const entry = () => loadSessionEntry({ sessionKey: key, storePath });
  const expectRejected = (code = "FORBIDDEN", details: Record<string, unknown> = {}) => {
    expect(respond.mock.calls[0]?.slice(0, 3)).toEqual([
      false,
      undefined,
      expect.objectContaining({ code, ...details }),
    ]);
    expect(entry()).toBeUndefined();
  };
  const send = (params: Record<string, unknown>, webchat = false) =>
    handleGatewayRequest({
      req: { type: "req", id, method: "sessions.create", params: { key, ...params } },
      client,
      context,
      respond,
      isWebchatConnect: () => webchat,
    });
  const create = (selectedModel?: string, idempotencyKey?: string) =>
    send({
      ...(selectedModel ? { model: selectedModel } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
  return { respond, entry, expectRejected, create, send };
}

function holdCatalog(context: GatewayRequestHandlerOptions["context"]) {
  const entered = createDeferredCore();
  const release = createDeferredCore();
  const load = expectDefined(
    vi.mocked(context.loadGatewayModelCatalogSnapshot).getMockImplementation(),
    "catalog loader",
  );
  vi.spyOn(context, "loadGatewayModelCatalogSnapshot").mockImplementationOnce(async (...args) => {
    entered.resolve();
    await release.promise;
    return load(...args);
  });
  return { entered, release };
}

test("rejects an actor replacement while preparing account authority", () =>
  withFixture(["operator.write", false], async (fixture) => {
    const replacement = ensureProfileForEmail("replacement@example.test");
    const prepare = profileAuthority.prepareUserProfileRolePolicyAuthority;
    vi.spyOn(profileAuthority, "prepareUserProfileRolePolicyAuthority").mockImplementationOnce(
      async (...args) => {
        const prepared = await prepare(...args);
        fixture.client.authenticatedUserProfile = identifiedClient(
          replacement.id,
        ).authenticatedUserProfile;
        return prepared;
      },
    );
    await expect(prepareUserModelAccountAction(fixture)).rejects.toBeInstanceOf(
      ModelAccountConnectAuthorityError,
    );
  }));

test.each(["during preparation", "after preparation"] as const)(
  "legacy model-account authority rejects an email relink %s",
  (phase) =>
    withFixture(["operator.write", false], async (fixture) => {
      linkEmail("retained@example.test", fixture.owner.id);
      const replacement = ensureProfileForEmail("replacement@example.test");
      fixture.client.authenticatedUserId = "session-creator@example.test";
      delete fixture.client.authenticatedUserProfile;
      const relink = () => linkEmail("session-creator@example.test", replacement.id);
      if (phase === "during preparation") {
        const prepare = profileAuthority.prepareUserProfileRoleAuthority;
        vi.spyOn(profileAuthority, "prepareUserProfileRoleAuthority").mockImplementationOnce(
          async (...args) => {
            relink();
            return prepare(...args);
          },
        );
        await expect(prepareUserModelAccountAction(fixture)).rejects.toBeInstanceOf(
          ModelAccountConnectAuthorityError,
        );
      } else {
        const action = await prepareUserModelAccountAction(fixture);
        relink();
        expect(action.assertCurrent).toThrow(ModelAccountConnectAuthorityError);
      }
    }),
);

async function createFixture(
  scope: "operator.sessions.write" | "operator.write" | "operator.admin",
  personalAccount: boolean,
  origin: "human" | "agent" = "human",
) {
  const { storePath } = await createSessionStoreDir();
  testState.agentConfig = { model: { primary: model } };
  const owner = ensureProfileForEmail("session-creator@example.test");
  const authProfileId = personalAccount
    ? connectUserModelAccount({
        ownerProfileId: owner.id,
        credential: {
          type: "oauth",
          provider: "openai",
          access: "synthetic-session-create-access",
          refresh: "synthetic-session-create-refresh",
          expires: Date.now() + 60_000,
        },
        assertCurrent() {},
      }).authProfileId
    : undefined;
  const client = { ...identifiedClient(owner.id), connId: "session-creator-connection" };
  client.connect.scopes = [scope];
  const clients = new Set([client]);
  const role: GatewayOperatorRoleDefinition = {
    agents: ["main"],
    scopes: [scope],
    sessions: { others: "none" },
  };
  const config = await getGatewayConfigModule();
  config.clearRuntimeConfigSnapshot();
  const roles = { default: "creator", definitions: { creator: role } };
  const cfg = {
    ...config.getRuntimeConfig(),
    gateway: { roles },
  };
  const context = createDirectChatContext({
    getRuntimeConfig: () => cfg,
    getClientConnIds: (filter) =>
      new Set([...clients].filter((current) => !filter || filter(current)).map((c) => c.connId)),
    loadGatewayModelCatalog: async () => catalogEntries(),
  });
  context.readPreparedGatewayModelCatalog = async () => {
    const catalog = await context.loadGatewayModelCatalogSnapshot();
    return { entries: catalog.entries, routeVariants: catalog.routeVariants };
  };
  await initializeSessionReadContext(context);
  if (origin === "agent") {
    const captured = expectDefined(
      await prepareGatewayOperatorRunAuthority({ client: { ...client }, context }),
      "admitted operator authority",
    );
    onTestFinished(captured.release);
    client.internal = {
      syntheticClient: true,
      operatorRoleActor: { kind: "operator", profileId: owner.id },
      operatorRunAuthority: captured.authority,
      sessionCreation: {
        via: "operator",
        actor: { type: "human", source: "profile", id: owner.id },
        requesterSessionKey: "agent:main:dashboard:source",
      },
      agentToolCaller: {
        agentId: "main",
        sessionKey: "agent:main:dashboard:source",
        assertCurrent() {},
      },
    };
    delete client.authenticatedUserProfile;
    delete client.authenticatedUserId;
  }
  const key = "agent:main:dashboard:account-authority";
  const request = sessionCreation(client, context, key, storePath, "create-account-authority");
  const create = (selection?: string, idempotent = true) =>
    request.create(selection, idempotent ? "create-once" : undefined);
  return {
    authProfileId,
    client,
    clients,
    context,
    key,
    owner,
    role,
    roles,
    storePath,
    ...request,
    create,
  };
}

test.each([
  { scope: "operator.sessions.write", selection: "none", idempotent: false, origin: "human" },
  { scope: "operator.sessions.write", selection: "default", idempotent: true, origin: "human" },
  { scope: "operator.write", selection: "explicit", idempotent: true, origin: "human" },
  { scope: "operator.sessions.write", selection: "none", idempotent: true, origin: "agent" },
  { scope: "operator.sessions.write", selection: "default", idempotent: true, origin: "agent" },
  { scope: "operator.write", selection: "default", idempotent: true, origin: "agent" },
] as const)(
  "sessions.create from $origin with $scope preserves the $selection account choice (idempotent=$idempotent)",
  (row) =>
    withFixture([row.scope, row.selection !== "none", row.origin], async (fixture) => {
      const links = listUserProfileAuthLinks(fixture.owner.id);
      if (row.selection === "none") {
        vi.mocked(fixture.context.loadGatewayModelCatalogSnapshot).mockImplementation(
          () => new Promise(() => {}),
        );
      }
      await fixture.create(
        row.selection === "explicit"
          ? `${model}@${expectDefined(fixture.authProfileId, "owned account")}`
          : undefined,
        row.idempotent,
      );

      expect(fixture.respond.mock.calls[0]?.slice(0, 2)).toEqual([
        true,
        expect.objectContaining({ ok: true }),
      ]);
      const entry = fixture.entry();
      expect(entry).toMatchObject({
        createdActor: { type: "human", source: "profile", id: fixture.owner.id },
      });
      expect([entry?.authProfileOverride, entry?.authProfileOverrideSource]).toEqual([
        fixture.authProfileId,
        { none: undefined, explicit: "user", default: "user-link" }[row.selection],
      ]);
      expect(listUserProfileAuthLinks(fixture.owner.id)).toEqual(links);
    }),
);

test.each(["disconnect", "explicit disconnect"] as const)(
  "sessions.create rechecks its account capture after %s changes during preparation",
  (change) =>
    withFixture(
      [change === "explicit disconnect" ? "operator.write" : "operator.sessions.write", true],
      async (fixture) => {
        const { entered, release } = holdCatalog(fixture.context);
        const request = fixture.create(
          change === "explicit disconnect"
            ? `${model}@${expectDefined(fixture.authProfileId, "owned account")}`
            : model,
        );
        try {
          await Promise.race([entered.promise, request]);
          expect(fixture.respond).not.toHaveBeenCalled();
          if (change === "disconnect" || change === "explicit disconnect") {
            fixture.clients.delete(fixture.client);
          }
        } finally {
          release.resolve();
          await request;
        }
        fixture.expectRejected();
      },
    ),
);

test("session-only creation does not authorize an explicit personal account selection", () =>
  withFixture(["operator.sessions.write", true], async (fixture) => {
    await fixture.create(`${model}@${expectDefined(fixture.authProfileId, "owned account")}`);
    fixture.expectRejected();
  }));

test("raw session-write scopes do not replace recorded session-create admission", () =>
  withFixture(["operator.sessions.write", false], async (fixture) => {
    const result = await directSessionReq(
      "sessions.create",
      { key: fixture.key, idempotencyKey: "direct-create" },
      {
        client: fixture.client,
        context: directContext(fixture.context),
      },
    );
    expect(result).toMatchObject(forbidden);
    expect(fixture.entry()).toBeUndefined();
  }));

async function createCatalogFixture() {
  const { storePath } = await createSessionStoreDir();
  const owner = ensureProfileForEmail("catalog-wait@example.test");
  const connection = new AbortController();
  const client: GatewayClient & { connId: string } = {
    ...identifiedClient(owner.id),
    connId: "catalog-wait",
    connectionSignal: connection.signal,
  };
  const config = await getGatewayConfigModule();
  config.clearRuntimeConfigSnapshot();
  const cfg = config.getRuntimeConfig();
  const catalog = {
    agentId: "main",
    agentDir: resolveAgentDir(cfg, "main"),
    workspaceDir: resolveAgentWorkspaceDir(cfg, "main"),
    config: cfg,
    catalogComplete: true,
    entries: catalogEntries(),
    routeVariants: [],
  };
  const context = createDirectChatContext({
    getRuntimeConfig: () => cfg,
    getClientConnIds: () => new Set(connection.signal.aborted ? [] : [client.connId]),
    readPreparedGatewayModelCatalog: async () => catalog,
    loadGatewayModelCatalogSnapshot: vi.fn(async () => catalog),
  });
  await initializeSessionReadContext(context);
  const key = "agent:main:dashboard:catalog-wait";
  const request = sessionCreation(client, context, key, storePath, "catalog-wait");
  const create = (selectedModel?: string, idempotencyKey = "catalog-wait") =>
    request.create(selectedModel, idempotencyKey);
  return { storePath, connection, catalog, context, key, ...request, create };
}

test.each(["deadline", "disconnect"])(
  "sessions.create ends a stalled catalog wait on %s without a late commit",
  async (reason) => {
    const fixture = await createCatalogFixture();
    const { entered, release } = holdCatalog(fixture.context);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const creating = fixture.create(model);
    try {
      await Promise.race([entered.promise, creating]);
      expect(fixture.respond).not.toHaveBeenCalled();
      if (reason === "disconnect") {
        fixture.connection.abort();
      }
      await vi.advanceTimersByTimeAsync(reason === "deadline" ? 20_000 : 0);
      fixture.expectRejected("UNAVAILABLE", {
        message: expect.stringMatching(/model catalog.*loading.*session.*not created.*retry/i),
      });
      await creating;
    } finally {
      vi.useRealTimers();
      release.resolve();
      await creating;
    }
    expect(fixture.entry()).toBeUndefined();
    if (reason === "deadline") {
      fixture.respond.mockClear();
      await fixture.create(model);
      expect(fixture.respond.mock.calls[0]?.[0]).toBe(true);
      expect(fixture.entry()).toMatchObject({
        providerOverride: "openai",
        modelOverride: "gpt-4.1",
      });
    }
  },
);

test.each([-3_600_000, 3_600_000])(
  "sessions.create shares its catalog deadline across reads despite a %s ms clock step",
  async (clockStep) => {
    const fixture = await createCatalogFixture();
    const thinking = vi
      .spyOn(modelCatalogRuntime, "loadProviderScopedThinkingCatalog")
      .mockImplementationOnce(() => new Promise(() => {}));
    onTestFinished(() => thinking.mockRestore());
    await fixture.create(model, "seed");
    expect(fixture.respond.mock.calls[0]?.[0]).toBe(true);
    expect(fixture.entry()).toBeDefined();
    const before = fixture.entry();
    const gates = [holdCatalog(fixture.context), holdCatalog(fixture.context)];
    fixture.respond.mockClear();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const creating = fixture.create(model);
    try {
      await Promise.race([gates[0]!.entered.promise, creating]);
      await vi.advanceTimersByTimeAsync(10_000);
      vi.setSystemTime(Date.now() + clockStep);
      gates[0]!.release.resolve();
      await Promise.race([gates[1]!.entered.promise, creating]);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(fixture.respond).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(fixture.respond.mock.calls[0]?.slice(0, 3)).toEqual([
        false,
        undefined,
        expect.objectContaining({ code: "UNAVAILABLE", retryable: true }),
      ]);
      await creating;
      expect(fixture.entry()).toEqual(before);
    } finally {
      vi.useRealTimers();
      for (const gate of gates) {
        gate.release.resolve();
      }
      await creating;
    }
  },
);

test("ordinary tool defaults keep admitted role policy without main-thread SQL", () =>
  withFixture(["operator.write", true, "agent"], async (fixture) => {
    const { personalAccountDefaults } = await accountAccess(fixture);
    const action = expectDefined(personalAccountDefaults, "operator default authority");
    expect(action.owner).toBe(fixture.owner.id);
    action.assertCurrent();
    fixture.role.scopes = ["operator.read"];
    expect(action.assertCurrent).not.toThrow();
    fixture.role.scopes = ["operator.write"];
    expect(action.assertCurrent).not.toThrow();
  }));

test.each(["copied capability", "unadmitted session scope"] as const)(
  "ordinary tool default use rejects %s",
  (invalidAuthority) =>
    withFixture(["operator.write", true, "agent"], async (fixture) => {
      if (invalidAuthority === "copied capability") {
        const internal = expectDefined(fixture.client.internal, "hosted client");
        internal.operatorRunAuthority = {
          ...expectDefined(internal.operatorRunAuthority, "operator authority"),
        };
      } else {
        fixture.client.connect.scopes = ["operator.sessions.write"];
      }
      await expect(accountAccess(fixture)).rejects.toBeInstanceOf(
        ModelAccountConnectAuthorityError,
      );
    }),
);

test("an unqualified synthetic creation does not acquire the operator's default", () =>
  withFixture(["operator.write", true, "agent"], async (fixture) => {
    delete expectDefined(fixture.client.internal, "hosted client").sessionCreation;
    await fixture.create();
    expect(fixture.respond.mock.calls[0]?.[0]).toBe(true);
    const entry = fixture.entry();
    expect(entry).toBeDefined();
    expect(entry?.authProfileOverride).toBeUndefined();
  }));

test.each(["human", "agent"] as const)(
  "%s session creation authority does not permit personal account management",
  (origin) =>
    withFixture(
      [origin === "human" ? "operator.sessions.write" : "operator.write", true, origin],
      async (fixture) => {
        const authProfileId = expectDefined(fixture.authProfileId, "owned account");
        const links = listUserProfileAuthLinks(fixture.owner.id);
        if (origin === "agent") {
          await fixture.create(`${model}@${authProfileId}`);
          fixture.expectRejected();
        }
        const getConfig = fixture.context.getRuntimeConfig;
        const service = createModelAccountConnectService({ getConfig });
        try {
          const requests =
            origin === "human"
              ? ([
                  ["users.selectModelAccount", { authProfileId, profileId: fixture.owner.id }],
                  ["users.unlinkAuthProfile", { provider: "openai", profileId: fixture.owner.id }],
                ] as const)
              : ([
                  ["users.selectModelAccount", { authProfileId }],
                  [
                    "users.authConnect.start",
                    { profileId: fixture.owner.id, provider: "openai", method: "oauth" },
                  ],
                ] as const);
          const context = origin === "human" ? directContext(fixture.context) : fixture.context;
          for (const [method, params] of requests) {
            const result = await directSessionReq(method, params, {
              client: fixture.client,
              context: { ...context, modelAccountConnectService: service },
            });
            expect(result, JSON.stringify(result.error)).toMatchObject(forbidden);
          }
          expect(listUserProfileAuthLinks(fixture.owner.id)).toEqual(links);
        } finally {
          await service.stop();
        }
      },
    ),
);

test.each([
  { configured: "workspace", explicit: undefined, origin: "human", expected: "workspace" },
  { configured: "full", explicit: "guarded", origin: "human", expected: "guarded" },
  { configured: "full", explicit: undefined, origin: "human", expected: "workspace" },
  { configured: "full", explicit: "full", origin: "human", expected: "forbidden" },
  { configured: "full", explicit: undefined, origin: "agent", expected: undefined },
  {
    configured: undefined,
    explicit: undefined,
    origin: "human",
    native: true,
    expected: "guarded",
  },
  {
    configured: "read-only",
    explicit: undefined,
    origin: "human",
    native: true,
    expected: "read-only",
  },
] as const)(
  "attended permission default $configured ($origin, explicit=$explicit, native=$native)",
  (row) =>
    withFixture(["operator.write", false, row.origin], async (fixture) => {
      const cfg = fixture.context.getRuntimeConfig();
      cfg.agents = {
        ...cfg.agents,
        entries: {
          main: {
            newSessionPermissionMode: row.configured,
            ...("native" in row ? { model: "antigravity-native/selected" } : {}),
          },
        },
      };
      await fixture.send(row.explicit ? { permissionMode: row.explicit } : {}, "native" in row);
      if (row.expected === "forbidden") {
        fixture.expectRejected("FORBIDDEN", { message: "missing scope: operator.admin" });
      } else {
        expect(fixture.respond.mock.calls[0]?.[0]).toBe(true);
        expect(fixture.entry()).toBeDefined();
        expect(fixture.entry()?.permissionMode).toBe(row.expected);
      }
    }),
);

test("configured Full does not grant Workspace to a nonwriter or persist a session", () =>
  withFixture(["operator.sessions.write", false], async (fixture) => {
    const cfg = fixture.context.getRuntimeConfig();
    cfg.agents = { ...cfg.agents, entries: { main: { newSessionPermissionMode: "full" } } };
    await fixture.send({});
    fixture.expectRejected("FORBIDDEN", { message: "missing scope: operator.admin" });
  }));

test.each([
  { configured: undefined, scope: "operator.admin", explicit: undefined, expected: "guarded" },
  {
    configured: undefined,
    scope: "operator.admin",
    explicit: undefined,
    modelOnly: true,
    expected: "guarded",
  },
  { configured: "full", scope: "operator.admin", explicit: undefined, expected: "guarded" },
  { configured: "full", scope: "operator.write", explicit: undefined, expected: "guarded" },
  { configured: "workspace", scope: "operator.write", explicit: undefined, expected: "guarded" },
  { configured: "read-only", scope: "operator.admin", explicit: undefined, expected: "read-only" },
  { configured: "full", scope: "operator.write", explicit: "workspace", expected: "workspace" },
  { configured: "full", scope: "operator.write", explicit: "full", expected: "forbidden" },
  {
    configured: "full",
    scope: "operator.admin",
    explicit: "full",
    authenticated: false,
    expected: "guarded",
  },
  { configured: "full", scope: "operator.admin", explicit: "full", expected: "full" },
  {
    configured: undefined,
    scope: "operator.admin",
    explicit: "full",
    defaultModel: true,
    expected: "full",
  },
] as const)(
  "direct Antigravity create: $configured default, $scope, explicit=$explicit, auth=$authenticated, modelOnly=$modelOnly, defaultModel=$defaultModel",
  (row) => {
    const { configured, scope, explicit, expected } = row;
    return withFixture([scope, false], async (fixture) => {
      const provider = "antigravity-native";
      if (!("authenticated" in row)) {
        fixture.client.internal = { ...fixture.client.internal, authenticatedOperator: true };
      }
      const cfg = fixture.context.getRuntimeConfig();
      cfg.agents = {
        ...cfg.agents,
        entries: {
          main: {
            newSessionPermissionMode: configured,
            ...("defaultModel" in row ? { model: provider + "/selected" } : {}),
          },
        },
      };
      cfg.plugins = {
        enabled: true,
        allow: [provider],
        entries: { [provider]: { enabled: true } },
      };
      const entries = [
        { provider, id: "selected", name: "Selected", nativeRuntime: provider },
        ...catalogEntries(),
      ];
      const snapshot = await fixture.context.loadGatewayModelCatalogSnapshot();
      vi.mocked(fixture.context.loadGatewayModelCatalogSnapshot).mockResolvedValue({
        ...snapshot,
        entries,
        routeVariants: entries,
      });
      // Supply published native account readiness without a real Google sign-in.
      using choice = vi
        .spyOn(modelRuntimeChoice, "preparePublishedModelRuntimeChoice")
        .mockImplementation(async ({ runtimeId }) => ({
          kind: "ready",
          runtimeId: runtimeId ?? provider,
          validate: () => undefined,
        }));
      await withPluginRuntimeGenerationScope(
        {
          metadataSnapshot: createPluginMetadataSnapshotFixture({
            plugins: [
              { id: provider, providers: [provider], activation: { onAgentHarnesses: [provider] } },
            ],
          }),
        },
        () =>
          fixture.send({
            model: `${provider}/selected`,
            ...("modelOnly" in row ? {} : { agentRuntime: provider }),
            ...(explicit ? { permissionMode: explicit } : {}),
          }),
      );
      if (expected === "forbidden") {
        fixture.expectRejected("FORBIDDEN", { message: "missing scope: operator.admin" });
        return;
      }
      expect(
        fixture.respond.mock.calls[0]?.[0],
        JSON.stringify(fixture.respond.mock.calls[0]?.[2]),
      ).toBe(true);
      expect(choice).toHaveBeenCalledWith(
        expect.objectContaining({ provider, runtimeId: "modelOnly" in row ? undefined : provider }),
      );
      expect(fixture.entry()).toMatchObject({
        providerOverride: provider,
        modelOverride: "selected",
        agentRuntimeOverride: provider,
        permissionMode: expected,
      });
      expect(fixture.entry()?.antigravityFullAccessModel).toBe(
        expected === "full" ? "gateway-host:selected" : undefined,
      );
      expect(fixture.respond.mock.calls[0]?.[1]?.entry).not.toHaveProperty(
        "antigravityFullAccessModel",
      );
      if (expected === "full") {
        const initial = expectDefined(fixture.entry(), "explicit Full entry");
        const patch = async (settings: Record<string, unknown>) => {
          const result = await directSessionReq<{ entry: object }>(
            "sessions.patch",
            { key: fixture.key, ...settings },
            { client: fixture.client, context: fixture.context },
          );
          expect(result.ok, JSON.stringify(result.error)).toBe(true);
          expect(result.payload?.entry).not.toHaveProperty("antigravityFullAccessModel");
        };
        await withPluginRuntimeGenerationScope(
          {
            metadataSnapshot: createPluginMetadataSnapshotFixture({
              plugins: [
                {
                  id: provider,
                  providers: [provider],
                  activation: { onAgentHarnesses: [provider] },
                },
              ],
            }),
          },
          async () => {
            await patch({ model, agentRuntime: "openclaw" });
            expect(fixture.entry()).toMatchObject({
              agentRuntimeOverride: "openclaw",
              permissionMode: "full",
            });
            expect(fixture.entry()).not.toHaveProperty("antigravityFullAccessModel");
            await patch({ model: provider + "/selected", agentRuntime: provider });
            expect(fixture.entry()).toMatchObject({
              sessionId: initial.sessionId,
              providerOverride: provider,
              modelOverride: "selected",
              agentRuntimeOverride: provider,
              permissionMode: "guarded",
            });
            const entryScope = { sessionKey: fixture.key, storePath: fixture.storePath };
            await upsertSessionEntryCore(entryScope, {
              permissionMode: "full",
              antigravityFullAccessModel: "selected",
            });
            expect(fixture.entry()).not.toHaveProperty("antigravityFullAccessModel");
            fixture.client.connect.scopes = ["operator.write"];
            const denied = await directSessionReq(
              "sessions.patch",
              { key: fixture.key, permissionMode: "full" },
              { client: fixture.client, context: fixture.context },
            );
            expect(denied).toMatchObject(forbidden);
            expect(fixture.entry()).not.toHaveProperty("antigravityFullAccessModel");
            fixture.client.connect.scopes = ["operator.admin"];
            await patch({ permissionMode: "full" });
            expect(fixture.entry()?.antigravityFullAccessModel).toBe("gateway-host:selected");
            // A route writer outside the Gateway settings path also retires the receipt.
            await upsertSessionEntryCore(entryScope, { modelOverride: "elsewhere" });
            await upsertSessionEntryCore(entryScope, {
              modelOverride: "selected",
              permissionMode: "full",
              antigravityFullAccessModel: "gateway-host:selected",
            });
            expect(fixture.entry()?.permissionMode).toBe("guarded");
            expect(fixture.entry()).not.toHaveProperty("antigravityFullAccessModel");
            await patch({ permissionMode: "full" });
            await patch({ permissionMode: "guarded" });
            expect(fixture.entry()).not.toHaveProperty("antigravityFullAccessModel");
            await patch({ permissionMode: "full" });
            if ("defaultModel" in row) {
              const inheritedKey = fixture.key + "-inherited";
              const inherited = await directSessionReq(
                "sessions.create",
                { key: inheritedKey, permissionMode: "full" },
                { client: fixture.client, context: fixture.context },
              );
              expect(inherited.ok, JSON.stringify(inherited.error)).toBe(true);
              const unpinned = loadSessionEntry({ ...entryScope, sessionKey: inheritedKey });
              expect(unpinned?.permissionMode).toBe("guarded");
              expect(unpinned).not.toHaveProperty("antigravityFullAccessModel");
            }
            const forkKey = fixture.key + "-fork";
            const fork = await directSessionReq(
              "sessions.create",
              {
                key: forkKey,
                parentSessionKey: fixture.key,
                fork: true,
                ...("defaultModel" in row ? {} : { permissionMode: "full" }),
              },
              { client: fixture.client, context: fixture.context },
            );
            expect(fork.ok, JSON.stringify(fork.error)).toBe(true);
            const child = loadSessionEntry({ ...entryScope, sessionKey: forkKey });
            expect(child).toMatchObject({ modelOverride: "selected", permissionMode: "guarded" });
            expect(child).not.toHaveProperty("antigravityFullAccessModel");
            const reset = await directSessionReq(
              "sessions.reset",
              { key: fixture.key },
              { client: fixture.client, context: fixture.context },
            );
            expect(reset.ok, JSON.stringify(reset.error)).toBe(true);
            const successor = expectDefined(fixture.entry(), "reset entry");
            // Reset rotates the execution lifecycle without changing the logical chat ID.
            expect(successor.sessionId).toBe(initial.sessionId);
            expect(successor.lifecycleRevision).not.toBe(initial.lifecycleRevision);
            expect(successor.permissionMode).toBe("guarded");
            expect(successor).not.toHaveProperty("antigravityFullAccessModel");
            await patch({ permissionMode: "full" });
            await closeOpenClawAgentDatabaseByPathAsync(fixture.storePath);
            expect(await readSessionEntryReadOnlyInWorker(entryScope)).toMatchObject({
              sessionId: successor.sessionId,
              permissionMode: "full",
              antigravityFullAccessModel: "gateway-host:selected",
            });
          },
        );
      }
    });
  },
);

test.each([
  ["operator.admin", "authorized"],
  ["operator.admin", "default replaced"],
  ["operator.write", "authorized"],
] as const)("configured Full checks final persistence after preparation: %s, %s", (scope, change) =>
  withFixture([scope, true], async (fixture) => {
    const cfg = fixture.context.getRuntimeConfig();
    cfg.agents = { ...cfg.agents, entries: { main: { newSessionPermissionMode: "full" } } };
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const create = sessionCreationOwner.createGatewaySession;
    let finalWriteReached = false;
    using observed = vi
      .spyOn(sessionCreationOwner, "createGatewaySession")
      .mockImplementationOnce((params) =>
        create({
          ...params,
          prepareLifecycle: async () => ({
            ok: true,
            value: {
              // Hold the production writer after model/account/runtime selection has finished.
              withCommit: async (run) => {
                finalWriteReached = true;
                entered.resolve();
                await release.promise;
                return run(() => {});
              },
            },
          }),
        }),
      );
    const creating = fixture.send({});
    try {
      await Promise.race([entered.promise, creating]);
      expect(observed).toHaveBeenCalledOnce();
      expect(finalWriteReached).toBe(true);
      expect(fixture.entry()).toBeUndefined();
      expect(fixture.respond).not.toHaveBeenCalled();
      if (change === "default replaced") {
        cfg.agents.entries!.main!.newSessionPermissionMode = "guarded";
      }
    } finally {
      release.resolve();
      await creating;
    }
    if (change === "authorized") {
      expect(fixture.respond.mock.calls[0]?.[0]).toBe(true);
      expect(fixture.entry()).toMatchObject({
        permissionMode: scope === "operator.admin" ? "full" : "workspace",
        authProfileOverride: fixture.authProfileId,
      });
      expect(fixture.entry()?.fullAccessConsentSessionId).toBeUndefined();
    } else {
      expect(fixture.respond.mock.calls[0]?.[0]).toBe(false);
      expect(fixture.respond.mock.calls[0]?.[2]?.message).toMatch(/permission default changed/i);
      expect(fixture.entry()).toBeUndefined();
    }
  }),
);

test.each([undefined, "guarded", "workspace", "full", "read-only"] as const)(
  "attended default preserves an existing stored mode: %s",
  (mode) =>
    withFixture(["operator.admin", false], async (fixture) => {
      await fixture.send(mode ? { permissionMode: mode } : {});
      expect(fixture.respond.mock.calls[0]?.[0]).toBe(true);
      const original = fixture.entry();
      expect(original).toBeDefined();
      expect(original?.fullAccessConsentSessionId).toBe(
        mode === "full" ? original?.sessionId : undefined,
      );
      const cfg = fixture.context.getRuntimeConfig();
      cfg.agents = { ...cfg.agents, entries: { main: { newSessionPermissionMode: "full" } } };
      fixture.role.scopes = ["operator.write"];
      fixture.client.connect.scopes = ["operator.write"];
      fixture.respond.mockClear();
      await fixture.send({});
      expect(fixture.respond.mock.calls[0]?.[0]).toBe(true);
      expect(fixture.entry()).toStrictEqual({ ...original, updatedAt: expect.any(Number) });
      expect(fixture.entry()?.updatedAt).toBeGreaterThanOrEqual(original!.updatedAt);
    }),
);

test.each([false, true])(
  "reset-backed creation records only a fresh explicit selection: %s",
  (selected) =>
    withFixture(["operator.admin", false], async (fixture) => {
      const cfg = fixture.context.getRuntimeConfig();
      cfg.session = { ...cfg.session, dmScope: "main" };
      const config = await getGatewayConfigModule();
      config.setRuntimeConfigSnapshot(cfg);
      const key = "agent:main:main";
      const cwd = resolveAgentWorkspaceDir(cfg, "main");
      await fs.mkdir(cwd, { recursive: true });
      await fixture.send({ key, permissionMode: "full", cwd });
      expect(
        fixture.respond.mock.calls[0]?.[0],
        JSON.stringify(fixture.respond.mock.calls[0]),
      ).toBe(true);
      const original = expectDefined(
        loadSessionEntry({ sessionKey: key, storePath: fixture.storePath }),
        "original main session",
      );
      expect(original.fullAccessConsentSessionId).toBe(original.sessionId);
      fixture.respond.mockClear();
      await fixture.send({
        key: undefined,
        parentSessionKey: "main",
        emitCommandHooks: true,
        cwd,
        ...(selected ? { permissionMode: "full" } : {}),
      });
      expect(
        fixture.respond.mock.calls[0]?.[0],
        JSON.stringify(fixture.respond.mock.calls[0]),
      ).toBe(true);
      const replacement = expectDefined(
        loadSessionEntry({ sessionKey: key, storePath: fixture.storePath }),
        "reset main session",
      );
      expect(replacement.lifecycleRevision).not.toBe(original.lifecycleRevision);
      expect(replacement.permissionMode).toBe("full");
      expect(replacement.fullAccessConsentSessionId).toBe(
        selected ? replacement.sessionId : undefined,
      );
    }),
);
