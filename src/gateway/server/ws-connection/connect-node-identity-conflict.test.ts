import { describe, expect, test, vi } from "vitest";
import type { NodeConnectivityResult, NodeSession } from "../../node-session.types.js";
import { resolveDeviceMetadataVerdict } from "./connect-device-metadata.js";
import {
  checkNodeIdentityHolder,
  formatNodeIdentityApprovalRefusal,
  formatNodeIdentityConflictMessage,
  formatNodeIdentityConflictRefusal,
  formatNodeIdentityReplacementAttemptMessage,
  nodeIdentityPeerFromSession,
} from "./connect-node-identity-conflict.js";

const nodeHost = { clientId: "node-host", clientMode: "node" } as const;
const linuxPin = { platform: "linux", deviceFamily: "Linux" };

function session(connId: string, extra: Partial<NodeSession> = {}): NodeSession {
  return {
    nodeId: "device-1",
    connId,
    displayName: `node-${connId}`,
    platform: "linux",
    deviceFamily: "Linux",
    remoteIp: "192.0.2.10",
    connectedAtMs: Date.UTC(2026, 11, 15, 12, 0, 0),
    ...extra,
  } as NodeSession;
}

function registry(sessions: (NodeSession | undefined)[], probe: NodeConnectivityResult) {
  // Successive reads return successive entries; the last one repeats.
  const queue = [...sessions];
  return {
    get: vi.fn((_nodeId: string) => (queue.length > 1 ? queue.shift() : queue[0])),
    checkConnectivity: vi.fn(async (_nodeId: string, _timeoutMs?: number) => probe),
  };
}

const check = (
  reg: ReturnType<typeof registry>,
  metadataChange = true,
  connId: string | undefined = "new",
) =>
  checkNodeIdentityHolder({
    registry: reg,
    nodeId: "device-1",
    connId,
    metadataChange,
    probeTimeoutMs: 50,
  });

const verdict = (
  claim: { platform?: string; deviceFamily?: string },
  paired: { platform?: string; deviceFamily?: string } = linuxPin,
) => resolveDeviceMetadataVerdict({ claim: { ...nodeHost, ...claim }, paired }).metadataChange;

describe("resolveDeviceMetadataVerdict", () => {
  test("a claim matching the pin is no metadata change", () => {
    expect(verdict({ platform: "linux", deviceFamily: "Linux" })).toBe(false);
  });

  test("a legacy platform alias of the pin is no metadata change", () => {
    const macPin = { platform: "macos", deviceFamily: "Mac" };
    expect(verdict({ platform: "darwin", deviceFamily: "Mac" }, macPin)).toBe(false);
  });

  test("an omitted family against a pin that has none is no metadata change", () => {
    expect(verdict({ platform: "linux" }, { platform: "linux" })).toBe(false);
  });

  test("another platform or family is a metadata change", () => {
    expect(verdict({ platform: "macos", deviceFamily: "Mac" })).toBe(true);
    expect(verdict({ platform: "linux", deviceFamily: "Mac" })).toBe(true);
  });
});

