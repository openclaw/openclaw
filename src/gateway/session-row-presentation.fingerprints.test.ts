import { hash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import {
  persistSessionTranscriptTurn,
  updateSessionEntry,
} from "../config/sessions/session-accessor.js";
import { registerAgentRunContext, clearAgentRunContext } from "../infra/agent-run-registry.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { collectForRetentionCheck } from "../test-utils/retention.js";
import { prepareGatewayRecipientProfile } from "./expected-profile.js";
import { createGatewayConnectionState } from "./server-connection-state.js";
import { registerActiveRpcSourceForTest } from "./server-methods/rpc-source-fixtures.test-support.js";
import { createVisibleActiveSessionRunProjector } from "./server-methods/session-active-runs.js";
import type { GatewayClient } from "./server-methods/types.js";
import { ConnectionSessionRows } from "./session-ancestor-references.js";
import { withPreparedEventRow } from "./session-event-prepared-row.js";
import { prepareSessionEventProjection } from "./session-event-projection.js";
import { createSessionGoalFixture } from "./session-goal.test-support.js";
import * as deltaFields from "./session-row-delta-fields.js";
import { createSessionRowEventPeer } from "./session-row-event.test-support.js";
import { definedSessionRowFields, freezeSessionRow } from "./session-row-identity.js";
import {
  prepareSessionRowPublication,
  shareSidebarSessionRows,
} from "./session-row-presentation.js";
import {
  createTestProjection,
  seedRow,
} from "./session-row-projection.read-fixture.test-support.js";
import { prepareSessionRowPublicationView } from "./session-row-publication.js";
import { sessionRowEncodingBytes } from "./session-row-serialization.js";
import { rolePolicyConfig } from "./session-sharing.test-utils.js";
import * as childDisplay from "./session-utils-display.js";
import { replaceSessionRowFacts } from "./session-utils-row.js";
import type { GatewaySessionRow } from "./session-utils.types.js";

const { createSessionRowDeltaDiffer } = deltaFields;

vi.mock("node:crypto", async (importOriginal) => {
  const crypto = await importOriginal<typeof import("node:crypto")>();
  return { ...crypto, hash: vi.fn(crypto.hash) };
});

it("prepares one display clock per event and reuses unchanged rows across streaming audiences", async () => {
  using clock = vi.spyOn(Date, "now");
  clock.mockReturnValue(1_800_000_000_000);
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const cfg = rolePolicyConfig();
    cfg.agents = { entries: { main: {} }, defaults: { utilityModel: "" } };
    const keys = ["root", "parent", "child"].map((key) => `agent:main:display-${key}`);
    for (const [index, key] of keys.entries()) {
      seedRow(key, {
        sessionId: key,
        updatedAt: Date.now(),
        visibility: "shared",
        parentSessionKey: keys[index - 1],
      });
    }
    const profiles = Array.from({ length: 8 }, (_, index) =>
      ensureProfileForEmail(`display-${index}@publication.test`),
    );
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    const connection = createGatewayConnectionState({
      scheduler: createTestGatewayScheduler(),
      bootId: "display-publication",
      cfg,
    });
    const peers = Array.from({ length: 32 }, (_, index) => {
      const peer = createSessionRowEventPeer(
        profiles[index % profiles.length]!,
        `display-${index}`,
        Date.now(),
      );
      connection.clients.add(peer.client);
      connection.sessionMessageSubscribers.subscribe(peer.client.connId, keys[2]!);
      return peer;
    });
    const detach = connection.attachSessionRowProjection(projection);
    try {
      const query = { key: keys[2]!, agentId: "main" };
      for (let event = 0; event < 3; event++) {
        await withPreparedEventRow(projection, query, (read, ancestors) => {
          using prepareClock = vi.spyOn(read!.state.rowContext.subagentRuns, "atTime");
          using present = vi.spyOn(projection, "present");
          connection.broadcast(
            "session.message",
            {
              sessionKey: query.key,
              agentId: query.agentId,
              session: { key: query.key, sessionId: query.key },
              message: { role: "assistant", content: `Synthetic chunk ${event}` },
            },
            {
              prepareSessionProjection: prepareSessionEventProjection(projection, read, {
                ancestors,
                encodeMessage: true,
                reuseEnvelope: true,
              }),
            },
          );
          if (event > 0) {
            expect(prepareClock).toHaveBeenCalledOnce();
            expect(present).not.toHaveBeenCalled();
          }
        });
        for (const peer of peers) {
          const payload = JSON.parse(peer.send.mock.lastCall![0]).payload;
          expect(payload.message.content).toBe(`Synthetic chunk ${event}`);
          expect(payload.session.key).toBe(query.key);
          expect(
            (event === 0 ? payload.ancestorSessions : payload.ancestorSessionRefs).map(
              (row: { key: string }) => row.key,
            ),
          ).toEqual([keys[1], keys[0]]);
        }
      }
    } finally {
      detach();
      await connection.mentionInbox.dispose();
    }
  });
});

