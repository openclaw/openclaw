import { afterEach, expect, it, vi } from "vitest";
import type { SessionCommunicationMode } from "../../packages/gateway-protocol/src/session-communication.js";
import {
  getRuntimeAuthProfileStoreCredentialsRevision,
  getRuntimeAuthProfileStoreSnapshotsRevision,
  prepareRuntimeAuthProfileStoreSnapshots,
} from "../agents/auth-profiles/runtime-snapshots.js";
import type { ModelCatalogSnapshot } from "../agents/model-catalog.types.js";
import { notifyPreparedModelRuntimePublication } from "../agents/prepared-model-runtime.publication-events.js";
import {
  claimWorktreeRemovalRow,
  finalizeWorktreeRemovalRows,
  insertRegistryWorktree,
  updateRegistryWorktree,
} from "../agents/worktrees/registry.js";
import { makeWorktreeRecord } from "../agents/worktrees/service.test-support.js";
import {
  createConfigResolutionFacts,
  setConfigResolutionFacts,
} from "../config/resolution-facts.js";
import {
  getRuntimeConfigSnapshotMetadata,
  getRuntimeConfigSourceSnapshot,
  resetConfigRuntimeState,
  setRuntimeConfigSnapshot,
  setRuntimeConfigSourceSnapshotIfCurrent,
} from "../config/runtime-snapshot.js";
import {
  assignSessionOwner,
  deleteSessionEntryLifecycle,
  loadSessionEntry,
  replaceSessionEntrySync,
} from "../config/sessions/session-accessor.js";
import { recordSessionParticipant } from "../config/sessions/session-accessor.sqlite-participants.native.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  clearAgentRunContext,
  recordAgentRunModel,
  registerAgentRunContext,
} from "../infra/agent-run-registry.js";
import { PluginInstance } from "../plugins/plugin-instance.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { prepareModelCatalogThinkingPolicies } from "../plugins/provider-thinking.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import {
  activateSecretsRuntimeSnapshotState,
  clearSecretsRuntimeSnapshotState,
  getActiveSecretsRuntimeSnapshotRevisionState,
  setSecretsRuntimeSourceSnapshotIfCurrent,
} from "../secrets/runtime-state.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import {
  setCanonicalUserProfileDisplayName,
  setCanonicalUserProfileRole,
} from "../state/user-profile-writes.js";
import { linkEmail, setDisplayName } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createVisibleActiveSessionRunProjector } from "./server-methods/session-active-runs.js";
import {
  identifiedClient,
  listSessions,
  requestContext,
} from "./server-methods/sessions-read-cache.test-support.js";
import { createPreparedGatewayModelCatalog } from "./server-model-catalog-view.js";
import { prepareSessionRowPublication } from "./session-row-presentation.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import * as materialization from "./session-row-projection-materialize.js";
import * as records from "./session-row-projection-record.js";
import {
  createTestProjection,
  holdForeground,
} from "./session-row-projection.read-fixture.test-support.js";
import { listProjectedSessions } from "./session-utils-list.js";
import * as rowProjection from "./session-utils-projection.js";

afterEach(() => vi.restoreAllMocks());

it("keeps session rows clean during lease-only worktree finalization", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const agentId = "main";
    const cfg = { agents: { entries: { [agentId]: {} } } };
    setRuntimeConfigSnapshot(cfg);
    for (const id of ["first", "second"]) {
      const sessionKey = `agent:main:${id}`;
      const worktree = makeWorktreeRecord(state.workspaceDir, id, { ownerId: sessionKey });
      await insertRegistryWorktree(state.env, worktree);
      replaceSessionEntrySync(
        { agentId, sessionKey },
        { sessionId: id, updatedAt: 1, worktree: { id, branch: id, repoRoot: worktree.repoRoot } },
      );
    }
    const claim = { worktreeId: "first", token: "removal" };
    await claimWorktreeRemovalRow(state.env, {
      ...claim,
      pid: process.pid,
      startTime: null,
      now: 1,
    });
    using _ = holdForeground();
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    const worktreeStates = async () =>
      Object.fromEntries(
        (await listProjectedSessions({ projection, opts: {} })).sessions.map((row) => [
          row.sessionId,
          row.worktreeState,
        ]),
      );
    expect(await worktreeStates()).toEqual({ first: "ready", second: "ready" });
    const warmCount = projection.materializedCount;

    await expect(
      finalizeWorktreeRemovalRows(state.env, { ...claim, lastActiveAt: 2 }),
    ).rejects.toThrow("Worktree removal lifecycle changed");
    expect(projection.dirtyRowCount).toBe(0);
    await finalizeWorktreeRemovalRows(state.env, { ...claim, lastActiveAt: 1 });
    expect(projection.dirtyRowCount).toBe(0);
    await projection.ensureMaterialized();
    expect(projection.materializedCount).toBe(warmCount);

    await updateRegistryWorktree(state.env, claim.worktreeId, {
      snapshotRef: "refs/openclaw/snapshots/first",
    });
    expect(projection.dirtyRowCount).toBe(0);
    expect(await worktreeStates()).toEqual({ first: "ready", second: "ready" });
    expect(projection.materializedCount).toBe(warmCount);

    await updateRegistryWorktree(state.env, claim.worktreeId, { removedAt: 2 });
    expect(await worktreeStates()).toEqual({ first: "removed-snapshot", second: "ready" });
    expect(projection.materializedCount).toBe(warmCount + 1);
  });
});

