import fs from "node:fs/promises";
import { createServer } from "node:http";
import { hostname } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { Command } from "commander";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../../test/helpers/gateway-integration-fixtures.js";
import { resolveConfigPath, resolveStateDir } from "../../config/paths.js";
import { readGatewayLockProcessNamespace } from "../../infra/gateway-lock-payload.js";
import { createUpdateRun, finishUpdateRun } from "../../infra/update-run-ledger.js";
import * as exec from "../../process/exec.js";
import { defaultRuntime as runtime } from "../../runtime.js";
import { getFileLockProcessStartTime } from "../../shared/pid-alive.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { createTempHomeEnv, type TempHomeEnv } from "../../test-utils/temp-home.js";
import * as engineSelection from "../database-engine-selection.js";
import { createCliRuntimeCapture } from "../test-runtime-capture.js";
import { addGatewayServiceCommands } from "./register-service-commands.js";
import * as deadlines from "./restart-health-deadline.js";
import * as config from "./status.config.js";
import { isGatewayPollReady } from "./status.poll-ready.js";

const { defaultRuntime, runtimeLogs, runtimeErrors, resetRuntimeCapture } =
  createCliRuntimeCapture();

describe("gateway status --require-ready", () => {
  let home: TempHomeEnv;
  let path: string;
  let port: number;
  let code: number;
  let body: string | undefined;
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? "");
    if (body !== undefined) {
      res.writeHead(code).end(body);
    }
  });

  beforeAll(async () => {
    home = await createTempHomeEnv("openclaw-poll-ready-");
    port = Number(new URL(await listenLoopback(server)).port);
    path = openOpenClawStateDatabase().path;
    await closeOpenClawStateDatabaseAsync();
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await closeHttpServer(server);
    await home.restore();
    vi.unstubAllEnvs();
  });
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(runtime, "writeStdout").mockImplementation(defaultRuntime.writeStdout);
    vi.spyOn(runtime, "error").mockImplementation(defaultRuntime.error);
    vi.spyOn(runtime, "exit").mockImplementation(defaultRuntime.exit);
    vi.stubEnv("OPENCLAW_GATEWAY_URL", "");
    vi.stubEnv("OCM_SELF", "");
    code = 200;
    body = '{"ready":true}';
    requests.length = 0;
    resetRuntimeCapture();
  });

  function seedOwner(expiresAt: number | null, ownerPort = port) {
    using db = new DatabaseSync(path);
    db.prepare(`INSERT OR REPLACE INTO state_leases
      (scope, lease_key, owner, expires_at, heartbeat_at, payload_json, created_at, updated_at)
      VALUES ('gateway-owner', 'global', 'poll-test', ?, ?, ?, 1, 1)`).run(
      expiresAt,
      Date.now(),
      JSON.stringify({
        owner: {
          pid: process.pid,
          host: hostname(),
          startedAt: getFileLockProcessStartTime(process.pid),
          processNamespace: readGatewayLockProcessNamespace(),
        },
        port: ownerPort,
        mode: "foreground",
        supervisor: null,
      }),
    );
  }
  async function check(ready: boolean, extra: string[] = [], targetPort = port) {
    const cli = new Command("gateway");
    addGatewayServiceCommands(cli);
    const run = cli.parseAsync(
      ["status", "--require-ready", "--port", String(targetPort), ...extra],
      { from: "user" },
    );
    if (ready) {
      await run;
    } else {
      await expect(run).rejects.toThrow("__exit__:1");
    }
    expect(runtimeLogs.splice(0)).toEqual([ready ? "ready" : "not-ready"]);
    expect(runtimeErrors).toEqual([]);
  }

  it.each(["fresh", "expired", "missing expiry", "wrong port"])(
    "checks a live process with a %s owner lease",
    async (state) => {
      seedOwner(
        state === "missing expiry" ? null : Date.now() + (state === "expired" ? -1 : 60_000),
        state === "wrong port" ? port - 1 : port,
      );
      await check(state === "fresh");
      expect(requests).toEqual(["/readyz"]);
    },
  );

  it("blocks an active local update until its recorded finish", async () => {
    seedOwner(Date.now() + 60_000);
    const run = createUpdateRun({ trigger: "cli" });
    try {
      await check(false);
    } finally {
      finishUpdateRun(run.runId, { status: "succeeded" });
    }
    await check(true);
  });

  it("observes raw OCM job states through the configured manager", async () => {
    seedOwner(Date.now() + 60_000);
    const stateDir = resolveStateDir();
    const configPath = resolveConfigPath();
    await fs.writeFile(configPath, "{}");
    vi.stubEnv("OCM_SELF", configPath);
    vi.stubEnv("OCM_HOME", home.home);
    vi.stubEnv("OCM_ACTIVE_ENV", "fixture");
    vi.stubEnv("OCM_ACTIVE_ENV_ROOT", home.home);
    let state: string | null;
    const capability = {
      protocol: "ocm.upgrade-job",
      protocolVersion: 1,
      supported: true,
      envName: "fixture",
      envRoot: home.home,
      stateDir,
      configPath,
      bindingKind: "runtime",
      bindingName: "stable",
      operations: [],
      selectors: [],
    };
    const command = vi.spyOn(exec, "runExec").mockImplementation(async (_command, args) => ({
      stdout: JSON.stringify(
        args[2] === "capabilities"
          ? capability
          : state === null
            ? null
            : {
                id: "job",
                envName: "fixture",
                state,
                progress: "",
                createdAt: "2026-05-01T00:00:00Z",
                updatedAt: "2026-05-01T00:01:00Z",
                result: null,
                error: null,
              },
      ),
      stderr: "",
    }));
    for (const [job, ready] of [
      ["starting", false],
      ["running", false],
      ["succeeded", true],
      ["failed", true],
      ["interrupted", true],
      ["unrecognized", false],
      [null, true],
    ] as const) {
      state = job;
      await check(ready);
    }
    const pending = Promise.withResolvers<{ stdout: string; stderr: string }>();
    let commandSignal: AbortSignal | undefined;
    command
      .mockResolvedValueOnce({ stdout: JSON.stringify(capability), stderr: "" })
      .mockImplementationOnce((_command, _args, opts) => {
        commandSignal = typeof opts === "object" ? opts.signal : undefined;
        return pending.promise;
      });
    try {
      await check(false, ["--timeout", "250"]);
      expect(commandSignal?.aborted).toBe(true);
    } finally {
      pending.resolve({ stdout: "null", stderr: "" });
    }
  });

  it.each(["starting", "draining or paused", "unexpected listener", "unresponsive listener"])(
    "rejects a %s",
    async (state) => {
      if (state === "unexpected listener") {
        body = "private diagnostic, not Gateway JSON";
      } else if (state === "unresponsive listener") {
        body = undefined;
      } else {
        code = 503;
        body = JSON.stringify({
          ready: false,
          failing: [state === "starting" ? "startup-sidecars" : "gateway-draining"],
        });
      }
      await check(false, state === "unresponsive listener" ? ["--timeout", "250"] : []);
      expect(requests).toEqual(["/readyz"]);
    },
  );

  it("fails closed on a refused connection", async () => {
    const stopped = createServer();
    const closedPort = Number(new URL(await listenLoopback(stopped)).port);
    await closeHttpServer(stopped);
    await check(false, [], closedPort);
  });

  it("cannot outwait the budget on an exclusive SQLite lock", async () => {
    seedOwner(Date.now() + 60_000);
    await closeOpenClawStateDatabaseAsync();
    using peer = new DatabaseSync(path);
    peer.exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE");
    try {
      const start = performance.now();
      await check(false, ["--timeout", "150"]);
      expect(performance.now() - start).toBeLessThan(1_500);
      expect(requests).toEqual(["/readyz"]);
    } finally {
      peer.exec("ROLLBACK");
    }
  });

  it.each([
    { extra: [], expectedMs: 3000 },
    { extra: ["--timeout", "4100"], expectedMs: 4100 },
  ])(
    "uses a $expectedMs ms readiness budget on the profiled Commander path",
    async ({ extra, expectedMs }) => {
      const deadline = vi.spyOn(deadlines, "createGatewayRestartDeadline");
      const cli = new Command("openclaw").option("--profile <name>");
      addGatewayServiceCommands(cli.command("gateway"));
      vi.stubEnv("OPENCLAW_GATEWAY_PORT", String(port));
      code = 503;
      await expect(
        cli.parseAsync(
          [
            "--profile",
            "work",
            "gateway",
            "status",
            "--require-ready",
            "--port",
            String(port),
            ...extra,
          ],
          { from: "user" },
        ),
      ).rejects.toThrow("__exit__:1");
      expect(deadline).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ timeoutMs: expectedMs }),
      );
      expect(requests).toEqual(["/readyz"]);
    },
  );

  it("does not probe when local database engine selection fails", async () => {
    const preflight = vi
      .spyOn(engineSelection, "prepareCliDatabaseEngine")
      .mockRejectedValueOnce(new Error("private configuration diagnostic"));
    await check(false);
    expect(preflight).toHaveBeenCalledOnce();
    expect(requests).toEqual([]);
  });

  it("includes database engine selection in the budget", async () => {
    const pending = Promise.withResolvers<void>();
    try {
      await expect(
        isGatewayPollReady(
          { localPortOverride: port, timeout: "25" },
          undefined,
          () => pending.promise,
        ),
      ).rejects.toThrow();
    } finally {
      pending.resolve();
    }
    expect(requests).toEqual([]);
  });

  it("does not start the HTTP probe when config exceeds the budget", async () => {
    const result = await config.readDaemonStatusConfig({
      env: process.env,
      configPath: resolveConfigPath(),
    });
    const pending = Promise.withResolvers<typeof result>();
    vi.spyOn(config, "readDaemonStatusConfig").mockReturnValue(pending.promise);
    try {
      await check(false, ["--timeout", "25"]);
    } finally {
      pending.resolve(result);
    }
    expect(requests).toEqual([]);
  }, 2_000);
});
