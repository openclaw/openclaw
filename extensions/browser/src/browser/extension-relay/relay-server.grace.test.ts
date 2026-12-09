import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "openclaw/plugin-sdk/websocket-runtime";
import { expect, it, vi } from "vitest";
import { computeRelayAuthProof } from "../../../chrome-extension/modules/relay-auth-v2-crypto.js";
import { createExtensionRelayAuthClient } from "../../../chrome-extension/modules/relay-auth-v2.js";
import { resolveRelayAuthRelease } from "../../../scripts/relay-auth-release.mjs";
import { randomRelayNonce, relayKeyIdFromHex } from "./auth-v3-crypto.js";
import { exchange, RawHttpConnection } from "./relay-http.test-support.js";

it("accepts the published v2 extension and CDP sequence without bearer auth during grace", async () => {
  vi.stubGlobal(
    "BROWSER_RELAY_AUTH_RELEASE",
    resolveRelayAuthRelease(
      JSON.stringify({
        phase: "rehearsal",
        effectivePhase: "grace",
        clockAt: "2030-01-01T00:00:00.000Z",
        v2ExpiresAt: "2030-01-01T00:00:10.000Z",
      }),
    ),
  );
  vi.resetModules();
  const { invalidateBrowserRelayAuthV3Authority } = await import("./auth-v3.js");
  const { startExtensionRelayServer } = await import("./relay-server.js");
  const { RelayOwnerClient } = await import("./owner-client.js");
  const token = "0123456789abcdef".repeat(4);
  const previous = process.env.OPENCLAW_STATE_DIR;
  const state = await fs.mkdtemp(path.join(os.tmpdir(), "relay-grace-"));
  process.env.OPENCLAW_STATE_DIR = state;
  await fs.mkdir(path.join(state, "credentials"));
  await fs.writeFile(path.join(state, "credentials/browser-extension-relay.secret"), `${token}\n`, {
    mode: 0o600,
  });
  invalidateBrowserRelayAuthV3Authority();
  const relay = await startExtensionRelayServer({
    port: 0,
    profileName: "chrome",
    token,
    allowLegacyAuth: false,
  });
  const owner = await RelayOwnerClient.connect({
    port: relay.port,
    profile: "chrome",
    token,
    signal: AbortSignal.timeout(10_000),
  });
  const relayUrl = `ws://127.0.0.1:${relay.port}/extension`;
  const extension = new WebSocket(relayUrl, "openclaw-extension-relay.v2", {
    origin: "chrome-extension://relay-grace-test",
  });
  let http: RawHttpConnection | undefined;
  try {
    await once(extension, "open");
    const client = await createExtensionRelayAuthClient({ token, relayUrl });
    const challenge = await exchange(extension, client.start());
    expect(challenge.audience).toBeUndefined();
    await client.acceptOk(await exchange(extension, await client.acceptChallenge(challenge)));
    extension.send(
      JSON.stringify({
        type: "hello",
        userAgent: "test",
        browserVersion: "Chrome/test",
        extensionVersion: "2.3.0",
        tabs: [],
      }),
    );
    await expect.poll(() => relay.bridge.extensionConnected).toBe(true);
    http = await RawHttpConnection.connect(relay.port);
    const request = async (resource: string, body?: object) => {
      const response = await http!.request(
        body ? "POST" : "GET",
        resource,
        body ? JSON.stringify(body) : "",
      );
      expect(response.status).toBe(200);
      return JSON.parse(response.body);
    };
    const cdp = await request("/_openclaw/relay/auth/v2/challenge", {
      v: 2,
      keyId: relayKeyIdFromHex(token),
      clientNonce: randomRelayNonce(),
      role: "cdp",
      transport: "connection",
      method: "SEQUENCE",
      resource: "/json/version -> /cdp",
      flow: "cdp",
    });
    expect(cdp.audience).toBeUndefined();
    const clientProof = await computeRelayAuthProof(token, "client", cdp);
    expect(
      await request("/_openclaw/relay/auth/v2/complete", {
        v: 2,
        sessionId: cdp.sessionId,
        clientProof,
      }),
    ).toMatchObject({ type: "auth.ok", v: 2 });
    expect(await request("/json/version")).toMatchObject({ Browser: "Chrome/test" });
    expect((await http.upgrade("/cdp")).status).toBe(101);
    expect(await owner.status()).toMatchObject({
      minimumAuthVersion: 2,
      v2ExpiresAt: "2030-01-01T00:00:10.000Z",
    });
    await once(extension, "close", { signal: AbortSignal.timeout(15_000) });
    await expect.poll(() => http!.socket.destroyed).toBe(true);
    expect(await owner.status()).toMatchObject({ minimumAuthVersion: 3 });
    const retired = new WebSocket(relayUrl, "openclaw-extension-relay.v2", {
      origin: "chrome-extension://relay-grace-test",
    });
    retired.on("error", () => {});
    await expect(once(retired, "open")).rejects.toThrow("426");
    retired.terminate();
  } finally {
    await owner.close();
    http?.close();
    extension.terminate();
    await relay.close();
    invalidateBrowserRelayAuthV3Authority();
    if (previous === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = previous;
    }
    await fs.rm(state, { recursive: true, force: true });
    vi.unstubAllGlobals();
  }
}, 20_000);
