import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore as resolveStorePath } from "../../config/sessions.js";
import {
  patchSessionEntryCore,
  replaceSessionEntry,
  replaceSessionEntrySync,
} from "../../config/sessions/session-accessor.js";
import { recordSessionParticipant } from "../../config/sessions/session-accessor.sqlite-participants.native.js";
import { applySessionEntryCanonicalReplacements } from "../../config/sessions/session-accessor.sqlite-replacement-projection.js";
import * as sessionHistoryWorkers from "../../config/sessions/session-history-worker-runtime.js";
import { addSessionMember } from "../../config/sessions/session-sharing-store.native.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  withPluginRuntimeGatewayRequestScope,
  withPluginRuntimePluginScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { gatewayWithRole } from "../operator-role.test-support.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { createGatewaySubagentRuntime } from "../server-plugin-subagent-runtime.js";
import { observeSessionRowBackfill } from "../session-row-backfill.test-support.js";
import { rolePolicyConfig } from "../session-sharing.test-utils.js";
import {
  directSessionReq,
  seedLinearSessionTranscript,
  setupGatewaySessionsHandlerTestHarness,
} from "../test/server-sessions.test-helpers.js";
import {
  disposeSessionReadContexts,
  identifiedClient,
  initializeSessionReadContext,
  listSessions,
  requestContext,
} from "./sessions-read-cache.test-support.js";

setupGatewaySessionsHandlerTestHarness();
afterEach(async () => {
  await disposeSessionReadContexts();
  vi.restoreAllMocks();
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
  await closeStateDatabaseForTest();
});

test("session-only roles filter people within readable sessions without exposing hidden owners", async () => {
  const viewer = ensureProfileForEmail("timeline-viewer@example.test").id;
  const foreign = ensureProfileForEmail("timeline-foreign@example.test").id;
  const hidden = ensureProfileForEmail("timeline-hidden@example.test").id;
  const sessionless = ensureProfileForEmail("timeline-sessionless@example.test").id;
  replaceSessionEntrySync(
    { agentId: "main", sessionKey: "agent:main:timeline-hidden" },
    {
      sessionId: hidden,
      updatedAt: Date.now(),
      visibility: "draft",
      createdActor: { type: "human", source: "profile", id: hidden },
    },
  );
  for (const id of [viewer, foreign]) {
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: `agent:main:timeline-${id}` },
      {
        sessionId: id,
        updatedAt: Date.now(),
        visibility: "shared",
        createdActor: { type: "human", source: "profile", id },
      },
    );
  }
  const client = identifiedClient(viewer);
  client.connect.scopes = ["operator.sessions.write"];
  for (const cap of ["view", "none", "write"] as const) {
    const cfg: OpenClawConfig = {
      gateway: {
        roles: {
          default: "limited",
          definitions: {
            limited: {
              sessions: { others: cap },
              agents: "*",
              scopes: ["operator.sessions.write"],
            },
            member: { sessions: { others: "write" }, agents: "*", scopes: ["operator.write"] },
          },
        },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    setUserProfileRole(viewer, "limited");
    const context = requestContext(cfg);
    const read = (request: Parameters<typeof listSessions>[0]["request"]) =>
      listSessions({
        client,
        context,
        request: {
          source: "activity",
          includePeople: true,
          includeOwnerSessionCounts: true,
          activityPulseBoundaries: [0, Date.now() + 1],
          ...request,
        },
      });
    for (const selector of [
      { involvingProfileId: foreign },
      { involvingProfileId: foreign.replaceAll("-", "").slice(0, 12) },
      { profileRelation: { profileId: foreign, relationship: "involving" as const } },
      { profileRelation: { profileId: foreign, relationship: "owned" as const } },
      { profileRelation: { profileId: foreign, relationship: "created" as const } },
      { creatorId: foreign },
      { ownerId: foreign },
    ]) {
      const selected = await read(selector);
      expect(selected.sessions.map((row) => row.sessionId)).toEqual(
        cap === "none" ? [] : [foreign],
      );
    }
    for (const id of [hidden, sessionless]) {
      for (const selector of [{ ownerId: id }, { creatorId: id }, { involvingProfileId: id }]) {
        expect((await read(selector)).sessions).toEqual([]);
      }
    }
    const own = await read({ involvingProfileId: viewer });
    expect(own.sessions.map((row) => row.sessionId)).toEqual([viewer]);
    expect(own.people?.map((person) => person.identity.id).toSorted()).toEqual(
      (cap === "none" ? [viewer] : [viewer, foreign]).toSorted(),
    );
    for (const key of ["creatorId", "ownerId"] as const) {
      const ownPadded = await read({ [key]: ` ${viewer} ` });
      expect(ownPadded.sessions.map((row) => row.sessionId)).toEqual([viewer]);
    }
    if (cap !== "none") {
      const ordinary = await read({});
      expect(ordinary.sessions).toHaveLength(2);
      expect(ordinary.sessions.map((row) => row.sessionId)).toEqual(
        expect.arrayContaining([viewer, foreign]),
      );
      for (const ids of [
        ordinary.owners?.map((owner) => owner.id),
        ordinary.people?.map((person) => person.identity.id),
        ordinary.ownerSessionCounts?.map((owner) => owner.profileId),
      ]) {
        expect(ids?.toSorted()).toEqual([viewer, foreign].toSorted());
      }
      expect(JSON.stringify(ordinary.owners)).not.toContain("@example.test");
      expect(JSON.stringify(ordinary.people)).not.toContain("@example.test");
      expect(ordinary).toMatchObject({
        totalCount: 2,
        peopleSessionCount: 2,
        activityPulse: { people: 2 },
      });
    }
    setUserProfileRole(viewer, "member");
    expect(
      (await read({ involvingProfileId: foreign })).sessions.map((row) => row.sessionId),
    ).toEqual([foreign]);
  }
});

