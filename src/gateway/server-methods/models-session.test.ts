import { asNullableRecord, expectDefined } from "@openclaw/normalization-core";
import { expect, it as baseIt, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import type { AgentHarnessSessionRuntimeOwnership } from "../../agents/harness/types.js";
import { resolvePublishedModelCatalogOwner } from "../../agents/prepared-model-catalog-owner.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { loadSessionEntry, patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { createFallbackSessionEntry } from "../../config/sessions/session-accessor.sqlite-normalize.js";
import {
  resolveSqliteScope,
  toDatabaseOptions,
} from "../../config/sessions/session-accessor.sqlite-scope.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { hasOpenClawAgentDatabaseAsyncResources } from "../../state/openclaw-agent-db-resources.js";
import {
  closeOpenClawAgentDatabaseByPath,
  closeOpenClawAgentDatabaseByPathAsync,
  closeOpenClawAgentDatabasesAsync,
  openOpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import {
  clearUserProfileAuthLink,
  listUserProfileAuthLinks,
  readUserModelAuthProfile,
} from "../../state/user-model-accounts.js";
import { setCanonicalUserPreferences } from "../../state/user-preferences.js";
import { publishUserProfileAliasChange } from "../../state/user-profile-events.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { setCanonicalUserProfileRole } from "../../state/user-profile-writes.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import {
  type OpenClawTestState,
  withOpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import {
  registerGatewayModelCatalogPrivateAccess,
  type PreparedGatewayModelCatalogSnapshot,
} from "../server-model-catalog-auth.js";
import { gatewayConnect, gatewayProfile } from "../server/client-fixtures.test-support.js";
import { buildGatewaySessionSnapshot } from "../session-event-payload.js";
import { buildGatewaySessionRow } from "../session-utils-row.js";
import { resolveGatewaySessionTurnModelRef } from "../session-utils-store-lineage.js";
import { WITHOUT_OPENAI_ENV_AUTH } from "../test-helpers.env.js";
import {
  connectChatMetadataAccount,
  createChatMetadataOwner,
  createOpenAIChatMetadataConfig,
} from "./chat-metadata-runtime.test-support.js";
import {
  attachmentParams,
  prepareAttachmentFixture,
} from "./chat-send-attachments.test-support.js";
import { modelsHandlers } from "./models.js";
import type { GatewayRequestHandlerOptions, RespondFn } from "./types.js";

function writeSessionFixture(
  scope: Parameters<typeof patchSessionEntryCore>[0],
  patch: Partial<SessionEntry>,
) {
  openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope)));
  return patchSessionEntryCore(scope, () => patch, {
    skipMaintenance: true,
    fallbackEntry: createFallbackSessionEntry(patch),
  });
}

function fixture(state: OpenClawTestState) {
  const person = ensureProfileForEmail("catalog-reader@example.test");
  const authProfileId = connectChatMetadataAccount(person.id);
  const config = {
    ...createOpenAIChatMetadataConfig(),
    gateway: {
      roles: {
        default: "reader",
        definitions: {
          reader: { agents: "*", scopes: ["operator.read"], sessions: { others: "none" } },
        },
      },
    },
  } satisfies OpenClawConfig;
  setRuntimeConfigSnapshot(config);
  const owner = createChatMetadataOwner(
    config,
    "gpt-5.6-luna",
    {},
    "openai",
    "openai-chatgpt-responses",
  );
  let snapshotCurrent = true;
  const snapshot: PreparedGatewayModelCatalogSnapshot = {
    ...resolvePublishedModelCatalogOwner(owner),
    ...owner.modelCatalog,
    catalogComplete: false,
    isCurrent: () => snapshotCurrent && owner.isCurrent(),
    authMaterializations: [],
  };
  const client: NonNullable<GatewayRequestHandlerOptions["client"]> & { connId: string } = {
    connId: "catalog-reader-connection",
    connect: gatewayConnect(["operator.read"]),
    authenticatedUserProfile: gatewayProfile(person.id, person.displayName, person.updatedAt),
  };
  const clients = new Set([client]);
  const readPrepared = vi.fn(async () => snapshot);
  const loadDeferred = vi.fn(async () => snapshot);
  const loader = async () => snapshot;
  registerGatewayModelCatalogPrivateAccess(loader, { readPrepared, loadDeferred });
  const context = createDirectChatContext({
    getRuntimeConfig: () => config,
    loadGatewayModelCatalogSnapshot: loader,
    getClientConnIds: (filter) =>
      new Set(
        [...clients]
          .filter((current) => !filter || filter(current))
          .map((current) => current.connId),
      ),
  });
  const request = async (
    params: Record<string, unknown>,
    overrides: Partial<Pick<GatewayRequestHandlerOptions, "client" | "signal">> = {},
  ) => {
    const respond = vi.fn<RespondFn>();
    const method = "models.list";
    const handler = modelsHandlers[method]!;
    await handler({
      req: { type: "req", id: "session-catalog", method, params },
      params,
      context,
      client,
      respond,
      isWebchatConnect: () => false,
      ...overrides,
    });
    return respond;
  };
  return {
    state,
    person,
    authProfileId,
    config,
    client,
    clients,
    snapshot,
    context,
    invalidateSnapshot: () => {
      snapshotCurrent = false;
    },
    readPrepared,
    loadDeferred,
    request,
    saveSession: async (sessionKey: string, patch: Partial<SessionEntry> | "pinned" = {}) => {
      const scope = { agentId: "main", sessionKey };
      await writeSessionFixture(scope, {
        sessionId: sessionKey,
        updatedAt: 1,
        createdActor: { type: "human", source: "profile", id: person.id },
        ...(patch === "pinned"
          ? { authProfileOverride: authProfileId, authProfileOverrideSource: "user" }
          : patch),
      });
      return scope;
    },
  };
}

