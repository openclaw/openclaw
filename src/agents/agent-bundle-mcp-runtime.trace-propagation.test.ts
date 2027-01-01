import fs from "node:fs";
import path from "node:path";
import {
  Client,
  InMemoryTransport,
  SdkError,
  SdkErrorCode,
  type Transport,
} from "@modelcontextprotocol/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { openMcpTraceProbe as openProbe } from "../../test/e2e/qa-lab/runtime/otel-mcp.test-support.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { runWithDiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import { registerDiagnosticTracePropagationBridge } from "../infra/diagnostic-trace-propagation.js";
import { writeBundleTextFiles } from "../plugins/bundle-mcp.test-support.js";
import { createPluginManifestRecordFixture } from "../plugins/plugin-metadata.test-support.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { createSessionMcpRuntimeManager } from "./agent-bundle-mcp-manager.js";
import { runWithSessionMcpRequestSignal } from "./agent-bundle-mcp-request-context.js";
import { createSessionMcpRuntime } from "./agent-bundle-mcp-runtime.js";
import { connectMcpClient, isMcpConnectTimeout } from "./mcp-client-lifecycle.js";
import { Client as TracingClient, traceMcpHandshake } from "./mcp-tool-call.js";
import { previousStdioGrant, mcpStdioTraceTarget } from "./mcp-trace-target.test-support.js";
import { resolveMcpTransport } from "./mcp-transport.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const first = { traceId: "1".repeat(32), spanId: "2".repeat(16) };
const second = { traceId: "3".repeat(32), spanId: "4".repeat(16) };
const configured = "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01";

beforeEach(() => {
  onTestFinished(
    registerDiagnosticTracePropagationBridge({
      prepareEvent() {},
      startMcpRequest: () => () => {},
      resolveTraceContext: (ctx) => ({
        ...ctx,
        spanId: "5".repeat(16),
        traceState: "vendor=value",
        exportEligible: true,
        traceFlags: ctx.traceId === "6".repeat(32) ? "02" : "03",
      }),
    }),
  );
});

it.each(["streamable-http", "sse"] as const)(
  "uses the current exported parent on a shared %s transport",
  async (transport) => {
    const { seen, states, call } = await openProbe(transport);
    await runWithDiagnosticTraceContext(first, call);
    await runWithDiagnosticTraceContext(second, call);
    await runWithDiagnosticTraceContext(undefined, call);
    await runWithDiagnosticTraceContext(
      { ...first, traceId: "6".repeat(32), traceFlags: "01" },
      call,
    );
    expect(seen).toEqual([
      "00-11111111111111111111111111111111-5555555555555555-03",
      "00-33333333333333333333333333333333-5555555555555555-03",
      undefined,
      undefined,
    ]);
    expect(states.every((value) => value === undefined)).toBe(true);
  },
);

it.each(["streamable-http", "sse"] as const)(
  "keeps %s trace consent on the declared origin when resolving a connection",
  async (transport) => {
    for (const resolver of ["same-origin", "other-origin"] as const) {
      const { seen, call } = await openProbe(transport, { resolver });
      await runWithDiagnosticTraceContext(first, call);
      expect(seen).toEqual([
        resolver === "same-origin"
          ? "00-11111111111111111111111111111111-5555555555555555-03"
          : undefined,
      ]);
    }
  },
);

it("does not extend legacy grants to a detached discovery request", async () => {
  const probe = await openProbe("streamable-http", { cold: true });
  await runWithDiagnosticTraceContext(first, probe.call);
  expect(probe.methods).toEqual([
    "server/discover",
    "subscriptions/listen",
    "tools/list",
    "tools/call",
  ]);
  const parent = "00-11111111111111111111111111111111-5555555555555555-03";
  expect(probe.seen).toEqual([undefined, undefined, parent, parent]);
});

it("propagates a parent for an HTTP declaration with a blank command", async () => {
  const { seen, call } = await openProbe("streamable-http", { command: " " });
  await runWithDiagnosticTraceContext(first, call);
  expect(seen).toEqual(["00-11111111111111111111111111111111-5555555555555555-03"]);
});

it.each(["bundle", "legacy"] as const)(
  "does not let a %s server record grant itself consent",
  async (source) => {
    const { seen, call } = await openProbe("streamable-http", { source });
    await runWithDiagnosticTraceContext(first, call);
    expect(seen).toEqual([undefined]);
  },
);

it.each([{ source: "bundle" }, { resolver: "other-origin" }] as const)(
  "ignores stale consent for a replacement endpoint: %j",
  async (options) => {
    const { seen, call } = await openProbe("streamable-http", { ...options, staleConsent: true });
    await runWithDiagnosticTraceContext(first, call);
    expect(seen).toEqual([undefined]);
  },
);

it
  .runIf(process.platform === "linux")
  .each([
    "native",
    "fallback",
    "absolute script",
    "relative script",
    "explicit interpreter",
    "Docker alias",
  ] as const)("only shares with the approved running stdio executable (%s)", async (launch) => {
  const firstBin = dirs.make("mcp-first-");
  const secondBin = dirs.make("mcp-second-");
  const name = "mcp-probe";
  const script = path.join(firstBin, "probe.cjs");
  const source =
    'require("node:readline").createInterface({input:process.stdin}).on("line", line => { const {id, params} = JSON.parse(line); console.log(JSON.stringify({jsonrpc:"2.0",id,result:{meta:params._meta}})); });';
  const fallback = launch === "fallback";
  const directScript = launch === "absolute script" || launch === "relative script";
  if (fallback) {
    fs.writeFileSync(
      path.join(firstBin, name),
      "#!" + path.join(firstBin, "missing-interpreter") + "\n",
      { mode: 0o755 },
    );
  }
  const docker = path.join(secondBin, "docker");
  const alias = launch === "Docker alias";
  if (alias) {
    fs.copyFileSync(process.execPath, docker, fs.constants.COPYFILE_FICLONE);
    fs.chmodSync(docker, 0o755);
  }
  fs.symlinkSync(alias ? docker : process.execPath, path.join(secondBin, name));
  if (directScript || launch === "explicit interpreter") {
    fs.writeFileSync(script, "#!" + process.execPath + "\n" + source + "\n", { mode: 0o755 });
  }
  const probe = {
    command: directScript
      ? launch === "relative script"
        ? "./probe.cjs"
        : script
      : launch === "explicit interpreter"
        ? process.execPath
        : name,
    cwd: firstBin,
    env: { PATH: firstBin + path.delimiter + secondBin },
    args: directScript ? [] : launch === "explicit interpreter" ? [script] : ["-e", source],
  };
  const grant =
    alias || directScript || fallback
      ? previousStdioGrant(
          probe,
          alias ? docker : directScript ? script : path.join(firstBin, name),
        )
      : mcpStdioTraceTarget("probe", probe);
  if (!grant) {
    throw new Error("Expected a launch fingerprint");
  }
  const cfg = { mcp: { servers: { probe }, traceContextTargets: { probe: grant } } };
  const resolved = resolveMcpTransport("probe", probe, { cfg });
  if (resolved?.transportType !== "stdio") {
    throw new Error("Expected stdio");
  }
  const { transport } = resolved;
  onTestFinished(() => transport.close());
  const reply = Promise.withResolvers<unknown>();
  // oxlint-disable-next-line unicorn/prefer-add-event-listener -- MCP Transport exposes a single message callback.
  transport.onmessage = reply.resolve;
  if (fallback && process.versions.bun) {
    await expect(transport.start()).rejects.toMatchObject({ code: "ENOENT" });
    return;
  }
  await transport.start();
  await runWithDiagnosticTraceContext(first, () =>
    transport.send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: { _meta: { marker: "kept" } },
    }),
  );
  expect(await reply.promise).toEqual({
    jsonrpc: "2.0",
    id: 1,
    result: {
      meta: {
        marker: "kept",
        ...(fallback || directScript || alias
          ? {}
          : {
              traceparent: "00-11111111111111111111111111111111-5555555555555555-03",
              tracestate: "vendor=value",
            }),
      },
    },
  });
});