it("indexes and filters the causal creator without publishing its isolation actor", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const causal = ensureProfileForEmail("causal@example.test");
    const legacy = ensureProfileForEmail("isolation@example.test");
    const key = "agent:main:dashboard:creator-projection";
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: key },
      {
        sessionId: "creator-projection",
        updatedAt: 1,
        createdVia: "spawn",
        createdActor: {
          type: "human",
          source: "profile",
          id: legacy.id,
          delegatedBy: { type: "human", source: "profile", id: causal.id },
        },
      },
    );
    using _ = holdForeground();
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    const result = await listProjectedSessions({ projection, opts: { creatorId: causal.id } });
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]?.createdActor?.id).toBe(causal.id);
    expect(result.sessions[0]?.owner?.actor.id).toBe(causal.id);
    expect(JSON.stringify(result.sessions[0])).not.toContain(legacy.id);
    expect(projection.listCreatedActors().map((actor) => actor.id)).toContain(causal.id);
    expect(projection.listCreatedActors().map((actor) => actor.id)).not.toContain(legacy.id);
    const other = await listProjectedSessions({ projection, opts: { creatorId: legacy.id } });
    expect(other.sessions).toHaveLength(0);
  });
});

it("reuses resident rows across plugin reloads while adopting changed model normalization", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const baseConfig: OpenClawConfig = {
      agents: { entries: { main: {} }, defaults: { model: "example/list-alias" } },
      plugins: { entries: { "synthetic-hooks": { enabled: true } } },
    };
    const cfg = baseConfig;
    setRuntimeConfigSnapshot(cfg);
    const keys = Array.from({ length: 4 }, (_, index) => `agent:main:plugin-reload-${index}`);
    for (const [index, sessionKey] of keys.entries()) {
      replaceSessionEntrySync(
        { agentId: "main", sessionKey },
        { sessionId: `plugin-reload-${index}`, updatedAt: index + 1, visibility: "shared" },
      );
    }
    const instances: PluginInstance[] = [];
    const view = (model: string, sourceDigest = "original-code") => {
      const owner = new PluginInstance("model-owner");
      owner.sourceDigest = sourceDigest;
      instances.push(owner);
      const pluginRegistry = createEmptyPluginRegistry();
      pluginRegistry.providers.push({
        pluginId: "model-owner",
        source: "/tmp/model-owner/index.js",
        provider: owner.wrap({
          id: "example",
          label: "Example",
          auth: [],
          resolveThinkingProfile: () => null,
        }),
      });
      const metadataSnapshot = createPluginMetadataSnapshotFixture({
        plugins: [
          { id: "synthetic-hooks", hooks: ["before_prompt_build"] },
          {
            id: "model-owner",
            origin: "global",
            providers: ["example"],
            modelIdNormalization: {
              providers: { example: { aliases: { "list-alias": model } } },
            },
          },
        ],
      });
      const entries = [
        { provider: "example", id: "original", name: "Original" },
        { provider: "example", id: "replacement", name: "Replacement" },
      ];
      const prepared: ModelCatalogSnapshot = { entries, routeVariants: entries };
      prepareModelCatalogThinkingPolicies({ catalog: prepared, metadataSnapshot, pluginRegistry });
      return new Map([
        [
          "main",
          createPreparedGatewayModelCatalog({
            config: cfg,
            entries: prepared.entries,
            routeVariants: prepared.routeVariants,
            pluginRegistry,
            metadataSnapshot,
          }),
        ],
      ]);
    };
    let catalog = view("original");
    using release = holdForeground();
    using projection = await createTestProjection({
      cfg,
      getConfig: () => cfg,
      getModelCatalog: async () => catalog,
    });
    const list = () => listProjectedSessions({ projection, opts: {} });
    const sequences = () =>
      keys.map((key) => projection.capture({ agentId: "main", key })?.materializedSequence);
    try {
      const original = await list();
      await projection.ensureMaterialized();
      expect(original.sessions.map((row) => row.model)).toEqual(Array(4).fill("original"));
      const materialized = sequences();
      const thinkingFacts = projection.state.rowContext.thinkingFactsByModelRef;
      expect(thinkingFacts.size).toBeGreaterThan(0);
      const originalBytes = JSON.stringify(original.sessions);
      for (let publication = 0; publication < 3; publication++) {
        catalog = view("original");
        notifyPreparedModelRuntimePublication({ phase: "published" });
        await projection.ensureMaterialized();
        sessionChanges.emit({ agentId: "main", sessionKey: keys[0]!, scope: "automation" });
        await projection.ensureMaterialized();
        expect(projection.state.rowContext.thinkingFactsByModelRef).toBe(thinkingFacts);
        expect(sequences().slice(1)).toEqual(materialized.slice(1));
        expect(JSON.stringify((await list()).sessions)).toBe(originalBytes);
      }
      const afterEquivalent = sequences();
      const beforeCodeChange = projection.state.rowContext.thinkingFactsByModelRef;
      catalog = view("original", "changed-code");
      notifyPreparedModelRuntimePublication({ phase: "published" });
      await projection.ensureMaterialized();
      expect((await list()).sessions.map((row) => row.model)).toEqual(Array(4).fill("original"));
      expect(sequences()).not.toEqual(afterEquivalent);
      expect(projection.state.rowContext.thinkingFactsByModelRef).not.toBe(beforeCodeChange);
      const beforeNormalization = sequences();
      catalog = view("replacement", "changed-code");
      notifyPreparedModelRuntimePublication({ phase: "published" });
      await projection.ensureMaterialized();
      expect((await list()).sessions.map((row) => row.model)).toEqual(Array(4).fill("replacement"));
      expect(sequences()).not.toEqual(beforeNormalization);
    } finally {
      await projection.ensureMaterialized();
      projection.dispose();
      release();
      resetConfigRuntimeState();
      await Promise.all(instances.map((instance) => instance.dispose()));
    }
  });
});

