import { expect, onTestFinished, test, vi } from "vitest";
import { getRuntimeConfig, setRuntimeConfigSnapshot } from "../config/io.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import {
  resolveSqliteStoreScope,
  runExclusiveSqliteSessionWrite,
} from "../config/sessions/session-accessor.sqlite-scope.js";
import * as sessionMembers from "../config/sessions/session-sharing-store.native.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createDeferredCore } from "../shared/deferred.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { linkOpenClawIdUserProfile } from "../state/user-profile-openclaw-id.worker.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureGatewayOwnerProfile, ensureProfileForEmail } from "../state/user-profiles.js";
import {
  setOpenClawIdMemberAccountLookup,
  setOpenClawIdTunnelPrincipalLookup,
  type OpenClawIdTunnelPrincipal,
} from "./openclaw-id/tunnel-principal.js";
import {
  chatSendOwner,
  createGuestSandboxSessionConfig,
  setupSessionCreateTestHarness,
  requireNonEmptyString,
} from "./server.sessions.create.test-support.js";
import { gatewayConnect, gatewayProfile } from "./server/client-fixtures.test-support.js";
import { resolveSessionMutationAuthorizationAsync } from "./session-sharing-authorization-async.js";
import { SessionMutationAuthorizationChangedError } from "./session-sharing.js";
import { resolveGatewaySessionStoreTargetInWorker } from "./session-utils-store-worker.js";
import { testState, writeSessionStore } from "./test-helpers.js";
import {
  createCompactedSessionFixture,
  sessionStoreEntry,
  directSessionReq,
  seedSessionTranscript,
} from "./test/server-sessions.test-helpers.js";

const { createSessionStoreDir } = setupSessionCreateTestHarness();

test("required operator sandbox follows new session ownership across create, patch, and patchMany", async () => {
  const { storePath } = await createSessionStoreDir();

  const cfg = createGuestSandboxSessionConfig(storePath, "view");
  const context = { getRuntimeConfig: () => cfg };

  for (const [method, suffix, systemActor] of [
    ["sessions.create", "create", false],
    ["sessions.patch", "patch", false],
    ["sessions.patchMany", "patch-many", false],
    ["sessions.create", "owner-create", true],
    ["sessions.patch", "owner-patch", true],
    ["sessions.patchMany", "owner-patch-many", true],
  ] as const) {
    const profile = systemActor
      ? ensureGatewayOwnerProfile("Gateway Owner")
      : ensureProfileForEmail(`sandboxed-session-${suffix}@example.com`);
    if (!systemActor) {
      setUserProfileRole(profile.id, "guest");
    }
    const client = {
      ...(systemActor ? { internal: { operatorRoleActor: { kind: "system" } } } : {}),
      connect: gatewayConnect(["operator.read", "operator.write"]),
      authenticatedUserProfile: gatewayProfile(profile.id, profile.displayName, profile.updatedAt),
    } as never;
    const key = `agent:main:dashboard:role-sandbox-${suffix}`;
    const request =
      method === "sessions.create"
        ? { agentId: "main", key }
        : method === "sessions.patch"
          ? { key, label: `Guest session ${suffix}` }
          : { patch: { label: `Guest session ${suffix}` }, targets: [{ key }] };

    const created = await directSessionReq<{ outcomes?: Array<{ ok: boolean }> }>(method, request, {
      client,
      context,
    });

    expect(created.ok, JSON.stringify(created.error)).toBe(true);
    if (method === "sessions.patchMany") {
      expect(created.payload?.outcomes).toEqual([{ ok: true, key }]);
    }
    const createdEntry = loadSessionEntry({ agentId: "main", sessionKey: key, storePath });
    expect(createdEntry).toMatchObject({
      createdActor: { type: "human", source: "profile", id: profile.id },
    });
    expect(createdEntry?.sandbox).toBe(systemActor ? undefined : "required");
  }
});

