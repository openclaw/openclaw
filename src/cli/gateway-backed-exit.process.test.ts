import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { WebSocket } from "ws";
import { withRuntimePreload } from "../../test/helpers/runtime-preload.js";
import {
  buildMinimalGatewayHelloOkPayload,
  sendMinimalGatewayResponse,
} from "../gateway/minimal-gateway.test-helpers.js";
import { storeDeviceAuthToken } from "../infra/device-auth-store.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { parseLogLine } from "../logging/parse-log-line.js";
import { createDeferredCore } from "../shared/deferred.js";
import { cliRecoveryEntrypoints } from "./cli-entrypoint.test-support.js";
import {
  runCliProcessChild,
  waitForCliProcessStderrMarker,
} from "./cli-process-child.test-helpers.js";
import {
  prepareGatewayCliFixture,
  runIsolatedGatewayCli,
  seedDeviceAuth,
  snapshotDirectoryContents,
  snapshotSharedStateArtifacts,
  tempDirs,
  UNREACHABLE_GATEWAY_URL,
} from "./gateway-backed-exit.process.test-support.js";
import {
  EMPTY_STABILITY_SNAPSHOT,
  expectCliResult,
  startAgentTurnGateway,
  startCliReadGateway,
  startCronLookupMissGateway,
  startGateway,
  startGatewayStabilityRpcServer,
  startNodePairingGateway,
} from "./gateway-backed-exit.test-helpers.js";

// Measure socket release from the complete payload, excluding cold startup.
const ONE_SHOT_EXIT_BUDGET_MS = 5_000;
const TEST_TOKEN = "test-token";
const cliEntrypoint = resolveRuntimeWorkerUrl(cliRecoveryEntrypoints.cli);

async function remoteFixture(root: string, remote: { url: string; token?: string }) {
  return await prepareGatewayCliFixture(root, { mode: "remote", remote });
}

const statusArgs = (url: string, token: string) => [
  "gateway",
  "status",
  "--url",
  url,
  "--token",
  token,
  "--require-rpc",
  "--json",
  "--timeout",
  "2000",
];

it.each(["gateway", "daemon"])(
  "%s prints only not-ready when config preflight cannot verify readiness",
  async (root) => {
    const fixture = await prepareGatewayCliFixture(tempDirs.make("openclaw-poll-ready-"), {});
    const malformed = "{ invalid config";
    await fs.writeFile(fixture.configPath, malformed);
    const result = await runIsolatedGatewayCli({
      ...fixture,
      args: [root, "status", "--require-ready"],
    });
    expect(result).toMatchObject({ code: 1, stdout: "not-ready\n" });
    expect(result.stderr).not.toContain(fixture.configPath);
    expect(await fs.readFile(fixture.configPath, "utf8")).toBe(malformed);
  },
);

it.each([
  { root: "gateway", flags: ["--json"] },
  { root: "daemon", parentFlags: ["--json"], flags: [] },
  { root: "gateway", parentFlags: ["--port", "bad"], flags: ["--port", "19085"] },
  { root: "daemon", flags: ["--deep"] },
  { root: "gateway", flags: ["--port", "65536"] },
  { root: "daemon", flags: ["--timeout"] },
  { root: "gateway", flags: ["--ssh", "private-host"] },
])(
  "rejects invalid probe usage before config preflight: %j",
  async ({ root, parentFlags = [], flags }) => {
    const fixture = await prepareGatewayCliFixture(tempDirs.make("openclaw-poll-usage-"), {});
    await fs.writeFile(fixture.configPath, "{ invalid config");
    const { code, stdout, stderr } = await runIsolatedGatewayCli({
      ...fixture,
      args: [root, ...parentFlags, "status", "--require-ready", ...flags],
    });
    expect(code).toBe(2);
    if ([...parentFlags, ...flags].includes("--json")) {
      expect(JSON.parse(stdout)).toMatchObject({
        ok: false,
        error: { message: expect.stringContaining("--require-ready") },
      });
    } else {
      expect(stdout).toBe("");
      expect(stderr).toContain("--require-ready");
    }
    expect(stdout + stderr).not.toContain("private-host");
  },
);