it("reuses descendants after parent progress while keeping inherited models current", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    vi.spyOn(Date, "now").mockReturnValue(100);
    const cfg = {
      agents: {
        entries: { main: {} },
        defaults: { model: "unit-test/default" },
      },
    };
    setRuntimeConfigSnapshot(cfg);
    const parentKey = "agent:main:discord:channel:parent";
    const children = ["agent:main:child", `${parentKey}:thread:child`];
    const siblingKey = "agent:main:sibling";
    const scope = { agentId: "main", sessionKey: parentKey };
    const parent: SessionEntry = {
      sessionId: "parent",
      updatedAt: 1,
      visibility: "shared",
      providerOverride: "unit-test",
      modelOverride: "selected",
      modelOverrideSource: "user",
    };
    replaceSessionEntrySync(scope, { ...parent });
    for (const [index, sessionKey] of [...children, siblingKey].entries()) {
      replaceSessionEntrySync(
        { agentId: "main", sessionKey },
        {
          sessionId: `child-${index}`,
          updatedAt: index + 2,
          visibility: "shared",
          ...(sessionKey === children[0] ? { parentSessionKey: parentKey } : {}),
        },
      );
    }
    using _ = holdForeground();
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    const context = bindSessionRowProjection(requestContext(cfg), () => projection);
    const client = identifiedClient("viewer");
    const list = () => listSessions({ context, client, request: {} });
    const sequence = (key: string) =>
      projection.capture({ agentId: "main", key })?.materializedSequence;
    try {
      const initial = await list();
      expect(initial.totalCount).toBe(4);
      expect(initial.sessions.map((row) => row.key)).toEqual([
        siblingKey,
        children[1],
        children[0],
        parentKey,
      ]);
      expect(initial.sessions.find((row) => row.key === parentKey)?.childSessions).toEqual([
        children[0],
      ]);
      const original = children.map(sequence);
      const siblingSequence = sequence(siblingKey);
      const snapshot = (key: string) =>
        prepareSessionRowPublication(projection, Date.now())(
          client,
          createVisibleActiveSessionRunProjector(
            projection.state.rowContext.projectedAgentRuns,
            undefined,
            context.resolveGatewayContext,
          ),
        )
          .getPresentation()
          .snapshot({
            agentId: "main",
            key,
          }).row!;
      const siblingSnapshot = snapshot(siblingKey);
      const parentSnapshot = snapshot(parentKey);
      const childLinks = () =>
        projection.describe({ agentId: "main", key: parentKey })?.materialized.source.childLinks;
      const originalLinks = childLinks();
      expect(originalLinks?.map((link) => link.key)).toEqual(children);
      expect(() => {
        siblingSnapshot.label = "Reader mutation";
      }).toThrow(TypeError);
      expect(() => siblingSnapshot.childOwnerSessionKeys!.push(parentKey)).toThrow(TypeError);
      for (const change of [undefined, { label: "Updated parent", updatedAt: 10 }]) {
        if (change) {
          Object.assign(parent, change);
          replaceSessionEntrySync(scope, { ...parent });
        } else {
          sessionChanges.emit(scope);
        }
        await list();
        expect(children.map(sequence)).toEqual(original);
        expect(snapshot(siblingKey)).toBe(siblingSnapshot);
        if (change) {
          expect(snapshot(parentKey)).not.toBe(parentSnapshot);
          expect(snapshot(parentKey).label).toBe("Updated parent");
          expect(parentSnapshot.label).toBeUndefined();
          expect(childLinks()).toBe(originalLinks);
        }
      }
      const cases: Array<[Partial<SessionEntry>, string, string]> = [
        [{ providerOverride: "other-test" }, "other-test", "selected"],
        [{ modelOverride: "changed" }, "other-test", "changed"],
        [{ modelOverrideSource: "default" }, "unit-test", "default"],
        [
          {
            modelOverrideSource: "auto",
            modelOverrideFallbackOriginProvider: "other-test",
            modelOverrideFallbackOriginModel: "changed",
          },
          "other-test",
          "changed",
        ],
        [{ modelOverrideFallbackOriginModel: "original" }, "unit-test", "default"],
        [
          {
            modelOverrideFallbackOriginModel: "changed",
            modelOverrideFallbackOriginProvider: "original-test",
          },
          "unit-test",
          "default",
        ],
      ];
      for (const [change, provider, model] of cases) {
        Object.assign(parent, change);
        replaceSessionEntrySync(scope, { ...parent });
        const result = await list();
        for (const key of children) {
          expect(result.sessions.find((row) => row.key === key)).toMatchObject({
            modelProvider: provider,
            model,
          });
        }
        expect(sequence(siblingKey)).toBe(siblingSequence);
      }
      parent.modelOverrideSource = "user";
      replaceSessionEntrySync(scope, { ...parent });
      const pinned = await list();
      for (const key of children) {
        expect(pinned.sessions.find((row) => row.key === key)?.model).toBe("changed");
      }
      registerAgentRunContext("publication-model", {
        agentId: "main",
        sessionKey: siblingKey,
        sessionId: "child-2",
        projectSessionActive: true,
      });
      try {
        for (const model of ["first", "replacement", undefined]) {
          recordAgentRunModel(
            "publication-model",
            model ? { provider: "unit-test", model } : undefined,
          );
          const row = snapshot(siblingKey);
          expect(row.activeModel).toBe(model);
          expect(snapshot(siblingKey)).toBe(row);
        }
      } finally {
        clearAgentRunContext("publication-model");
      }
      expect(snapshot(siblingKey).activeModel).toBeUndefined();
      const childScope = { agentId: "main", sessionKey: children[0]! };
      replaceSessionEntrySync(childScope, {
        ...loadSessionEntry(childScope)!,
        parentSessionKey: siblingKey,
      });
      const moved = await list();
      expect(moved.totalCount).toBe(4);
      expect(moved.sessions.find((row) => row.key === parentKey)?.childSessions).toBeUndefined();
      expect(moved.sessions.find((row) => row.key === siblingKey)?.childSessions).toEqual([
        children[0],
      ]);
      expect(moved.sessions.find((row) => row.key === children[0])?.model).toBe("default");
      await deleteSessionEntryLifecycle({
        ...scope,
        storePath: projection.capture({ agentId: "main", key: parentKey })!.storeTarget.storePath,
        archiveTranscript: false,
        target: { canonicalKey: parentKey, storeKeys: [parentKey] },
      });
      const deleted = await list();
      expect(deleted.sessions.some((row) => row.key === parentKey)).toBe(false);
      expect(deleted.sessions.filter((row) => children.includes(row.key))).toEqual(
        expect.arrayContaining(
          children.map((key) => expect.objectContaining({ key, model: "default" })),
        ),
      );
    } finally {
      await projection.ensureMaterialized();
    }
  });
});

