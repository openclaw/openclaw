import { access, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, onTestFinished, vi } from "vitest";
import {
  fixtureReceiptClientSource,
  openFixtureReceiptChannel,
} from "../../test/helpers/fixture-receipts.js";
import { waitForDead } from "../../test/helpers/process-wait.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import {
  getGatewaySuspendStatus,
  prepareGatewaySuspend,
  resetGatewaySuspendCoordinatorForLifecycleRestart,
} from "../infra/gateway-suspend-coordinator.js";
import { inspectors } from "../infra/gateway-suspend-coordinator.test-support.js";
import * as lifecycleWriteCustody from "../infra/lifecycle-write-custody.js";
import { readLifecycleWriteCustody } from "../infra/lifecycle-write-custody.js";
import type { SpawnResult } from "../process/exec-result.js";
import * as execSpawn from "../process/exec-spawn.js";
import * as processExecution from "../process/exec.js";
import { resetGatewayWorkAdmission } from "../process/gateway-work-admission.js";
import { runWithSpawnBroker } from "../process/spawn-broker/context.js";
import { createSpawnBrokerHost } from "../process/spawn-broker/host.js";
import * as relayTransport from "../process/spawn-broker/relay-integration.js";
import { captureChildProcessSpawnDiagnostics } from "../process/spawn-diagnostics.test-support.js";
import { GRACEFUL_CANCEL_TIMEOUT_MS } from "../process/supervisor/cancellation-policy.js";
import { bindInheritedNativeProcessOwner } from "../process/supervisor/inherited-process-lineage.js";
import { isPidAlive, readLinuxProcessStat } from "../shared/pid-alive.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { runCronCommandJob } from "./command-runner.js";
import { buildCronCommandShellArgv } from "./command-shell.js";
import { cronTestJob } from "./service.fixture-builders.test-support.js";
import type { CronJob } from "./types.js";

const SCHEDULED_BACKUP_COMMAND = ["openclaw", "backup", "git", "create"];
const SCHEDULED_BACKUP_DECLARATION_KEY = "openclaw-backup-scheduled";

type CommandPayload = Extract<CronJob["payload"], { kind: "command" }>;
function makeCommandJob(payload: Omit<CommandPayload, "kind">): CronJob {
  return cronTestJob({
    id: "command-job",
    payload: { kind: "command", ...payload },
  });
}

function makeSpawnResult(overrides: Partial<SpawnResult> = {}): SpawnResult {
  return {
    code: 0,
    signal: null,
    killed: false,
    stdout: "",
    stderr: "",
    termination: "exit",
    ...overrides,
  };
}

function runNode(
  script: string,
  options: Omit<CommandPayload, "kind" | "argv">,
  now: number,
  abortSignal?: AbortSignal,
) {
  return runCronCommandJob({
    job: makeCommandJob({ argv: [process.execPath, "-e", script], ...options }),
    nowMs: () => now,
    abortSignal,
  });
}

function expectOutcome(result: Awaited<ReturnType<typeof runCronCommandJob>>, expected: object) {
  expect({
    summary: undefined,
    errorClassification: undefined,
    failureNotificationDetail: undefined,
    ...result,
  }).toEqual(expect.objectContaining(expected));
}

function captureCustody() {
  const beginCustody = lifecycleWriteCustody.beginLifecycleWriteCustody;
  let release: ReturnType<typeof beginCustody> | undefined;
  const spy = vi
    .spyOn(lifecycleWriteCustody, "beginLifecycleWriteCustody")
    .mockImplementation((phase) => {
      release = beginCustody(phase);
      return release;
    });
  return { release: () => release?.(), restore: () => spy.mockRestore() };
}

function runDeclaredBackup(argv: string[], abortSignal?: AbortSignal) {
  const job = makeCommandJob({ argv: SCHEDULED_BACKUP_COMMAND });
  job.declarationKey = SCHEDULED_BACKUP_DECLARATION_KEY;
  return execSpawn.withCommandProcessScope(
    () => runCronCommandJob({ job, abortSignal }),
    undefined,
    undefined,
    ({ env }) => ({ argv, env }),
  );
}

const linuxTest = it.runIf(process.platform === "linux");

function useProcessGroupFallback() {
  vi.stubGlobal("WORKER_DEPLOY_BUILD", true);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
}

