import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { fingerprint } from "../../packages/openclaw-id-protocol/src/index.js";
import { buildWorld } from "../../packages/openclaw-id-protocol/src/testing/world.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { VERSION } from "../version.js";
import type { PreparedNodeRuntimeUpdate } from "./auto-update-install.js";
import "./auto-update.js";
import * as nodeTunnel from "./openclaw-id-transport.js";
import {
  expectCalls,
  mocks,
  receiveHello,
  resetRunnerTestState,
  withReadyNodeHost,
} from "./runner.test-support.js";

const updateMocks = vi.hoisted(() => ({
  prepare: vi.fn<typeof import("./auto-update-install.js").prepareNodeRuntimeUpdate>(),
  discover: vi.fn(async () => ({ version: "9999.1.0" })),
  assertCompatible: vi.fn(async () => undefined),
  send: vi.fn((_message: unknown, callback: (error: Error | null) => void) => {
    callback(null);
    return true;
  }),
}));

vi.mock("../config/io.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/io.js")>()),
  createConfigIO: () => ({
    readConfigFileSnapshot: async () => ({
      valid: true,
      config: { update: { channel: "stable" } },
    }),
  }),
}));

vi.mock("../infra/openclaw-root.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/openclaw-root.js")>()),
  resolveOpenClawPackageRoot: async () => "/installed/openclaw",
}));

vi.mock("../infra/update-check.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/update-check.js")>()),
  resolveUpdateInstallKind: async () => "package",
  resolveNpmChannelTag: updateMocks.discover,
}));

// mock-isolation: update tests supply prepared candidates without installing a real runtime.
vi.mock("./auto-update-install.js", () => ({ prepareNodeRuntimeUpdate: updateMocks.prepare }));

vi.mock("./auto-update-compatibility.js", () => ({
  assertNodeRuntimeUpdateCompatible: updateMocks.assertCompatible,
}));

const temporary = useAutoCleanupTempDirTracker(afterEach);
const launcherChildMarker = Symbol.for("openclaw.node-host.launcher-child");
const launcherProperties = [launcherChildMarker, "connected", "send"] as const;
let originalLauncherProperties: Map<PropertyKey, PropertyDescriptor | undefined>;

const candidate: PreparedNodeRuntimeUpdate = {
  runtimeRoot: "/node-runtime/releases/9999.1.0",
  packageRoot: "/node-runtime/releases/9999.1.0/lib/node_modules/openclaw",
  version: "9999.1.0",
  integrity: "sha512-test",
};

async function withRunningNodeHost(
  options: Parameters<typeof withReadyNodeHost>[1],
  runTest: Parameters<typeof withReadyNodeHost>[0],
) {
  await withReadyNodeHost(
    async (host) => {
      expect(mocks.startGatewayClientWhenEventLoopReady).toHaveBeenCalledOnce();
      expect(updateMocks.discover).not.toHaveBeenCalled();
      expect(updateMocks.send).not.toHaveBeenCalled();
      await runTest(host);
    },
    { gatewayHost: "gateway.example", gatewayPort: 443, ...options },
    () => {
      process.emit("message", {
        type: "openclaw.node.restart-result",
        ok: false,
        error: "test cleanup",
      });
    },
  );
}