const isolated = {
  layout: "state-only",
  prepareProfileCatalog: true,
  prefix: "direct-session-catalog-",
  env: WITHOUT_OPENAI_ENV_AUTH,
} as const;

function withFixture(run: (f: ReturnType<typeof fixture>) => Promise<void>) {
  return () =>
    withOpenClawTestState(isolated, async (state) => {
      const f = fixture(state);
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      await state.writeConfig(f.config);
      try {
        await run(f);
      } finally {
        await closeOpenClawAgentDatabasesAsync(state.root);
        expect(hasOpenClawAgentDatabaseAsyncResources()).toBe(false);
      }
    });
}

type Fixture = ReturnType<typeof fixture>;
type FixtureBody = (f: Fixture) => Promise<void>;
const it = Object.assign((name: string, run: FixtureBody) => baseIt(name, withFixture(run)), {
  each:
    <T>(rows: readonly T[]) =>
    (name: string, run: (value: T, f: Fixture) => Promise<void>) =>
      baseIt.for(rows)(name, (value) => withFixture((f) => run(value, f))()),
});

async function duringCatalog(
  f: ReturnType<typeof fixture>,
  params: Record<string, unknown>,
  change: () => Promise<void> | void,
  overrides?: Parameters<typeof f.request>[1],
  beforeCatalog = false,
) {
  const entered = createDeferred();
  const release = createDeferred();
  const read = async () => {
    entered.resolve();
    await release.promise;
    return f.snapshot;
  };
  if (beforeCatalog) {
    f.context.readPreparedModelsList = async () => {
      await read();
      return undefined;
    };
  } else {
    f.readPrepared.mockImplementationOnce(read);
  }
  const pending = f.request(params, overrides);
  void pending.catch(() => {});
  try {
    await awaitGateBeforeSettlement(entered.promise, pending, "Catalog bypassed preparation hold");
    await change();
  } finally {
    release.resolve();
    await pending.catch(() => {});
  }
  return pending;
}

const personalSelection = (authProfileId: string) =>
  expect.objectContaining({ kind: "personal", authProfileId, source: "user" });

const availableModel = expect.objectContaining({ id: "gpt-5.6-luna", available: true });

type Reply = ReturnType<typeof vi.fn<RespondFn>>;

function expectReply(respond: Reply, result: object) {
  expect(respond).toHaveBeenCalledExactlyOnceWith(true, expect.objectContaining(result), undefined);
}

function expectError(respond: Reply, error: object) {
  expect(respond).toHaveBeenCalledExactlyOnceWith(false, undefined, expect.objectContaining(error));
}

function expectModels(respond: Reply, available: boolean) {
  expectReply(respond, { models: [expect.objectContaining({ available })] });
}

function expectPersonal(respond: Reply, authProfileId: string) {
  expectReply(respond, {
    models: [availableModel],
    accountSelection: personalSelection(authProfileId),
  });
}