linuxTest.for([
  ["leaves a detached sleep running after a clean cron exit", "detached"],
  ["stops a same-group sleep after a clean cron exit", "same-group"],
  ["hands off a service launched by plain setsid", "setsid"],
  ["hands off plain setsid with process-group ownership", "setsid", "group"],
  ["stops a declared backup's detached sleep before releasing write custody", "backup"],
  ...(!process.versions.bun
    ? ([
        ["stops a declared backup's detached sleep with a spawn broker", "backup", "broker"],
      ] as const)
    : []),
] as const)("%s", async ([, mode, transport], { signal }) => {
  if (transport === "group") {
    useProcessGroupFallback();
  }
  const backup = mode === "backup";
  const detached = mode !== "same-group";
  using execution = vi.spyOn(processExecution, "runCommandWithTimeout");
  const argv =
    mode === "setsid"
      ? [
          "setsid",
          "/bin/sh",
          "-c",
          `echo "$$ $(cut -d ' ' -f 22 /proc/$$/stat)"; exec /bin/sleep 60 </dev/null >/dev/null 2>&1`,
        ]
      : [
          process.execPath,
          "-e",
          `
    const child = require("node:child_process").spawn("/bin/sleep", ["60"], {
      detached: ${detached}, stdio: "ignore",
    });
    child.unref();
    const stat = require("node:fs").readFileSync("/proc/" + child.pid + "/stat", "utf8");
    console.log(child.pid, stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);`,
        ];
  const broker = transport === "broker" ? createSpawnBrokerHost() : undefined;
  if (broker) {
    onTestFinished(() => broker.close());
    await broker.ready();
  }
  const result = backup
    ? await runWithSpawnBroker(broker, () => runDeclaredBackup(argv))
    : await runCronCommandJob({
        job: makeCommandJob({ argv, ...(mode === "setsid" && { timeoutSeconds: 3 }) }),
      });
  const [pidText, birth] = result.summary?.split(" ") ?? [];
  const pid = Number(pidText);
  const survived = readLinuxProcessStat(pid)?.startedAt === Number(birth) && isPidAlive(pid);
  if (survived) {
    process.kill(pid, "SIGTERM");
    await waitForDead(pid, signal);
  }
  expect(result.status, result.error).toBe("ok");
  expect(result.summary).toMatch(/^[1-9]\d* \d+$/);
  expect(survived).toBe(detached && !backup);
  if (detached) {
    expect(await execution.mock.results[0]?.value).toMatchObject({
      cleanup: backup ? "forced" : "normal",
    });
  }
});

linuxTest("joins a silent backup anchor before releasing write custody", async ({ signal }) => {
  await withTempDir("cron-silent-anchor-", async (dir) => {
    const receipts = await openFixtureReceiptChannel();
    const peer = path.join(dir, "anchor.mjs");
    await writeFile(
      peer,
      `${fixtureReceiptClientSource(receipts.endpoint)}
      process.on("message", async () => {
        sendReceipt("anchor", "waiting");
        await awaitRelease("anchor", "finish");
        process.exit(0);
      });`,
    );
    const restore = bindInheritedNativeProcessOwner(pathToFileURL(peer).href);
    const custody = captureCustody();
    const controller = new AbortController();
    const run = runDeclaredBackup(["/bin/true"], controller.signal);
    const finished = run.catch(() => {});
    try {
      await withinTest(
        awaitGateBeforeSettlement(
          receipts.waitFor("anchor", "waiting"),
          run,
          "backup ended before the anchor started",
        ),
        signal,
      );
      expect(readLifecycleWriteCustody()).toEqual([{ phase: "backup", count: 1 }]);
      controller.abort();
      await expect
        .poll(() => readLifecycleWriteCustody().length, { timeout: GRACEFUL_CANCEL_TIMEOUT_MS })
        .toBe(0);
      await withinTest(receipts.waitForExit("anchor"), signal);
      expect(await run).toMatchObject({ status: "error" });
    } finally {
      controller.abort();
      receipts.release("anchor", "finish");
      restore();
      try {
        await withinTest(finished, signal);
      } finally {
        custody.release();
        custody.restore();
        await receipts.close();
      }
    }
  });
});

linuxTest("requires a whole-tree owner before starting a declared backup", async () => {
  useProcessGroupFallback();
  await withTempDir("cron-backup-admission-", async (dir) => {
    const marker = path.join(dir, "started");
    const result = await runDeclaredBackup(["/usr/bin/touch", marker]);
    await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect(result).toMatchObject({
      status: "error",
      error: expect.stringContaining("Install and start the full OpenClaw Gateway on Linux"),
      diagnostics: { summary: result.error },
    });
    expect(result.error).toContain(
      "https://docs.openclaw.ai/platforms/linux#cli-and-ssh-alternative",
    );
    expect(readLifecycleWriteCustody()).toEqual([]);
  });
});

linuxTest("reports normal cleanup for an empty backup tree", async () => {
  using execution = vi.spyOn(processExecution, "runCommandWithTimeout");
  expect(await runDeclaredBackup(["/bin/true"])).toMatchObject({ status: "ok" });
  const completed = await execution.mock.results[0]?.value;
  expect(completed?.code).toBe(0);
  expect(completed?.cleanup).toBe("normal");
});

linuxTest("records the scheduled payload spawn once and delivers stdin", async () => {
  const sample = captureChildProcessSpawnDiagnostics();
  try {
    const job = makeCommandJob({ argv: ["git", "stripspace"], input: "\nrelay input  \n\n" });
    expect(await runCronCommandJob({ job })).toMatchObject({
      status: "ok",
      summary: "relay input",
    });
    sample.sampleAt(90_000);
    expect(sample.events.filter((event) => event.family === "git")).toMatchObject([{ count: 1 }]);
  } finally {
    sample.stop();
    vi.restoreAllMocks();
  }
});

linuxTest("retains late inherited output after a successful root exit", async () => {
  const writer = "setTimeout(() => process.stdout.write('late output'), 7000)";
  const result = await runNode(
    `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(writer)}], {stdio: ["ignore", "inherit", "inherit"]}).unref()`,
    { timeoutSeconds: 30 },
    0,
  );
  expect(result).toMatchObject({ status: "ok", summary: "late output" });
});