it("stops compact goal reads at the first owed child without invalidating the full count", async () => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const query = { key: "agent:main:compact-goal", agentId: "main" };
    seedRow(query, {
      sessionId: "compact-goal",
      updatedAt: Date.now(),
      goal: createSessionGoalFixture("goal", "Finish"),
    });
    using projection = await createTestProjection({ cfg: rolePolicyConfig(), modelCatalog: [] });
    await projection.ensureMaterialized();
    const record = projection.describe(query)!;
    const children = ["a", "b", "c"].map((runId) =>
      createSubagentRunRecord({
        runId,
        childAgentId: "main",
        childSessionKey: "agent:main:subagent:" + runId,
        requesterSessionKey: query.key,
        requesterStorePath: record.storeTarget.storePath,
        completionRequesterSessionId: record.entry.sessionId,
        completionRequesterLifecycleRevision: record.entry.lifecycleRevision,
        expectsCompletionMessage: true,
        startedAt: Date.now(),
      }),
    );
    children.forEach((child) => subagentRuns.set(child.runId, child));
    try {
      const presentation = prepareSessionRowPublication(
        projection,
        Date.now(),
      )(undefined).getPresentation();
      const full = presentation.present(record);
      expect(full).toMatchObject({ goalRunState: "waiting", goalWaitingChildren: 3 });
      using visited = vi.spyOn(subagentRuns, "isCompletionAuthorityRetired");
      for (const rowMode of ["sidebar", "dashboard", "compact"] as const) {
        visited.mockClear();
        const compact = presentation.present(record, { rowMode });
        expect.soft(visited, rowMode).toHaveBeenCalledOnce();
        expect(compact?.goalWaitingChildren).toBeUndefined();
        expect(presentation.present(record)).toBe(full);
      }
      subagentRuns.retireCompletionAuthority(children[0]!);
      expect(presentation.present(record)).toMatchObject({
        goalRunState: "waiting",
        goalWaitingChildren: 2,
      });
    } finally {
      children.forEach((child) => subagentRuns.delete(child.runId));
    }
  });
});