it.each([
  "gateway --require-ready status",
  "gateway --timeout 500 status --require-ready",
  "daemon --require-ready status",
  "daemon --timeout=500 status --require-ready",
])("rejects misplaced readiness options: %s", async (command) => {
  const fixture = await prepareGatewayCliFixture(tempDirs.make("openclaw-poll-position-"), {});
  const result = await runIsolatedGatewayCli({ ...fixture, args: command.split(" ") });
  expect(result).toMatchObject({
    code: 2,
    stdout: "",
    stderr: expect.stringContaining("--require-ready"),
  });
});

function expectGuidance(stderr: string, message: string) {
  expect(stderr).toContain(message);
  expect(stderr).not.toMatch(
    /The CLI command failed|Could not start the CLI|OPENCLAW_DEBUG|Stack:|openclaw doctor/u,
  );
}

it.each([
  { status: "ok" as const, text: "pong", exitCode: 0 },
  { status: "error" as const, text: "provider failed", exitCode: 1 },
])("exits $exitCode after an agent turn reports $status", async ({ status, text, exitCode }) => {
  const root = tempDirs.make(`openclaw-agent-turn-${status}-`);
  const gateway = await startAgentTurnGateway({ status, text });
  const fixture = await remoteFixture(root, { url: gateway.url, token: gateway.token });

  const result = await runIsolatedGatewayCli({
    args: ["agent", "--agent", "main", "--message", "ping", "--json"],
    ...fixture,
  });

  expect(expectCliResult(result, exitCode)).toMatchObject({
    status,
    summary: status === "ok" ? "completed" : "failed",
    result: { payloads: [{ text }] },
  });
});

it("lists nodes with an explicit positive timeout", async () => {
  const root = tempDirs.make("openclaw-nodes-timeout-");
  const gateway = await startNodePairingGateway({ token: TEST_TOKEN });
  const fixture = await remoteFixture(root, { url: gateway.url, token: TEST_TOKEN });

  const result = await runIsolatedGatewayCli({
    args: ["nodes", "list", "--timeout", "10000", "--json"],
    ...fixture,
  });

  expect(expectCliResult(result)).toMatchObject({
    pending: [{ requestId: "request-1", nodeId: "node-1" }],
    paired: [],
  });
  expect(gateway.calls).toEqual(["node.pair.list", "node.list"]);
});

it.each([true, false])(
  "reports the final node status outcome after a stored-device refusal (password accepted: %s)",
  async (passwordAccepted) => {
    const root = tempDirs.make("openclaw-node-status-fallback-");
    const logFile = path.join(root, "cli.log");
    const verifiedUserRequired = "operator role policies require a verified user identity";
    const passwordRejected = "unauthorized: gateway password mismatch";
    const node = { nodeId: "fixture-node", displayName: "Fixture Node" };
    const password = "fixture-password";
    const deviceToken = "fixture-device-token";
    const authAttempts: unknown[] = [];
    const gateway = await startGateway((socket, frame) => {
      if (frame.method === "node.list") {
        sendMinimalGatewayResponse(socket, frame.id, { nodes: [node] });
      } else if (frame.method === "connect") {
        authAttempts.push(frame.params?.auth);
        const storedDeviceAttempt = authAttempts.length === 1;
        if (storedDeviceAttempt || !passwordAccepted) {
          const message = storedDeviceAttempt ? verifiedUserRequired : passwordRejected;
          const code = storedDeviceAttempt
            ? "AUTH_VERIFIED_USER_REQUIRED"
            : "AUTH_PASSWORD_MISMATCH";
          socket.send(
            JSON.stringify({
              type: "res",
              id: frame.id,
              ok: false,
              error: { code: "INVALID_REQUEST", message, details: { code } },
            }),
            () => socket.close(1008, message),
          );
        } else {
          sendMinimalGatewayResponse(
            socket,
            frame.id,
            buildMinimalGatewayHelloOkPayload({ methods: ["node.list"] }),
          );
        }
      }
    });
    const fixture = await prepareGatewayCliFixture(
      root,
      { mode: "local", port: gateway.port, auth: { mode: "trusted-proxy", password } },
      { logging: { file: logFile, level: "debug" } },
    );
    const env = { ...process.env, OPENCLAW_HOME: root, OPENCLAW_STATE_DIR: fixture.stateDir };
    const { deviceId } = loadOrCreateDeviceIdentity({ env });
    await storeDeviceAuthToken({
      deviceId,
      role: "operator",
      token: deviceToken,
      scopes: ["operator.admin"],
      env,
    });

    const result = await runIsolatedGatewayCli({
      ...fixture,
      args: ["nodes", "status", "--json"],
      env: { OPENCLAW_LOG_LEVEL: undefined },
    });

    expect(authAttempts).toEqual([{ deviceToken }, { password }]);
    const logs = (await fs.readFile(logFile, "utf8")).split("\n").map(parseLogLine);
    if (passwordAccepted) {
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ nodes: [node] });
    } else {
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(passwordRejected);
      expect(logs).toContainEqual(
        expect.objectContaining({
          level: "error",
          message: expect.stringContaining(passwordRejected),
        }),
      );
    }
    expect.soft(result.stderr).not.toContain(verifiedUserRequired);
    expect(
      logs
        .filter((entry) => entry?.message.includes(verifiedUserRequired))
        .map((entry) => entry?.level),
    ).toEqual(["debug"]);
  },
);

