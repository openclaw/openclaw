import { describe, expect, test, vi } from "vitest";
import type { NodeConnectivityResult, NodeSession } from "../../node-session.types.js";
import {
  checkNodeIdentityHolder,
  formatNodeIdentityConflictMessage,
  formatNodeIdentityReplacementMessage,
  nodeIdentityPeerFromSession,
} from "./connect-node-identity-conflict.js";

const nodeHost = { clientId: "node-host", clientMode: "node" } as const;
const linuxClaim = { ...nodeHost, platform: "linux", deviceFamily: "Linux" };
const macClaim = { ...nodeHost, platform: "macos", deviceFamily: "Mac" };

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

const check = (reg: ReturnType<typeof registry>, claim = macClaim, connId = "new") =>
  checkNodeIdentityHolder({
    registry: reg,
    nodeId: "device-1",
    connId,
    claim,
    probeTimeoutMs: 50,
  });

describe("checkNodeIdentityHolder", () => {
  test("no registered session means nothing to check", async () => {
    const reg = registry([undefined], { ok: true });
    await expect(check(reg)).resolves.toEqual({ kind: "none" });
    expect(reg.checkConnectivity).not.toHaveBeenCalled();
  });

  test("the connection's own session is not a conflict", async () => {
    const reg = registry([session("same")], { ok: true });
    await expect(check(reg, macClaim, "same")).resolves.toEqual({ kind: "none" });
    expect(reg.checkConnectivity).not.toHaveBeenCalled();
  });

  test("matching metadata is the same node replacing its socket, with no probe", async () => {
    const holder = session("old");
    const reg = registry([holder], { ok: true });
    await expect(check(reg, linuxClaim)).resolves.toEqual({ kind: "replacement", holder });
    expect(reg.checkConnectivity).not.toHaveBeenCalled();
  });

  test("a legacy platform alias of the holder is still a replacement", async () => {
    const holder = session("old", { platform: "macos", deviceFamily: "Mac" });
    const reg = registry([holder], { ok: true });
    await expect(
      check(reg, { ...nodeHost, platform: "darwin", deviceFamily: "Mac" }),
    ).resolves.toEqual({ kind: "replacement", holder });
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

test("the replacement message names both connections", () => {
  const message = formatNodeIdentityReplacementMessage({
    deviceId: "device-1",
    previous: nodeIdentityPeerFromSession(session("old", { displayName: "node-a" })),
    replacement: { connId: "new", displayName: "node-b", platform: "linux" },
  });
  expect(message).toContain("previous=[name=node-a ");
  expect(message).toContain(
    "replacement=[name=node-b platform=linux family=<none> ip=unknown-ip conn=new]",
  );
});
