import { randomUUID } from "node:crypto";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { startLocalOtlpReceiver } from "../../test/e2e/qa-lab/runtime/otel-test-support.js";
import { acquireGatewayTestClient } from "../../test/helpers/gateway-client.js";
import { writeConfigFile } from "../config/config.js";
import { loadOrCreateDeviceIdentityAsync } from "../infra/device-identity-async.js";
import { publicKeyRawBase64UrlFromPem } from "../infra/device-identity.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import { approveNodePairing, requestNodePairing } from "../infra/device-pairing-node.js";
import { requestDevicePairing } from "../infra/device-pairing.js";
import {
  onTrustedInternalDiagnosticEvent,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
} from "../infra/diagnostic-events.js";
import { resolveNodeHostGatewayPlatformIdentity } from "../node-host/gateway-platform-identity.js";
import { resetNodeHostPluginRegistry } from "../node-host/plugin-node-host.test-support.js";
import { runNodeHost } from "../node-host/runner.js";
import { prepareNodeHostRuntime } from "../node-host/runtime.js";
import {
  cleanupPluginLoaderFixturesForTest,
  writePlugin,
} from "../plugins/loader.test-fixtures.js";
import type {
  OpenClawPluginService,
  OpenClawPluginServiceContext,
} from "../plugins/plugin-registration.types.js";
import { createExporterDiagnosticsForTest } from "../plugins/service-diagnostics.test-support.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { installGatewayTestHooks, startServer } from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