it("refreshes profile displays without rereads and fences disclosure only for sharing changes", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} } } };
    const owner = ensureProfileForEmail("owner@example.com");
    const participant = ensureProfileForEmail("participant@example.com");
    for (const archived of [false, true]) {
      const scope = { agentId: "main", sessionKey: `agent:main:profile-${archived}` };
      replaceSessionEntrySync(scope, {
        sessionId: `profile-${archived}`,
        updatedAt: 1,
        createdActor: { type: "human", source: "profile", id: owner.id },
        ...(archived
          ? { archivedAt: 1, archivedBy: { type: "human" as const, id: owner.id } }
          : {}),
      });
      recordSessionParticipant(scope, {
        identity: { type: "profile", id: participant.id },
        promptedAt: 1,
      });
    }
    using _ = holdForeground();
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    const list = (opts: Parameters<typeof listProjectedSessions>[0]["opts"], serialized = false) =>
      listProjectedSessions({ projection, opts, acceptsSerializedJson: serialized });
    const allPeople = { archived: "all", includePeople: true } as const;
    const expectedPerson = (id: string, label: string) =>
      expect.objectContaining({ identity: { type: "profile", id }, label, sessionCount: 2 });

    await list(allPeople, true);
    const reads = vi.spyOn(materialization, "readSessionRowEntry");
    const beforeRename = projection.disclosureRevision;
    expect(beforeRename).toBeDefined();
    setDisplayName(owner.id, "Current owner");
    await setCanonicalUserProfileDisplayName(participant.id, "Current participant");
    expect(projection.disclosureRevision).toBe(beforeRename);
    const result = await list(allPeople, true);
    expect(result.owners?.map((actor) => actor.label)).toEqual(["Current owner"]);
    expect(result.people).toEqual([
      expectedPerson(owner.id, "Current owner"),
      expectedPerson(participant.id, "Current participant"),
    ]);
    expect(result.sessions).toHaveLength(2);
    const originalPeople = structuredClone(result.people);
    const live = await list({ includePeople: true });
    expect(live.people).toEqual(originalPeople?.map((person) => ({ ...person, sessionCount: 1 })));
    expect(result.people).toEqual(originalPeople);
    for (const person of live.people ?? []) {
      person.sessionCount = 99;
      person.label = "Changed response";
    }
    const repeated = await list(allPeople);
    expect(repeated.people).toEqual(originalPeople);
    expect(result.people).toEqual(originalPeople);
    for (const row of result.sessions) {
      expect(row.createdActor?.label).toBe("Current owner");
      expect(row.owner?.actor.label).toBe("Current owner");
      expect(row.participants).toMatchObject([{ label: "Current participant" }]);
      if (row.archived) {
        expect(row.archivedBy?.label).toBe("Current owner");
      }
    }
    expect(reads).not.toHaveBeenCalled();
    const beforeMerge = projection.disclosureRevision;
    linkEmail("participant@example.com", owner.id);
    expect(projection.disclosureRevision).not.toBe(beforeMerge);
    const merged = await list({
      ...allPeople,
      profileRelation: { profileId: participant.id, relationship: "involving" },
    });
    expect(merged.sessions).toHaveLength(2);
    expect(merged.people).toEqual([expectedPerson(owner.id, "Current owner")]);
    expect(merged.sessions.every((row) => row.participants === undefined)).toBe(true);
    expect(reads).not.toHaveBeenCalled();

    const beforeRole = projection.disclosureRevision;
    await setCanonicalUserProfileRole(owner.id, "guest");
    expect(projection.disclosureRevision).not.toBe(beforeRole);
  });
});