it.skipIf(process.platform === "win32").each([
  { command: ["camera", "list"], method: "node.list" },
  { command: ["location", "get"], method: "node.pair.list" },
])("cancels nodes $command while awaiting $method", async ({ command, method }) => {
  const lookup = createDeferredCore<{ socket: WebSocket; id: string }>();
  const gateway = await startGateway(
    (socket, frame) => {
      if (frame.method === "node.list" && method === "node.pair.list") {
        socket.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: false,
            error: { code: "INVALID_REQUEST", message: "unknown method: node.list" },
          }),
        );
      } else if (frame.method === method) {
        lookup.resolve({ socket, id: frame.id });
      }
    },
    (frame) => {
      expect(frame.params?.auth?.token).toBe(TEST_TOKEN);
      return { methods: ["node.list", "node.pair.list", "node.invoke"] };
    },
  );
  const fixture = await remoteFixture(tempDirs.make("openclaw-node-lookup-cancel-"), {
    url: gateway.url,
    token: TEST_TOKEN,
  });
  let releasedResponse = false;
  const result = await runIsolatedGatewayCli({
    ...fixture,
    args: ["nodes", ...command, "--node", "fixture", "--timeout", "30000", "--json"],
    interact: async (child) => {
      child.stdin.end();
      const { socket, id } = await lookup.promise;
      const interrupted = waitForCliProcessStderrMarker(child, "Command interrupted by SIGINT");
      expect(child.kill("SIGINT")).toBe(true);
      await interrupted;
      try {
        if (socket.readyState !== WebSocket.CLOSED) {
          await once(socket, "close", { signal: AbortSignal.timeout(ONE_SHOT_EXIT_BUDGET_MS) });
        }
      } catch (error) {
        if (!(error instanceof Error) || error.name !== "AbortError") {
          throw error;
        }
        // Let a broken client unwind cleanly; needing this reply is the failed invariant.
        releasedResponse = true;
        sendMinimalGatewayResponse(socket, id, { nodes: [], pending: [], paired: [] });
      }
    },
  });
  expect(releasedResponse, "Ctrl+C must close node lookup without waiting for its response").toBe(
    false,
  );
  expect(result).toMatchObject({ code: 130, signal: null, stdout: "" });
  expect(result.stderr).toContain("Command interrupted by SIGINT");
  expect(gateway.calls).toEqual(
    method === "node.list" ? ["node.list"] : ["node.list", "node.pair.list"],
  );
});