it("shares selection revisions with events, ignoring activity", async (f) => {
  const scope = await f.saveSession("agent:main:catalog-revision", "pinned");
  let revision: unknown;
  for (const [patch, changed] of [
    [{}, true],
    [{ label: "Renamed", updatedAt: 2, lastReadAt: 2 }, false],
    [{ agentHarnessId: "openclaw", totalTokens: 10 }, false],
    [{ authProfileOverride: "openai:shared" }, true],
    [{ modelOverride: "gpt-5.6-luna", providerOverride: "openai" }, true],
    [{ agentRuntimeOverride: "openclaw" }, true],
    [{ lifecycleRevision: "replacement" }, true],
  ] satisfies Array<[Partial<SessionEntry>, boolean]>) {
    await writeSessionFixture(scope, patch);
    const respond = await f.request({ sessionKey: scope.sessionKey, view: "configured" });
    const result = respond.mock.calls[0]?.[1];
    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(result).toHaveProperty("sessionModelRevision", expect.any(String));
    const nextRevision = (result as { sessionModelRevision: string }).sessionModelRevision;
    expect(nextRevision === revision).toBe(!changed);
    revision = nextRevision;
    const entry = expectDefined(loadSessionEntry(scope), "saved entry");
    const row = buildGatewaySessionRow({
      cfg: f.config,
      agentId: scope.agentId,
      key: scope.sessionKey,
      entry,
      store: { [scope.sessionKey]: entry },
      storePath: openOpenClawAgentDatabase(scope).path,
      preparedAcpMeta: null,
      preparedRepositoryWorkspace: null,
      activeModel: null,
    });
    expect(buildGatewaySessionSnapshot({ sessionRow: row })).toMatchObject({
      session: { sessionModelRevision: revision },
    });
  }
});

it.each(["missing", "foreign"] as const)(
  "rejects %s session ownership before catalog I/O",
  async (ownership, f) => {
    const sessionKey = "agent:main:hidden-catalog";
    await writeSessionFixture(
      { agentId: "main", sessionKey },
      {
        sessionId: "hidden-catalog-session",
        updatedAt: 1,
        createdActor:
          ownership === "foreign"
            ? {
                type: "human",
                source: "profile",
                id: ensureProfileForEmail("hidden-catalog-owner@example.test").id,
              }
            : undefined,
      },
    );
    const respond = await f.request({ sessionKey, view: "configured" });
    expect(respond).toHaveBeenCalledExactlyOnceWith(false, undefined, {
      code: "INVALID_REQUEST",
      message: `Session "${sessionKey}" was not found.`,
    });
    expect(f.readPrepared).not.toHaveBeenCalled();
    expect(f.loadDeferred).not.toHaveBeenCalled();
  },
);

it.each([
  "selected patch",
  "recorded harness",
  "locked harness",
  "unselected model",
  "selected reset",
  "store close",
  "same-file reopen",
  "profile alias change",
  "catalog owner",
] as const)("revalidates selected catalog after %s", async (change, f) => {
  let closedStorePath: string | undefined;
  const scope = await f.saveSession("agent:main:held-saved", "pinned");
  const respond = await duringCatalog(
    f,
    { sessionKey: scope.sessionKey, view: "configured" },
    async () => {
      if (change === "selected patch") {
        await patchSessionEntryCore(scope, () => ({ label: "changed", lastReadAt: 2 }), {
          preserveActivity: true,
          skipMaintenance: true,
        });
      } else if (change === "recorded harness" || change === "locked harness") {
        await writeSessionFixture(scope, {
          agentHarnessId: "openclaw",
          totalTokens: 10,
          ...(change === "locked harness" ? { modelSelectionLocked: true } : {}),
        });
      } else if (change === "unselected model") {
        const other = await f.saveSession("agent:main:other");
        await writeSessionFixture(other, { modelOverride: "replacement" });
      } else if (change === "selected reset") {
        await writeSessionFixture(scope, {
          sessionId: "replacement",
          lifecycleRevision: "replacement",
        });
      } else if (change === "store close" || change === "same-file reopen") {
        const database = openOpenClawAgentDatabase(scope);
        if (change === "same-file reopen") {
          await closeOpenClawAgentDatabaseByPathAsync(database.path);
          openOpenClawAgentDatabase(scope);
        } else {
          closeOpenClawAgentDatabaseByPath(database.path);
          closedStorePath = database.path;
        }
      } else if (change === "profile alias change") {
        publishUserProfileAliasChange();
      } else {
        f.invalidateSnapshot();
      }
    },
    undefined,
    change === "same-file reopen",
  );
  if (
    change === "selected patch" ||
    change === "recorded harness" ||
    change === "unselected model" ||
    change === "profile alias change"
  ) {
    if (change === "selected patch") {
      expect(loadSessionEntry(scope)).toMatchObject({ label: "changed", lastReadAt: 2 });
    }
    expectPersonal(respond, f.authProfileId);
  } else {
    expectError(respond, {
      code: "UNAVAILABLE",
      message: expect.stringMatching(/changed|current/),
      retryable: true,
      retryAfterMs: 0,
    });
    if (closedStorePath) {
      await closeOpenClawAgentDatabaseByPathAsync(closedStorePath);
    }
  }
});