it("refreshes projected row identities after owner and config changes", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = {
      agents: {
        entries: { main: { identity: { name: "Original agent" } } },
      },
      session: { communication: { receive: "ask" as SessionCommunicationMode } },
    };
    const scope = { agentId: "main", sessionKey: "agent:main:identity-cache" };
    const entry = {
      sessionId: "identity-cache",
      updatedAt: 1,
      communication: { send: "never" as const },
      createdActor: { type: "agent" as const, id: "main" },
    };
    replaceSessionEntrySync(scope, entry);
    recordSessionParticipant(scope, { identity: { type: "agent", id: "main" } });
    using _ = holdForeground();
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    const list = () => listProjectedSessions({ projection, opts: {} });
    try {
      expect((await list()).sessions[0]?.effectiveCommunication).toEqual({
        send: "never",
        receive: "ask",
      });
      expect((await list()).sessions[0]?.owner?.actor.label).toBe("Original agent");

      cfg.agents.entries.main.identity.name = "Renamed agent";
      cfg.session.communication.receive = "always";
      sessionChanges.emit({ all: true, scope: "config" });
      expect((await list()).owners?.[0]?.label).toBe("Renamed agent");
      expect((await list()).sessions[0]?.effectiveCommunication).toEqual({
        send: "never",
        receive: "always",
      });
      expect((await list()).sessions[0]?.communication).toEqual({ send: "never" });
      assignSessionOwner(scope, {
        owner: { type: "agent", id: "missing" },
        assignedBy: { type: "system", id: "test" },
      });
      const unassigned = await list();
      expect(unassigned.owners).toEqual([]);
      expect(unassigned.sessions[0]?.owner).toBeUndefined();
      expect(unassigned.sessions[0]?.participants?.[0]?.label).toBe("Renamed agent");
      expect((await list()).sessions[0]?.owner).toBeUndefined();
      Object.assign(cfg.agents.entries, { missing: { identity: { name: "New agent" } } });
      sessionChanges.emit({ all: true, scope: "config" });
      expect((await list()).sessions[0]?.owner?.actor.label).toBe("New agent");
      assignSessionOwner(scope, {
        owner: { type: "agent", id: "main" },
        assignedBy: { type: "system", id: "test" },
      });
      expect((await list()).sessions[0]?.owner?.actor.label).toBe("Renamed agent");
    } finally {
      await projection.ensureMaterialized();
    }
  });
});