it("counts distinct owed children on reads and live publications through settlement", async () => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const cfg = rolePolicyConfig();
    const query = { key: "agent:main:goal-wait", agentId: "main" };
    seedRow(query, {
      sessionId: "goal-session",
      updatedAt: Date.now(),
      visibility: "shared",
      goal: createSessionGoalFixture("goal", "Finish"),
    });
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    await projection.ensureMaterialized();
    const record = projection.describe(query)!;
    const children = ["a-old", "a-new", "b", "c", "unrelated"].map((runId) =>
      createSubagentRunRecord({
        runId,
        childAgentId: "main",
        childSessionKey: "agent:main:subagent:" + runId.split("-")[0],
        requesterSessionKey: query.key,
        requesterStorePath: record.storeTarget.storePath,
        completionRequesterSessionId: record.entry.sessionId,
        completionRequesterLifecycleRevision: record.entry.lifecycleRevision,
        expectsCompletionMessage: true,
        collect: runId === "unrelated",
        startedAt: Date.now(),
        endedAt: runId === "a-old" ? Date.now() : undefined,
      }),
    );
    const connection = createGatewayConnectionState({
      scheduler: createTestGatewayScheduler(),
      bootId: "goal-count",
      cfg,
    });
    const peer = createSessionRowEventPeer(
      ensureProfileForEmail("goal-count@example.test"),
      "goal-count",
      Date.now(),
    );
    connection.clients.add(peer.client);
    connection.sessionMessageSubscribers.subscribe(peer.client.connId, query.key);
    const detach = connection.attachSessionRowProjection(projection);
    const row = () =>
      prepareSessionRowPublication(
        projection,
        Date.now(),
      )(undefined)
        .getPresentation()
        .present(record)!;
    children.forEach((child) => subagentRuns.set(child.runId, child));
    try {
      const before = row();
      expect(before).toMatchObject({ goalRunState: "waiting", goalWaitingChildren: 3 });
      for (const [retired, count] of [
        [2, 2],
        [1, 2],
        [0, 1],
        [3, 0],
      ] as const) {
        subagentRuns.retireCompletionAuthority(children[retired]!);
        await withPreparedEventRow(projection, query, (read, ancestors) => {
          connection.broadcast(
            "sessions.changed",
            { sessionKey: query.key, agentId: query.agentId, reason: "runtime" },
            {
              prepareSessionProjection: prepareSessionEventProjection(projection, read, {
                ancestors,
              }),
            },
          );
        });
        const expected = {
          goalRunState: count ? "waiting" : "idle",
          goalWaitingChildren: count || undefined,
        };
        expect(row().goalRunState).toBe(expected.goalRunState);
        expect(row().goalWaitingChildren).toBe(expected.goalWaitingChildren);
        const session = JSON.parse(peer.send.mock.lastCall![0]).payload.session;
        expect(session.goalRunState).toBe(expected.goalRunState);
        expect(session.goalWaitingChildren).toBe(expected.goalWaitingChildren);
      }
      expect(before.goalWaitingChildren).toBe(3);
    } finally {
      children.forEach((child) => subagentRuns.delete(child.runId));
      detach();
      await connection.mentionInbox.dispose();
    }
  });
});

it("releases event-only row JSON after reconnects while keeping the resident row", async () => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const cfg = rolePolicyConfig();
    const profile = ensureProfileForEmail("event-retention@publication.test");
    const query = { agentId: "main", key: "agent:main:event-retention" };
    const label = "Synthetic publication label";
    seedRow(query.key, {
      sessionId: query.key,
      label,
      updatedAt: Date.now(),
      visibility: "shared",
    });
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    const connection = createGatewayConnectionState({
      scheduler: createTestGatewayScheduler(),
      bootId: "event-retention",
      cfg,
    });
    const detach = connection.attachSessionRowProjection(projection);
    const latest = prepareSessionRowPublicationView(projection);
    try {
      for (let cycle = 0; cycle < 6; cycle++) {
        const peer = createSessionRowEventPeer(profile, `event-retention-${cycle}`, Date.now());
        peer.client.connect.caps = ["session-row-deltas"];
        connection.clients.add(peer.client);
        connection.sessionMessageSubscribers.subscribe(peer.client.connId, query.key);
        await withPreparedEventRow(projection, query, (read, ancestors) => {
          connection.broadcast(
            "session.message",
            {
              sessionKey: query.key,
              agentId: query.agentId,
              session: { key: query.key, sessionId: query.key },
              message: { role: "assistant", content: `Synthetic update ${cycle}` },
            },
            {
              prepareSessionProjection: prepareSessionEventProjection(projection, read, {
                ancestors,
                encodeMessage: true,
                reuseEnvelope: true,
              }),
            },
          );
        });
        expect(JSON.parse(peer.send.mock.lastCall![0]).payload).toMatchObject({
          message: { content: `Synthetic update ${cycle}` },
          session: { full: { key: query.key, label } },
        });
        connection.clients.delete(peer.client);
        connection.sessionMessageSubscribers.unsubscribeAll(peer.client.connId);
      }
      await collectForRetentionCheck("session-event-row-json");
      const resident = projection.describe(query)!;
      const retained = latest().rows.get(resident.materialized)!;
      const rows = [...retained.views.values()].flat().map(({ row }) => row);
      expect(rows).toEqual(
        expect.arrayContaining([expect.objectContaining({ key: query.key, label })]),
      );
      expect(rows.reduce((bytes, row) => bytes + sessionRowEncodingBytes(row), 0)).toBe(0);
    } finally {
      detach();
      await connection.mentionInbox.dispose();
    }
  });
});