it.each(["git co-author preference", "role"] as const)(
  "publishes a started read after a requester %s change and admits the next read with it",
  async (change, f) => {
    const roles: Record<string, { agents: string; scopes: string[] }> =
      f.config.gateway.roles.definitions;
    roles.denied = { agents: "*", scopes: [] };
    const started = await duringCatalog(f, { agentId: "main", view: "configured" }, () =>
      change === "role"
        ? setCanonicalUserProfileRole(f.person.id, "denied").then(() => undefined)
        : setCanonicalUserPreferences(f.person.id, { "git.coauthor.enabled": true }).then(
            () => undefined,
          ),
    );
    expectModels(started, true);
    const next = await f.request({ agentId: "main", view: "configured" });
    if (change === "role") {
      expect(next).toHaveBeenCalledExactlyOnceWith(false, undefined, expect.anything());
    } else {
      expectModels(next, true);
    }
  },
);

it("retains session pins independently of viewer defaults", async (f) => {
  f.config.agents = {
    ...f.config.agents,
    ownership: "explicit",
    defaults: {
      ...f.config.agents?.defaults,
      systemAgent: { agentId: "main" },
    },
    entries: { main: {}, other: {} },
  };
  await f.state.writeConfig(f.config);
  const sessionKey = "agent:main:saved";
  await f.saveSession(sessionKey, "pinned");
  clearUserProfileAuthLink({ profileId: f.person.id, provider: "openai" });
  const saved = await f.request({ sessionKey, view: "configured" });
  expectPersonal(saved, f.authProfileId);
  const neutral = await f.request({ agentId: "main", view: "configured" });
  expectReply(neutral, {
    models: [expect.objectContaining({ available: false })],
    accountSelection: { kind: "automatic", label: "Automatic account selection" },
  });
  const mismatch = await f.request({ agentId: "other", sessionKey, view: "configured" });
  expectError(mismatch, { code: "INVALID_REQUEST" });
  expect(f.loadDeferred).not.toHaveBeenCalled();
  expect(f.snapshot.authStore.profiles).toEqual({});
});

it.each([false, true])(
  "uses the permitted turn model for a denied inherited parent without writing a child override (agent permits parent: %s)",
  async (agentPermitsParent, f) => {
    const configs: OpenClawConfig = f.config;
    configs.agents = {
      ...configs.agents,
      defaults: {
        ...configs.agents?.defaults,
        models: {
          "openai/gpt-5.6-luna": {},
          "openai/plain": {},
          ...(agentPermitsParent ? { "openai/old": {} } : {}),
        },
      },
      entries: {
        main: {},
        source: { model: { primary: "openai/plain", fallbacks: ["openai/gpt-5.6-luna"] } },
      },
    };
    configs.gateway = {
      ...configs.gateway,
      roles: {
        default: "reader",
        definitions: {
          reader: {
            agents: "*",
            scopes: ["operator.read"],
            sessions: { others: "none" },
            modelPolicy: { sourceAgent: "source" },
          },
        },
      },
    };
    await f.state.writeConfig(configs);
    const parentSessionKey = "agent:main:parent";
    const sessionKey = "agent:main:repository-child";
    await f.saveSession(parentSessionKey, {
      modelOverride: "old",
      providerOverride: "openai",
      modelOverrideSource: "user",
    });
    const child = await f.saveSession(sessionKey, { parentSessionKey });
    const retained = new Set<string | undefined>();
    const turns = new Set<string | undefined>();
    f.context.readPreparedModelsList = async ({ readScope }) => {
      const turn = readScope?.turnModel;
      retained.add(turn?.retainedOverride?.model ?? turn?.model);
      turns.add(turn?.model);
      return {
        models: [
          { id: "plain", provider: "openai", name: "Plain" },
          { id: "gpt-5.6-luna", provider: "openai", name: "Voice", input: ["text", "audio"] },
        ],
      };
    };
    const read = () => f.request({ sessionKey, view: "configured" });
    const first = await read();
    expect(retained).toEqual(new Set(["old"]));
    expect(turns).toEqual(new Set([agentPermitsParent ? "old" : "gpt-5.6-luna"]));
    expectReply(first, {
      modelSelectionPolicy: {
        restricted: true,
        defaultModel: agentPermitsParent ? "openai/plain" : "openai/gpt-5.6-luna",
      },
    });
    await f.saveSession(parentSessionKey, {
      modelOverride: "gpt-5.6-luna",
      providerOverride: "openai",
      modelOverrideSource: "user",
    });
    expectReply(await read(), {
      modelSelectionPolicy: { restricted: true, defaultModel: "openai/gpt-5.6-luna" },
    });
    expect(retained).toEqual(new Set(["old", "gpt-5.6-luna"]));
    expect(turns).toEqual(new Set([...(agentPermitsParent ? ["old"] : []), "gpt-5.6-luna"]));
    expect(loadSessionEntry(child)?.modelOverride).toBeUndefined();
  },
);