it.each(["source rewrite", "resolved snapshot"] as const)(
  "keeps projected rows clean for an equivalent config %s",
  async (publication) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const cfg = { agents: { entries: { main: {} } } };
      for (let index = 0; index < 4; index++) {
        replaceSessionEntrySync(
          { agentId: "main", sessionKey: `agent:main:republish-${index}` },
          { sessionId: `republish-${index}`, updatedAt: index + 1 },
        );
      }
      using release = holdForeground();
      using projection = await createTestProjection({ cfg, modelCatalog: [] });
      try {
        if (publication === "source rewrite") {
          const source = (version: string) => ({
            ...structuredClone(cfg),
            meta: { lastTouchedVersion: version },
          });
          activateSecretsRuntimeSnapshotState({
            snapshot: {
              sourceConfig: source("1"),
              config: structuredClone(cfg),
              authStores: prepareRuntimeAuthProfileStoreSnapshots([]),
              authStoreCredentialsRevision: getRuntimeAuthProfileStoreCredentialsRevision(),
              authStoreSnapshotsRevision: getRuntimeAuthProfileStoreSnapshotsRevision(),
              warnings: [],
              webTools: {
                search: { providerSource: "none", diagnostics: [] },
                fetch: { providerSource: "none", diagnostics: [] },
                diagnostics: [],
              },
            },
            refreshContext: null,
            refreshHandler: null,
          });
          await listProjectedSessions({ projection, opts: {} });
          await projection.ensureMaterialized();
          expect(projection.dirtyRowCount).toBe(0);

          const previousSource = getRuntimeConfigSourceSnapshot();
          const previousMetadata = getRuntimeConfigSnapshotMetadata();
          const rewritten = source("2");
          expect(
            setSecretsRuntimeSourceSnapshotIfCurrent({
              expectedSecretsRevision: getActiveSecretsRuntimeSnapshotRevisionState(),
              expectedRuntimeConfigRevision: getRuntimeConfigSnapshotMetadata()?.revision ?? 0,
              runtimeSourceConfig: rewritten,
              secretsSourceConfig: rewritten,
            }),
          ).toBe(true);
          expect(getRuntimeConfigSourceSnapshot()).toBe(previousSource);
          expect(getRuntimeConfigSnapshotMetadata()).toBe(previousMetadata);
          expect(projection.dirtyRowCount).toBe(0);
        } else {
          await listProjectedSessions({ projection, opts: {} });
          expect(projection.dirtyRowCount).toBe(0);

          setRuntimeConfigSnapshot(structuredClone(cfg));
          expect(projection.dirtyRowCount).toBeGreaterThan(0);
          await projection.ensureMaterialized();
          expect(projection.dirtyRowCount).toBe(0);

          setRuntimeConfigSnapshot(structuredClone(cfg));
          expect(projection.dirtyRowCount).toBe(0);

          const reresolved = structuredClone(cfg);
          setConfigResolutionFacts(
            reresolved,
            createConfigResolutionFacts([
              { varName: "UNIT_TEST_AGENT", configPath: "agents.entries.main" },
            ]),
          );
          setRuntimeConfigSnapshot(reresolved);
          expect(projection.dirtyRowCount).toBeGreaterThan(0);
          await projection.ensureMaterialized();
          expect(projection.dirtyRowCount).toBe(0);

          expect(
            setRuntimeConfigSourceSnapshotIfCurrent({
              expectedRevision: getRuntimeConfigSnapshotMetadata()?.revision ?? 0,
              sourceConfig: structuredClone(cfg),
            }),
          ).toBe(true);
          expect(projection.dirtyRowCount).toBeGreaterThan(0);
          await projection.ensureMaterialized();
          expect(projection.dirtyRowCount).toBe(0);

          setRuntimeConfigSnapshot({
            ...structuredClone(cfg),
            agents: { ...cfg.agents, defaults: { model: "unit-test/model" } },
          });
          expect(projection.dirtyRowCount).toBeGreaterThan(0);
        }
      } finally {
        await projection.ensureMaterialized();
        projection.dispose();
        release();
        if (publication === "source rewrite") {
          clearSecretsRuntimeSnapshotState();
        }
        resetConfigRuntimeState();
      }
    });
  },
);