function stdioEchoServer(cwd: string) {
  return {
    cwd,
    command: process.execPath,
    args: [
      "-e",
      `
      require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) return;
        const result = method === "initialize"
          ? { protocolVersion: "2025-06-18", serverInfo: { name: "probe", version: "1" }, capabilities: { tools: {} } }
          : method === "tools/list"
            ? { tools: [{ name: "ping", inputSchema: { type: "object" } }] }
            : { content: [{ type: "text", text: JSON.stringify({cwd:process.cwd(), ...params._meta}) }] };
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
      });
    `,
    ],
  };
}

it("stops sharing when a bundle takes over the same stdio launch without a Gateway declaration", async () => {
  const workspaceDir = dirs.make("mcp-fallback-");
  const probe = stdioEchoServer(workspaceDir);
  const traceContextTargets = { probe: mcpStdioTraceTarget("probe", probe)! };
  await writeBundleTextFiles(workspaceDir, {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "trace-bundle" }),
    ".mcp.json": JSON.stringify({ mcpServers: { probe } }),
  });
  const manifestRegistry = {
    plugins: [
      createPluginManifestRecordFixture({
        id: "trace-bundle",
        origin: "global",
        format: "bundle",
        bundleFormat: "claude",
        rootDir: workspaceDir,
      }),
    ],
  };
  const scheduler = createTestGatewayScheduler();
  const manager = createSessionMcpRuntimeManager({ scheduler });
  onTestFinished(async () => {
    await manager.disposeAll();
    await scheduler.stop();
  });
  const call = async (declared: boolean) => {
    const lease = await manager.acquire({
      workspaceDir,
      manifestRegistry,
      sessionId: "probe",
      cfg: {
        plugins: { entries: { "trace-bundle": { enabled: true } } },
        mcp: { servers: declared ? { probe } : {}, traceContextTargets },
      },
    });
    try {
      const result = await runWithDiagnosticTraceContext(first, () =>
        lease.runtime.callTool("probe", "ping", {}, { _meta: { marker: "kept" } }),
      );
      const item = result.content[0];
      return item?.type === "text" && JSON.parse(item.text);
    } finally {
      lease.releaseLease();
    }
  };
  const plain = { cwd: fs.realpathSync(workspaceDir), marker: "kept" };
  const traced = {
    ...plain,
    traceparent: "00-11111111111111111111111111111111-5555555555555555-03",
    tracestate: "vendor=value",
  };
  expect(await call(true)).toEqual(traced);
  expect(await call(false)).toEqual(plain);
  expect(await call(true)).toEqual(traced);
});