linuxTest("releases backup custody after cancellation during relay startup", async () => {
  const controller = new AbortController();
  const launch = relayTransport.spawnServiceChildRelay;
  using relaySpawn = vi.spyOn(relayTransport, "spawnServiceChildRelay");
  relaySpawn.mockImplementationOnce((params) => {
    const started = launch(params);
    started.child.once("spawn", () => controller.abort());
    return started;
  });
  const custody = captureCustody();
  const job = makeCommandJob({ argv: SCHEDULED_BACKUP_COMMAND, env: { PATH: "/nonexistent" } });
  job.declarationKey = SCHEDULED_BACKUP_DECLARATION_KEY;
  try {
    const result = await runCronCommandJob({ job, abortSignal: controller.signal });
    expect(controller.signal.aborted).toBe(true);
    expect(result.status).toBe("error");
    expect(readLifecycleWriteCustody()).toEqual([]);
  } finally {
    custody.release();
    custody.restore();
  }
});

it.each([
  [
    "owned",
    [...SCHEDULED_BACKUP_COMMAND, "--repository", "/daily backups", "--all"],
    SCHEDULED_BACKUP_DECLARATION_KEY,
    true,
  ],
  [
    "offsite",
    ["openclaw", "backup", "create", "--to", "archive"],
    "openclaw-backup-offsite-scheduled",
    true,
  ],
  ["display-only", SCHEDULED_BACKUP_COMMAND, undefined, false],
  ["retargeted", ["echo", "backup"], SCHEDULED_BACKUP_DECLARATION_KEY, false],
] as const)(
  "records only declared backup command custody through native settlement: %s",
  async (_mode, argv, declarationKey, ownsBackup) => {
    const settled = createDeferred<SpawnResult>();
    const runCommand = vi
      .spyOn(processExecution, "runCommandWithTimeout")
      .mockReturnValue(settled.promise);
    const job = {
      ...makeCommandJob({ argv: [...argv] }),
      name: SCHEDULED_BACKUP_DECLARATION_KEY,
      declarationKey,
    };
    const running = runCronCommandJob({ job });
    try {
      expect(runCommand).toHaveBeenCalledWith(
        ownsBackup ? expect.any(Array) : [...argv],
        expect.objectContaining({ killProcessTree: true, timeoutMs: 600_000 }),
      );
      if (ownsBackup) {
        const [executable, ...args] = runCommand.mock.calls[0]?.[0] ?? [];
        const backupArgs = argv.slice(1);
        expect(executable).toBe(process.execPath);
        expect(args.slice(-backupArgs.length)).toEqual(backupArgs);
      }
      expect(readLifecycleWriteCustody()).toEqual(
        ownsBackup ? [{ phase: "backup", count: 1 }] : [],
      );
      settled.resolve(
        makeSpawnResult({
          code: null,
          signal: "SIGTERM",
          killed: true,
          termination: "timeout",
          cleanup: "forced",
        }),
      );
      expect((await running).status).toBe("error");
      expect(readLifecycleWriteCustody()).toEqual([]);
    } finally {
      settled.resolve(makeSpawnResult());
      await running;
      runCommand.mockRestore();
    }
  },
);

it.each(["normal", "uncertain"] as const)(
  "keeps maintenance unready until declared backup cleanup is confirmed: %s",
  async (outcome) => {
    const custody = captureCustody();
    const cleanup = createDeferred<SpawnResult["cleanup"]>();
    const response = Promise.resolve(
      makeSpawnResult({
        code: null,
        signal: "SIGTERM",
        killed: true,
        termination: "signal",
        cleanup: "uncertain",
      }),
    );
    const runCommand = vi
      .spyOn(processExecution, "runCommandWithTimeout")
      .mockImplementation(() => {
        execSpawn.retainCommandProcessCleanup(cleanup.promise);
        return response;
      });
    const job = makeCommandJob({ argv: [...SCHEDULED_BACKUP_COMMAND] });
    job.declarationKey = SCHEDULED_BACKUP_DECLARATION_KEY;
    const running = runCronCommandJob({ job });
    try {
      await response;
      expect(readLifecycleWriteCustody()).toEqual([{ phase: "backup", count: 1 }]);
      cleanup.resolve(outcome);
      expect((await running).status).toBe("error");
      expect(
        prepareGatewaySuspend({
          requestId: "scheduled-backup-cleanup",
          drain: true,
          pauseScheduling: () => {},
          resumeScheduling: () => {},
          inspect: inspectors(),
          createSuspensionId: () => "scheduled-backup-cleanup",
        }),
      ).toMatchObject(
        outcome === "uncertain"
          ? {
              status: "draining",
              activeCount: 1,
              writeCustody: [{ phase: "backup", count: 1 }],
            }
          : { status: "ready", writeCustody: [] },
      );
      custody.release();
      expect(getGatewaySuspendStatus("scheduled-backup-cleanup")).toMatchObject({
        status: "ready",
        writeCustody: [],
      });
      expect(readLifecycleWriteCustody()).toEqual([]);
    } finally {
      cleanup.resolve("normal");
      await running;
      custody.release();
      resetGatewaySuspendCoordinatorForLifecycleRestart();
      resetGatewayWorkAdmission();
      custody.restore();
      runCommand.mockRestore();
    }
  },
);

it.each<
  [output: string, summary: string | undefined, outputMaxBytes?: number, truncated?: boolean]
