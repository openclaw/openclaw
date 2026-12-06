import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { parseJsonOutputValues } from "../../../../scripts/e2e/lib/json-output.mjs";
import { stopProcessGroup } from "../../../../scripts/e2e/lib/stop-process-group.mjs";

const execFileAsync = promisify(execFile);
const id = "cron-script-child-outlives-job";
const title = "Headless cron script leaves its background child running";

async function waitFor<T>(description: string, timeoutMs: number, read: () => T | Promise<T>) {
  const deadline = Date.now() + timeoutMs;
  do {
    const result = await read();
    if (result) {
      return result;
    }
    await delay(250);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

function isAlive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid < 2) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") {
      return false;
    }
    throw error;
  }
}

async function run(cliPath: string, log: (line: string) => void) {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  await promisify(server.close.bind(server))();
  const port = String(address.port);
  const root = fs.mkdtempSync(path.join(tmpdir(), "qa-cron-child-"));
  const state = path.join(root, "state");
  const workspace = path.join(root, "workspace");
  const config = path.join(root, "config.json");
  const child = path.join(workspace, "child.mjs");
  const pidFile = path.join(workspace, "started");
  const release = path.join(workspace, "release");
  const finish = path.join(workspace, "finished");
  const stop = path.join(workspace, "stop");
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: root,
    OPENCLAW_HOME: root,
    OPENCLAW_STATE_DIR: state,
    OPENCLAW_CONFIG_PATH: config,
    OPENCLAW_GATEWAY_PORT: port,
    OPENCLAW_DISABLE_BONJOUR: "1",
    OPENCLAW_SKIP_CHANNELS: "1",
  };
  const execPolicy = { security: "full", ask: "off" };
  const cli = async (...args: string[]) =>
    (
      await execFileAsync(process.execPath, [cliPath, ...args], { cwd: root, env, timeout: 30_000 })
    ).stdout.trim();
  let gateway: ReturnType<typeof spawn> | undefined;
  let pid = 0;
  try {
    for (const dir of [state, workspace]) {
      fs.mkdirSync(dir, { mode: 0o700 });
    }
    fs.writeFileSync(
      config,
      JSON.stringify({
        gateway: {
          mode: "local",
          port: address.port,
          auth: { mode: "token", token: randomUUID() },
          controlUi: { enabled: false },
        },
        agents: { defaults: { workspace, skipBootstrap: true } },
        tools: { exec: { host: "gateway", ...execPolicy } },
      }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(state, "exec-approvals.json"),
      JSON.stringify({ version: 1, defaults: execPolicy }),
      { mode: 0o600 },
    );
    log(await cli("--version"));
    gateway = spawn(
      process.execPath,
      [cliPath, "gateway", "run", "--bind", "loopback", "--port", port],
      {
        cwd: root,
        env,
        detached: true,
        stdio: ["ignore", "ignore", "inherit"],
      },
    );
    const runningGateway = gateway;
    await waitFor("Gateway readiness", 90_000, async () => {
      assert(
        runningGateway.exitCode === null && runningGateway.signalCode === null,
        "Gateway exited before readiness",
      );
      const response = await fetch(`http://127.0.0.1:${port}/readyz`, {
        signal: AbortSignal.timeout(2_000),
      }).catch(() => undefined);
      return response?.ok;
    });

    const submitScript = async (name: string, source: string) => {
      const script = path.join(workspace, `${name}.js`);
      fs.writeFileSync(script, source);
      const [job] = parseJsonOutputValues(
        await cli(
          "cron",
          "add",
          "--name",
          name,
          "--every",
          "1h",
          "--disabled",
          "--session",
          "main",
          "--tools",
          "exec,process",
          "--script",
          script,
          "--script-timeout-seconds",
          "9",
          "--script-tool-budget",
          "4",
          "--json",
        ),
      );
      const jobId: unknown = job?.id;
      assert(typeof jobId === "string" && jobId, "cron add did not return a job ID");
      log(`${name}: cron add --script; cron run ${jobId}; cron runs --id ${jobId}`);
      await cli("cron", "run", jobId);
      return jobId;
    };
    const readHistory = (jobId: string) =>
      waitFor(`terminal cron history for ${jobId}`, 25_000, async () => {
        const [page] = parseJsonOutputValues(
          await cli("cron", "runs", "--id", jobId, "--limit", "1"),
        );
        return page?.entries?.find(
          (entry: { status?: string }) =>
            entry.status === "ok" || entry.status === "error" || entry.status === "skipped",
        );
      });

    // Exercise the same script path once to initialize a clean agent workspace.
    const warm = await readHistory(
      await submitScript("warm", 'json(await exec({ host: "gateway", command: "printf warm" }));'),
    );
    assert.equal(warm.status, "ok", JSON.stringify(warm));
    log("warm: history=ok");
    // The child cannot finish until the driver has observed OK history and its live PID.
    fs.writeFileSync(
      child,
      `
      import fs from "node:fs";
      import { setTimeout as delay } from "node:timers/promises";
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      for (let attempt = 0; attempt < 300 && !fs.existsSync(${JSON.stringify(release)}) && !fs.existsSync(${JSON.stringify(stop)}); attempt++) {
        await delay(100);
      }
      if (fs.existsSync(${JSON.stringify(release)})) {
        fs.writeFileSync(${JSON.stringify(finish)}, "done");
      }
    `,
    );
    const command = [process.execPath, child]
      .map((arg) => "'" + arg.replaceAll("'", "'\"'\"'") + "'")
      .join(" ");
    const jobId = await submitScript(
      "background",
      `json(await exec({ host: "gateway", command: ${JSON.stringify(command)}, background: true, timeoutSeconds: 0, yieldMs: 1000 }));`,
    );
    pid = Number(
      await waitFor(
        "child start marker",
        10_000,
        () => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8"),
      ),
    );
    const history = await readHistory(jobId);
    const alive = isAlive(pid);
    const finished = fs.existsSync(finish);
    log(
      `background: history=${history.status} durationMs=${history.durationMs} childStarted=${pid > 1} childAlive=${alive} finishPresent=${finished}${history.error ? ` error=${history.error}` : ""}`,
    );
    assert.equal(history.status, "ok", "background script did not record OK history");
    assert(alive && !finished, "expected the child to be alive and unfinished after OK history");
    fs.mkdirSync(release);
    await waitFor(
      "child finish marker",
      5_000,
      () => fs.existsSync(finish) && fs.readFileSync(finish, "utf8") === "done",
    );
    log("background: child wrote finish marker after OK history (done)");
  } finally {
    try {
      if (fs.existsSync(workspace)) {
        fs.mkdirSync(stop);
      }
      if (pid) {
        await waitFor("fixture child exit", 5_000, () => !isAlive(pid));
      }
    } finally {
      try {
        if (gateway) {
          await stopProcessGroup(gateway, { graceMs: 5_000 });
        }
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  }
}

const { values } = parseArgs({
  options: { cli: { type: "string" }, "artifact-base": { type: "string" } },
});
const cliPath = path.resolve(values.cli ?? "openclaw.mjs");
const started = Date.now();
const writer = values["artifact-base"]
  ? (await import("./script-evidence.js")).createQaScriptEvidenceWriter({
      artifactBase: values["artifact-base"],
      logFileName: `${id}.txt`,
      primaryModel: "none",
      providerMode: "mock-openai",
      repoRoot: process.cwd(),
      target: { id, sourcePath: `qa/scenarios/scheduling/${id}.yaml`, title },
    })
  : undefined;
try {
  await run(cliPath, (line) => {
    console.log(line);
    writer?.appendLog(`${line}\n`);
  });
  await writer?.write({ status: "pass", durationMs: Date.now() - started });
} catch (error) {
  const details = error instanceof Error ? error.message : String(error);
  writer?.appendLog(`${details}\n`);
  await writer?.write({ status: "fail", details, durationMs: Date.now() - started });
  throw error;
}