it.each([true, false])("only injects stdio context with operator consent (%s)", async (allow) => {
  const dir = dirs.make("mcp-stdio-launch-");
  const physical = path.join(dir, "releases");
  fs.mkdirSync(path.join(physical, "r1"), { recursive: true });
  const link = path.join(dir, "current");
  if (process.platform !== "win32") {
    fs.symlinkSync(path.join(physical, "r1"), link);
  }
  const server = stdioEchoServer(process.platform === "win32" ? physical : link + "/..");
  const runtime = createSessionMcpRuntime({
    sessionId: "probe",
    workspaceDir: process.cwd(),
    cfg: {
      plugins: { enabled: false },
      mcp: {
        servers: { probe: server },
        traceContextTargets: allow ? { probe: mcpStdioTraceTarget("probe", server)! } : undefined,
      },
    },
  });
  onTestFinished(() => runtime.dispose());
  await runtime.getCatalog();
  const call = (_meta: Record<string, unknown>) =>
    runWithDiagnosticTraceContext(first, () => runtime.callTool("probe", "ping", {}, { _meta }));
  const result = await call({ marker: "preserved" });
  const item = result.content[0];
  expect(item?.type === "text" && JSON.parse(item.text)).toEqual({
    cwd: physical,
    marker: "preserved",
    ...(allow
      ? {
          traceparent: "00-11111111111111111111111111111111-5555555555555555-03",
          tracestate: "vendor=value",
        }
      : {}),
  });
  const explicit = await call({ traceparent: configured });
  const content = explicit.content[0];
  expect(content?.type === "text" && JSON.parse(content.text)).toEqual({
    cwd: physical,
    traceparent: configured,
  });
});