>([
  ["NO_REPLY\n", undefined],
  ["NO_REPLY\nNO_REPLY", "NO_REPLY"],
  ["NO_REPLY.", "NO_REPLY."],
  [" NO_REPLY\nReport", "NO_REPLY\nReport"],
  [
    `Visit https://example.com/device and enter code ABCD-EFGH\n${"x".repeat(200)}`,
    `action-required output preserved:\nVisit https://example.com/device and enter code ABCD-EFGH\n\n${"x".repeat(24)}`,
    24,
    true,
  ],
])(
  "preserves deliverable command output %#",
  async (output, summary, outputMaxBytes, truncated = false) => {
    const result = await runNode(
      `process.stdout.write(${JSON.stringify(output)})`,
      { timeoutSeconds: 5, outputMaxBytes },
      123,
    );
    expectOutcome(result, { status: "ok", errorClassification: undefined, summary });
    expect(result.diagnostics?.summary).toBe(summary);
    expect(result.diagnostics?.entries[0]).toMatchObject({
      ts: 123,
      source: "exec",
      severity: "info",
      exitCode: 0,
      truncated,
    });
  },
);

it.each([
  {
    label: "heartbeat on both stdout and stderr keeps labeled summary while staying silent",
    script: 'process.stdout.write("HEARTBEAT_OK\\n"); process.stderr.write("HEARTBEAT_OK\\n");',
    expectedSummary: "stdout:\nHEARTBEAT_OK\n\nstderr:\nHEARTBEAT_OK",
    expectedHasFinalOutput: false,
  },
  {
    label: "heartbeat on stdout and NO_REPLY on stderr stays silent",
    script: 'process.stdout.write("HEARTBEAT_OK\\n"); process.stderr.write("NO_REPLY\\n");',
    expectedSummary: "stdout:\nHEARTBEAT_OK\n\n\nstderr:",
    expectedHasFinalOutput: false,
  },
  {
    label: "heartbeat on stdout with real stderr report stays eligible",
    script: 'process.stdout.write("HEARTBEAT_OK\\n"); process.stderr.write("Backup complete\\n");',
    expectedSummary: "stdout:\nHEARTBEAT_OK\n\nstderr:\nBackup complete",
    expectedHasFinalOutput: true,
  },
  {
    label: "clipped whitespace-only stdout keeps truncation diagnostics while staying silent",
    script: 'process.stdout.write(" ".repeat(128));',
    outputMaxBytes: 64,
    expectedSummary: undefined,
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label: "clipped repeated HEARTBEAT_OK lines keep tail preview while staying silent",
    script: 'process.stdout.write("HEARTBEAT_OK\\n".repeat(8));',
    outputMaxBytes: 64,
    expectedSummary: "EARTBEAT_OK\nHEARTBEAT_OK\nHEARTBEAT_OK\nHEARTBEAT_OK\nHEARTBEAT_OK",
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label: "clipped repeated NO_REPLY lines stay silent",
    script: 'process.stdout.write("NO_REPLY\\n".repeat(12));',
    outputMaxBytes: 60,
    expectedSummary: "REPLY\nNO_REPLY\nNO_REPLY\nNO_REPLY\nNO_REPLY\nNO_REPLY",
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label: "clipped report followed by HEARTBEAT_OK lines remains eligible",
    script: 'process.stdout.write("Backup complete\\n" + "HEARTBEAT_OK\\n".repeat(8));',
    outputMaxBytes: 64,
    expectedSummary: "EARTBEAT_OK\nHEARTBEAT_OK\nHEARTBEAT_OK\nHEARTBEAT_OK\nHEARTBEAT_OK",
    expectedHasFinalOutput: true,
    expectedTruncated: true,
  },
  {
    label: "clipped report followed by trailing NO_REPLY remains eligible",
    script: 'process.stdout.write("Backup complete\\n" + " ".repeat(128) + "\\nNO_REPLY\\n");',
    outputMaxBytes: 24,
    expectedSummary: undefined,
    expectedHasFinalOutput: true,
    expectedTruncated: true,
  },
  {
    label: "streamed over-64KiB repeated HEARTBEAT_OK lines stay silent",
    script: 'process.stdout.write("HEARTBEAT_OK\\n".repeat(6000));',
    outputMaxBytes: 64,
    expectedSummary: "EARTBEAT_OK\nHEARTBEAT_OK\nHEARTBEAT_OK\nHEARTBEAT_OK\nHEARTBEAT_OK",
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label: "streamed over-64KiB HEARTBEAT_OK lines followed by report stay eligible",
    script: 'process.stdout.write("HEARTBEAT_OK\\n".repeat(6000) + "Backup complete\\n");',
    outputMaxBytes: 64,
    expectedSummary: "TBEAT_OK\nHEARTBEAT_OK\nHEARTBEAT_OK\nHEARTBEAT_OK\nBackup complete",
    expectedHasFinalOutput: true,
    expectedTruncated: true,
  },
  {
    label: "over-64KiB blank lines followed by header-only HEARTBEAT_OK table stay silent",
    script: 'process.stdout.write("\\n".repeat(70000) + "| HEARTBEAT_OK |\\n| --- |\\n");',
    outputMaxBytes: 64,
    expectedSummary: "| HEARTBEAT_OK |\n| --- |",
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label: "over-64KiB blank lines followed by visible table header stay eligible",
    script: 'process.stdout.write("\\n".repeat(70000) + "| Backup complete |\\n| --- |\\n");',
    outputMaxBytes: 64,
    expectedSummary: "| Backup complete |\n| --- |",
    expectedHasFinalOutput: true,
    expectedTruncated: true,
  },
  {
    label: "over-64KiB HEARTBEAT_OK lines immediately before HEARTBEAT_OK table stay silent",
    script:
      'process.stdout.write("HEARTBEAT_OK\\n".repeat(6000) + "| HEARTBEAT_OK |\\n| --- |\\n");',
    outputMaxBytes: 64,
    expectedSummary: "HEARTBEAT_OK\nHEARTBEAT_OK\nHEARTBEAT_OK\n| HEARTBEAT_OK |\n| --- |",
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label: "over-64KiB HEARTBEAT_OK Markdown table stays silent",
    script:
      'process.stdout.write("| HEARTBEAT_OK |\\n| --- |\\n" + "| HEARTBEAT_OK |\\n".repeat(6000));',
    outputMaxBytes: 64,
    expectedSummary: "ARTBEAT_OK |\n| HEARTBEAT_OK |\n| HEARTBEAT_OK |\n| HEARTBEAT_OK |",
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label: "over-64KiB HEARTBEAT_OK Markdown table ending in report row stays eligible",
    script:
      'process.stdout.write("| HEARTBEAT_OK |\\n| --- |\\n" + "| HEARTBEAT_OK |\\n".repeat(6000) + "| Backup complete |\\n");',
    outputMaxBytes: 64,
    expectedSummary: "BEAT_OK |\n| HEARTBEAT_OK |\n| HEARTBEAT_OK |\n| Backup complete |",
    expectedHasFinalOutput: true,
    expectedTruncated: true,
  },
  {
    label: "over-64KiB fenced block with blank lines and HEARTBEAT_OK stays silent",
    script: 'process.stdout.write("```txt\\n" + "\\n".repeat(70000) + "HEARTBEAT_OK\\n```\\n");',
    outputMaxBytes: 64,
    expectedSummary: "HEARTBEAT_OK\n```",
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label: "reference-style image separated by over-64KiB blank lines stays eligible",
    script:
      'process.stdout.write("[chart]: https://example.test/chart.png\\n" + "\\n".repeat(70000) + "![][chart]\\n");',
    outputMaxBytes: 64,
    expectedSummary: "![][chart]",
    expectedHasFinalOutput: true,
    expectedTruncated: true,
  },
  {
    label: "clipped forward reference link resolving to HEARTBEAT_OK stays silent",
    script:
      'process.stdout.write("[HEARTBEAT_OK][status]\\n\\n[status]: https://example.test/status\\n");',
    outputMaxBytes: 32,
    expectedSummary: "s]: https://example.test/status",
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label: "clipped forward reference link across 70KiB blank lines stays silent",
    script:
      'process.stdout.write("[HEARTBEAT_OK][status]\\n" + "\\n".repeat(70000) + "[status]: https://example.test/status\\n");',
    outputMaxBytes: 32,
    expectedSummary: "s]: https://example.test/status",
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label: "clipped forward reference link with visible label stays eligible",
    script:
      'process.stdout.write("[Backup complete][status]\\n\\n[status]: https://example.test/status\\n");',
    outputMaxBytes: 32,
    expectedSummary: "s]: https://example.test/status",
    expectedHasFinalOutput: true,
    expectedTruncated: true,
  },
  {
    label: "streamed over-256KiB forward reference link resolving to HEARTBEAT_OK stays silent",
    script:
      'process.stdout.write("[HEARTBEAT_OK][status]\\n\\n" + "HEARTBEAT_OK\\n".repeat(25000) + "\\n[status]: https://example.test/status\\n");',
    outputMaxBytes: 32,
    expectedSummary: "s]: https://example.test/status",
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label: "streamed over-256KiB multiline forward reference link stays silent",
    script:
      'process.stdout.write("[HEARTBEAT_OK][status]\\n\\n" + "HEARTBEAT_OK\\n".repeat(25000) + "\\n[status]:\\n  https://example.test/status\\n  \\"ok\\"\\n");',
    outputMaxBytes: 32,
    expectedSummary: 'ps://example.test/status\n  "ok"',
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label: "streamed over-256KiB forward reference link with visible label stays eligible",
    script:
      'process.stdout.write("[Backup complete][status]\\n\\n" + "HEARTBEAT_OK\\n".repeat(25000) + "\\n[status]: https://example.test/status\\n");',
    outputMaxBytes: 32,
    expectedSummary: "s]: https://example.test/status",
    expectedHasFinalOutput: true,
    expectedTruncated: true,
  },
  {
    label: "streamed over-256KiB unresolved reference link stays eligible",
    script:
      'process.stdout.write("[HEARTBEAT_OK][status]\\n\\n" + "HEARTBEAT_OK\\n".repeat(25000));',
    outputMaxBytes: 32,
    expectedSummary: "AT_OK\nHEARTBEAT_OK\nHEARTBEAT_OK",
    expectedHasFinalOutput: true,
    expectedTruncated: true,
  },
  {
    label: "streamed over-256KiB unsafe forward reference image stays silent",
    script:
      'process.stdout.write("![][bad]\\n\\n" + "HEARTBEAT_OK\\n".repeat(25000) + "\\n[bad]: javascript:alert(1)\\n");',
    outputMaxBytes: 32,
    expectedSummary: "_OK\n\n[bad]: javascript:alert(1)",
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label: "streamed over-256KiB renderable forward reference image stays eligible",
    script:
      'process.stdout.write("![][chart]\\n\\n" + "HEARTBEAT_OK\\n".repeat(25000) + "\\n[chart]: https://example.test/chart.png\\n");',
    outputMaxBytes: 32,
    expectedSummary: "https://example.test/chart.png",
    expectedHasFinalOutput: true,
    expectedTruncated: true,
  },
  {
    label: "streamed over-256KiB HEARTBEAT_OK Markdown table stays silent",
    script:
      'process.stdout.write("| HEARTBEAT_OK |\\n| --- |\\n" + "| HEARTBEAT_OK |\\n".repeat(25000));',
    outputMaxBytes: 64,
    expectedSummary: "ARTBEAT_OK |\n| HEARTBEAT_OK |\n| HEARTBEAT_OK |\n| HEARTBEAT_OK |",
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label: "streamed over-256KiB HEARTBEAT_OK Markdown table ending in report row stays eligible",
    script:
      'process.stdout.write("| HEARTBEAT_OK |\\n| --- |\\n" + "| HEARTBEAT_OK |\\n".repeat(25000) + "| Backup complete |\\n");',
    outputMaxBytes: 64,
    expectedSummary: "BEAT_OK |\n| HEARTBEAT_OK |\n| HEARTBEAT_OK |\n| Backup complete |",
    expectedHasFinalOutput: true,
    expectedTruncated: true,
  },
  {
    label: "clipped reasoning block followed by NO_REPLY stays silent",
    script:
      'process.stdout.write("<think>\\nBackup complete\\n\\nstill thinking\\n</think>\\n\\nNO_REPLY\\n");',
    outputMaxBytes: 32,
    expectedSummary: undefined,
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label:
      "clipped forward reference link with login URL preserves diagnostic while staying silent",
    script:
      'process.stdout.write("[HEARTBEAT_OK][auth]\\n\\n[auth]:\\n  https://example.test/login\\n");',
    outputMaxBytes: 32,
    expectedSummary: "]:\n  https://example.test/login",
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label:
      "clipped forward reference link with trailing spaces preserves action diagnostic while staying silent",
    script:
      'process.stdout.write("[HEARTBEAT_OK][auth]\\n\\n[auth]:\\n  https://example.test/login\\n" + " ".repeat(64));',
    outputMaxBytes: 32,
    expectedSummary: "action-required output preserved:\nhttps://example.test/login",
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label: "streamed over-256KiB forward reference link with login URL stays silent",
    script:
      'process.stdout.write("[HEARTBEAT_OK][auth]\\n\\n" + "HEARTBEAT_OK\\n".repeat(25000) + "\\n[auth]:\\n  https://example.test/login\\n" + " ".repeat(64));',
    outputMaxBytes: 32,
    expectedSummary: "action-required output preserved:\nhttps://example.test/login",
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label:
      "streamed over-256KiB quiet reference link stays silent when 64 other definitions precede its definition",
    script:
      'const defs = Array.from({ length: 64 }, (_, i) => `[d${i}]: https://example.test/${i}`).join("\\n"); process.stdout.write("[HEARTBEAT_OK][target]\\n\\n" + "HEARTBEAT_OK\\n".repeat(25000) + "\\n" + defs + "\\n[target]: https://example.test/target\\n");',
    outputMaxBytes: 32,
    expectedSummary: "t]: https://example.test/target",
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label:
      "streamed over-256KiB quiet backward reference link stays silent when 64 other definitions precede its definition",
    script:
      'const defs = Array.from({ length: 64 }, (_, i) => `[d${i}]: https://example.test/${i}`).join("\\n"); process.stdout.write(defs + "\\n[target]: https://example.test/target\\n\\n" + "HEARTBEAT_OK\\n".repeat(25000) + "\\n[HEARTBEAT_OK][target]\\n");',
    outputMaxBytes: 32,
    expectedSummary: "BEAT_OK\n\n[HEARTBEAT_OK][target]",
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label:
      "streamed over-256KiB quiet reference link stays silent when link-reference byte cap overflows",
    script:
      'const defs = Array.from({ length: 12 }, (_, i) => `[d${i}]: https://example.test/${"a".repeat(1600)}-${i}`).join("\\n"); process.stdout.write("[HEARTBEAT_OK][target]\\n\\n" + "HEARTBEAT_OK\\n".repeat(25000) + "\\n" + defs + "\\n[target]: https://example.test/target\\n");',
    outputMaxBytes: 32,
    expectedSummary: "t]: https://example.test/target",
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label:
      "streamed over-256KiB quiet document stays silent when distinct reference blocks exceed pending buffer",
    script:
      'const refs = Array.from({ length: 70 }, (_, i) => `[HEARTBEAT_OK][r${i}]`).join("\\n\\n"); const defs = Array.from({ length: 70 }, (_, i) => `[r${i}]: https://example.test/${i}`).join("\\n"); process.stdout.write(refs + "\\n\\n" + "HEARTBEAT_OK\\n".repeat(25000) + "\\n" + defs + "\\n");',
    outputMaxBytes: 32,
    expectedSummary: "[r69]: https://example.test/69",
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label:
      "streamed over-256KiB quiet reference link stays silent when a link definition exceeds the streaming line cap",
    script:
      'process.stdout.write("[HEARTBEAT_OK][long]\\n\\n" + "HEARTBEAT_OK\\n".repeat(25000) + "\\n[long]: https://example.test/" + "a".repeat(9000) + "\\n");',
    outputMaxBytes: 32,
    expectedSummary: "a".repeat(31),
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label:
      "streamed over-256KiB bracketed real report remains eligible even when 65 link definitions overflow",
    script:
      'const defs = Array.from({ length: 65 }, (_, i) => `[d${i}]: https://example.test/${i}`).join("\\n"); process.stdout.write("[2026-12-30] Backup complete\\n\\n" + "HEARTBEAT_OK\\n".repeat(25000) + "\\n" + defs + "\\n");',
    outputMaxBytes: 32,
    expectedSummary: "[d64]: https://example.test/64",
    expectedHasFinalOutput: true,
    expectedTruncated: true,
  },
  {
    label:
      "streamed over-256KiB captured renderable image remains eligible even when later link definitions overflow",
    script:
      'const defs = Array.from({ length: 65 }, (_, i) => `[d${i}]: https://example.test/${i}`).join("\\n"); process.stdout.write("[chart]: https://example.test/chart.png\\n\\n![][chart]\\n\\n" + "HEARTBEAT_OK\\n".repeat(25000) + "\\n" + defs + "\\n");',
    outputMaxBytes: 32,
    expectedSummary: "[d64]: https://example.test/64",
    expectedHasFinalOutput: true,
    expectedTruncated: true,
  },
  {
    label: "directive-only reply_to_current stdout stays silent",
    script: 'process.stdout.write("[[reply_to_current]]\\n");',
    expectedSummary: "[[reply_to_current]]",
    expectedHasFinalOutput: false,
  },
  {
    label: "directive-only audio_as_voice with HEARTBEAT_OK stays silent",
    script: 'process.stdout.write("[[audio_as_voice]]\\nHEARTBEAT_OK\\n");',
    expectedSummary: "[[audio_as_voice]]\nHEARTBEAT_OK",
    expectedHasFinalOutput: false,
  },
  {
    label: "fenced reply_to_current directive remains eligible as literal code",
    script: 'process.stdout.write("```txt\\n[[reply_to_current]]\\n```\\n");',
    expectedSummary: "```txt\n[[reply_to_current]]\n```",
    expectedHasFinalOutput: true,
  },
  {
    label: "MEDIA directive stdout remains eligible",
    script: 'process.stdout.write("MEDIA:https://example.test/chart.png\\n");',
    expectedSummary: "MEDIA:https://example.test/chart.png",
    expectedHasFinalOutput: true,
  },
  {
    label: "clipped whitespace followed by reply_to_current stays silent",
    script: 'process.stdout.write(" ".repeat(128) + "\\n[[reply_to_current]]\\n");',
    outputMaxBytes: 24,
    expectedSummary: "[[reply_to_current]]",
    expectedHasFinalOutput: false,
    expectedTruncated: true,
  },
  {
    label: "clipped report followed by padding and reply_to_current stays eligible",
    script:
      'process.stdout.write("Backup complete\\n" + " ".repeat(128) + "\\n[[reply_to_current]]\\n");',
    outputMaxBytes: 24,
    expectedSummary: "[[reply_to_current]]",
    expectedHasFinalOutput: true,
    expectedTruncated: true,
  },
  {
    label: "clipped action-critical stdout line followed by whitespace stays eligible",
    script:
      'process.stdout.write("Visit https://example.com/device and enter code ABCD-EFGH\\n" + " ".repeat(128));',
    outputMaxBytes: 24,
    expectedSummary:
      "action-required output preserved:\nVisit https://example.com/device and enter code ABCD-EFGH",
    expectedHasFinalOutput: true,
    expectedTruncated: true,
  },
])(
  "classifies raw command streams before display labeling: $label",
  async ({
    script,
    outputMaxBytes,
    expectedSummary,
    expectedHasFinalOutput,
    expectedTruncated,
  }) => {
    const result = await runNode(script, { timeoutSeconds: 5, outputMaxBytes }, 321);
    expectOutcome(result, {
      status: "ok",
      summary: expectedSummary,
      hasFinalOutput: expectedHasFinalOutput,
    });
    if (expectedTruncated !== undefined) {
      expect(result.diagnostics?.entries[0]).toMatchObject({
        ts: 321,
        source: "exec",
        severity: "info",
        exitCode: 0,
        truncated: expectedTruncated,
      });
    }
  },
);