it("exports node progress and result phases beneath the paired invocation over OTLP", async () => {
  const stateDir = expectDefined(process.env.OPENCLAW_STATE_DIR, "isolated Gateway state");
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(cleanupPluginLoaderFixturesForTest);
  cleanup.defer(resetNodeHostPluginRegistry);
  const command = "fixture.duplex";
  const commands = [command];
  const plugin = writePlugin({
    id: "fixture",
    registration: `api.registerNodeHostCommand({
      command: "fixture.duplex", duplex: true,
      async handle(_params, io) {
        await io.emitChunk("progress");
        return JSON.stringify({ completed: true });
      }
    });`,
  });
  const preparedRuntime = await prepareNodeHostRuntime({
    ephemeral: true,
    commands,
    config: {
      plugins: {
        allow: [plugin.id],
        load: { paths: [plugin.file] },
        entries: { [plugin.id]: { enabled: true } },
      },
    },
  });
  await writeConfigFile({
    diagnostics: { enabled: true },
    gateway: { nodes: { commands: { allow: commands } } },
  });
  const identity = await loadOrCreateDeviceIdentityAsync();
  const nodeId = identity.deviceId;
  const device = await requestDevicePairing({
    deviceId: nodeId,
    publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
    role: "node",
    scopes: [],
    clientId: "node-host",
    clientMode: "node",
  });
  await approveDevicePairing(device.request.requestId, { callerScopes: [] });
  const pairing = await requestNodePairing({
    nodeId,
    ...resolveNodeHostGatewayPlatformIdentity(process.platform),
    commands,
    caps: preparedRuntime.manifest.caps,
  });
  await approveNodePairing(pairing.request.requestId, {
    callerScopes: ["operator.pairing", "operator.write"],
  });
  const { createDiagnosticsOtelService } = await loadBundledPluginFacade<{
    createDiagnosticsOtelService: () => OpenClawPluginService;
  }>({ pluginId: "diagnostics-otel", artifactBasename: "runtime-api.ts" });
  const token = randomUUID();
  const { server, port, envSnapshot } = await startServer(token);
  cleanup.defer(() => envSnapshot.restore());
  cleanup.defer(() => server.close());
  const receiver = startLocalOtlpReceiver();
  const collectorPort = await receiver.listen();
  cleanup.defer(() => receiver.close());
  const { diagnostics, lease } = createExporterDiagnosticsForTest("diagnostics-otel");
  cleanup.defer(() => lease.revoke());
  const service = createDiagnosticsOtelService();
  const ctx: OpenClawPluginServiceContext = {
    config: {
      diagnostics: {
        enabled: true,
        otel: {
          enabled: true,
          traces: true,
          logs: false,
          metrics: false,
          protocol: "http/protobuf",
          endpoint: "http://127.0.0.1:" + collectorPort,
        },
      },
    },
    stateDir,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    internalDiagnostics: diagnostics,
  };
  setDiagnosticsEnabledForProcess(true);
  cleanup.defer(() => setDiagnosticsEnabledForProcess(false));
  await service.start(ctx);
  cleanup.defer(() => service.stop?.(ctx));
  const received = new Map<string, number>();
  cleanup.defer(
    onTrustedInternalDiagnosticEvent(
      (event) => {
        if (event.type === "gateway.rpc" && event.phase === "received") {
          received.set(event.method, (received.get(event.method) ?? 0) + 1);
        }
      },
      { include: ["gateway.rpc"] },
    ),
  );
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  const parentSpanId = "00f067aa0ba902b7";
  const operator = await acquireGatewayTestClient(
    {
      url: "ws://127.0.0.1:" + port,
      token,
      role: "operator",
      traceRequest: (method) =>
        method === "node.invoke"
          ? { traceparent: "00-" + traceId + "-" + parentSpanId + "-01", end() {} }
          : undefined,
      scopes: ["operator.admin", "operator.read", "operator.write"],
    },
    {
      timeoutMs: 10000,
      timeoutMessage: "operator connect timeout",
      closeMessage: "operator closed",
    },
  );
  cleanup.defer(() => operator.stopAndWait());
  const host = new AsyncWorkScope();
  const running = host.track(() =>
    runNodeHost({
      gatewayHost: "127.0.0.1",
      gatewayPort: port,
      gatewayTls: false,
      gatewayAuthFromEnv: true,
      ephemeral: true,
      preparedRuntime,
      commands,
    }),
  );
  cleanup.defer(() => host.drain());
  await Promise.race([
    running.then(() => {
      throw new Error("node host stopped before connecting");
    }),
    vi.waitFor(
      async () => {
        const { nodes } = await operator.request<{
          nodes: { nodeId: string; connected: boolean }[];
        }>("node.list", {});
        expect(nodes).toContainEqual(expect.objectContaining({ nodeId, connected: true }));
      },
      { timeout: 10000 },
    ),
  ]);
  await expect(
    operator.request("node.invoke", {
      nodeId,
      command,
      idempotencyKey: randomUUID(),
      timeoutMs: 10000,
    }),
  ).resolves.toMatchObject({ ok: true, payload: { completed: true } });
  await expect(operator.request("node.pair.list", {})).resolves.toMatchObject({
    paired: expect.arrayContaining([expect.objectContaining({ nodeId })]),
  });
  await operator.request("health", {});
  await waitForDiagnosticEventsDrained();
  await cleanup.disposeAsync();
  const spansFor = (method: string) =>
    receiver.capturedSpans.filter(
      (span) => span.attributes["openclaw.gateway.rpc.method"] === method,
    );
  const listing = spansFor("node.pair.list");
  const root = expectDefined(
    listing.find((span) => !span.parentSpanId),
    "callerless listing root",
  );
  expect(root.name).toBe("openclaw.gateway.rpc.dispatch");
  expect(root.traceId).not.toBe(traceId);
  expect(listing).toHaveLength(3);
  for (const phase of ["handler", "response"]) {
    expect(listing.find((span) => span.name === "openclaw.gateway.rpc." + phase)).toMatchObject({
      traceId: root.traceId,
      parentSpanId: root.spanId,
    });
  }
  const dispatch = expectDefined(
    spansFor("node.invoke").find((span) => span.name === "openclaw.gateway.rpc.dispatch"),
    "invoking dispatch",
  );
  expect(dispatch).toMatchObject({ traceId, parentSpanId });
  expect(dispatch.spanId).toBeTruthy();
  expect(received.get("node.invoke.result")).toBe(1);
  for (const method of ["node.invoke.progress", "node.invoke.result"]) {
    const replies = spansFor(method);
    const count = expectDefined(received.get(method), method);
    expect(count).toBeGreaterThan(0);
    expect(replies).toHaveLength(3 * count);
    for (const phase of ["dispatch", "handler", "response"]) {
      expect(replies.filter((span) => span.name === "openclaw.gateway.rpc." + phase)).toHaveLength(
        count,
      );
    }
    for (const span of replies) {
      expect(span).toMatchObject({ traceId, parentSpanId: dispatch.spanId });
    }
  }
  for (const method of ["health", "connect"]) {
    expect(received.get(method)).toBeGreaterThan(0);
    expect(spansFor(method)).toHaveLength(0);
  }
}, 60000);