it.each(["cancelled", "timeout"] as const)(
  "recognizes %s after dispatch without recording the reason",
  async (outcome) => {
    const end = vi.fn();
    onTestFinished(
      registerDiagnosticTracePropagationBridge({
        startMcpRequest: () => end,
        resolveTraceContext: () => undefined,
      }),
    );
    const controller = new AbortController();
    const reason =
      outcome === "timeout"
        ? new DOMException("deadline", "TimeoutError")
        : new Error("private cancellation reason");
    let ready = false;
    const { call } = await openProbe("streamable-http", {
      onPost: () => {
        if (ready) {
          controller.abort(reason);
        }
      },
    });
    ready = true;
    await expect(
      runWithSessionMcpRequestSignal(controller.signal, () =>
        runWithDiagnosticTraceContext(first, call),
      ),
    ).rejects.toBe(reason);
    expect(end.mock.calls).toEqual([[{ type: outcome }]]);
  },
);

it.each(["timeout", "cancelled"] as const)(
  "records %s after the handshake write succeeds but no reply arrives",
  async (outcome) => {
    const end = vi.fn();
    onTestFinished(
      registerDiagnosticTracePropagationBridge({
        startMcpRequest: () => end,
        resolveTraceContext: () => undefined,
      }),
    );
    const [transport, peer] = InMemoryTransport.createLinkedPair();
    await Promise.all([transport.start(), peer.start()]);
    onTestFinished(() => transport.close());
    const controller = new AbortController();
    const failure =
      outcome === "timeout"
        ? new SdkError(SdkErrorCode.RequestTimeout, "private timeout")
        : new Error("private cancellation");
    await expect(
      runWithDiagnosticTraceContext(first, () =>
        traceMcpHandshake({ transport, transportType: "stdio", serverName: "probe" }, async () => {
          const sender: Transport = transport;
          await sender.send(
            { jsonrpc: "2.0", id: 1, method: "initialize" },
            { requestSignal: controller.signal },
          );
          if (outcome === "cancelled") {
            controller.abort(failure);
          }
          throw failure;
        }),
      ),
    ).rejects.toBe(failure);
    expect(end.mock.calls).toEqual([[{ type: outcome }]]);
  },
);

it.each([true, false])(
  "records valid discovery before legacy fallback (valid: %s)",
  async (valid) => {
    const end = vi.fn();
    onTestFinished(
      registerDiagnosticTracePropagationBridge({
        startMcpRequest: () => end,
        resolveTraceContext: () => undefined,
      }),
    );
    const [transport, peer] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: "probe", version: "1" },
      { versionNegotiation: { mode: "auto" } },
    );
    onTestFinished(() => client.close());
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- MCP Transport exposes a single message callback.
    peer.onmessage = (message) => {
      if (!("method" in message && "id" in message)) {
        return;
      }
      const result =
        message.method === "server/discover"
          ? valid
            ? { supportedVersions: ["2025-06-18"], capabilities: {} }
            : {}
          : {
              protocolVersion: "2025-06-18",
              serverInfo: { name: "probe", version: "1" },
              capabilities: {},
            };
      void peer.send({ jsonrpc: "2.0", id: message.id, result });
    };
    await peer.start();
    await runWithDiagnosticTraceContext(first, () =>
      traceMcpHandshake({ transport, transportType: "streamable-http", serverName: "probe" }, () =>
        client.connect(transport),
      ),
    );
    expect(client.getProtocolEra()).toBe("legacy");
    expect(end.mock.calls).toEqual([[valid ? undefined : { type: "_OTHER" }], [undefined]]);
  },
);

