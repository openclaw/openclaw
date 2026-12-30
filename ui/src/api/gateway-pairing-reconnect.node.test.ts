/** @vitest-environment node */
import { webcrypto } from "node:crypto";
import { gatewayCredentialScope, PROTOCOL_VERSION } from "@openclaw/gateway-client/browser";
import { beforeEach, expect, it, vi } from "vitest";
import { readBootRecord } from "../app/boot-record.ts";
import { makeBootRecord } from "../app/bootstrap.test-support.ts";
import {
  createGatewayCredentials,
  readCredentialBootRecord,
} from "../app/gateway-store.credentials.ts";
import * as nodes from "../lib/nodes/index.ts";
import { challengeConnect, useHandshakeHarness } from "./gateway-handshake.test-support.ts";
import { wsInstances } from "./gateway-socket.test-support.ts";

const createClient = useHandshakeHarness(webcrypto);

beforeEach(() => {
  const key = Buffer.alloc(32).toString("base64url");
  const identity = { deviceId: "device-1", privateKey: key, publicKey: key };
  vi.spyOn(nodes, "loadOrCreateDeviceIdentity").mockResolvedValue(identity);
  vi.spyOn(nodes, "signDevicePayload").mockResolvedValue("signature");
  localStorage.setItem(
    "openclaw-device-identity-v1",
    JSON.stringify({ version: 1, ...identity, createdAtMs: 1 }),
  );
});

async function checkPairing(bootstrapProfile?: "owner") {
  const url = "ws://127.0.0.1:18789";
  nodes.storeDeviceAuthToken({
    deviceId: "device-1",
    gatewayUrl: url,
    role: "operator",
    token: "stored-device-token",
    scopes: ["operator.admin"],
  });
  const onHello = vi.fn();
  const options = {
    url,
    bootstrapProfile,
    bootstrapToken: "handoff",
    token: "old-secret",
    onHello,
  };
  const client = createClient(options);
  const auth = {
    role: "operator",
    scopes: ["operator.read", "operator.write"],
    deviceToken: "paired-device",
  };
  async function accept(
    connection: Awaited<ReturnType<typeof challengeConnect>>,
    method: "bootstrap-token" | "device-token",
  ) {
    connection.ws.emitMessage({
      type: "res",
      id: connection.connectFrame.id,
      ok: true,
      payload: { type: "hello-ok", protocol: PROTOCOL_VERSION, auth: { ...auth, method } },
    });
    await vi.advanceTimersByTimeAsync(0);
  }

  client.start();
  const first = await challengeConnect(client, "first-challenge");
  expect(first.connectFrame.params.auth).toEqual({ bootstrapToken: "handoff" });
  await accept(first, "bootstrap-token");
  expect(onHello).not.toHaveBeenCalled();

  const paired = await challengeConnect(client, "paired-challenge");
  expect(paired.connectFrame.params.auth).toEqual({ deviceToken: auth.deviceToken });
  expect(paired.connectFrame.params.scopes).toEqual(auth.scopes);
  await accept(paired, "device-token");
  expect(onHello).toHaveBeenCalledOnce();
  expect(wsInstances).toHaveLength(2);
  const device = { deviceId: "device-1", gatewayUrl: url, role: "operator" };
  expect(nodes.loadDeviceAuthToken(device)).toMatchObject({
    token: auth.deviceToken,
    confirmOnBoot: bootstrapProfile === "owner",
  });
}

it.each([undefined, "owner"] as const)(
  "publishes only the paired connection after %s bootstrap",
  checkPairing,
);