test("operator role agent allowlists protect creation without blocking existing sessions", async () => {
  const { storePath } = await createSessionStoreDir();
  const profile = ensureProfileForEmail("restricted-session-creator@example.com");
  setUserProfileRole(profile.id, "guest");
  const cfg = {
    ...getRuntimeConfig(),
    session: { ...getRuntimeConfig().session, store: storePath },
    gateway: {
      ...getRuntimeConfig().gateway,
      roles: {
        default: "guest",
        definitions: {
          guest: {
            sessions: { others: "view" as const },
            agents: ["guest-only"],
            scopes: ["operator.read" as const, "operator.write" as const],
          },
        },
      },
    },
  };
  const client = {
    connect: gatewayConnect(["operator.read", "operator.write"]),
    authenticatedUserProfile: gatewayProfile(profile.id, profile.displayName, profile.updatedAt),
  } as never;
  const requestOptions = { client, context: { getRuntimeConfig: () => cfg } };
  const deniedKey = "agent:main:dashboard:role-denied";

  const created = await directSessionReq(
    "sessions.create",
    { agentId: "main", key: deniedKey },
    requestOptions,
  );
  expect(created).toMatchObject({
    ok: false,
    error: { code: "FORBIDDEN", message: expect.stringContaining('agent "main"') },
  });
  expect(loadSessionEntry({ agentId: "main", sessionKey: deniedKey, storePath })).toBeUndefined();

  const patched = await directSessionReq(
    "sessions.patch",
    { key: deniedKey, label: "bypass attempt" },
    requestOptions,
  );
  expect(patched).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });

  const patchedMany = await directSessionReq<{ outcomes: Array<{ ok: boolean; error?: unknown }> }>(
    "sessions.patchMany",
    { patch: { label: "bulk bypass attempt" }, targets: [{ key: deniedKey }] },
    requestOptions,
  );
  expect(patchedMany).toMatchObject({
    ok: true,
    payload: { outcomes: [{ ok: false, error: { code: "FORBIDDEN" } }] },
  });
  expect(loadSessionEntry({ agentId: "main", sessionKey: deniedKey, storePath })).toBeUndefined();

  const existingKey = "agent:main:dashboard:role-existing";
  await writeSessionStore({
    entries: {
      [existingKey]: sessionStoreEntry("role-existing-session", {
        createdActor: { type: "human", source: "profile", id: profile.id },
      }),
    },
  });
  expect(loadSessionEntry({ agentId: "main", sessionKey: existingKey, storePath })).toMatchObject({
    sessionId: "role-existing-session",
  });
  expect(
    (await resolveGatewaySessionStoreTargetInWorker({ cfg, key: existingKey, agentId: "main" }))
      .storePath,
  ).toBe(storePath);
  const adopted = await directSessionReq(
    "sessions.create",
    { agentId: "main", key: existingKey },
    requestOptions,
  );
  expect(adopted.ok).toBe(true);
  const existingPatch = await directSessionReq(
    "sessions.patch",
    { key: existingKey, label: "still allowed" },
    requestOptions,
  );
  expect(existingPatch.ok).toBe(true);
});

