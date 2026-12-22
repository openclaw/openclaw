import { afterEach, expect, test, vi } from "vitest";
import type { HelloOk } from "../../packages/gateway-protocol/src/schema/frames.js";
import { createFixtureLifetime } from "../../test/helpers/fixture-lifetime.js";
import { waitForGatewayStartup } from "../../test/helpers/gateway-startup.js";
import { startGatewayServerHarness } from "./server.e2e-ws-harness.js";
import {
  connectOk,
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  rpcReq,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

const fixture = createFixtureLifetime();
afterEach(() => fixture.cleanup());

test("without worker environments, discovery and dispatch keep local attachment status", () =>
  fixture.run(async () => {
    process.env.OPENCLAW_TEST_MINIMAL_GATEWAY = "1";
    const gateway = await createGatewaySuiteHarness();
    try {
      await gateway.server.startupSettled;
      const ws = await gateway.openWs();
      const hello = (await connectOk(ws)) as HelloOk;
      expect(hello.features.methods).toContain("environments.session.status");
      expect(hello.features.methods).not.toContain("environments.prepare");
      expect(hello.features.methods).not.toContain("sessions.dispatch");

      const created = await rpcReq<{ key: string }>(ws, "sessions.create", {
        agentId: "main",
        key: "local-attachment",
      });
      expect(created.ok, JSON.stringify(created.error)).toBe(true);
      const key = created.payload?.key;
      expect(key).toBeTruthy();
      const dispatch = await rpcReq(ws, "sessions.dispatch", { key, deviceId: "missing-device" });
      expect(dispatch).toMatchObject({
        ok: false,
        error: { code: "INVALID_REQUEST", message: "unknown method: sessions.dispatch" },
      });
      expect(await rpcReq(ws, "environments.session.status", { sessionKey: key })).toMatchObject({
        ok: true,
        payload: { attachment: null },
      });
      expect(
        await rpcReq(ws, "environments.prepare", {
          profileId: "development",
          projectPath: "/projects/app",
        }),
      ).toMatchObject({
        ok: false,
        error: { code: "INVALID_REQUEST", message: "unknown method: environments.prepare" },
      });
      ws.close();
    } finally {
      await fixture.verifyCleanup(() => gateway.close());
    }
  }));

test(
  "profiles-disabled startup exposes core worker placement through real session RPCs",
  { timeout: 30_000 },
  ({ signal }) =>
    fixture.run(async () => {
      process.env.OPENCLAW_TEST_MINIMAL_GATEWAY = "0";
      const harness = await startGatewayServerHarness();
      try {
        signal.throwIfAborted();
        await waitForGatewayStartup(harness.port);
        const { ws } = await harness.openClient();
        const created = await rpcReq<{ key?: string; sessionId?: string }>(ws, "sessions.create", {
          agentId: "main",
          key: "startup-placement-local",
        });
        expect(created).toMatchObject({ ok: true });
        const sessionKey = created.payload?.key;
        if (!sessionKey) {
          throw new Error("session creation did not return a key");
        }

        const dispatch = await rpcReq(ws, "sessions.dispatch", {
          key: sessionKey,
          deviceId: "missing-device",
        });
        expect(dispatch.ok).toBe(false);
        expect(dispatch.error?.message).toBe(
          "device worker is not a paired node host: missing-device",
        );

        const reset = await rpcReq(ws, "sessions.reset", { key: sessionKey });
        expect(reset).toMatchObject({ ok: true, payload: { key: sessionKey } });
        const deleted = await rpcReq(ws, "sessions.delete", { key: sessionKey });
        expect(deleted).toMatchObject({ ok: true, payload: { deleted: true } });
        ws.close();
      } finally {
        await fixture.verifyCleanup(() => harness.close());
      }
    }),
);

test("an ordinary token client keeps issuing requests across an unrelated config write", ({
  signal,
}) =>
  fixture.run(async () => {
    process.env.OPENCLAW_TEST_MINIMAL_GATEWAY = "0";
    const token = "policy-currency-fixture-token";
    const gateway = await createGatewaySuiteHarness({
      serverOptions: { bind: "loopback", auth: { mode: "token", token } },
    });
    try {
      signal.throwIfAborted();
      await gateway.server.startupSettled;
      await waitForGatewayStartup(gateway.port);
      const ws = await gateway.openWs();
      await connectOk(ws, { token, scopes: ["operator.admin"] });
      expect(await rpcReq(ws, "agents.list", {})).toMatchObject({ ok: true });
      const configIO = await vi.importActual<typeof import("../config/io.js")>("../config/io.js");
      const config = configIO.getRuntimeConfig();
      await configIO.writeConfigFile({
        ...config,
        messages: { ...config.messages, ackReactionScope: "group-all" },
      });
      expect(await rpcReq(ws, "config.get", {})).toMatchObject({
        ok: true,
        payload: { config: { messages: { ackReactionScope: "group-all" } } },
      });
      expect(await rpcReq(ws, "agents.list", {})).toMatchObject({ ok: true });
      ws.close();
    } finally {
      await fixture.verifyCleanup(() => gateway.server.close({ drainTimeoutMs: 0 }));
    }
  }));