describe("node runner auto-update handoff", () => {
  beforeEach(() => {
    resetRunnerTestState();
    mocks.useFakeRuntime = true;
    mocks.activeRuntime.tryPauseForUpdate.mockReset().mockResolvedValue(true);
    updateMocks.prepare.mockReset().mockResolvedValue(candidate);
    vi.stubEnv("OPENCLAW_STATE_DIR", temporary.make("node-runner-update-"));
    vi.stubEnv("OPENCLAW_NO_AUTO_UPDATE", undefined);
    vi.stubEnv("OPENCLAW_NO_RESPAWN", undefined);
    originalLauncherProperties = new Map(
      launcherProperties.map((key) => [key, Object.getOwnPropertyDescriptor(process, key)]),
    );
    Object.defineProperties(process, {
      [launcherChildMarker]: { configurable: true, value: true },
      connected: { configurable: true, value: true },
      send: { configurable: true, value: updateMocks.send },
    });
  });

  afterEach(() => {
    for (const [key, descriptor] of originalLauncherProperties) {
      if (descriptor) {
        Object.defineProperty(process, key, descriptor);
      } else {
        Reflect.deleteProperty(process, key);
      }
    }
    vi.unstubAllEnvs();
  });

  it.each([true, false])(
    "warns about a legacy entrypoint only when updates are enabled (%s)",
    async (enabled) => {
      Object.defineProperty(process, "connected", { configurable: true, value: false });
      const argv = process.argv;
      process.argv = [process.execPath, "/installed/openclaw/dist/index.js", "node", "run"];
      mocks.getRuntimeConfig.mockReturnValue({ nodeHost: { autoUpdate: { enabled } } });
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      try {
        await withRunningNodeHost({}, async () => {
          const warned = stderr.mock.calls.some(([line]) =>
            String(line).includes("bypasses the node launcher"),
          );
          expect(warned).toBe(enabled);
        });
      } finally {
        process.argv = argv;
        stderr.mockRestore();
      }
    },
  );

  it.each([true, false])(
    "restarts with effective options (TLS/companion=%s) without replaying pairing",
    async (companion) => {
      const commands = companion ? ["fixture.list", "fixture.read"] : undefined;
      const gateway = companion
        ? {
            host: "2001:db8::10",
            port: 8443,
            tls: true,
            tlsFingerprint: "ab".repeat(32),
            contextPath: "/openclaw-gw",
          }
        : { host: "127.0.0.1", port: 18789, tls: false };
      const optionArgs = companion
        ? `--tls --share-installed-apps --context-path /openclaw-gw --tls-fingerprint ${"ab".repeat(32)} --commands fixture.list,fixture.read --session-host --desktop-sharing --auth-from-env --parent-stdin`.split(
            " ",
          )
        : "--no-tls --no-share-installed-apps --no-desktop-sharing".split(" ");
      const effectiveConfig = {
        version: 1 as const,
        nodeId: "persisted-node-id",
        displayName: "Persisted Node",
        gateway,
        installedAppsSharing: companion,
        commands,
      };
      mocks.configureNodeHost.mockResolvedValueOnce(effectiveConfig);
      mocks.activeRuntime.tryPauseForUpdate.mockResolvedValueOnce(false);

      await withRunningNodeHost(
        {
          gatewayBootstrapToken: "one-use-bootstrap-token",
          preferGatewayBootstrapToken: true,
          forceWorkerRuns: companion,
          desktopSharingEnabled: companion,
          gatewayAuthFromEnv: companion,
          parentStdin: companion,
          allCommands: commands === undefined,
        },
        async () => {
          receiveHello(undefined, 1);
          await expectCalls(mocks.activeRuntime.tryPauseForUpdate);

          expect(updateMocks.send.mock.calls.map(([message]) => message)).toEqual([
            {
              type: "openclaw.node.restart-args",
              argv: [
                "node",
                "run",
                "--host",
                gateway.host,
                "--port",
                String(gateway.port),
                "--node-id",
                "persisted-node-id",
                "--display-name",
                "Persisted Node",
                ...optionArgs,
              ],
            },
            { type: "openclaw.node.ready", version: VERSION },
          ]);
        },
      );
    },
  );

  it("checks for a release again when the Gateway reconnects", async () => {
    updateMocks.discover.mockResolvedValueOnce({ version: VERSION });
    await withRunningNodeHost({}, async () => {
      receiveHello(undefined, 1);
      await expectCalls(updateMocks.discover);
      await updateMocks.discover.mock.results[0]?.value;
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(updateMocks.prepare).not.toHaveBeenCalled();

      receiveHello(undefined, 1);
      await vi.waitFor(() => expect(updateMocks.prepare).toHaveBeenCalledOnce());
      expect(updateMocks.discover).toHaveBeenCalledTimes(2);
    });
  });

  it("updates a node whose protocol the Gateway refuses", async () => {
    await withRunningNodeHost({}, async () => {
      mocks.capturedGatewayClientOptions[0]?.onReconnectPaused?.({
        code: 1002,
        reason: "protocol mismatch",
        detailCode: "PROTOCOL_MISMATCH",
      });
      await vi.waitFor(() =>
        expect(updateMocks.send).toHaveBeenCalledWith(
          expect.objectContaining({ type: "openclaw.node.restart", version: candidate.version }),
          expect.any(Function),
        ),
      );
      expect(updateMocks.send.mock.calls.map(([message]) => message)).not.toContainEqual(
        expect.objectContaining({ type: "openclaw.node.ready" }),
      );
    });
  });

  it("resumes a joined OpenClaw ID node instead of joining again after a refused protocol", async () => {
    const world = await buildWorld();
    const tunnel = vi.spyOn(nodeTunnel, "startNodeTunnelTransport").mockResolvedValue({
      url: "ws://127.0.0.1:12345/fixture",
      peerKey: "iroh:fixture",
      formatDiagnostic: (message: string) => message,
      close: async () => {},
    });
    onTestFinished(() => tunnel.mockRestore());
    const gatewayTarget = {
      kind: "openclaw-id" as const,
      openclawId: {
        hostname: world.binding.body.hostname,
        relayUrl: "https://relay.example/",
        discoveryUrl: "https://discovery.example",
        pin: {
          claw_id: world.binding.body.claw_id,
          root_fp: await fingerprint(world.rootPub),
          binding_seq: 1,
        },
        evidence: { root_pub: world.rootPub, binding: world.binding },
      },
    };
    await withRunningNodeHost({ gatewayTarget }, async () => {
      mocks.capturedGatewayClientOptions[0]?.onReconnectPaused?.({
        code: 1002,
        reason: "protocol mismatch",
        detailCode: "PROTOCOL_MISMATCH",
      });
      await vi.waitFor(() =>
        expect(updateMocks.send).toHaveBeenCalledWith(
          expect.objectContaining({ type: "openclaw.node.restart" }),
          expect.any(Function),
        ),
      );
      const messages = updateMocks.send.mock.calls.map(([message]) => message);
      expect(messages[0]).toEqual({
        type: "openclaw.node.restart-args",
        argv: expect.arrayContaining(["node", "run", "--node-id"]),
      });
      expect(messages[0]).not.toEqual(
        expect.objectContaining({ argv: expect.arrayContaining(["--host"]) }),
      );
    });
  });

  it("waits when the Gateway refuses a node whose connect target is used up", async () => {
    await withRunningNodeHost({ targetConsumed: true }, async () => {
      const refuse = () =>
        mocks.capturedGatewayClientOptions[0]?.onReconnectPaused?.({
          code: 1002,
          reason: "protocol mismatch",
          detailCode: "PROTOCOL_MISMATCH",
        });
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      onTestFinished(() => stderr.mockRestore());
      refuse();
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("waiting for operator action"));
      expect(updateMocks.send).not.toHaveBeenCalled();

      receiveHello(undefined, 1);
      await expectCalls(updateMocks.discover);
      refuse();
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining("checking for a compatible release"),
      );
    });
  });

  it("accepts an update request outside the runtime and reports the launcher's outcome", async () => {
    mocks.nodeHostCommands = ["node.update.v1"];
    updateMocks.discover.mockResolvedValue({ version: VERSION });
    await withRunningNodeHost({}, async ({ client }) => {
      receiveHello(undefined, 1);
      await expectCalls(updateMocks.discover);
      mocks.capturedGatewayClientOptions[0]?.onEvent?.({
        type: "event",
        event: "node.invoke.request",
        payload: {
          id: "invoke-1",
          nodeId: "device-test",
          command: "node.update.v1",
          paramsJSON: JSON.stringify({ targetVersion: VERSION }),
        },
      });
      const sentStatuses = () =>
        client.request.mock.calls.flatMap(([method, params]) => {
          const { event, payloadJSON } = params as { event?: string; payloadJSON?: string };
          return method === "node.event" && event === "node.update.status"
            ? [JSON.parse(payloadJSON!)]
            : [];
        });
      await vi.waitFor(() =>
        expect(sentStatuses()).toContainEqual(
          expect.objectContaining({ requestId: expect.any(String), phase: "done" }),
        ),
      );
      const [{ requestId }] = sentStatuses();
      expect(client.request).toHaveBeenCalledWith("node.invoke.result", {
        id: "invoke-1",
        nodeId: "device-test",
        ok: true,
        payloadJSON: JSON.stringify({ requestId }),
      });
      expect(mocks.activeRuntime.invoke).not.toHaveBeenCalled();

      process.emit("message", {
        type: "openclaw.node.update-outcome",
        requestId: "request-0",
        version: "9999.1.0",
        error: "OpenClaw 9999.1.0 exited with code 42",
      });
      await vi.waitFor(() =>
        expect(sentStatuses()).toContainEqual({
          requestId: "request-0",
          phase: "failed",
          targetVersion: "9999.1.0",
          reason: "OpenClaw 9999.1.0 exited with code 42",
        }),
      );

      process.emit("message", {
        type: "openclaw.node.update-outcome",
        requestId: "request-2",
        version: VERSION,
        error: "It could not be saved for the next start",
      });
      await vi.waitFor(() =>
        expect(sentStatuses()).toContainEqual({
          requestId: "request-2",
          phase: "done",
          targetVersion: VERSION,
          reason: "It could not be saved for the next start",
        }),
      );
    });
    updateMocks.discover.mockReset().mockResolvedValue({ version: "9999.1.0" });
  });

  it("refuses an update request that its command list leaves out", async () => {
    mocks.useFakeRuntime = false;
    mocks.configureNodeHost.mockResolvedValueOnce({
      version: 1,
      nodeId: "restricted-node",
      commands: ["system.which"],
    });
    updateMocks.discover.mockResolvedValue({ version: VERSION });
    await withRunningNodeHost({}, async ({ client, options }) => {
      expect(options.commands).toEqual(["system.which"]);
      receiveHello();
      await expectCalls(updateMocks.discover);
      options.onEvent?.({
        type: "event",
        event: "node.invoke.request",
        payload: {
          id: "invoke-1",
          nodeId: "restricted-node",
          command: "node.update.v1",
          paramsJSON: JSON.stringify({ targetVersion: "9999.1.0" }),
        },
      });
      await vi.waitFor(() =>
        expect(client.request).toHaveBeenCalledWith("node.invoke.result", {
          id: "invoke-1",
          nodeId: "restricted-node",
          ok: false,
          error: { code: "UNAVAILABLE", message: "command not advertised by this node" },
        }),
      );
      expect(updateMocks.discover).toHaveBeenCalledOnce();
      expect(updateMocks.prepare).not.toHaveBeenCalled();
      expect(client.request).not.toHaveBeenCalledWith(
        "node.event",
        expect.objectContaining({ event: "node.update.status" }),
      );
    });
    updateMocks.discover.mockReset().mockResolvedValue({ version: "9999.1.0" });
  });

  it("does not schedule updates for service enrollment", async () => {
    await withRunningNodeHost({ stopAfterFirstConnect: true }, async ({ running, stop }) => {
      receiveHello(undefined, 1);
      stop();
      await running;

      expect(updateMocks.send).not.toHaveBeenCalled();
      expect(updateMocks.discover).not.toHaveBeenCalled();
      expect(updateMocks.prepare).not.toHaveBeenCalled();
    });
  });

  it.each(["parent acceptance", "shutdown signal"] as const)(
    "joins the in-flight update before closing after %s",
    async (completion) => {
      const installing = createDeferred<PreparedNodeRuntimeUpdate>();
      updateMocks.prepare.mockReturnValueOnce(installing.promise);
      await withRunningNodeHost({}, async ({ running, stop }) => {
        try {
          receiveHello(undefined, 1);
          await expectCalls(updateMocks.prepare);
          const updateSignal = updateMocks.prepare.mock.calls[0]?.[0].signal;

          let onSigterm: (() => void) | undefined;
          if (completion === "shutdown signal") {
            onSigterm = stop();
            expect(onSigterm).toBeDefined();
            expect(process.listeners("SIGTERM")).toContain(onSigterm);
            stop();
            expect(process.listeners("SIGTERM")).toContain(onSigterm);
            expect(updateSignal?.aborted).toBe(true);
          } else {
            installing.resolve(candidate);
            await vi.waitFor(() =>
              expect(updateMocks.send).toHaveBeenCalledWith(
                {
                  type: "openclaw.node.restart",
                  runtimeRoot: candidate.runtimeRoot,
                  version: candidate.version,
                },
                expect.any(Function),
              ),
            );
          }
          expect(mocks.capturedGatewayClients[0]?.stopAndWait).not.toHaveBeenCalled();
          expect(mocks.activeRuntime.close).not.toHaveBeenCalled();

          installing.resolve(candidate);
          if (completion === "parent acceptance") {
            process.emit("message", { type: "openclaw.node.restart-result", ok: true });
          }
          await running;

          expect(mocks.capturedGatewayClients[0]?.stopAndWait).toHaveBeenCalledOnce();
          expect(mocks.activeRuntime.close).toHaveBeenCalledOnce();
          if (completion === "shutdown signal") {
            expect(process.listeners("SIGTERM")).not.toContain(onSigterm);
            expect(mocks.activeRuntime.tryPauseForUpdate).not.toHaveBeenCalled();
            expect(updateMocks.send.mock.calls.map(([message]) => message)).not.toContainEqual(
              expect.objectContaining({ type: "openclaw.node.restart" }),
            );
          } else {
            expect(mocks.activeRuntime.resumeAfterUpdate).not.toHaveBeenCalled();
          }
          expect(process.exitCode).toBe(completion === "shutdown signal" ? 143 : 0);
        } finally {
          installing.resolve(candidate);
        }
      });
    },
  );
});