it.each([
  {
    script: `
      if (process.platform === "linux") {
        require("node:child_process").spawn("sleep", ["20"], { stdio: "inherit" }).unref();
      }
      process.stderr.write("bad thing");
      process.exit(7);
    `,
    options: { timeoutSeconds: 5 },
    expected: {
      error: "command exited with code 7",
      errorClassification: { kind: "permanent", recovery: "schedule" },
      failureNotificationDetail: { kind: "command-exit", exitCode: 7 },
      summary: "bad thing",
    },
    diagnostic: { exitCode: 7 },
  },
  {
    script: "setInterval(() => {}, 1000)",
    options: { timeoutSeconds: 5, noOutputTimeoutSeconds: 0.05 },
    expected: {
      error: "command produced no output before noOutputTimeoutSeconds",
      errorClassification: { kind: "reason", reason: "timeout" },
      failureNotificationDetail: { kind: "command-timeout", mode: "no-output" },
    },
  },
  {
    script: "process.stdout.write('should not run')",
    options: { timeoutSeconds: 5 },
    abort: true,
    expected: { error: "command stopped" },
  },
])(
  "reports command failure: $expected.error",
  async ({ script, options, abort, expected, diagnostic }) => {
    const controller = new AbortController();
    if (abort) {
      controller.abort();
    }
    const result = await runNode(script, options, 456, controller.signal);
    expectOutcome(result, {
      status: "error",
      summary: undefined,
      errorClassification: undefined,
      failureNotificationDetail: undefined,
      ...expected,
    });
    expect(result.diagnostics?.entries[0]).toMatchObject({
      ts: 456,
      source: "exec",
      severity: "error",
      ...diagnostic,
    });
  },
);