it.each([
  {
    label: "node approval",
    start: startNodePairingGateway,
    snapshot: snapshotDirectoryContents,
    args: ["nodes", "approve", "request-1", "--json"],
    result: { approved: true },
    calls: ["node.pair.list", "node.pair.approve"],
  },
  {
    label: "stability RPC",
    start: startGatewayStabilityRpcServer,
    snapshot: snapshotSharedStateArtifacts,
    args: ["gateway", "call", "diagnostics.stability", "--json"],
    result: EMPTY_STABILITY_SNAPSHOT,
    calls: ["diagnostics.stability"],
  },
])("uses stored auth for $label without persisting hello-issued tokens or state", async (test) => {
  const root = tempDirs.make("openclaw-stored-auth-");
  const storedToken = "stored-device-token";
  const gateway: { url: string; calls: string[]; authInputs?: unknown[] } = await test.start(
    { deviceToken: storedToken },
    "issued-device-token",
  );
  const fixture = await remoteFixture(root, { url: gateway.url });
  const { stateDir } = fixture;
  await seedDeviceAuth(root, stateDir, gateway.url, storedToken);
  const before = await test.snapshot(stateDir);
  const result = await runIsolatedGatewayCli({ args: test.args, ...fixture });
  expect(expectCliResult(result)).toEqual(test.result);
  expect(gateway.calls).toEqual(test.calls);
  if (test.label === "stability RPC") {
    expect(gateway.authInputs).toEqual([{ deviceToken: storedToken }]);
  }
  expect(await test.snapshot(stateDir)).toEqual(before);
});

it.each(process.platform === "win32" ? [true] : [true, false])(
  "reads gateway status without changing state (seeded=%s)",
  async (seeded) => {
    const root = tempDirs.make("openclaw-gateway-status-");
    const pidLogPath = path.join(root, "entry-pids");
    const preloadPath = path.join(root, "track-entry-pid.mjs");
    const token = "configured-token";
    const gateway = await startGatewayStabilityRpcServer({ token }, "issued-device-token");
    const fixture = await remoteFixture(root, { url: gateway.url, token });
    const { stateDir } = fixture;
    if (seeded) {
      await seedDeviceAuth(root, stateDir, gateway.url, token);
    }
    const before = await snapshotSharedStateArtifacts(stateDir);
    expect(Object.keys(before).includes("openclaw.sqlite")).toBe(seeded);
    if (!seeded) {
      await fs.writeFile(
        preloadPath,
        [
          'import fs from "node:fs";',
          'const entry = process.argv[1]?.replaceAll("\\\\", "/");',
          `if (entry === ${JSON.stringify(fileURLToPath(cliEntrypoint).replaceAll("\\", "/"))}) {`,
          "  fs.appendFileSync(process.env.OPENCLAW_ENTRY_PID_LOG, `${process.pid}\\n`);",
          "}",
          "",
        ].join("\n"),
      );
    }

    const result = await runIsolatedGatewayCli({
      args: statusArgs(gateway.url, token),
      ...fixture,
      env: seeded
        ? undefined
        : {
            ...withRuntimePreload({}, preloadPath),
            OPENCLAW_ENTRY_PID_LOG: pidLogPath,
            OPENCLAW_NODE_EXTRA_CA_CERTS_READY: "1",
            OPENCLAW_NO_RESPAWN: undefined,
          },
    });

    expect(expectCliResult(result)).toMatchObject({
      rpc: { ok: true, kind: "read" },
    });
    expect(gateway.calls).toEqual(["status"]);
    if (!seeded) {
      const entryPids = (await fs.readFile(pidLogPath, "utf8")).trim().split(/\s+/u);
      expect(new Set(entryPids).size).toBe(1);
      expect(before).toEqual({});
    }
    expect(await snapshotSharedStateArtifacts(stateDir)).toEqual(before);
  },
);