it.each(["denied", "allowed", "locked"])(
  "handles an absent inherited %s model before catalog projection",
  async (kind, f) => {
    const cfg: OpenClawConfig = f.config;
    cfg.agents = {
      ...cfg.agents,
      defaults: {
        ...cfg.agents?.defaults,
        model: "fixture/voice",
        modelPolicy: {
          allow: ["fixture/voice", ...(kind === "allowed" ? ["fixture/removed"] : [])],
        },
      },
    };
    await f.state.writeConfig(cfg);
    const parentSessionKey = "agent:main:no-row-parent",
      sessionKey = "agent:main:no-row-child";
    const parent = await f.saveSession(parentSessionKey, {
      modelOverride: "removed",
      providerOverride: "fixture",
      modelOverrideSource: "user",
    });
    const child = await f.saveSession(sessionKey, {
      parentSessionKey,
      modelSelectionLocked: kind === "locked",
    });
    const entry = expectDefined(loadSessionEntry(child), "child");
    const turn = await resolveGatewaySessionTurnModelRef({
      cfg,
      agentId: "main",
      sessionKey,
      entry,
    });
    const row = buildGatewaySessionRow({
      cfg,
      key: sessionKey,
      agentId: "main",
      entry,
      store: {
        [sessionKey]: entry,
        [parentSessionKey]: expectDefined(loadSessionEntry(parent), "parent"),
      },
      storePath: "",
      lightweightListRow: true,
      skipTranscriptUsageFallback: true,
    });
    const expected = kind === "denied" ? "voice" : "removed";
    expect([turn?.model, row.model]).toEqual([expected, expected]);
    expect(loadSessionEntry(child)).toEqual(entry);
  },
);

it.each(["denied", "inherited", "default"] as const)(
  "refreshes an inherited catalog after a parent switch (%s child)",
  async (kind, f) => {
    const cfg: OpenClawConfig = f.config;
    cfg.agents = {
      ...cfg.agents,
      defaults: {
        ...cfg.agents?.defaults,
        model: "openai/voice",
        modelPolicy: { allow: ["openai/voice", "openai/plain"] },
      },
    };
    await f.state.writeConfig(cfg);
    const parentSessionKey = "agent:main:parent";
    const sessionKey = "agent:main:repository-child";
    const setParent = (modelOverride: string) =>
      f.saveSession(parentSessionKey, {
        modelOverride,
        providerOverride: "openai",
        modelOverrideSource: "user",
      });
    await setParent("plain");
    const child = await f.saveSession(sessionKey, {
      parentSessionKey,
      ...(kind === "denied"
        ? { providerOverride: "openai", modelOverride: "old", modelOverrideSource: "user" }
        : kind === "default"
          ? { modelOverrideSource: "default" }
          : {}),
    });
    const original = loadSessionEntry(child);
    const turns: string[] = [];
    f.context.readPreparedModelsList = async ({ readScope }) => {
      turns.push(readScope?.turnModel?.model ?? "none");
      return {
        models: [
          { id: "plain", name: "Plain", provider: "openai" },
          { id: "voice", name: "Voice", provider: "openai", input: ["text", "audio"] },
        ],
      };
    };
    const read = async () => {
      const reply = await f.request({ sessionKey, view: "configured" });
      const result = asNullableRecord(reply.mock.calls[0]?.[1]);
      expect(result?.sessionModelRevision).toEqual(expect.any(String));
      return result?.sessionModelRevision;
    };
    const before = await read();
    await setParent("voice");
    const after = await read();
    expect.soft(turns).toEqual([kind === "default" ? "voice" : "plain", "voice"]);
    expect(before === after).toBe(kind === "default");
    expect(loadSessionEntry(child)).toEqual(original);
  },
);