describe("checkNodeIdentityHolder", () => {
  test("no registered session means nothing to check", async () => {
    const reg = registry([undefined], { ok: true });
    await expect(check(reg)).resolves.toEqual({ kind: "none" });
    expect(reg.checkConnectivity).not.toHaveBeenCalled();
  });

  test("the connection's own session is not a conflict", async () => {
    const reg = registry([session("same")], { ok: true });
    await expect(check(reg, true, "same")).resolves.toEqual({ kind: "none" });
    expect(reg.checkConnectivity).not.toHaveBeenCalled();
  });

  test("a claim the pin admits is the same node replacing its socket, with no probe", async () => {
    // The verdict is the pin's, whatever the holder itself reported.
    const holder = session("old", { platform: "macos", deviceFamily: "Mac" });
    const reg = registry([holder], { ok: true });
    await expect(check(reg, false)).resolves.toEqual({ kind: "replacement", holder });
    expect(reg.checkConnectivity).not.toHaveBeenCalled();
  });

  test("a metadata change is probed even when the claim matches the holder", async () => {
    const holder = session("old", { platform: "macos", deviceFamily: "Mac" });
    const reg = registry([holder], { ok: true });
    await expect(check(reg, true)).resolves.toEqual({ kind: "conflict", holder });
    expect(reg.checkConnectivity).toHaveBeenCalledWith("device-1", 50);
  });

  test("with no claiming connection, as for an approval, any live holder counts", async () => {
    // The holder carries the id a claiming connection would, so only an absent connId reports it.
    const holder = session("new");
    const reg = registry([holder], { ok: true });
    await expect(
      checkNodeIdentityHolder({
        registry: reg,
        nodeId: "device-1",
        metadataChange: true,
        probeTimeoutMs: 50,
      }),
    ).resolves.toEqual({ kind: "conflict", holder });
    await expect(check(reg, true, "new")).resolves.toEqual({ kind: "none" });
  });

  test("another platform against a holder that answers is a live conflict", async () => {
    const holder = session("old");
    const reg = registry([holder], { ok: true });
    await expect(check(reg)).resolves.toEqual({ kind: "conflict", holder });
    expect(reg.checkConnectivity).toHaveBeenCalledWith("device-1", 50);
  });

  test("a holder that does not answer is stale, so the newcomer proceeds", async () => {
    const reg = registry([session("old")], {
      ok: false,
      error: { code: "TIMEOUT", message: "node connectivity check timed out" },
    });
    await expect(check(reg)).resolves.toEqual({ kind: "none" });
  });

  test("a holder that went away during the probe is not reported", async () => {
    const reg = registry([session("old"), undefined], { ok: true });
    await expect(check(reg)).resolves.toEqual({ kind: "none" });
  });
});

test("the conflict message names both connections and the cause", () => {
  const message = formatNodeIdentityConflictMessage({
    deviceId: "device-1",
    holder: nodeIdentityPeerFromSession(session("old", { displayName: "node-a" })),
    refused: {
      displayName: "node-b",
      platform: "macos",
      deviceFamily: "Mac",
      remoteIp: "192.0.2.20",
    },
  });
  expect(message).toContain("device=device-1");
  expect(message).toContain(
    "holder=[name=node-a platform=linux family=Linux ip=192.0.2.10 conn=old since=2026-12-15T12:00:00.000Z]",
  );
  expect(message).toContain("refused=[name=node-b platform=macos family=Mac ip=192.0.2.20]");
  expect(message).toContain("copied state directory");
});

test("the refusal sent to the node names both sides without connection details", () => {
  const message = formatNodeIdentityConflictRefusal({
    deviceId: "device-1",
    holder: nodeIdentityPeerFromSession(session("old", { displayName: "node-a" })),
    refused: {
      connId: "new",
      displayName: "node-b",
      platform: "macos",
      deviceFamily: "Mac",
      remoteIp: "192.0.2.20",
    },
  });
  expect(message).toContain(
    "device=device-1 holder=[name=node-a platform=linux family=Linux] refused=[name=node-b platform=macos family=Mac];",
  );
  expect(message).toContain("copied state directory");
  for (const leaked of ["192.0.2.10", "192.0.2.20", "ip=", "conn=", "since=", "2026-12-15"]) {
    expect(message).not.toContain(leaked);
  }
});

test("the approval refusal names the holder without connection details", () => {
  const message = formatNodeIdentityApprovalRefusal({
    deviceId: "device-1",
    holder: nodeIdentityPeerFromSession(session("old", { displayName: "node-a" })),
    requested: {
      displayName: "node-b",
      platform: "macos",
      deviceFamily: "Mac",
      remoteIp: "192.0.2.20",
    },
  });
  expect(message).toContain(
    "device=device-1 holder=[name=node-a platform=linux family=Linux] requested=[name=node-b platform=macos family=Mac];",
  );
  expect(message).toContain("stop the holder first");
  for (const leaked of ["192.0.2.10", "192.0.2.20", "ip=", "conn=", "since="]) {
    expect(message).not.toContain(leaked);
  }
});

test("the replacement attempt message names both connections", () => {
  const message = formatNodeIdentityReplacementAttemptMessage({
    deviceId: "device-1",
    previous: nodeIdentityPeerFromSession(session("old", { displayName: "node-a" })),
    incoming: { connId: "new", displayName: "node-b", platform: "linux" },
  });
  expect(message).toContain("would replace a live connection");
  expect(message).toContain("previous=[name=node-a ");
  expect(message).toContain(
    "incoming=[name=node-b platform=linux family=<none> ip=unknown-ip conn=new]",
  );
});