test("projects recap eligibility from current sharing authority, including capped shared viewers", async () => {
  const now = Date.now();
  using _ = vi.spyOn(Date, "now").mockReturnValue(now);
  const ownerId = ensureProfileForEmail("recap-reader@example.test").id;
  setUserProfileRole(ownerId, "view");
  const client = identifiedClient(ownerId);
  const foreignId = ensureProfileForEmail("recap-owner@example.test").id;
  const storePath = resolveStorePath(undefined, { agentId: "main" });
  for (const [name, creator, visibility] of [
    ["own", ownerId, "draft"],
    ["member", foreignId, "read-only"],
    ["viewer", foreignId, "shared"],
  ] as const) {
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: `agent:main:recap-${name}`, storePath },
      {
        sessionId: `recap-${name}`,
        updatedAt: now,
        visibility,
        createdActor: { type: "human", source: "profile", id: creator },
      },
    );
  }
  addSessionMember(
    { agentId: "main", sessionKey: "agent:main:recap-member", storePath },
    { identityId: ownerId, addedBy: foreignId },
  );
  for (const capped of [true, false]) {
    const context = requestContext(capped ? rolePolicyConfig() : {});
    const result = await listSessions({
      client,
      context,
      request: { includeActivitySummary: true },
    });
    const sessions = new Map(result.sessions.map((session) => [session.key, session]));
    expect(sessions.get("agent:main:recap-own")).toMatchObject({
      sharingRole: "owner",
      activitySummary: { canEnsure: true },
    });
    expect(sessions.get("agent:main:recap-member")).toMatchObject({
      sharingRole: "member",
      activitySummary: { canEnsure: true },
    });
    expect(sessions.get("agent:main:recap-viewer")).toMatchObject({
      sharingRole: "viewer",
      visibility: "shared",
      activitySummary: { canEnsure: !capped },
    });
    for (const includeActivitySummary of [undefined, false]) {
      const ordinary = await listSessions({ client, context, request: { includeActivitySummary } });
      expect(ordinary.sessions).toEqual(
        result.sessions.map(({ activitySummary: _summary, ...row }) => row),
      );
    }
  }
});