it.each(["voice", "plain"])(
  "keeps a locked child's inherited %s model unless it has its own selection",
  async (parent, f) => {
    const primary = parent === "voice" ? "plain" : "voice";
    const cfg: OpenClawConfig = f.config;
    cfg.agents = {
      ...cfg.agents,
      defaults: { ...cfg.agents?.defaults, model: `fixture/${primary}`, sandbox: { mode: "off" } },
    };
    cfg.gateway = { ...cfg.gateway, controlUi: { experimental: { audioRecordings: true } } };
    await f.state.writeConfig(cfg);
    const parentSessionKey = "agent:main:locked-parent";
    await f.saveSession(parentSessionKey, {
      modelOverride: parent,
      providerOverride: "fixture",
      modelOverrideSource: "user",
    });
    f.context.readPreparedModelsList = async () => ({
      models: [
        { provider: "fixture", id: "plain", name: "Plain", input: ["text"] },
        { provider: "fixture", id: "voice", name: "Voice", input: ["text", "audio"] },
      ],
    });
    for (const kind of ["inherited", "direct", "default"]) {
      const sessionKey = `agent:main:locked-child-${kind}`;
      const target = await f.saveSession(sessionKey, {
        parentSessionKey,
        modelSelectionLocked: true,
        ...(kind === "direct"
          ? { providerOverride: "fixture", modelOverride: primary, modelOverrideSource: "user" }
          : kind === "default"
            ? { modelOverrideSource: "default" }
            : {}),
      });
      const entry = loadSessionEntry(target);
      const turn = await resolveGatewaySessionTurnModelRef({
        cfg,
        sessionKey,
        entry,
        agentId: "main",
      });
      const expected = kind === "inherited" ? parent : primary;
      expect.soft(turn?.model).toBe(expected);
      const params = attachmentParams(
        `locked-${kind}`,
        "clip.wav",
        Buffer.from(
          "524946462800000057415645666d74201000000001000100803e0000007d000002001000646174610400000001000200",
          "hex",
        ),
        { message: "", sessionKey },
      );
      Object.assign(expectDefined(params.attachments[0], "recording attachment"), {
        type: "native-audio",
        mimeType: "audio/wav",
      });
      const { result } = await prepareAttachmentFixture({
        params,
        session: { cfg, entry, resolvedSessionModel: turn },
        context: f.context,
        abortCleanup: () => {},
      });
      expect.soft(result.ok).toBe(expected === "voice");
      expect(loadSessionEntry(target)).toEqual(entry);
    }
  },
);

it.each(["gemini-2.5-flash", "plain"])(
  "presents the effective %s primary before the parent gains a permitted pin",
  async (primary, f) => {
    const voice = "gemini-2.5-flash";
    const other = primary === voice ? "plain" : voice;
    const cfg: OpenClawConfig = f.config;
    cfg.agents = {
      ...cfg.agents,
      defaults: {
        ...cfg.agents?.defaults,
        model: `google/${primary}`,
        modelPolicy: { allow: [`google/${voice}`, "google/plain"] },
        sandbox: { mode: "off" },
      },
    };
    cfg.gateway = { ...cfg.gateway, controlUi: { experimental: { audioRecordings: true } } };
    await f.state.writeConfig(cfg);
    const parentSessionKey = "agent:main:initial-parent",
      sessionKey = "agent:main:initial-child";
    const parent = await f.saveSession(parentSessionKey);
    const child = await f.saveSession(sessionKey, {
      parentSessionKey,
      providerOverride: "google",
      modelOverride: "gemini-2.0-flash",
      modelOverrideSource: "user",
      agentRuntimeOverride: "codex",
    });
    const entry = expectDefined(loadSessionEntry(child), "child entry");
    f.context.readPreparedModelsList = async () => ({
      models: [
        { provider: "google", id: "plain", name: "Plain", input: ["text"] },
        {
          provider: "google",
          id: voice,
          name: "Voice",
          input: ["text", "audio"],
          agentRuntime: { id: "openclaw", source: "model" },
        },
      ],
    });
    for (const inherit of [false, true]) {
      if (inherit) {
        await f.saveSession(parentSessionKey, {
          providerOverride: "google",
          modelOverride: other,
          modelOverrideSource: "user",
        });
      }
      const expected = inherit ? other : primary;
      const turn = await resolveGatewaySessionTurnModelRef({
        cfg,
        sessionKey,
        entry,
        agentId: "main",
      });
      const row = buildGatewaySessionRow({
        cfg,
        agentId: "main",
        key: sessionKey,
        entry,
        store: {
          [sessionKey]: entry,
          [parentSessionKey]: expectDefined(loadSessionEntry(parent), "parent entry"),
        },
        storePath: "",
        skipTranscriptUsageFallback: true,
        lightweightListRow: true,
      });
      expect
        .soft(row)
        .toMatchObject({ model: expected, modelOverrideSource: inherit ? "inherited" : null });
      expect
        .soft(turn)
        .toMatchObject({ provider: "google", model: expected, replacedOverride: true });
      const params = attachmentParams(
        `child-${expected}`,
        "clip.wav",
        Buffer.from(
          "524946462800000057415645666d74201000000001000100803e0000007d000002001000646174610400000001000200",
          "hex",
        ),
        { message: "", sessionKey },
      );
      Object.assign(expectDefined(params.attachments[0], "recording attachment"), {
        type: "native-audio",
        mimeType: "audio/wav",
      });
      const { result } = await prepareAttachmentFixture({
        params,
        session: { cfg, entry, resolvedSessionModel: turn },
        context: f.context,
        abortCleanup: () => {},
      });
      expect.soft(result.ok).toBe(expected === voice);
      expect(loadSessionEntry(child)).toEqual(entry);
    }
  },
);