it("retains nested publication facts across real transcript writes without hiding replacements", async () => {
  using clock = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const profiles = ["owner", "writer", "viewer"].map((role) => {
      const profile = ensureProfileForEmail(`${role}@fingerprints.test`);
      setUserProfileRole(profile.id, role === "writer" ? "write" : "view");
      return profile;
    });
    const clients = [...profiles, profiles[0]!].map(
      (profile, index) =>
        createSessionRowEventPeer(profile, `fingerprints-${index}`, Date.now()).client,
    );
    for (const client of clients) {
      client.connect.caps = ["session-row-deltas"];
    }
    const histories = new Map<GatewayClient, ConnectionSessionRows>(
      clients.map((client) => [client, new ConnectionSessionRows()]),
    );
    const cfg = rolePolicyConfig();
    cfg.agents = { defaults: { utilityModel: "" } };
    const query = { agentId: "main", key: "agent:main:fingerprint-publication" };
    const target = { agentId: query.agentId, sessionKey: query.key, sessionId: "fingerprints" };
    const toolOverrides = { mcpToolsDeny: { synthetic: ["unchanged-tool".repeat(100)] } };
    seedRow(query, {
      sessionId: target.sessionId,
      updatedAt: Date.now(),
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: profiles[0]!.id },
      toolOverrides,
    });
    const append = () =>
      persistSessionTranscriptTurn(target, {
        touchSessionEntry: true,
        messages: [
          {
            message: {
              role: "assistant",
              content: [
                { type: "toolCall", id: `call-${Date.now()}`, name: "exec", arguments: {} },
              ],
              timestamp: Date.now(),
            },
          },
        ],
      });
    await append();
    using deleted = vi.spyOn(Reflect, "deleteProperty");
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    const read = async (unchanged = false, missLastDelivery = false) => {
      await projection.ensureMaterialized();
      const publication = prepareSessionRowPublication(projection, Date.now());
      const projectRun = createVisibleActiveSessionRunProjector();
      const common = projection.describe(query)!.materialized.row;
      const deliver = prepareSessionEventProjection(projection)(
        "session.message",
        { sessionKey: query.key, agentId: query.agentId, session: common },
        { sessionKeys: [query.key] },
        {
          isCurrentProjection: (current) => current === projection,
          resolveAgentScope: () => [query.agentId, query.agentId, undefined],
          forgetAncestors: () => {},
          references: (client) => histories.get(client)!,
          createRunProjector: () => projectRun,
        },
      )!;
      using keys = vi.spyOn(Object, "keys");
      using prepare = vi.spyOn(deltaFields, "prepareSessionRowDeltaFields");
      const deliveries = clients.map((client, index) => {
        const delivery = deliver(client)!;
        if (!missLastDelivery || index !== clients.length - 1) {
          delivery.delivered?.(client);
        }
        return delivery;
      });
      if (unchanged) {
        const preparedRows = prepare.mock.calls.map(([row]) => row);
        expect(preparedRows).not.toHaveLength(0);
        expect(preparedRows).toHaveLength(new Set(preparedRows).size);
      }
      const rows = clients.map((client, index) => {
        const row = publication(client, projectRun).getPresentation().snapshot(query, {
          includeDerivedTitles: true,
          includeLastMessage: true,
        }).row!;
        return {
          delivery: deliveries[index]!,
          row,
          fields: deltaFields.prepareSessionRowDeltaFields(row, common),
        };
      });
      if (unchanged) {
        expect(keys.mock.calls.filter(([value]) => value === common.toolOverrides)).toHaveLength(0);
      }
      expect(rows.every(({ row }) => row.toolOverrides === common.toolOverrides)).toBe(true);
      return rows;
    };
    const initial = await read(false, true);
    expect(
      deleted.mock.calls.filter(([row]) => Reflect.get(row, "key") === query.key),
    ).toHaveLength(0);
    let previous = initial;
    for (let update = 0; update < 3; update++) {
      await collectForRetentionCheck("session-row-fingerprint-sample", 1);
      clock.mockReturnValue(Date.now() + 1);
      await append();
      vi.mocked(hash).mockClear();
      const current = await read(true);
      expect(
        vi.mocked(hash).mock.calls.some(([, encoded]) => encoded === JSON.stringify(query.key)),
      ).toBe(false);
      const nestedHashes = vi
        .mocked(hash)
        .mock.calls.filter(([, encoded]) => typeof encoded === "string" && /^[{[]/.test(encoded));
      expect(nestedHashes).toHaveLength(0);
      current.forEach(({ row, fields }, index) => {
        expect(
          JSON.stringify(createSessionRowDeltaDiffer()(previous[index]!.fields, fields, row).patch),
        ).toBe(
          JSON.stringify({ set: { updatedAt: Date.now(), snapshotAt: Date.now() }, remove: [] }),
        );
      });
      previous = current;
    }
    expect(initial.map(({ delivery }) => delivery.payload)).toMatchObject(
      [true, true, false, true].map((canEnsure) => ({
        session: { full: { activitySummary: { canEnsure } } },
      })),
    );
    const label = "A new label retained across later publications";
    await updateSessionEntry(target, () => ({ label }), { skipMaintenance: true });
    await read();
    clock.mockReturnValue(Date.now() + 1);
    await append();
    vi.mocked(hash).mockClear();
    previous = await read(true);
    for (const { delivery } of previous) {
      expect(delivery.payload).toEqual(
        expect.objectContaining({
          session: expect.objectContaining({
            set: { updatedAt: Date.now(), snapshotAt: Date.now() },
            remove: [],
          }),
        }),
      );
    }
    expect(hash).not.toHaveBeenCalledWith("sha256", JSON.stringify(label), "buffer");
    const replacement = { mcpToolsDeny: { synthetic: ["replacement-tool"] } };
    await updateSessionEntry(target, () => ({ toolOverrides: replacement }), {
      skipMaintenance: true,
    });
    const changed = await read();
    changed.forEach(({ row, fields }, index) => {
      expect(
        JSON.stringify(createSessionRowDeltaDiffer()(previous[index]!.fields, fields, row).patch),
      ).toBe(JSON.stringify({ set: { toolOverrides: replacement }, remove: [] }));
    });
    setUserProfileRole(profiles[2]!.id, "write");
    prepareGatewayRecipientProfile(clients[2]!);
    const admitted = await read();
    expect(
      createSessionRowDeltaDiffer()(changed[2]!.fields, admitted[2]!.fields, admitted[2]!.row).patch
        .set.activitySummary,
    ).toEqual({ state: "unavailable", canEnsure: true });
    const record = projection.describe(query)!;
    for (const mcpToolsDeny of [
      { a: ["a"], b: ["b"] },
      { b: ["b"], a: ["a"] },
    ]) {
      {
        using keys = vi.spyOn(Object, "keys");
        record.materialized = replaceSessionRowFacts(record.materialized, {
          toolOverrides: { mcpToolsDeny },
        });
        expect(keys.mock.calls.some(([value]) => Reflect.get(value, "key") === query.key)).toBe(
          false,
        );
      }
      expect(JSON.stringify((await read())[0]!.row.toolOverrides)).toBe(
        JSON.stringify({ mcpToolsDeny }),
      );
    }
    const retained = record.materialized;
    expect(
      replaceSessionRowFacts(retained, { toolOverrides: { mcpToolsDeny: { b: ["b"], a: ["a"] } } }),
    ).toBe(retained);
    const cleared = replaceSessionRowFacts(retained, {
      toolOverrides: undefined,
      lastAssistantMessage: undefined,
    });
    expect(Object.hasOwn(cleared.row, "toolOverrides")).toBe(false);
    expect(Object.hasOwn(cleared.row, "lastAssistantMessage")).toBe(false);
    expect(Object.isFrozen(cleared.row)).toBe(true);
    expect(Object.keys(cleared.row)).toEqual(
      Object.keys(retained.row).filter(
        (field) => !["toolOverrides", "lastAssistantMessage"].includes(field),
      ),
    );
    expect(retained.row.toolOverrides).toBeDefined();
  });
});