test.each([
  { sessionKey: "global", transcript: false },
  { sessionKey: "unknown", transcript: false },
  { sessionKey: "global", transcript: true },
  { sessionKey: "unknown", transcript: true },
])(
  "keeps the selected unscoped $sessionKey row's owner (transcript=$transcript)",
  async ({ sessionKey, transcript }) => {
    const ownerId = ensureProfileForEmail("aggregate-owner@example.test").id;
    const cfg: OpenClawConfig = {
      session: { scope: "global" },
      agents: {
        entries: {
          main: { model: { primary: "openai/gpt-5.4" } },
          research: { model: { primary: "openai/gpt-5.5" } },
        },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    const storePath = resolveStorePath(undefined, { agentId: "research" });
    const sessionId = `aggregate-${sessionKey}`;
    await replaceSessionEntry(
      { agentId: "research", sessionKey, storePath },
      {
        sessionId,
        updatedAt: Date.now(),
        displayName: "Research transcript title",
        visibility: "draft",
        createdActor: { type: "human", source: "profile", id: ownerId },
      },
    );
    await seedLinearSessionTranscript({
      agentId: "research",
      sessionKey,
      sessionId,
      storePath,
      contents: ["Research transcript title", "Research latest message"],
    });
    const client = identifiedClient(ownerId);
    const context = requestContext(cfg);
    const request = {
      includeGlobal: true,
      includeUnknown: true,
      includeDerivedTitles: transcript,
      includeLastMessage: transcript,
    };
    if (transcript) {
      const backfilled = observeSessionRowBackfill([sessionKey]);
      await listSessions({ client, context, request });
      await backfilled;
    }
    const result = await listSessions({ client, context, request });
    expect.soft(result.sessions).toHaveLength(1);
    expect.soft(result.sessions[0]).toMatchObject({
      key: sessionKey,
      sessionId,
      agentId: "research",
      modelProvider: "openai",
      model: "gpt-5.5",
      ...(transcript
        ? {
            derivedTitle: "Research transcript title",
            lastMessagePreview: "Research latest message",
          }
        : {}),
      visibility: "draft",
      sharingRole: "owner",
    });
    const searched = await listSessions({
      client,
      context,
      request: { ...request, search: "gpt-5.5" },
    });
    expect.soft(searched.sessions.map((row) => row.sessionId)).toEqual([sessionId]);
    if (sessionKey === "global") {
      const scoped = await listSessions({
        client,
        context,
        request: { ...request, agentId: "research" },
      });
      expect(scoped.sessions[0]).toMatchObject({
        agentId: "research",
        model: "gpt-5.5",
        visibility: "draft",
        sharingRole: "owner",
      });
    }
  },
);

test("a hidden-foreign role cannot discover sessions through search, batch previews, or exact resolve", async () => {
  const cfg: OpenClawConfig = {
    gateway: gatewayWithRole("guest", {
      sessions: { others: "none" },
      agents: "*",
      scopes: ["operator.read", "operator.write"],
    }),
  };
  setRuntimeConfigSnapshot(cfg);
  const ownerId = ensureProfileForEmail("role-viewer@example.com").id;
  const foreignKey = "agent:main:foreign-role-read";
  const ownKey = "agent:main:own-role-read";
  const storePath = resolveStorePath(undefined, { agentId: "main" });
  for (const [sessionKey, actorId] of [
    [foreignKey, "foreign-owner@example.com"],
    [ownKey, ownerId],
  ] as const) {
    const sessionId = `session-${sessionKey.split(":").at(-1)}`;
    await replaceSessionEntry(
      { agentId: "main", sessionKey, storePath },
      {
        sessionId,
        updatedAt: Date.now(),
        createdActor: { type: "human", source: "profile", id: actorId },
        visibility: "shared",
      },
    );
    await seedLinearSessionTranscript({
      agentId: "main",
      contents: ["hidden role search needle"],
      sessionId,
      sessionKey,
      storePath,
    });
  }
  const client = identifiedClient(ownerId);
  const options = { client, context: { getRuntimeConfig: () => cfg } };
  const profiles = await prepareUserProfileCatalog();
  onTestFinished(profiles.release);

  const searched = await directSessionReq<{ results: Array<{ sessionKey: string }> }>(
    "sessions.search",
    { query: "hidden role search needle" },
    options,
  );
  expect(searched.payload?.results.map((result) => result.sessionKey)).toEqual([ownKey]);

  const listed = await listSessions({
    client,
    context: requestContext(cfg),
    request: { search: "direct", includePeople: true },
  });
  expect(listed.sessions.map((row) => row.key)).toEqual([ownKey]);
  expect(listed).toMatchObject({ count: 1, totalCount: 1, peopleSessionCount: 1 });
  expect(JSON.stringify(listed)).not.toMatch(/foreign-role-read|foreign-owner/);

  const previews = await directSessionReq<{
    previews: Array<{ key: string; status: string }>;
  }>("sessions.preview", { keys: [foreignKey, ownKey] }, options);
  expect(previews.payload?.previews).toMatchObject([
    { key: foreignKey, status: "missing" },
    { key: ownKey, status: "ok" },
  ]);

  const resolved = await directSessionReq("sessions.resolve", { key: foreignKey }, options);
  expect(resolved).toMatchObject({
    ok: false,
    error: { message: `No session found: ${foreignKey}` },
  });
});

test.each(["research", "ops"] as const)(
  "searches an explicit global row using its selected owner for %s visibility",
  async (viewer) => {
    const cfg: OpenClawConfig = {
      session: { scope: "global" },
      agents: { ownership: "explicit", entries: { ops: {}, research: {} } },
      gateway: gatewayWithRole("reader", {
        agents: "*",
        scopes: ["operator.read"],
        sessions: { others: "none" },
      }),
    };
    setRuntimeConfigSnapshot(cfg);
    const profiles = {
      ops: ensureProfileForEmail("search-ops@example.test").id,
      research: ensureProfileForEmail("search-research@example.test").id,
    };
    for (const agentId of ["ops", "research"] as const) {
      const storePath = resolveStorePath(undefined, { agentId });
      const sessionId = `global-search-${agentId}`;
      await replaceSessionEntry(
        { agentId, sessionKey: "global", storePath },
        {
          sessionId,
          updatedAt: Date.now(),
          createdActor: { type: "human", source: "profile", id: profiles[agentId] },
          visibility: "shared",
        },
      );
      await seedLinearSessionTranscript({
        agentId,
        sessionKey: "global",
        sessionId,
        storePath,
        contents: ["global owner search needle"],
      });
    }
    const catalog = await prepareUserProfileCatalog();
    onTestFinished(catalog.release);
    const searched = await directSessionReq<{ results: Array<{ sessionKey: string }> }>(
      "sessions.search",
      { query: "global owner search needle", sessionKeys: ["global"], agentId: "research" },
      {
        client: identifiedClient(profiles[viewer]),
        context: { getRuntimeConfig: () => cfg },
      },
    );
    expect(searched.ok).toBe(true);
    expect(searched.payload?.results.map((result) => result.sessionKey)).toEqual(
      viewer === "research" ? ["global"] : [],
    );
  },
);

test("background plugins read only their own transcripts under roles without widening requester access", async () => {
  const cfg: OpenClawConfig = {
    gateway: gatewayWithRole("limited", {
      sessions: { others: "none" },
      agents: "*",
      scopes: ["operator.read", "operator.write"],
    }),
  };
  setRuntimeConfigSnapshot(cfg);
  const requester = ensureProfileForEmail("plugin-reader@example.test").id;
  const storePath = resolveStorePath(undefined, { agentId: "main" });
  const key = (name: string) => `agent:main:subagent:${name}`;
  for (const name of ["owned", "foreign", "human", "catalog-human"]) {
    const sessionKey = key(name);
    const sessionId = `plugin-read-${name}`;
    await replaceSessionEntry(
      { agentId: "main", sessionKey, storePath },
      {
        sessionId,
        updatedAt: Date.now(),
        ...(name === "human" || name === "catalog-human"
          ? { createdActor: { type: "human" as const, source: "profile" as const, id: requester } }
          : {}),
        ...(name !== "human"
          ? { pluginOwnerId: name === "foreign" ? "other-plugin" : "reader-plugin" }
          : {}),
      },
    );
    await seedLinearSessionTranscript({
      agentId: "main",
      sessionId,
      sessionKey,
      storePath,
      contents: [`${name} prompt`, `${name} reply`],
    });
  }
  const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
  await initializeSessionReadContext(context);
  const runtime = createGatewaySubagentRuntime(() => context);
  const read = (name: string) =>
    withPluginRuntimePluginScope({ pluginId: "reader-plugin", pluginOrigin: "config" }, () =>
      runtime.getSessionMessages({
        sessionKey: key(name),
        limit: 1,
        inputRunIds: ["missing-input"],
      }),
    );
  await expect(read("owned")).resolves.toMatchObject({
    messages: [{ content: "owned reply" }],
    inputReceipts: [],
  });
  for (const name of ["foreign", "human", "catalog-human", "missing"]) {
    await expect(read(name)).resolves.toEqual({ messages: [], inputReceipts: [] });
  }
  await withPluginRuntimeGatewayRequestScope(
    { context, client: identifiedClient(requester), isWebchatConnect: () => false },
    async () => {
      await expect(read("owned")).rejects.toThrow(
        'Session "agent:main:subagent:owned" was not found.',
      );
      await expect(read("human")).resolves.toMatchObject({
        messages: [{ content: "human reply" }],
      });
      await expect(read("catalog-human")).resolves.toMatchObject({
        messages: [{ content: "catalog-human reply" }],
      });
    },
  );
});

test("direct reads preserve legacy roleless Draft access and named-role privacy", async () => {
  setRuntimeConfigSnapshot({});
  const sessionKey = "agent:main:foreign-draft-describe";
  const sessionId = "session-foreign-draft-describe";
  const profileId = (name: string) => ensureProfileForEmail(`${name}@example.com`).id;
  const ownerId = profileId("draft-owner");
  const memberId = profileId("draft-member");
  const selectedId = profileId("draft-selected");
  const storePath = resolveStorePath(undefined, { agentId: "main" });
  await replaceSessionEntry(
    { agentId: "main", sessionKey, storePath },
    {
      sessionId,
      updatedAt: Date.now(),
      createdActor: { type: "human", source: "profile", id: ownerId },
      visibility: "draft",
    },
  );
  await seedLinearSessionTranscript({
    agentId: "main",
    contents: ["foreign draft transcript"],
    sessionId,
    sessionKey,
    storePath,
  });
  expect(
    addSessionMember(
      { agentId: "main", sessionKey, storePath },
      { identityId: memberId, addedBy: ownerId, addedAt: 1 },
    ).inserted,
  ).toBe(true);
  for (let index = 0; index < 5; index += 1) {
    expect(
      recordSessionParticipant(
        { agentId: "main", sessionKey, storePath },
        { identity: { type: "profile", id: `participant-${index}` }, promptedAt: index + 1 },
      ),
    ).toBe("inserted");
  }
  const roleConfig = (others: "none" | "view" | "suggest" | "write"): OpenClawConfig => ({
    gateway: gatewayWithRole("limited", {
      sessions: { others },
      agents: "*",
      scopes: ["operator.read", "operator.write"],
    }),
  });
  const admin = identifiedClient(profileId("draft-admin"));
  admin.connect!.scopes = ["operator.admin"];
  const missingProfile = identifiedClient(profileId("draft-missing-profile"));
  const sessionOnly = identifiedClient(profileId("draft-session-only"));
  sessionOnly.connect.scopes = ["operator.sessions.read"];
  const cases = [
    {
      name: "view",
      client: identifiedClient(profileId("draft-viewer")),
      cfg: roleConfig("view"),
      hidden: true,
      sharedRole: "viewer",
    },
    {
      name: "suggest",
      client: identifiedClient(profileId("draft-suggester")),
      cfg: roleConfig("suggest"),
      hidden: true,
      sharedRole: "viewer",
    },
    {
      name: "write",
      client: identifiedClient(profileId("draft-writer")),
      cfg: roleConfig("write"),
      hidden: true,
      sharedRole: "member",
    },
    {
      name: "member",
      client: identifiedClient(memberId),
      cfg: roleConfig("view"),
      hidden: true,
      sharedRole: "member",
    },
    {
      name: "selected",
      client: identifiedClient(selectedId),
      cfg: roleConfig("view"),
      hidden: true,
      sharedRole: "viewer",
    },
    {
      name: "missing profile",
      client: missingProfile,
      cfg: roleConfig("view"),
      hidden: true,
      sharedRole: null,
    },
    {
      name: "owner",
      client: identifiedClient(ownerId),
      cfg: roleConfig("view"),
      hidden: false,
      sharedRole: "owner",
    },
    { name: "admin", client: admin, cfg: roleConfig("view"), hidden: false, sharedRole: "admin" },
    {
      name: "no roles",
      client: identifiedClient(profileId("draft-outsider")),
      cfg: {},
      hidden: false,
      sharedRole: "viewer",
    },
    {
      name: "roleless session-only",
      client: sessionOnly,
      cfg: {},
      hidden: true,
      sharedRole: "viewer",
    },
  ] as const;
  delete missingProfile.authenticatedUserProfile;
  delete missingProfile.preparedSessionProfile;

  for (const { name, client, cfg, hidden, sharedRole } of cases) {
    const described = await directSessionReq<{
      session: {
        participants?: unknown[];
        expandedParticipants?: unknown[];
        sharingRole?: string;
        visibility?: string;
      } | null;
    }>(
      "sessions.describe",
      { key: sessionKey },
      { client, context: { getRuntimeConfig: () => cfg } },
    );
    expect(described.ok, name).toBe(true);
    if (hidden) {
      expect(described.payload?.session, name).toBeNull();
    } else {
      expect
        .soft(described.payload?.session, name)
        .toMatchObject({ sharingRole: sharedRole, visibility: "draft" });
      expect(described.payload?.session?.participants, name).toHaveLength(4);
      expect(described.payload?.session?.expandedParticipants, name).toHaveLength(5);
    }
    const transcript = await directSessionReq<{ messages: Array<{ content?: unknown }> }>(
      "sessions.get",
      { key: sessionKey },
      { client, context: { getRuntimeConfig: () => cfg } },
    );
    expect(transcript.ok, name).toBe(true);
    expect(
      transcript.payload?.messages.map((message) => message.content),
      name,
    ).toEqual(hidden ? [] : ["foreign draft transcript"]);
  }

  await patchSessionEntryCore({ agentId: "main", sessionKey, storePath }, () => ({
    visibility: "shared",
  }));
  for (const { name, client, cfg, sharedRole } of cases) {
    const described = await directSessionReq<{
      session: { sharingRole?: string; visibility?: string } | null;
    }>(
      "sessions.describe",
      { key: sessionKey },
      { client, context: { getRuntimeConfig: () => cfg } },
    );
    expect(described.ok, name).toBe(true);
    if (sharedRole === null) {
      expect(described.payload?.session, name).toBeNull();
    } else {
      expect
        .soft(described.payload?.session, name)
        .toMatchObject({ sharingRole: sharedRole, visibility: "shared" });
    }
  }

  // Ordinary bookkeeping preserves access; fixture transitions use the canonical owner.
  const setAccess = async (access: NonNullable<SessionEntry["access"]>) => {
    await applySessionEntryCanonicalReplacements({
      agentId: "main",
      storePath,
      sessionKeys: [sessionKey],
      update: (rows) => ({
        result: undefined,
        replacements: rows.map((row) => ({
          ...row,
          previousSessionKeys: [],
          accessMutation: true,
          entry: { ...row.entry, access },
        })),
      }),
    });
  };
  await setAccess({ mode: "audience", profileIds: [selectedId] });
  for (const { name, client, cfg, sharedRole } of cases) {
    const allowed = name === "owner" || name === "selected" || name === "admin";
    const described = await directSessionReq<{
      session: { sharingRole?: string; visibility?: string } | null;
    }>(
      "sessions.describe",
      { key: sessionKey },
      { client, context: { getRuntimeConfig: () => cfg } },
    );
    expect(described.ok, `confidential ${name}`).toBe(true);
    if (allowed) {
      expect(described.payload?.session, name).toMatchObject({
        sharingRole: sharedRole,
        visibility: "shared",
      });
    } else {
      expect(described.payload?.session, name).toBeNull();
    }
    const transcript = await directSessionReq<{ messages: Array<{ content?: unknown }> }>(
      "sessions.get",
      { key: sessionKey },
      { client, context: { getRuntimeConfig: () => cfg } },
    );
    expect(transcript.ok, `confidential ${name}`).toBe(true);
    expect(
      transcript.payload?.messages.map((message) => message.content),
      name,
    ).toEqual(allowed ? ["foreign draft transcript"] : []);
  }
  await setAccess({ mode: "unrestricted" });

  let describeCfg = roleConfig("write");
  const readCatalog = vi
    .fn(async () => ({ entries: [] }))
    .mockImplementationOnce(async () => {
      describeCfg = roleConfig("view");
      setRuntimeConfigSnapshot(describeCfg);
      return { entries: [] };
    });
  const describedAfterRoleChange = await directSessionReq<{
    session: { sharingRole?: string; visibility?: string } | null;
  }>(
    "sessions.describe",
    { key: sessionKey },
    {
      client: cases[0].client,
      context: {
        getRuntimeConfig: () => describeCfg,
        readPreparedGatewayModelCatalog: readCatalog,
      },
    },
  );
  expect(describedAfterRoleChange.ok).toBe(true);
  expect(describedAfterRoleChange.payload?.session).toMatchObject({
    sharingRole: "viewer",
    visibility: "shared",
  });

  const originalRead = sessionHistoryWorkers.readSessionHistoryPageInWorker;
  for (const mutation of [
    { name: "visibility change", sessionId, visibility: "draft" as const },
    {
      name: "session replacement",
      sessionId: `${sessionId}-replacement`,
      visibility: "shared" as const,
    },
  ]) {
    await replaceSessionEntry(
      { agentId: "main", sessionKey, storePath },
      {
        sessionId,
        updatedAt: Date.now(),
        createdActor: { type: "human", source: "profile", id: ownerId },
        visibility: "shared",
      },
    );
    const readSpy = vi
      .spyOn(sessionHistoryWorkers, "readSessionHistoryPageInWorker")
      .mockImplementationOnce(async (...args) => {
        await replaceSessionEntry(
          { agentId: "main", sessionKey, storePath },
          {
            sessionId: mutation.sessionId,
            updatedAt: 43,
            createdActor: { type: "human", source: "profile", id: ownerId },
            visibility: mutation.visibility,
          },
        );
        return await originalRead(...args);
      });
    try {
      const transcript = await directSessionReq<{ messages: Array<{ content?: unknown }> }>(
        "sessions.get",
        { key: sessionKey },
        { client: cases[0].client, context: { getRuntimeConfig: () => cases[0].cfg } },
      );
      expect(transcript.ok, mutation.name).toBe(true);
      expect(transcript.payload?.messages, mutation.name).toEqual([]);
    } finally {
      readSpy.mockRestore();
    }
  }

  await replaceSessionEntry(
    { agentId: "main", sessionKey, storePath },
    {
      sessionId,
      updatedAt: 44,
      createdActor: { type: "human", source: "profile", id: ownerId },
      visibility: "shared",
    },
  );
  let currentCfg = roleConfig("view");
  const roleDriftRead = vi
    .spyOn(sessionHistoryWorkers, "readSessionHistoryPageInWorker")
    .mockImplementationOnce(async (...args) => {
      currentCfg = roleConfig("none");
      return await originalRead(...args);
    });
  try {
    const transcript = await directSessionReq<{ messages: Array<{ content?: unknown }> }>(
      "sessions.get",
      { key: sessionKey },
      { client: cases[0].client, context: { getRuntimeConfig: () => currentCfg } },
    );
    expect(transcript.ok, "role/config change").toBe(true);
    expect(transcript.payload?.messages, "role/config change").toEqual([]);
  } finally {
    roleDriftRead.mockRestore();
  }
});