it("only exposes the allowed parent after an authoritative child reset", async (f) => {
  const cfg: OpenClawConfig = f.config;
  cfg.agents = {
    ...cfg.agents,
    defaults: {
      ...cfg.agents?.defaults,
      model: "google/plain",
      modelPolicy: { allow: ["google/plain", "google/gemini-2.5-flash", "other/*"] },
    },
  };
  cfg.gateway = { ...cfg.gateway, controlUi: { experimental: { audioRecordings: true } } };
  cfg.agents.defaults = { ...cfg.agents.defaults, sandbox: { mode: "off" } };
  await f.state.writeConfig(cfg);
  const parentSessionKey = "agent:main:parent";
  const sessionKey = "agent:main:repository-child";
  await f.saveSession(parentSessionKey, {
    providerOverride: "google",
    modelOverride: "gemini-2.5-flash",
    modelOverrideSource: "user",
  });
  const child = await f.saveSession(sessionKey, {
    parentSessionKey,
    modelOverride: "gemini-2.0-flash",
    providerOverride: "google",
    modelOverrideSource: "user",
    agentRuntimeOverride: "codex",
  });
  const entry = loadSessionEntry(child);
  const params = attachmentParams(
    "inherited-runtime",
    "clip.wav",
    Buffer.from(
      "524946462800000057415645666d74201000000001000100803e0000007d000002001000646174610400000001000200",
      "hex",
    ),
    { message: "", sessionKey },
  );
  Object.assign(expectDefined(params.attachments[0], "recording attachment"), {
    type: "native-audio",
    mimeType: "audio/wav",
  });
  f.context.readPreparedModelsList = async () => ({
    models: [
      { id: "plain", provider: "google", name: "Plain", input: ["text"] },
      {
        id: "gemini-2.5-flash",
        provider: "google",
        name: "Voice",
        agentRuntime: { id: "openclaw", source: "model" },
        input: ["text", "audio"],
      },
    ],
  });
  for (const authoritative of [false, true]) {
    const turn = await resolveGatewaySessionTurnModelRef({
      cfg,
      agentId: "main",
      sessionKey,
      entry,
      catalog: { entries: [], routeVariants: [], authoritative },
    });
    expect.soft(turn?.model).toBe(authoritative ? "gemini-2.5-flash" : "plain");
    const { result } = await prepareAttachmentFixture({
      params,
      session: { cfg, entry, resolvedSessionModel: turn },
      abortCleanup: () => {},
      context: f.context,
    });
    expect(result.ok).toBe(authoritative);
    expect(loadSessionEntry(child)).toEqual(entry);
  }
});

