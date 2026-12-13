import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { parseJsonOutputValues } from "../../../../scripts/e2e/lib/json-output.mjs";

const id = "cron-script-child-outlives-job";
const title = "Headless cron script leaves its background child running";
const fixture = "scripts/e2e/cron-script-child-outlives-job.sh";
const { values } = parseArgs({
  options: { cli: { type: "string" }, "artifact-base": { type: "string" } },
});

async function waitFor<T>(read: () => T, description: string, timeout = 25_000) {
  const deadline = Date.now() + timeout;
  do {
    const value = read();
    if (value) return value;
    await delay(200);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

async function probe(cliPath: string, directory: string) {
  const cli = (...args: string[]) =>
    execFileSync(process.execPath, [cliPath, ...args], {
      encoding: "utf8",
      timeout: 30_000,
    }).trim();
  const json = (...args: string[]) => parseJsonOutputValues(cli(...args))[0];
  const submit = (name: string, source: string) => {
    const file = path.join(directory, `${name}.js`);
    fs.writeFileSync(file, source);
    const job: unknown = json(
      "cron",
      "add",
      "--disabled",
      "--session",
      "main",
      "--tools",
      "exec,process",
      "--script",
      file,
      "--script-timeout-seconds",
      "9",
      "--every",
      "1h",
      "--name",
      name,
      "--json",
    )?.id;
    assert(typeof job === "string" && job, "cron add did not return a job ID");
    cli("cron", "run", job);
    return job;
  };
  const history = (job: string) =>
    waitFor(() => {
      const row = json("cron", "runs", "--id", job, "--limit", "1")?.entries?.[0];
      return ["ok", "error", "skipped"].includes(row?.status) && row;
    }, "terminal cron history");

  console.log(cli("--version"));
  const warm = await history(
    submit("warm", 'json(await exec({host:"gateway",command:"printf warm"}));'),
  );
  assert.equal(warm.status, "ok", JSON.stringify(warm));
  console.log("warm: history=ok");

  // Keep the child behind a gate until its PID and OK history have been observed.
  const marker = (name: string) => path.join(directory, name);
  const child = marker("child.mjs");
  const argv = [process.execPath, child]
    .map((arg) => "'" + arg.replaceAll("'", "'\"'\"'") + "'")
    .join(" ");
  fs.writeFileSync(
    child,
    `
    import fs from "node:fs";
    import { setTimeout as delay } from "node:timers/promises";
    fs.writeFileSync(${JSON.stringify(marker("pid"))}, String(process.pid));
    for (let i = 0; i < 300; i++) {
      if (fs.existsSync(${JSON.stringify(marker("release"))})) {
        fs.mkdirSync(${JSON.stringify(marker("finished"))});
        break;
      }
      if (fs.existsSync(${JSON.stringify(marker("stop"))})) break;
      await delay(100);
    }
  `,
  );
  try {
    const job = submit(
      "background",
      `json(await exec({host:"gateway",command:${JSON.stringify(argv)},background:true,timeoutSeconds:0,yieldMs:1000}));`,
    );
    const pid = Number(
      await waitFor(
        () => fs.existsSync(marker("pid")) && Number(fs.readFileSync(marker("pid"), "utf8")),
        "child PID",
        10_000,
      ),
    );
    assert(Number.isSafeInteger(pid) && pid > 1);
    const row = await history(job);
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
      alive = false;
    }
    const finished = fs.existsSync(marker("finished"));
    console.log(
      `background: history=${row.status} durationMs=${row.durationMs} childAlive=${alive} finishPresent=${finished}${row.error ? ` error=${row.error}` : ""}`,
    );
    assert.equal(row.status, "ok", "background script did not record OK history");
    assert(alive && !finished, "expected a live, unfinished child when history was OK");
    fs.mkdirSync(marker("release"));
    await waitFor(() => fs.existsSync(marker("finished")), "child finish marker", 5_000);
    console.log("background: child wrote finish marker after OK history");
  } finally {
    fs.mkdirSync(marker("stop"), { recursive: true });
  }
}

if (!values["artifact-base"]) {
  assert(values.cli && process.env.QA_CRON_FIXTURE_DIR, "Run through the packaged Gateway fixture");
  await probe(values.cli, process.env.QA_CRON_FIXTURE_DIR);
} else {
  const { createQaScriptEvidenceWriter } = await import("./script-evidence.js");
  const started = Date.now();
  const writer = createQaScriptEvidenceWriter({
    artifactBase: values["artifact-base"],
    logFileName: `${id}.txt`,
    primaryModel: "none",
    providerMode: "mock-openai",
    repoRoot: process.cwd(),
    target: { id, title, sourcePath: `qa/scenarios/scheduling/${id}.yaml` },
  });
  const result = spawnSync("bash", [fixture, path.resolve(values.cli ?? "openclaw.mjs")], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
    timeout: 200_000,
  });
  writer.appendLog(result.stdout ?? "");
  writer.appendLog(result.stderr ?? "");
  await writer.write({
    status: result.status === 0 ? "pass" : "fail",
    durationMs: Date.now() - started,
  });
  if (result.status !== 0)
    throw result.error ?? new Error(`Packaged cron probe exited ${result.status}`);
}