it.each([
  [[], Array<string>(1)],
  [Array<string>(1), []],
])("preserves array JSON when sharing row fields (%j → %j)", (before, after) => {
  const row = (value: string[]): GatewaySessionRow => ({
    key: "agent:main:array-bytes",
    kind: "direct",
    updatedAt: 0,
    pluginExtensions: [{ pluginId: "fixture", namespace: "values", value }],
  });
  const previous = freezeSessionRow(row(before));
  const next = row(after);
  const expected = JSON.stringify(next);
  expect(JSON.stringify(freezeSessionRow(next, previous))).toBe(expected);
  expect(Object.isFrozen(next)).toBe(true);
  expect(Object.isFrozen(next.pluginExtensions)).toBe(true);
  expect(Object.isFrozen(next.pluginExtensions?.[0])).toBe(true);
  expect(Object.isFrozen(after)).toBe(true);
  expect(Reflect.set(after, "length", 3)).toBe(false);
});

it("bounds retained sidebar rows across distinct authorized child views", async () => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const cfg = rolePolicyConfig();
    cfg.agents = { entries: { main: {} }, defaults: { utilityModel: "" } };
    const now = Date.now();
    const key = "agent:main:shared-parent";
    const query = { key, agentId: "main" };
    const options = { rowMode: "sidebar" } as const;
    seedRow(key, { sessionId: key, updatedAt: now, visibility: "shared" });
    const viewers = Array.from({ length: 68 }, (_, index) => {
      const profile = ensureProfileForEmail(`viewer-${index}@presentation.test`);
      const child = `agent:main:subagent:private-child-${index}`;
      seedRow(child, {
        sessionId: child,
        updatedAt: now,
        parentSessionKey: key,
        spawnedBy: key,
        visibility: "draft",
        createdActor: { type: "human", source: "profile", id: profile.id },
      });
      return { client: createSessionRowEventPeer(profile, profile.id, now).client, child };
    });
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    const publish = prepareSessionRowPublication(projection, now);
    const read = ({ client, child }: (typeof viewers)[number]) => {
      const row = publish(client).getPresentation().snapshot(query, options).row!;
      expect(row.childSessions).toEqual([child]);
      return row;
    };
    const first = read(viewers[0]!);
    const sidebar = (row: GatewaySessionRow, ifRowsRevision?: string) => {
      const presentation = publish(viewers[0]!.client).getPresentation();
      const list = presentation.list([row], options);
      return shareSidebarSessionRows(list.sessions, ifRowsRevision, list.rowHistory);
    };
    const revision = sidebar(first).rowsRevision;
    const materialized = projection.describe(query)!.materialized;
    const publication = prepareSessionRowPublicationView(projection)();
    const retained = () => [...publication.rows.get(materialized)!.views.values()].flat();
    expect(read(viewers[0]!)).toBe(first);
    for (const viewer of viewers.slice(1)) {
      read(viewer);
    }
    expect(retained()).toHaveLength(64);
    expect(retained().some((view) => view.row === first)).toBe(false);

    const revisited = read(viewers[0]!);
    expect(revisited).not.toBe(first);
    expect(revisited).toEqual(first);
    expect(read(viewers[0]!)).toBe(revisited);
    expect(retained()).toHaveLength(64);
    const replacement = sidebar(revisited, revision);
    expect(replacement.sessions).toHaveLength(1);
    expect(replacement.rowsRevision).not.toBe(revision);
    expect(sidebar(revisited, replacement.rowsRevision).rowsUnchanged).toBe(true);
  });
});