it("refreshes a child without revisiting parents whose child facts stayed the same", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const agentId = "main";
    const key = (name: string) => `agent:main:${name}`;
    const firstParent = key("first-parent");
    const secondParent = key("second-parent");
    const child = key("subagent:changing-child");
    const sibling = key("subagent:unchanged-child");
    const unrelated = key("unrelated");
    const write = (sessionKey: string, entry: SessionEntry) =>
      replaceSessionEntrySync({ agentId, sessionKey }, entry);
    for (const sessionKey of [firstParent, secondParent, unrelated]) {
      write(sessionKey, { sessionId: sessionKey, updatedAt: 1 });
    }
    const entry = {
      sessionId: "changing-child",
      parentSessionKey: firstParent,
      spawnedBy: firstParent,
      updatedAt: 1,
      label: "Original",
    };
    write(child, entry);
    write(sibling, { ...entry, sessionId: "unchanged-child", label: "Sibling" });

    using _ = holdForeground();
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    await projection.ensureMaterialized();
    const describe = (sessionKey: string) => projection.describe({ agentId, key: sessionKey })!;
    const first = describe(firstParent).materialized;
    const second = describe(secondParent).materialized;
    const other = describe(unrelated).materialized;
    const original = describe(child).materialized;
    const count = projection.materializedCount;
    expect(first.source.childLinks?.map((link) => link.key)).toEqual([child, sibling]);

    write(child, { ...entry, label: "Renamed" });
    await projection.ensureMaterialized();
    expect(projection.present(describe(child)).label).toBe("Renamed");
    expect(describe(child).materialized).not.toBe(original);
    expect(describe(firstParent).materialized).toBe(first);
    expect(describe(secondParent).materialized).toBe(second);
    expect(describe(unrelated).materialized).toBe(other);
    expect(projection.materializedCount - count).toBe(1);

    const beforeTimestamp = projection.materializedCount;
    write(child, { ...entry, updatedAt: 2 });
    await projection.ensureMaterialized();
    const updatedParent = describe(firstParent).materialized;
    const updatedLinks = updatedParent.source.childLinks!;
    expect(updatedLinks[0]?.entry.updatedAt).toBe(2);
    expect(updatedLinks[1]).toBe(first.source.childLinks?.[1]);
    expect(projection.materializedCount - beforeTimestamp).toBe(1);

    const updatedChild = describe(child).materialized;
    write(child, { ...entry, updatedAt: 2 });
    await projection.ensureMaterialized();
    expect(describe(child).materialized).toBe(updatedChild);
    expect(describe(firstParent).materialized).toBe(updatedParent);

    const beforeMove = projection.materializedCount;
    write(child, { ...entry, parentSessionKey: secondParent, spawnedBy: secondParent });
    await projection.ensureMaterialized();
    expect(projection.present(describe(child)).parentSessionKey).toBe(secondParent);
    expect(describe(firstParent).materialized.source.childLinks?.map((link) => link.key)).toEqual([
      sibling,
    ]);
    expect(describe(secondParent).materialized.source.childLinks?.map((link) => link.key)).toEqual([
      child,
    ]);
    expect(projection.materializedCount - beforeMove).toBe(1);
    expect(describe(unrelated).materialized).toBe(other);
  });
});

