import { hash } from "node:crypto";
import { expect, it, vi } from "vitest";
import {
  persistSessionTranscriptTurn,
  updateSessionEntry,
} from "../config/sessions/session-accessor.js";
import { setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { collectForRetentionCheck } from "../test-utils/retention.js";
import { prepareGatewayRecipientProfile } from "./expected-profile.js";
import { createGatewayConnectionState } from "./server-connection-state.js";
import { createVisibleActiveSessionRunProjector } from "./server-methods/session-active-runs.js";
import type { GatewayClient } from "./server-methods/types.js";
import { ConnectionSessionRows } from "./session-ancestor-references.js";
import { withPreparedEventRow } from "./session-event-prepared-row.js";
import { prepareSessionEventProjection } from "./session-event-projection.js";
import {
  createSessionRowDeltaDiffer,
  prepareSessionRowDeltaFields,
} from "./session-row-delta-fields.js";
import { createSessionRowEventPeer } from "./session-row-event.test-support.js";
import { reuseSessionRowFields } from "./session-row-identity.js";
import { prepareSessionRowPublication } from "./session-row-presentation.js";
import {
  createTestProjection,
  seedRow,
} from "./session-row-projection.read-fixture.test-support.js";
import { prepareSessionRowPublicationView } from "./session-row-publication.js";
import { sessionRowEncodingBytes } from "./session-row-serialization.js";
import { rolePolicyConfig } from "./session-sharing.test-utils.js";
import { replaceSessionRowFacts } from "./session-utils-row.js";
import type { GatewaySessionRow } from "./session-utils.types.js";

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
    const clients = profiles.map(
      (profile) => createSessionRowEventPeer(profile, profile.id, Date.now()).client,
    );
    for (const client of clients) {
      client.connect.caps = ["session-row-deltas"];
    }
    const histories = new Map<GatewayClient, ConnectionSessionRows>(
      clients.map((client) => [client, new ConnectionSessionRows()]),
    );
    const cfg = rolePolicyConfig();
    // Permission fingerprints do not depend on automatic utility-model discovery.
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
    let previousUpdatedAt = (await append()).sessionEntry?.updatedAt;
    expect(previousUpdatedAt).toEqual(expect.any(Number));
    using projection = await createTestProjection({ cfg, modelCatalog: [] });
    const read = async (unchanged = false) => {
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
      const rows = clients.map((client) => {
        const delivery = deliver(client)!;
        delivery.delivered?.(client);
        const row = publication(client, projectRun).getPresentation().snapshot(query, {
          includeDerivedTitles: true,
          includeLastMessage: true,
        }).row!;
        return {
          delivery,
          row,
          fields: prepareSessionRowDeltaFields(row, common),
        };
      });
      // Common nested facts are prepared once, never traversed again per audience.
      if (unchanged) {
        expect(keys.mock.calls.filter(([value]) => value === common.toolOverrides)).toHaveLength(0);
      }
      expect(rows.every(({ row }) => row.toolOverrides === common.toolOverrides)).toBe(true);
      return rows;
    };
    // The first delivery owns the weak fingerprint sample throughout this reuse proof.
    const initial = await read();
    let previous = initial;
    for (let update = 0; update < 3; update++) {
      await collectForRetentionCheck("session-row-fingerprint-sample", 1);
      clock.mockReturnValue(Date.now() + 1);
      const { messages, sessionEntry } = await append();
      expect(messages).toMatchObject([{ appended: true }]);
      // Use the committed storage clock; the publication clock only stamps snapshotAt.
      const updatedAt = sessionEntry?.updatedAt;
      expect(updatedAt).toEqual(expect.any(Number));
      const updatedAtDelta = updatedAt === previousUpdatedAt ? {} : { updatedAt };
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
        ).toBe(JSON.stringify({ set: { ...updatedAtDelta, snapshotAt: Date.now() }, remove: [] }));
      });
      previous = current;
      previousUpdatedAt = updatedAt;
    }
    expect(initial.map(({ delivery }) => delivery.payload)).toMatchObject(
      [true, true, false].map((canEnsure) => ({
        session: { full: { activitySummary: { canEnsure } } },
      })),
    );
    const replacement = { mcpToolsDeny: { synthetic: ["replacement-tool"] } };
    const replacementEntry = await updateSessionEntry(
      target,
      () => ({ toolOverrides: replacement }),
      {
        skipMaintenance: true,
      },
    );
    const replacementUpdatedAt = replacementEntry?.updatedAt;
    expect(replacementUpdatedAt).toEqual(expect.any(Number));
    const replacementUpdatedAtDelta =
      replacementUpdatedAt === previousUpdatedAt ? {} : { updatedAt: replacementUpdatedAt };
    const changed = await read();
    changed.forEach(({ row, fields }, index) => {
      expect(
        JSON.stringify(createSessionRowDeltaDiffer()(previous[index]!.fields, fields, row).patch),
      ).toBe(
        JSON.stringify({
          set: { ...replacementUpdatedAtDelta, toolOverrides: replacement },
          remove: [],
        }),
      );
    });
    setUserProfileRole(profiles[2]!.id, "write");
    prepareGatewayRecipientProfile(clients[2]!);
    const admitted = await read();
    expect(
      createSessionRowDeltaDiffer()(changed[2]!.fields, admitted[2]!.fields, admitted[2]!.row).patch
        .set.activitySummary,
    ).toEqual({ state: "unavailable", canEnsure: true });
    // The row fact owner may publish equal JSON values in a different property order.
    const record = projection.describe(query)!;
    for (const mcpToolsDeny of [
      { a: ["a"], b: ["b"] },
      { b: ["b"], a: ["a"] },
    ]) {
      record.materialized = replaceSessionRowFacts(record.materialized, {
        toolOverrides: { mcpToolsDeny },
      });
      expect(JSON.stringify((await read())[0]!.row.toolOverrides)).toBe(
        JSON.stringify({ mcpToolsDeny }),
      );
    }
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
  const previous = row(before);
  const next = row(after);
  const expected = JSON.stringify(next);
  expect(JSON.stringify(reuseSessionRowFields(next, previous))).toBe(expected);
});