it.each(["keyed", "alias"])(
  "keeps unrelated child activity prepared across interleaved %s runs and audiences",
  async (mode) => {
    using clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(1_800_000_000_000);
    await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      const cfg = rolePolicyConfig();
      cfg.agents = { entries: { main: {} }, defaults: { utilityModel: "" } };
      const profiles = ["owner", "viewer"].map((name) =>
        ensureProfileForEmail(`${name}@keyed-activity.test`),
      );
      const clients = profiles.map((profile) => {
        const client = createSessionRowEventPeer(profile, profile.id, Date.now()).client;
        prepareGatewayRecipientProfile(client);
        return client;
      });
      const parents = [0, 1, 2].map((index) => `agent:main:parent-${index}`);
      const children = parents.map((parent, index) => {
        seedRow(parent, { sessionId: parent, updatedAt: Date.now(), visibility: "shared" });
        return [0, 1].map((child) => {
          const key = `agent:main:subagent:child-${index}-${child}`;
          seedRow(key, {
            sessionId: key,
            updatedAt: Date.now(),
            parentSessionKey: parent,
            spawnedBy: parent,
            visibility: child ? "draft" : "shared",
            createdActor: { type: "human", source: "profile", id: profiles[0]!.id },
          });
          return key;
        });
      });
      using projection = await createTestProjection({ cfg, modelCatalog: [] });
      const read = (activeParent = -1) => {
        const publication = prepareSessionRowPublication(projection, Date.now());
        return clients.map((client, audience) =>
          parents.map((key, index) => {
            const row = publication(client)
              .getPresentation()
              .snapshot({ key, agentId: "main" }).row;
            expect(row?.childSessions).toEqual(
              audience === 0 ? children[index] : children[index]!.slice(0, 1),
            );
            expect(Boolean(row?.hasActiveSubagentRun)).toBe(index === activeParent);
            return row;
          }),
        );
      };
      read();
      using projected = vi.spyOn(childDisplay, "projectPreparedSessionChild");
      try {
        for (const index of [0, 1, 0, 2]) {
          const key = children[index]![0]!;
          registerAgentRunContext("interleaved-activity", {
            sessionKey: mode === "keyed" ? key : "agent:main:run-alias:child",
            sessionId: key,
            agentId: "main",
            projectSessionActive: true,
          });
          await projection.ensureMaterialized();
          projected.mockClear();
          read(index);
          const keys = projected.mock.calls.map(([link]) => link.key);
          expect(keys.every((child) => child.endsWith("-0"))).toBe(true);
          expect(keys.length).toBeLessThanOrEqual(2);
          projected.mockClear();
          read(index);
          expect(projected).not.toHaveBeenCalled();
        }
      } finally {
        clearAgentRunContext("interleaved-activity");
      }
      await projection.ensureMaterialized();
      read();
    });
  },
);