it("rejects invalid remote config before a node pairing mutation without opening state", async () => {
  const root = tempDirs.make("openclaw-node-pairing-invalid-config-");
  const gateway = await startNodePairingGateway({ token: "test-token" });
  const { stateDir, configPath } = await prepareGatewayCliFixture(root, {
    mode: "remtoe",
    remote: { url: gateway.url, token: "test-token" },
  });

  const result = await runIsolatedGatewayCli({
    args: ["nodes", "approve", "request-1", "--json"],
    root,
    stateDir,
    configPath,
  });

  expect(result).toMatchObject({ code: 1, signal: null });
  expect(JSON.parse(result.stdout)).toEqual({
    ok: false,
    error: {
      type: "cli_error",
      message: expect.stringContaining("OpenClaw config is invalid:"),
    },
    repairHint: "Run `openclaw doctor --fix` to repair, then retry.",
    issues: [
      {
        path: "gateway.mode",
        message: expect.stringContaining("Invalid input"),
        allowedValues: ["local", "remote"],
      },
    ],
  });
  expect(result.stderr).toContain("OpenClaw config is invalid");
  expect(result.stderr).toContain("gateway.mode");
  expect(gateway.calls).toEqual([]);
  await expect(fs.stat(path.join(stateDir, "state", "openclaw.sqlite"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("exits promptly after cron list emits complete output", async () => {
  const root = tempDirs.make("openclaw-gateway-cli-exit-");
  const gateway = await startCliReadGateway(TEST_TOKEN);
  const { stateDir, configPath } = await remoteFixture(root, {
    url: gateway.url,
    token: TEST_TOKEN,
  });
  // A parseable JSON buffer starts the socket-release budget.
  let completeOutputAt: number | undefined;
  const result = await runCliProcessChild({
    nodeArgs: [
      ...resolveRuntimeWorkerArgv(cliEntrypoint).slice(0, -1),
      fileURLToPath(cliEntrypoint),
      "cron",
      "list",
      "--json",
    ],
    env: {
      ...process.env,
      HOME: root,
      // entry.compile-cache owns the compile-cache respawn contract.
      NODE_DISABLE_COMPILE_CACHE: "1",
      NODE_ENV: undefined,
      NODE_OPTIONS: undefined,
      NODE_USE_SYSTEM_CA: "1",
      OPENCLAW_CONFIG_PATH: configPath,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      OPENCLAW_STATE_DIR: stateDir,
      VITEST: undefined,
    },
    onStdout: (stdout) => {
      if (completeOutputAt !== undefined) {
        return;
      }
      try {
        JSON.parse(stdout);
      } catch {
        return;
      }
      completeOutputAt = Date.now();
    },
  });
  const exitedAt = Date.now();

  expect(expectCliResult(result)).toMatchObject({ jobs: [], total: 0 });
  expect(completeOutputAt).toEqual(expect.any(Number));
  expect(exitedAt - (completeOutputAt ?? 0)).toBeLessThanOrEqual(ONE_SHOT_EXIT_BUDGET_MS);
});

it("renders a devices list URL override without explicit credentials as expected guidance, not a crash", async () => {
  const root = tempDirs.make("openclaw-devices-list-explicit-auth-");
  // Reject before connect: configured credentials must never reach a caller-supplied URL.
  const { stateDir, configPath } = await prepareGatewayCliFixture(root, {
    mode: "local",
    auth: { mode: "token", token: "configured-token" },
  });

  const result = await runIsolatedGatewayCli({
    args: ["devices", "list", "--url", UNREACHABLE_GATEWAY_URL, "--timeout", "250"],
    root,
    stateDir,
    configPath,
  });

  expect(result).toMatchObject({ code: 1, signal: null, stdout: "" });
  // The shared console redaction masks the word after "--password"; assert around it.
  expect(result.stderr).toContain("Fix: pass --token or --password");
  expect(result.stderr).toContain("--url (or gatewayToken in tools).");
  expect(result.stderr).toContain("remove --url to use the configured target.");
  expect(result.stderr).toContain(`Config: ${configPath}`);
  expectGuidance(result.stderr, "gateway url override requires explicit credentials");
});

it("renders a machine-mode cron lookup miss as expected guidance, not a crash", async () => {
  const root = tempDirs.make("openclaw-cron-lookup-miss-machine-");
  const gateway = await startCronLookupMissGateway(TEST_TOKEN, "missing-job");
  const fixture = await remoteFixture(root, { url: gateway.url, token: TEST_TOKEN });
  const result = await runIsolatedGatewayCli({
    ...fixture,
    args: ["cron", "show", "missing-job", "--json"],
  });

  const message =
    "Automation not found: missing-job. Run `openclaw cron list` to see recent automation ids.";
  expect(result).toMatchObject({ code: 1, signal: null });
  expect(JSON.parse(result.stdout)).toEqual({
    ok: false,
    error: { type: "cli_error", message },
  });
  expectGuidance(
    result.stderr,
    "OpenClaw couldn’t find the automation “missing-job”. Run `openclaw cron list --all` to see IDs for enabled and disabled automations.",
  );
  expect(gateway.calls).toEqual(["cron.get", "cron.list"]);
});