it("shares native selection revisions with rows without borrowing host auth", async (f) => {
  clearUserProfileAuthLink({ profileId: f.person.id, provider: "openai" });
  const sessionKey = "agent:main:harness:catalog-native:saved";
  const scope = await f.saveSession(sessionKey, {
    sessionId: "catalog-native-session",
    agentHarnessId: "catalog-native",
    modelSelectionLocked: true,
  });
  let ownership: AgentHarnessSessionRuntimeOwnership = { model: "native", auth: "native" };
  const registry = createEmptyPluginRegistry();
  registry.agentHarnesses.push({
    pluginId: "catalog-native",
    source: "test",
    harness: {
      id: "catalog-native",
      label: "Native catalog fixture",
      supports: () => ({ supported: true }),
      runAttempt: async () => {
        throw new Error("A model read must not run inference");
      },
      resolveSessionRuntimeOwnership: (params) => {
        params.assertCurrent();
        return params.sessionKey === sessionKey && params.sessionId === "catalog-native-session"
          ? ownership
          : undefined;
      },
    },
  });
  setActivePluginRegistry(registry);
  try {
    const read = async () => {
      const direct = await f.request({ sessionKey, view: "configured" });
      expectReply(direct, {
        models: [expect.objectContaining({ id: "gpt-5.6-luna", provider: "openai" })],
        sessionModelRevision: expect.any(String),
      });
      const payload = direct.mock.calls[0]?.[1];
      const revision = asNullableRecord(payload)?.sessionModelRevision;
      const entry = expectDefined(loadSessionEntry(scope), "saved native entry");
      const row = buildGatewaySessionRow({
        cfg: f.config,
        agentId: scope.agentId,
        key: scope.sessionKey,
        entry,
        store: { [scope.sessionKey]: entry },
        storePath: openOpenClawAgentDatabase(scope).path,
        preparedAcpMeta: null,
        preparedRepositoryWorkspace: null,
        preparedRuntimeOwnership: ownership,
        activeModel: null,
      });
      expect(row.sessionModelRevision).toBe(revision);
      return { revision, payload };
    };
    const initial = await read();
    expect(initial.payload).not.toHaveProperty("models.0.available");
    let revision = initial.revision;
    for (const next of [
      { model: "native", auth: "host" },
      { model: "native", auth: "native", modelRef: { provider: "openai", model: "gpt-5.6-luna" } },
      { model: "native", auth: "native", modelRef: { provider: "openai", model: "gpt-5.6-sol" } },
    ] satisfies AgentHarnessSessionRuntimeOwnership[]) {
      ownership = next;
      const current = await read();
      expect(current.revision).not.toBe(revision);
      revision = current.revision;
    }
    const neutral = await f.request({ agentId: "main", view: "configured" });
    expectModels(neutral, false);
    expect(f.snapshot.entries[0]).not.toHaveProperty("available");
  } finally {
    resetPluginRuntimeStateForTest();
  }
});

it("does not use viewer defaults for unpinned sessions", async (f) => {
  expectModels(await f.request({ agentId: "main", view: "configured" }), true);
  expectModels(await f.request({ sessionKey: "agent:main:uncreated", view: "configured" }), false);
});

it("previews owned drafts without mutating shared accounts", async (f) => {
  clearUserProfileAuthLink({ profileId: f.person.id, provider: "openai" });
  const before = readUserModelAuthProfile(f.authProfileId);
  const preview = await f.request({
    agentId: "main",
    authProfileId: f.authProfileId,
    view: "configured",
  });
  expectReply(preview, {
    models: [expect.objectContaining({ available: true })],
    accountSelection: personalSelection(f.authProfileId),
  });
  const inventory = await f.request({
    agentId: "main",
    authProfileId: f.authProfileId,
    view: "provider-config",
  });
  expect(inventory.mock.calls[0]?.[1]).not.toHaveProperty("accountSelection");
  expect(listUserProfileAuthLinks(f.person.id)).toEqual([]);
  expect(readUserModelAuthProfile(f.authProfileId)).toEqual(before);
  expect(f.snapshot.authStore.profiles).toEqual({});
  expect(f.loadDeferred).not.toHaveBeenCalled();
});

it.each(["foreign admin", "anonymous", "synthetic", "forged locator"] as const)(
  "rejects %s before private catalog reads",
  async (caller, f) => {
    let authProfileId = f.authProfileId;
    if (caller === "foreign admin") {
      const other = ensureProfileForEmail("other-reader@example.test");
      f.client.connect.scopes = ["operator.admin"];
      f.client.authenticatedUserProfile = gatewayProfile(
        other.id,
        other.displayName,
        other.updatedAt,
      );
    } else if (caller === "synthetic") {
      f.client.internal = { syntheticClient: true };
    } else if (caller === "forged locator") {
      authProfileId = "personal:missing:missing";
    }
    const result = await f.request(
      { agentId: "main", authProfileId },
      caller === "anonymous" ? { client: null } : {},
    );
    expectError(result, { code: "FORBIDDEN" });
    expect(f.readPrepared).not.toHaveBeenCalled();
  },
);

it("rejects combined session and draft selectors", async (f) => {
  const result = await f.request({
    sessionKey: "agent:main:saved",
    authProfileId: f.authProfileId,
  });
  expectError(result, { code: "INVALID_REQUEST" });
  expect(f.readPrepared).not.toHaveBeenCalled();
});

it.each(["disconnect", "role loss", "abort"] as const)(
  "rechecks draft authority after %s",
  async (loss, f) => {
    const abort = new AbortController();
    const result = await duringCatalog(
      f,
      { agentId: "main", authProfileId: f.authProfileId },
      () => {
        if (loss === "disconnect") {
          f.clients.delete(f.client);
        } else if (loss === "role loss") {
          f.config.gateway.roles.definitions.reader.scopes = [];
        } else {
          abort.abort();
        }
      },
      { signal: abort.signal },
    );
    expectError(result, { code: "FORBIDDEN" });
    expect(f.snapshot.authStore.profiles).toEqual({});
  },
);