function mockUncertainCleanupAfter(
  result: Pick<SpawnResult, "code" | "termination"> &
    Partial<Pick<SpawnResult, "stdout" | "stderr">>,
) {
  return vi.spyOn(processExecution, "runCommandWithTimeout").mockImplementation(async () => {
    execSpawn.retainCommandProcessCleanup(Promise.resolve("uncertain"));
    return makeSpawnResult({
      killed: result.termination === "timeout",
      cleanup: "uncertain",
      ...result,
    });
  });
}

it("keeps a nonzero exit terminal when cleanup is uncertain", async () => {
  const runCommand = mockUncertainCleanupAfter({ code: 7, termination: "exit" });
  onTestFinished(() => runCommand.mockRestore());
  const result = await runCronCommandJob({ job: makeCommandJob({ argv: ["command"] }) });
  expect(result.errorClassification).toEqual({ kind: "permanent" });
  expect(result.failureNotificationDetail).toEqual({ kind: "command-exit", exitCode: 7 });
});

it.each([
  ["keeps a timeout terminal and records the later uncertain cleanup", true],
  ["preserves clean-exit output and backup custody when later cleanup is uncertain", false],
] as const)("%s", async (_name, timeout) => {
  const custody = timeout ? undefined : captureCustody();
  const runCommand = mockUncertainCleanupAfter(
    timeout
      ? { code: 124, termination: "timeout" }
      : {
          code: 0,
          termination: "exit",
          stdout: "Backup created",
          stderr: "Backup verification completed",
        },
  );
  const job = timeout
    ? makeCommandJob({ argv: ["sleep", "60"], timeoutSeconds: 1 })
    : makeCommandJob({ argv: [...SCHEDULED_BACKUP_COMMAND] });
  if (!timeout) {
    job.declarationKey = SCHEDULED_BACKUP_DECLARATION_KEY;
  }
  try {
    const result = await runCronCommandJob({ job, nowMs: () => 789 });
    expect(result).toMatchObject(
      timeout
        ? {
            status: "error",
            error: "command timed out",
            errorClassification: { kind: "reason", reason: "timeout" },
            failureNotificationDetail: { kind: "command-timeout", mode: "wall-clock" },
          }
        : {
            status: "error",
            error: "Command cleanup could not confirm that owned work stopped",
            errorClassification: { kind: "permanent" },
            summary: "stdout:\nBackup created\n\nstderr:\nBackup verification completed",
          },
    );
    expect(result.diagnostics?.entries).toHaveLength(2);
    for (const entry of result.diagnostics?.entries ?? []) {
      expect(entry).toMatchObject({
        source: "exec",
        severity: "error",
        exitCode: timeout ? 124 : 0,
      });
    }
    expect(result.diagnostics?.entries[1]?.message).toContain(
      "Command cleanup could not confirm that owned work stopped",
    );
    if (!timeout) {
      expect(result.failureNotificationDetail).toBeUndefined();
      expect(result.diagnostics?.summary).toBe(result.summary);
      expect(readLifecycleWriteCustody()).toEqual([{ phase: "backup", count: 1 }]);
    }
  } finally {
    custody?.release();
    custody?.restore();
    runCommand.mockRestore();
  }
});