it("reuses executionAncestors across broadcasts at the same key and invalidates across active candidates, selection revision, and subagent revision", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} } } };
    const parentA = "agent:main:dashboard:parent-a";
    const midA = "agent:main:subagent:mid-a";
    const childA = "agent:main:subagent:child-a";
    const parentB = "agent:main:dashboard:parent-b";
    const midB = "agent:main:subagent:mid-b";
    const idleB = "agent:main:subagent:idle-b";
    const childB = "agent:main:subagent:child-b";
    const parentC = "agent:main:dashboard:parent-c";
    const idleC = "agent:main:subagent:idle-c";
    for (const [key, spawnedBy] of [
      [parentA, undefined],
      [midA, parentA],
      [childA, midA],
      [parentB, undefined],
      [midB, parentB],
      [idleB, parentB],
      [childB, midB],
      [parentC, undefined],
      [idleC, parentC],
    ] as const) {
      seedRow(key, {
        sessionId: `${key}-id`,
        updatedAt: 1,
        ...(spawnedBy ? { spawnedBy } : {}),
      });
    }
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    await projection.ensureMaterialized();
    const describeParent = (key: string) => projection.describe({ key, agentId: "main" })!;
    const selectEntries = vi.spyOn(projection, "selectEntries");
    const presentOnce = (key: string) => {
      const publication = prepareSessionRowPublication(projection, Date.now());
      const projectRun = createVisibleActiveSessionRunProjector(
        projection.state.rowContext.projectedAgentRuns,
      );
      return publication(undefined, projectRun).getPresentation().present(describeParent(key));
    };
    const candidateScans = () =>
      selectEntries.mock.calls.filter(([query]) =>
        Boolean((query as { candidateSessionIdsOrKeys?: unknown })?.candidateSessionIdsOrKeys),
      ).length;
    const request = await registerActiveRpcSourceForTest(
      "exec-anc-request",
      {},
      {
        sessionKey: childB,
        sessionId: `${childB}-id`,
        agentId: "main",
        storeScope: describeParent(childB).storeTarget.storePath,
      },
    );
    await projection.ensureMaterialized();
    presentOnce(parentB);
    using projected = vi.spyOn(childDisplay, "projectSessionChildContribution");
    expect(presentOnce(parentB)?.hasActiveSubagentRun).toBe(true);
    expect(projected.mock.calls.map(([link]) => link.key)).not.toContain(idleB);
    request.release();

    const subagentRunId = "exec-anc-subagent-link";

    try {
      registerAgentRunContext("exec-anc-a", {
        sessionKey: childA,
        sessionId: `${childA}-id`,
        agentId: "main",
        projectSessionActive: true,
      });
      await projection.ensureMaterialized();
      selectEntries.mockClear();

      // Same-key repeats across parentA (active grandchild childA) and parentB (idle) compute once.
      expect(presentOnce(parentA)?.hasActiveSubagentRun).toBe(true);
      expect(presentOnce(parentB)?.hasActiveSubagentRun).not.toBe(true);
      expect(presentOnce(parentA)?.hasActiveSubagentRun).toBe(true);
      expect(presentOnce(parentB)?.hasActiveSubagentRun).not.toBe(true);
      expect(candidateScans()).toBe(1);

      // 1. Interleaved active candidate set change: childA -> childB.
      clearAgentRunContext("exec-anc-a");
      registerAgentRunContext("exec-anc-b", {
        sessionKey: childB,
        sessionId: `${childB}-id`,
        agentId: "main",
        projectSessionActive: true,
      });
      await projection.ensureMaterialized();
      expect(presentOnce(parentB)?.hasActiveSubagentRun).toBe(true);
      expect(presentOnce(parentA)?.hasActiveSubagentRun).not.toBe(true);
      expect(presentOnce(parentB)?.hasActiveSubagentRun).toBe(true);
      expect(presentOnce(parentA)?.hasActiveSubagentRun).not.toBe(true);
      expect(candidateScans()).toBe(2);

      // 2. Selection revision change (reparent midB under parentA) with same active candidate childB.
      const selectionRevBefore = projection.state.revision;
      const midBRecord = describeParent(midB);
      await updateSessionEntry(
        { storePath: midBRecord.storeTarget.storePath, sessionKey: midB, agentId: "main" },
        () => ({ updatedAt: 2, spawnedBy: parentA }),
        { skipMaintenance: true },
      );
      await projection.ensureMaterialized();
      expect(projection.state.revision).not.toBe(selectionRevBefore);
      expect(presentOnce(parentA)?.hasActiveSubagentRun).toBe(true);
      expect(presentOnce(parentB)?.hasActiveSubagentRun).not.toBe(true);
      expect(presentOnce(parentA)?.hasActiveSubagentRun).toBe(true);
      expect(candidateScans()).toBe(3);

      // 3. Subagent revision change (link childB to parentB via completed subagent record).
      const subagentRevBefore = projection.state.rowContext.subagentRuns.revision;
      const linkedSubagent = createSubagentRunRecord({
        runId: subagentRunId,
        childSessionKey: childB,
        requesterSessionKey: parentB,
        requesterAgentId: "main",
        endedAt: Date.now() - 1000,
      });
      subagentRuns.set(linkedSubagent.runId, linkedSubagent);
      subagentRuns.commitOwnership(linkedSubagent);
      await projection.ensureMaterialized();
      expect(projection.state.rowContext.subagentRuns.revision).not.toBe(subagentRevBefore);
      expect(presentOnce(parentB)?.hasActiveSubagentRun).toBe(true);
      expect(presentOnce(parentA)?.hasActiveSubagentRun).toBe(true);
      expect(presentOnce(parentC)?.hasActiveSubagentRun).not.toBe(true);
      expect(presentOnce(parentC)?.hasActiveSubagentRun).not.toBe(true);
      expect(candidateScans()).toBe(4);
    } finally {
      subagentRuns.delete(subagentRunId);
      clearAgentRunContext("exec-anc-a");
      clearAgentRunContext("exec-anc-b");
    }
  });
});

it("avoids Object.defineProperty for normal row fields in definedSessionRowFields while preserving __proto__", () => {
  using defineProperty = vi.spyOn(Object, "defineProperty");
  const normal = definedSessionRowFields({
    key: "agent:main:global",
    sessionId: "s1",
    updatedAt: 1,
    label: undefined,
  });
  expect(normal).toEqual({ key: "agent:main:global", sessionId: "s1", updatedAt: 1 });
  expect(Object.hasOwn(normal, "label")).toBe(false);
  expect(defineProperty).not.toHaveBeenCalled();

  const withProto = definedSessionRowFields(
    Object.defineProperty({ key: "agent:main:global" }, "__proto__", {
      value: { safe: true },
      enumerable: true,
      configurable: true,
      writable: true,
    }) as Record<string, unknown>,
  );
  expect(Object.getOwnPropertyDescriptor(withProto, "__proto__")?.value).toEqual({ safe: true });
});
