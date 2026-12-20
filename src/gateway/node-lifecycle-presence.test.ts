import { expect, it, vi } from "vitest";
import { getSystemPresenceKey, listSystemPresence } from "../infra/system-presence.js";
import { createNodeLifecyclePresence } from "./node-lifecycle-presence.js";
import { makeClient, makeNodeSession } from "./node-registry.test-helpers.js";
import { createPresenceReset, preparePresenceDelivery } from "./presence-delivery.js";
import { createPresenceRecipientProjection } from "./presence-projection.js";

function watch(nodeId: string, connId: string, owner?: string) {
  const client = makeClient(connId, nodeId);
  client.internal = owner ? { personalNodeOwnerProfileId: owner } : undefined;
  return makeNodeSession(nodeId, {
    connId,
    client,
    displayName: "Test Watch",
    platform: "watchOS",
    deviceFamily: "Apple Watch",
    clientMode: "node",
  });
}

it("publishes fresh personal Watch rows and keys only to their owner and admins", () => {
  const shared = watch("roster-shared-watch", "shared-connection");
  const personal = watch("roster-personal-watch", "personal-connection", "watch-owner");
  const ids = new Set([shared.nodeId, personal.nodeId]);
  const read = () => listSystemPresence().filter((row) => row.deviceId && ids.has(row.deviceId));
  let rows = read();
  const presence = createNodeLifecyclePresence(() => {
    rows = read();
  });
  presence.connected(shared);
  const sharedRow = rows.find((row) => row.deviceId === shared.nodeId)!;
  const readers = ["watch-owner", "admin", "other"].map((profileId) => {
    const client = makeClient(profileId, profileId);
    client.connect.role = "operator";
    client.connect.scopes = [profileId === "admin" ? "operator.admin" : "operator.read"];
    client.internal = { operatorRoleActor: { kind: "operator", profileId } };
    const view = createPresenceRecipientProjection({ cfg: {}, presence: rows })(client);
    expect(view).toEqual([sharedRow]);
    client.presenceSnapshot = preparePresenceDelivery(client, rows, view, 1).snapshot;
    return client;
  });

  for (const version of [2, 3]) {
    if (version === 2) {
      presence.connected(personal);
    } else {
      presence.disconnected(personal.nodeId, personal.connId);
    }
    const personalRow = rows.find((row) => row.deviceId === personal.nodeId)!;
    expect(personalRow.reason).toBe(version === 2 ? "connect" : "disconnect");
    const key = getSystemPresenceKey(personalRow);
    const change =
      version === 2
        ? { key, presence: personalRow }
        : {
            key,
            set: expect.objectContaining({ reason: "disconnect" }),
            unset: [],
          };
    const project = createPresenceRecipientProjection({ cfg: {}, presence: rows });
    for (const client of readers) {
      const canSeeWatch = client.connId !== "other";
      const visible = canSeeWatch ? rows : [sharedRow];
      const keys = visible.map(getSystemPresenceKey);
      const view = project(client);
      expect(view).toEqual(visible);
      expect(createPresenceReset(rows, view, version, client)).toEqual({
        reset: true,
        version,
        presence: visible,
        keys,
      });
      const delivery = preparePresenceDelivery(client, rows, view, version);
      expect(delivery.mode).toBe("delta");
      expect(JSON.parse(`{${String(delivery.fragment).slice(1)}}`).payload).toEqual({
        base: version - 1,
        version,
        upsert: canSeeWatch ? [change] : [],
        remove: [],
        order: keys,
      });
      client.presenceSnapshot = delivery.snapshot;
    }
  }
});

it("does not recreate a Watch row or key on disconnect after presence expiry", () => {
  const session = watch("expiring-watch", "expiring-connection", "watch-owner");
  const presence = createNodeLifecyclePresence(() => {});
  presence.connected(session);
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 60_000);
  try {
    const before = listSystemPresence();
    expect(before.some((row) => row.connectionId === session.connId)).toBe(false);
    presence.disconnected(session.nodeId, session.connId);
    expect(listSystemPresence().map(getSystemPresenceKey)).toEqual(
      before.map(getSystemPresenceKey),
    );
  } finally {
    now.mockRestore();
  }
});

it("keeps a replacement Watch connected and records its own disconnect", () => {
  const original = watch("replacement-watch", "original-connection", "watch-owner");
  const replacement = watch(original.nodeId, "replacement-connection");
  const presence = createNodeLifecyclePresence(() => {});
  presence.connected(original);
  presence.connected(replacement);
  const sharedView = () => {
    const reader = makeClient("reader", "reader");
    reader.connect.role = "operator";
    reader.connect.scopes = ["operator.read"];
    return createPresenceRecipientProjection({ cfg: {}, presence: listSystemPresence() })(
      reader,
    ).find((row) => row.deviceId === replacement.nodeId);
  };
  presence.disconnected(original.nodeId, original.connId);
  expect(sharedView()).toMatchObject({ connectionId: replacement.connId, reason: "connect" });
  presence.disconnected(replacement.nodeId, replacement.connId);
  expect(sharedView()).toMatchObject({ connectionId: replacement.connId, reason: "disconnect" });
});