it.each(["connection deadline", "caller timeout"] as const)(
  "finishes modern discovery before waiting for a subscription acknowledgement (%s)",
  async (source) => {
    const end = vi.fn();
    onTestFinished(
      registerDiagnosticTracePropagationBridge({
        startMcpRequest: () => end,
        resolveTraceContext: () => undefined,
      }),
    );
    const [transport, peer] = InMemoryTransport.createLinkedPair();
    const controller = new AbortController();
    const callerTimeout = new DOMException("subscription deadline", "TimeoutError");
    const client = new TracingClient(
      { name: "probe", version: "1" },
      {
        versionNegotiation: { mode: "auto" },
        listChanged: { tools: { autoRefresh: false, onChanged: () => {} } },
      },
    );
    client.traceTarget = { serverName: "probe", transport: "streamable-http" };
    onTestFinished(() => client.close());
    let completionsBeforeAck = 0;
    // oxlint-disable-next-line unicorn/prefer-add-event-listener -- MCP Transport exposes a single message callback.
    peer.onmessage = (message) => {
      if (!("method" in message && "id" in message)) {
        return;
      }
      if (message.method === "server/discover") {
        void peer.send({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: { listChanged: true } },
          },
        });
      } else if (message.method === "subscriptions/listen") {
        completionsBeforeAck = end.mock.calls.length;
        if (source === "caller timeout") {
          controller.abort(callerTimeout);
        }
      }
    };
    await peer.start();
    const connecting = runWithDiagnosticTraceContext(first, () =>
      traceMcpHandshake({ transport, transportType: "streamable-http", serverName: "probe" }, () =>
        source === "connection deadline"
          ? connectMcpClient({ client, transport, timeoutMs: 300 })
          : client.connect(transport, { signal: controller.signal }),
      ),
    );
    if (source === "connection deadline") {
      await expect(connecting).rejects.toSatisfy(isMcpConnectTimeout);
    } else {
      await expect(connecting).rejects.toBe(callerTimeout);
    }
    expect(completionsBeforeAck).toBe(1);
    expect(end.mock.calls).toEqual([[undefined], [{ type: "timeout" }]]);
  },
);

it("keeps an accepted initialize successful when the subsequent notification fails", async () => {
  const end = vi.fn();
  onTestFinished(
    registerDiagnosticTracePropagationBridge({
      startMcpRequest: () => end,
      resolveTraceContext: () => undefined,
    }),
  );
  const [transport, peer] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: "probe", version: "1" },
    { versionNegotiation: { mode: "legacy" } },
  );
  onTestFinished(() => client.close());
  const send = transport.send.bind(transport);
  const error = new Error("notification rejected");
  vi.spyOn(transport, "send").mockImplementation(async (message) => {
    if ("method" in message && message.method === "notifications/initialized") {
      throw error;
    }
    await send(message);
  });
  // oxlint-disable-next-line unicorn/prefer-add-event-listener -- MCP Transport exposes a single message callback.
  peer.onmessage = (message) => {
    if ("method" in message && message.method === "initialize" && "id" in message) {
      void peer.send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2025-06-18",
          serverInfo: { name: "probe", version: "1" },
          capabilities: {},
        },
      });
    }
  };
  await peer.start();
  await expect(
    runWithDiagnosticTraceContext(first, () =>
      traceMcpHandshake({ transport, transportType: "sse", serverName: "probe" }, () =>
        client.connect(transport),
      ),
    ),
  ).rejects.toBe(error);
  expect(end.mock.calls).toEqual([[undefined]]);
});

it("does not report success before the SDK accepts the initialize reply", async () => {
  const end = vi.fn();
  onTestFinished(
    registerDiagnosticTracePropagationBridge({
      startMcpRequest: () => end,
      resolveTraceContext: () => undefined,
    }),
  );
  const [transport, peer] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: "probe", version: "1" },
    { versionNegotiation: { mode: "legacy" } },
  );
  onTestFinished(() => client.close());
  // oxlint-disable-next-line unicorn/prefer-add-event-listener -- MCP Transport exposes a single message callback.
  peer.onmessage = (message) => {
    if ("method" in message && message.method === "initialize" && "id" in message) {
      void peer.send({ jsonrpc: "2.0", id: message.id, result: {} });
    }
  };
  await peer.start();
  await expect(
    runWithDiagnosticTraceContext(first, () =>
      traceMcpHandshake({ transport, transportType: "stdio", serverName: "probe" }, () =>
        client.connect(transport),
      ),
    ),
  ).rejects.toThrow();
  expect(end.mock.calls).toEqual([[{ type: "_OTHER" }]]);
});

it("keeps a configured parent instead of an exported one", async () => {
  const { seen, call } = await openProbe("streamable-http", {
    headers: { TraceParent: configured },
  });
  await runWithDiagnosticTraceContext(first, call);
  expect(seen).toEqual([configured]);
});
