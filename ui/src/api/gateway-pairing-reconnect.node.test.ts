/** @vitest-environment node */
import { webcrypto } from "node:crypto";
import { gatewayCredentialScope, PROTOCOL_VERSION } from "@openclaw/gateway-client/browser";
import { expect, it, vi } from "vitest";
import { bootRecordKey, resolveBootRecordAuth } from "../app/boot-record.ts";
import { makeBootRecord } from "../app/bootstrap.test-support.ts";
import { createGatewayCredentials } from "../app/gateway-store.credentials.ts";
import * as nodes from "../lib/nodes/index.ts";
import { challengeConnect, useHandshakeHarness } from "./gateway-handshake.test-support.ts";
import { wsInstances } from "./gateway-socket.test-support.ts";

const createClient = useHandshakeHarness(webcrypto);

it("does not publish the bootstrap hello before the paired device connects", async () => {
  const key = Buffer.alloc(32).toString("base64url");
  vi.spyOn(nodes, "loadOrCreateDeviceIdentity").mockResolvedValue({
    deviceId: "device-1",
    privateKey: key,
    publicKey: key,
  });
  vi.spyOn(nodes, "signDevicePayload").mockResolvedValue("signature");
  const url = "ws://127.0.0.1:18789";
  nodes.storeDeviceAuthToken({
    deviceId: "device-1",
    gatewayUrl: url,
    role: "operator",
    token: "stored-device-token",
    scopes: ["operator.admin"],
  });
  const onHello = vi.fn();
  const client = createClient({ url, bootstrapToken: "handoff", token: "old-secret", onHello });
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
});

it("clears inherited confirmation for a non-owner bootstrap without deleting unrelated records", async () => {
  const key = Buffer.alloc(32).toString("base64url");
  vi.spyOn(nodes, "loadOrCreateDeviceIdentity").mockResolvedValue({
    deviceId: "device-1",
    privateKey: key,
    publicKey: key,
  });
  vi.spyOn(nodes, "signDevicePayload").mockResolvedValue("signature");
  const url = "ws://127.0.0.1:18789";
  const scope = gatewayCredentialScope(url);
  nodes.storeDeviceAuthToken({
    deviceId: "device-1",
    gatewayUrl: url,
    role: "operator",
    token: "old-device",
    scopes: ["operator.read"],
    confirmOnBoot: true,
  });
  const prior = makeBootRecord(scope, {
    proxy: true,
    recoveryScope: "old-account",
    authMethod: "device-token",
    credential: resolveBootRecordAuth({ method: "device-token", deviceToken: "old-device" })!
      .credential,
  });
  const other = { ...prior, authMethod: "token", credential: "unrelated" };
  localStorage.setItem(bootRecordKey(scope), JSON.stringify(prior));
  localStorage.setItem(bootRecordKey(scope, true), JSON.stringify(other));
  const options = createGatewayCredentials(true).prepare(
    { gatewayUrl: url, token: "", password: "", bootstrapToken: "handoff" },
    false,
    null,
  );
  const client = createClient(options);
  client.start();
  const first = await challengeConnect(client, "handoff");
  first.ws.emitMessage({
    type: "res",
    id: first.connectFrame.id,
    ok: true,
    payload: {
      type: "hello-ok",
      protocol: PROTOCOL_VERSION,
      auth: {
        role: "operator",
        scopes: ["operator.read"],
        deviceToken: "new-device",
        method: "bootstrap-token",
      },
    },
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(
    nodes.loadDeviceAuthToken({ deviceId: "device-1", gatewayUrl: url, role: "operator" })
      ?.confirmOnBoot,
  ).toBeUndefined();
  expect(localStorage.getItem(bootRecordKey(scope))).toBeNull();
  expect(localStorage.getItem(bootRecordKey(scope, true))).toBe(JSON.stringify(other));
  const paired = await challengeConnect(client, "paired");
  expect(paired.connectFrame.params.auth).toEqual({ deviceToken: "new-device" });
});