it.each(["missing", "transient"])("classifies %s command start failures", async (mode) => {
  const runCommand =
    mode === "transient"
      ? vi
          .spyOn(processExecution, "runCommandWithTimeout")
          .mockRejectedValueOnce(Object.assign(new Error("spawn EAGAIN"), { code: "EAGAIN" }))
      : undefined;
  try {
    const result = await runCronCommandJob({
      job: makeCommandJob({
        argv: [mode === "missing" ? "openclaw-command-that-does-not-exist" : process.execPath],
        timeoutSeconds: 5,
      }),
    });
    expectOutcome(result, {
      status: "error",
      failureNotificationDetail: undefined,
      errorClassification:
        mode === "missing" ? { kind: "permanent", recovery: "enable" } : undefined,
    });
    if (mode === "transient") {
      expect(result.error).toBe("spawn EAGAIN");
    }
  } finally {
    runCommand?.mockRestore();
  }
});

it.runIf(process.platform === "win32")(
  "runs a quoted Windows shell command through cmd.exe",
  async () => {
    const command = `"${process.execPath}" -e "process.stdout.write('quoted ok')"`;
    const result = await runCronCommandJob({
      job: makeCommandJob({
        argv: buildCronCommandShellArgv(command, "win32"),
        timeoutSeconds: 10,
      }),
    });
    expectOutcome(result, { status: "ok", summary: "quoted ok" });
  },
);