test.each(
  [undefined, "admin"].flatMap((defaultRole) =>
    (["sessions.create", "sessions.reset"] as const).map((method) => ({ defaultRole, method })),
  ),
)(
  "ID member $method keeps its profile agent ceiling with named-role default $defaultRole",
  async ({ defaultRole, method }) => {
    const { storePath } = await createSessionStoreDir();
    const profile = ensureProfileForEmail("linked-member-session-creator@example.test");
    setUserProfileRole(profile.id, "member");
    const cfg: OpenClawConfig = {
      ...getRuntimeConfig(),
      session: { ...getRuntimeConfig().session, store: storePath },
      gateway: {
        ...getRuntimeConfig().gateway,
        openclawId: { enabled: true },
        roles: {
          default: defaultRole,
          definitions: {
            admin: { agents: "*", scopes: ["operator.admin"], sessions: { others: "write" } },
            member: {
              agents: [],
              scopes: ["operator.read", "operator.write"],
              sessions: { others: "none" },
            },
          },
        },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    const principal: OpenClawIdTunnelPrincipal = {
      kind: "member",
      peerKey: `iroh:${"ab".repeat(32)}`,
      accountId: "linked-member",
      role: "admin",
    };
    linkOpenClawIdUserProfile(
      { profileId: profile.id, accountId: principal.accountId, email: null },
      {},
    );
    setOpenClawIdMemberAccountLookup((accountId) => accountId === principal.accountId);
    setOpenClawIdTunnelPrincipalLookup(() => principal);
    const localClient = {
      connect: gatewayConnect(["operator.read", "operator.write"]),
      authenticatedUserProfile: gatewayProfile(profile.id),
    };
    const memberClient = { ...localClient, internal: { openclawIdPrincipal: principal } };
    const context = { getRuntimeConfig: () => cfg };
    const key = "agent:main:dashboard:member-agent-denied";
    try {
      const denied = await directSessionReq(
        method,
        { key },
        {
          client: memberClient,
          context,
        },
      );
      expect(denied).toMatchObject({
        ok: false,
        error: { code: "FORBIDDEN", message: expect.stringContaining('agent "main"') },
      });
      expect(loadSessionEntry({ agentId: "main", sessionKey: key, storePath })).toBeUndefined();

      const local = await directSessionReq(
        method,
        { key },
        {
          client: localClient,
          context,
        },
      );
      expect(local).toMatchObject({
        ok: false,
        error: { code: "FORBIDDEN", message: expect.stringContaining('agent "main"') },
      });
      expect(loadSessionEntry({ agentId: "main", sessionKey: key, storePath })).toBeUndefined();

      await writeSessionStore({
        entries: {
          [key]: sessionStoreEntry("existing-member-session", {
            createdActor: { type: "human", source: "profile", id: profile.id },
          }),
        },
      });
      const existing = await directSessionReq(method, { key }, { client: memberClient, context });
      expect(existing.ok, JSON.stringify(existing.error)).toBe(true);

      cfg.gateway!.roles!.definitions.member!.agents = ["main"];
      const allowedKey = "agent:main:dashboard:member-agent-allowed";
      const allowed = await directSessionReq(
        method,
        { key: allowedKey },
        {
          client: memberClient,
          context,
        },
      );
      expect(allowed.ok, JSON.stringify(allowed.error)).toBe(true);
      expect(
        loadSessionEntry({ agentId: "main", sessionKey: allowedKey, storePath }),
      ).toBeDefined();
    } finally {
      setOpenClawIdTunnelPrincipalLookup(undefined);
      setOpenClawIdMemberAccountLookup(undefined);
    }
  },
);

test("sessions.create gives an initial turn in an existing session chat.send's run admission", async () => {
  const { storePath } = await createSessionStoreDir();
  const send = vi
    .spyOn(chatSendOwner, "handleDirectExternalChatSend")
    .mockImplementation(async ({ params, respond }) => {
      respond(true, { runId: params.idempotencyKey, status: "started" });
    });
  onTestFinished(() => send.mockRestore());
  const cfg = createGuestSandboxSessionConfig(storePath, "view");
  const context = { getRuntimeConfig: () => cfg };
  const guest = ensureProfileForEmail("invited-guest@example.com");
  setUserProfileRole(guest.id, "guest");
  const guestClient = {
    connect: gatewayConnect(["operator.read", "operator.write"]),
    authenticatedUserProfile: gatewayProfile(guest.id, guest.displayName, guest.updatedAt),
  } as never;
  const hostKey = "agent:main:dashboard:invited-host";
  const sandboxKey = "agent:main:dashboard:invited-sandbox";
  await writeSessionStore({
    entries: {
      [hostKey]: sessionStoreEntry("invited-host-session", {
        createdActor: { type: "human", source: "profile", id: "host-owner" },
      }),
      [sandboxKey]: sessionStoreEntry("invited-sandbox-session", {
        createdActor: { type: "human", source: "profile", id: guest.id },
        sandbox: "required",
      }),
    },
  });
  sessionMembers.addSessionMember(
    { agentId: "main", sessionKey: hostKey, storePath },
    { identityId: guest.id, addedBy: "host-owner", expectedSessionId: "invited-host-session" },
  );
  const adopt = (key: string, message: string) =>
    directSessionReq<{ runStarted?: boolean; runError?: unknown }>(
      "sessions.create",
      { agentId: "main", key, message },
      { client: guestClient, context },
    );

  // An invited member whose role requires a sandbox gets chat.send's refusal, not a host run.
  expect(await adopt(hostKey, "run on the host")).toMatchObject({
    ok: true,
    payload: {
      key: hostKey,
      runStarted: false,
      runError: { code: "FORBIDDEN", message: expect.stringContaining("sandboxed session") },
    },
  });
  expect(send).not.toHaveBeenCalled();

  const sandboxed = await adopt(sandboxKey, "run in the sandbox");
  expect(sandboxed).toMatchObject({ ok: true, payload: { key: sandboxKey, runStarted: true } });
  expect(send).toHaveBeenCalledOnce();
});

test("sessions.create revalidates parent participation before committing a fork transcript", async () => {
  const { storePath } = await createSessionStoreDir();
  const parentSessionKey = "agent:main:dashboard:participation-race-parent";
  const parentSessionId = "participation-race-parent-session";
  const childSessionKey = "agent:main:dashboard:participation-race-child";
  await writeSessionStore({
    entries: {
      [parentSessionKey]: sessionStoreEntry(parentSessionId, {
        visibility: "read-only",
        createdActor: { type: "human", source: "profile", id: "owner" },
      }),
    },
  });
  await seedSessionTranscript({
    agentId: "main",
    sessionId: parentSessionId,
    sessionKey: parentSessionKey,
    storePath,
    messages: [{ role: "user", content: "private parent context" }],
  });
  sessionMembers.addSessionMember(
    { agentId: "main", sessionKey: parentSessionKey, storePath },
    { identityId: "member", addedBy: "owner", expectedSessionId: parentSessionId },
  );
  const client = {
    authenticatedUserId: "member@example.com",
    authenticatedUserProfile: gatewayProfile("member", "Member"),
    connect: gatewayConnect(["operator.write"]),
  } as never;
  const requestParams = {
    agentId: "main",
    key: childSessionKey,
    parentSessionKey,
    fork: true,
  };
  const authorization = await resolveSessionMutationAuthorizationAsync({
    client,
    method: "sessions.create",
    requestParams,
    context: { getRuntimeConfig } as never,
  });
  using _ = { [Symbol.dispose]: () => authorization.authorization?.release?.() };
  expect(authorization.error).toBeNull();
  const assertCurrent = authorization.authorization?.assertCurrent;
  if (!assertCurrent) {
    throw new Error("sessions.create did not capture parent participation");
  }

  const writerEntered = createDeferredCore();
  const releaseWriter = createDeferredCore();
  const resolvedStore = resolveSqliteStoreScope(storePath, { agentId: "main" });
  const heldWriter = runExclusiveSqliteSessionWrite(
    resolvedStore,
    async () => {
      writerEntered.resolve();
      await releaseWriter.promise;
    },
    "session.transcript.batch",
  );
  await writerEntered.promise;
  const database = openOpenClawAgentDatabase({
    agentId: "main",
    ...(resolvedStore.path ? { path: resolvedStore.path } : {}),
  });
  const transcriptCount = () =>
    (
      database.db.prepare("SELECT count(*) AS count FROM transcript_events").get() as {
        count: number;
      }
    ).count;
  const beforeTranscriptCount = transcriptCount();
  const firstGuard = createDeferredCore();
  let guardCalls = 0;
  const { createGatewaySession } = await import("./session-create-service.js");
  const creating = createGatewaySession({
    cfg: getRuntimeConfig(),
    ...requestParams,
    commandSource: "test",
    commitGuard: () => {
      assertCurrent();
      guardCalls += 1;
      if (guardCalls === 1) {
        firstGuard.resolve();
      }
    },
  });

  try {
    await firstGuard.promise;
    sessionMembers.removeSessionMember(
      { agentId: "main", sessionKey: parentSessionKey, storePath },
      "member",
      undefined,
      parentSessionId,
    );
  } finally {
    releaseWriter.resolve();
    await heldWriter;
  }

  await expect(creating).rejects.toBeInstanceOf(SessionMutationAuthorizationChangedError);
  expect(
    loadSessionEntry({ agentId: "main", sessionKey: childSessionKey, storePath }),
  ).toBeUndefined();
  expect(transcriptCount()).toBe(beforeTranscriptCount);
});

test("createGatewaySession rejects explicit and key-derived unconfigured creation owners", async () => {
  const { createGatewaySession } = await import("./session-create-service.js");
  const cfg = { agents: { ownership: "explicit" as const, entries: { ops: {} } } };

  for (const { owner, message } of [
    { owner: { agentId: "main" }, message: 'Unknown agent id "main"' },
    {
      owner: { key: "agent:main:dashboard:unconfigured-owner" },
      message: 'Unknown agent id "main"',
    },
    { owner: { agentId: "   " }, message: 'Unknown agent id "   "' },
    { owner: { parentSessionKey: "agent:retired:main" }, message: 'Unknown agent id "retired"' },
    {
      owner: { agentId: "   ", parentSessionKey: "agent:ops:main" },
      message: 'Unknown agent id "   "',
    },
  ]) {
    await expect(
      createGatewaySession({ cfg, ...owner, commandSource: "test" }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST", message },
    });
  }
});

test.each([undefined, "agent:main:dashboard:memory-core-parent"])(
  "sessions.create gives plugin runtimes owned sessions with parent %s",
  async (parentSessionKey) => {
    const { storePath } = await createSessionStoreDir();
    await writeSessionStore({
      entries: parentSessionKey
        ? {
            [parentSessionKey]: sessionStoreEntry("memory-core-parent", {
              pluginOwnerId: "memory-core",
            }),
          }
        : { main: sessionStoreEntry("operator-owned-main") },
    });
    const pluginClient = {
      connect: { scopes: ["operator.write"], client: { id: "test" } },
      internal: { pluginRuntimeOwnerId: "memory-core" },
    } as never;

    const created = await directSessionReq<{
      key: string;
      entry: { parentSessionKey?: string; pluginOwnerId?: string };
    }>("sessions.create", parentSessionKey ? { parentSessionKey } : { agentId: "main" }, {
      client: pluginClient,
    });

    expect(created.ok, JSON.stringify(created.error)).toBe(true);
    expect(created.payload?.entry.parentSessionKey).toBe(parentSessionKey);
    if (parentSessionKey) {
      expect(loadSessionEntry({ sessionKey: parentSessionKey, storePath })?.pluginOwnerId).toBe(
        "memory-core",
      );
      return;
    }
    const key = requireNonEmptyString(created.payload?.key, "plugin-owned root session key");
    expect(created.payload?.entry).toMatchObject({ pluginOwnerId: "memory-core" });
    expect(loadSessionEntry({ sessionKey: key, storePath })).toMatchObject({
      pluginOwnerId: "memory-core",
    });

    const patched = await directSessionReq(
      "sessions.patch",
      { key, label: "Plugin-owned root" },
      { client: pluginClient },
    );

    expect(patched.ok, JSON.stringify(patched.error)).toBe(true);
    expect(loadSessionEntry({ sessionKey: key, storePath })).toMatchObject({
      label: "Plugin-owned root",
      pluginOwnerId: "memory-core",
    });
  },
);

test("sessions.create prevents plugin runtimes from adopting, linking, or forking foreign sessions", async () => {
  const { storePath } = await createSessionStoreDir();
  await writeSessionStore({
    entries: {
      "agent:main:dashboard:foreign-owned": sessionStoreEntry("foreign-session", {
        pluginOwnerId: "other-plugin",
      }),
      "agent:main:dashboard:operator-owned": sessionStoreEntry("operator-session"),
    },
  });
  const pluginClient = {
    connect: { scopes: ["operator.write"], client: { id: "test" } },
    internal: { pluginRuntimeOwnerId: "memory-core" },
  } as never;

  for (const { name, params, action, target } of [
    {
      name: "forking a foreign plugin transcript",
      params: { parentSessionKey: "agent:main:dashboard:foreign-owned", fork: true },
      action: "fork",
      target: "agent:main:dashboard:foreign-owned",
    },
    {
      name: "linking a foreign plugin parent",
      params: { parentSessionKey: "agent:main:dashboard:foreign-owned" },
      action: "link",
      target: "agent:main:dashboard:foreign-owned",
    },
    {
      name: "forking an operator-owned transcript",
      params: { parentSessionKey: "agent:main:dashboard:operator-owned", fork: true },
      action: "fork",
      target: "agent:main:dashboard:operator-owned",
    },
    {
      name: "adopting a foreign plugin session",
      params: { key: "agent:main:dashboard:foreign-owned" },
      action: "adopt",
      target: "agent:main:dashboard:foreign-owned",
    },
    {
      name: "adopting an operator-owned session",
      params: { key: "agent:main:dashboard:operator-owned" },
      action: "adopt",
      target: "agent:main:dashboard:operator-owned",
    },
  ]) {
    const created = await directSessionReq("sessions.create", params, { client: pluginClient });

    expect(created.ok, name).toBe(false);
    expect(created.error, name).toMatchObject({
      code: "INVALID_REQUEST",
      message: `Plugin "memory-core" cannot ${action} session "${target}" because it did not create it.`,
    });
    expect(loadSessionEntry({ sessionKey: target, storePath })).toBeDefined();
  }
});

test("public session mutations reserve agent harness-owned session keys", async () => {
  const { storePath } = await createSessionStoreDir();

  for (const key of [
    "harness:codex:supervision:native-thread",
    "agent:main:harness:codex:supervision:native-thread",
  ]) {
    for (const [method, params] of [
      ["sessions.create", { agentId: "main", key }],
      ["sessions.patch", { agentId: "main", key, label: "Public overwrite" }],
      ["sessions.reset", { agentId: "main", key }],
    ] as const) {
      const rejected = await directSessionReq(method, params);
      expect(rejected.ok).toBe(false);
      expect(rejected.error).toMatchObject({
        code: "INVALID_REQUEST",
        message: "Session key namespace is reserved for agent harness-owned sessions.",
      });
    }
  }

  const ordinary = await directSessionReq<{ key: string }>("sessions.create", {
    agentId: "main",
    key: "ordinary-session",
  });
  expect(ordinary.ok).toBe(true);
  expect(ordinary.payload?.key).toBe("agent:main:ordinary-session");

  expect(
    loadSessionEntry({
      sessionKey: "agent:main:harness:codex:supervision:native-thread",
      storePath,
    }),
  ).toBeUndefined();
  expect(loadSessionEntry({ sessionKey: "agent:main:ordinary-session", storePath })).toBeDefined();
});

test.each([false, true])(
  "sessions.create adopts existing harness sessions only when unlocked (locked=%s)",
  async (locked) => {
    const { storePath } = await createSessionStoreDir();
    const key = locked
      ? "agent:main:harness:codex:supervision:native-thread"
      : "agent:main:harness:legacy-notes";
    await writeSessionStore({
      entries: {
        [key]: locked
          ? sessionStoreEntry("locked-session", {
              agentHarnessId: "codex",
              modelSelectionLocked: true,
            })
          : sessionStoreEntry("legacy-session", { label: "Legacy notes" }),
      },
    });

    const created = await directSessionReq<{
      key: string;
      sessionId: string;
    }>("sessions.create", {
      agentId: "main",
      key,
      ...(locked ? {} : { label: "Updated notes" }),
    });

    if (locked) {
      expect(created.ok).toBe(false);
      expect(created.error).toMatchObject({
        code: "INVALID_REQUEST",
        message: "Session key namespace is reserved for agent harness-owned sessions.",
      });
      return;
    }
    expect(created.ok).toBe(true);
    expect(created.payload).toMatchObject({ key, sessionId: "legacy-session" });
    expect(loadSessionEntry({ sessionKey: key, storePath })).toMatchObject({
      sessionId: "legacy-session",
      label: "Updated notes",
    });
  },
);

test("sessions.create rejects children of model-selection-locked sessions", async () => {
  const { dir } = await createSessionStoreDir();
  testState.sessionConfig = { dmScope: "main", scope: "per-sender" };
  const parent = await createCompactedSessionFixture(dir);
  await writeSessionStore({
    entries: {
      main: sessionStoreEntry(parent.sessionId, {
        sessionFile: parent.sessionFile,
        modelSelectionLocked: true,
      }),
    },
  });

  const linkedChild = await directSessionReq("sessions.create", {
    agentId: "main",
    parentSessionKey: "main",
  });
  const forkedChild = await directSessionReq("sessions.create", {
    agentId: "main",
    parentSessionKey: "main",
    fork: true,
  });
  const resetParent = await directSessionReq("sessions.create", {
    agentId: "main",
    parentSessionKey: "main",
    emitCommandHooks: true,
  });

  for (const created of [linkedChild, forkedChild, resetParent]) {
    expect(created.ok).toBe(false);
    expect(created.error).toMatchObject({
      code: "INVALID_REQUEST",
      message: "Model-selection-locked sessions cannot create child sessions from parent context.",
    });
  }
  testState.sessionConfig = undefined;
});

test.each([true, false])(
  "sessions.create keeps the Control UI default exclusive to authenticated web operators (controlUi=%s)",
  async (authenticatedControlUi) => {
    const { storePath } = await createSessionStoreDir();
    const profile = ensureProfileForEmail("dashboard-default-owner@example.test");
    const client = {
      connect: gatewayConnect(["operator.read", "operator.write"]),
      authenticatedUserProfile: gatewayProfile(profile.id, profile.displayName, profile.updatedAt),
      internal: { authenticatedOperator: true, authenticatedControlUi },
    } as never;
    const cfg: OpenClawConfig = {
      ...getRuntimeConfig(),
      session: {
        ...getRuntimeConfig().session,
        sharing: { controlUiDefaultAccess: "creator" },
      },
    };
    const key = "agent:main:dashboard:default-creator-acl";
    const result = await directSessionReq(
      "sessions.create",
      { agentId: "main", key },
      {
        client,
        context: { getRuntimeConfig: () => cfg },
      },
    );
    expect(result.ok, JSON.stringify(result.error)).toBe(true);
    const entry = loadSessionEntry({ agentId: "main", sessionKey: key, storePath });
    expect(entry?.access).toEqual(authenticatedControlUi ? { mode: "creator" } : undefined);
    expect(entry).toMatchObject({
      createdActor: { type: "human", source: "profile", id: profile.id },
    });
  },
);