it.each([
  ["unattributed token authentication", "device-token", "token", true, undefined],
  ["protected token renewal", "device-token", "token", true, true, true],
  ["unidentified principal", "device-token", "token", undefined, undefined],
  ["unreported auth mode", "device-token", undefined, true, undefined],
  ["password gateway", "device-token", "password", true, true],
  ["proxy gateway", "device-token", "trusted-proxy", true, true],
  ["password authentication", "password", undefined, true, true],
  ["proxy authentication", "trusted-proxy", undefined, undefined, true],
  ["tailscale authentication", "tailscale", "token", undefined, true],
] as const)(
  "retains existing grant and boot data on %s reconnect",
  async (
    _name,
    method,
    authMode,
    recoveryMigrationAllowed,
    confirmOnBoot,
    protectedGrant?: boolean,
  ) => {
    const url = `ws://${new URL(window.location.href).host}`;
    const scope = gatewayCredentialScope(url);
    const key = "openclaw.device.auth.v1:" + scope;
    const grant = {
      token: "test-token",
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      updatedAtMs: 1,
      ...(protectedGrant ? { confirmOnBoot: true } : {}),
    };
    const sibling = { token: "node-token", role: "node", scopes: [], updatedAtMs: 1 };
    localStorage.setItem(
      key,
      JSON.stringify({
        version: 1,
        deviceId: "device-1",
        tokens: { operator: grant, node: sibling },
      }),
    );
    const saved = makeBootRecord(scope, {
      authMethod: "device-token",
      recoveryScope: "account-a",
      groups: [{ name: "Work", position: 0 }],
      sectionOrder: ["category:Work"],
    });
    const bootKey = "openclaw.control.bootRecord.v1:" + scope;
    const bootJson = JSON.stringify(saved);
    localStorage.setItem(bootKey, bootJson);
    const settings = { gatewayUrl: url, token: "", password: "", bootstrapToken: "" };
    const device = { deviceId: "device-1", gatewayUrl: url, role: "operator" };
    expect(nodes.loadDeviceAuthToken(device)).toEqual(grant);
    expect(nodes.loadDeviceAuthToken({ ...device, deviceId: "other-device" })).toBeNull();
    expect(
      nodes.loadDeviceAuthToken({ ...device, gatewayUrl: "wss://other.example.test" }),
    ).toBeNull();
    expect(readBootRecord(scope, () => grant.token)).toEqual(saved);
    expect(readBootRecord(scope, () => "other-token")).toBeNull();
    expect(readCredentialBootRecord(settings)).toBeNull();
    expect(readCredentialBootRecord(settings, true)).toEqual({ ...saved, confirmOnBoot: true });
    expect(localStorage.getItem(bootKey)).toBe(bootJson);

    const prepared = createGatewayCredentials(true).prepare(settings, false, null);
    expect(prepared.offlineRecoveryScope).toBeUndefined();
    const onHello = vi.fn();
    const client = createClient({ ...prepared, onHello });
    client.start();
    const first = await challengeConnect(client, "legacy-grant-reconnect");
    expect(first.connectFrame.params.auth).toEqual({ deviceToken: grant.token });
    expect(first.connectFrame.params.scopes).toEqual(grant.scopes);
    first.ws.emitMessage({
      type: "res",
      id: first.connectFrame.id,
      ok: true,
      payload: {
        type: "hello-ok",
        protocol: PROTOCOL_VERSION,
        auth: {
          method,
          role: grant.role,
          scopes: grant.scopes,
          deviceToken: grant.token,
          recoveryScope: "account-a",
          recoveryMigrationAllowed,
        },
        snapshot: { authMode },
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(onHello).toHaveBeenCalledOnce();
    expect(client.recoveryScopeReady).toBe(true);
    expect(client.recoveryScope).toBe("account-a");
    expect(nodes.loadDeviceAuthToken(device)).toEqual({
      ...grant,
      confirmOnBoot,
      updatedAtMs: Date.now(),
    });
    expect(nodes.loadDeviceAuthToken({ ...device, role: "node" })).toEqual(sibling);
    expect(readCredentialBootRecord(settings)).toBeNull();
    expect(readCredentialBootRecord(settings, true)).toEqual({ ...saved, confirmOnBoot: true });
    expect(localStorage.getItem(bootKey)).toBe(bootJson);
  },
);