it("reuses resident childLinks across parent re-materializations and invalidates only affected parent buckets", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} } } } as OpenClawConfig;
    const agentId = "main";
    const parentA = "agent:main:dashboard:cache-parent-a";
    const parentB = "agent:main:dashboard:cache-parent-b";
    const childA0 = "agent:main:subagent:cache-child-a0";
    const childA1 = "agent:main:subagent:cache-child-a1";
    const childB0 = "agent:main:subagent:cache-child-b0";
    const write = (sessionKey: string, entry: SessionEntry) =>
      replaceSessionEntrySync({ agentId, sessionKey }, entry);

    write(parentA, { sessionId: "parent-a", updatedAt: 1, label: "A0" });
    write(parentB, { sessionId: "parent-b", updatedAt: 1, label: "B0" });
    write(childA0, {
      sessionId: "child-a0",
      parentSessionKey: parentA,
      spawnedBy: parentA,
      updatedAt: 1,
      totalTokens: 10,
    });
    write(childA1, {
      sessionId: "child-a1",
      parentSessionKey: parentA,
      spawnedBy: parentA,
      updatedAt: 1,
    });
    write(childB0, {
      sessionId: "child-b0",
      parentSessionKey: parentB,
      spawnedBy: parentB,
      updatedAt: 1,
    });

    using _ = holdForeground();
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    await projection.ensureMaterialized();
    const describe = (sessionKey: string) => projection.describe({ agentId, key: sessionKey })!;
    const originalLinksA = describe(parentA).materialized.source.childLinks;
    const originalLinksB = describe(parentB).materialized.source.childLinks;
    expect(originalLinksA?.map((link) => link.key)).toEqual([childA0, childA1]);
    expect(originalLinksB?.map((link) => link.key)).toEqual([childB0]);

    using dependents = vi.spyOn(records, "dependents");
    const scansFor = (key: string) =>
      dependents.mock.calls.filter(([row]) => row.key === key).length;

    // 1. Repeated parent-only updates reuse cached childLinks with 0 dependent scans.
    for (let i = 2; i <= 5; i++) {
      write(parentA, { sessionId: "parent-a", updatedAt: i, label: `A${i}` });
      await projection.ensureMaterialized();
      expect(describe(parentA).materialized.source.childLinks).toBe(originalLinksA);
    }
    expect(scansFor(parentA)).toBe(0);

    // 2. Non-childLink child update (totalTokens) keeps parentA's childLinks cache hot
    //    and runs sameSessionRowChildLinkEntry only once (in acquireSessionRowEntry).
    using childLinkCompare = vi.spyOn(rowProjection, "sameSessionRowChildLinkEntry");
    write(childA0, {
      sessionId: "child-a0",
      parentSessionKey: parentA,
      spawnedBy: parentA,
      updatedAt: 1,
      totalTokens: 99,
    });
    write(parentA, { sessionId: "parent-a", updatedAt: 6, label: "A6" });
    await projection.ensureMaterialized();
    expect(describe(parentA).materialized.source.childLinks).toBe(originalLinksA);
    expect(scansFor(parentA)).toBe(0);
    expect(childLinkCompare).toHaveBeenCalledTimes(1);

    // 3. Child-link field change (updatedAt) invalidates only parentA; parentB stays cached.
    write(childA0, {
      sessionId: "child-a0",
      parentSessionKey: parentA,
      spawnedBy: parentA,
      updatedAt: 20,
      totalTokens: 99,
    });
    write(parentB, { sessionId: "parent-b", updatedAt: 2, label: "B2" });
    await projection.ensureMaterialized();
    expect(describe(parentA).materialized.source.childLinks?.[0]?.entry.updatedAt).toBe(20);
    expect(describe(parentB).materialized.source.childLinks).toBe(originalLinksB);
    expect(scansFor(parentA)).toBe(1);
    expect(scansFor(parentB)).toBe(0);

    // Follow-up parent-only edit after presentation-only refresh reuses the repopulated cache.
    const refreshedLinksA = describe(parentA).materialized.source.childLinks;
    write(parentA, { sessionId: "parent-a", updatedAt: 7, label: "A7" });
    await projection.ensureMaterialized();
    expect(describe(parentA).materialized.source.childLinks).toBe(refreshedLinksA);
    expect(scansFor(parentA)).toBe(1);

    // 4. Reparenting childA1 from parentA to parentB invalidates both parent buckets.
    write(childA1, {
      sessionId: "child-a1",
      parentSessionKey: parentB,
      spawnedBy: parentB,
      updatedAt: 30,
    });
    await projection.ensureMaterialized();
    expect(describe(parentA).materialized.source.childLinks?.map((link) => link.key)).toEqual([
      childA0,
    ]);
    expect(describe(parentB).materialized.source.childLinks?.map((link) => link.key)).toEqual([
      childA1,
      childB0,
    ]);

    // 5. Repeated create/delete cycles retire cached entries and reflect deleted children.
    const storePath = describe(parentB).storeTarget.storePath;
    for (let cycle = 0; cycle < 3; cycle++) {
      const transientParent = `agent:main:dashboard:transient-parent-${cycle}`;
      const transientChild = `agent:main:subagent:transient-child-${cycle}`;
      write(transientParent, { sessionId: `transient-p-${cycle}`, updatedAt: 40 + cycle });
      write(transientChild, {
        sessionId: `transient-c-${cycle}`,
        parentSessionKey: transientParent,
        spawnedBy: transientParent,
        updatedAt: 40 + cycle,
      });
      await projection.ensureMaterialized();
      expect(
        describe(transientParent).materialized.source.childLinks?.map((link) => link.key),
      ).toEqual([transientChild]);
      for (const key of [transientChild, transientParent]) {
        await deleteSessionEntryLifecycle({
          agentId,
          storePath,
          archiveTranscript: false,
          target: { canonicalKey: key, storeKeys: [key] },
        });
      }
      await projection.ensureMaterialized();
      expect(projection.describe({ agentId, key: transientParent })).toBeUndefined();
    }
  });
});
