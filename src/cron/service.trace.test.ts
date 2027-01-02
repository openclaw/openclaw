import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { startLocalOtlpReceiver } from "../../test/e2e/qa-lab/runtime/otel-test-support.js";
import {
  emitDiagnosticEventWithTrustedTraceContext,
  onDiagnosticEvent,
  onInternalDiagnosticEvent,
  waitForDiagnosticEventsDrained,
} from "../infra/diagnostic-events.js";
import { runWithBackgroundCompletionTrace } from "../infra/diagnostic-trace-propagation.js";
import { logMessageDispatchStarted, logMessageProcessed } from "../logging/diagnostic.js";
import type {
  OpenClawPluginService,
  OpenClawPluginServiceContext,
} from "../plugins/plugin-registration.types.js";
import { createExporterDiagnosticsForTest } from "../plugins/service-diagnostics.test-support.js";
import * as commandExec from "../process/exec.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { runCronCommandJob } from "./command-runner.js";
import { TEST_SCHEDULED_OCCURRENCE } from "./scheduled-occurrence.test-support.js";
import { cronTestDeps, cronTestInput } from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import { createCronScriptRuntime } from "./trigger-script.js";

it("exports each command and script tool under its own cron attempt", async () => {
  await withOpenClawTestState({ label: "cron-trace" }, async (state) => {
    const { createDiagnosticsOtelService } = await loadBundledPluginFacade<{
      createDiagnosticsOtelService: () => OpenClawPluginService;
    }>({ pluginId: "diagnostics-otel", artifactBasename: "runtime-api.ts" });
    await using cleanup = new AsyncDisposableStack();
    const sdkExec: number[] = [];
    const internalExec: number[] = [];
    cleanup.defer(
      onDiagnosticEvent((event) => {
        if (event.type === "exec.process.completed") {
          sdkExec.push(event.durationMs);
        }
      }),
    );
    cleanup.defer(
      onInternalDiagnosticEvent((event) => {
        if (event.type === "exec.process.completed") {
          internalExec.push(event.durationMs);
        }
      }),
    );
    emitDiagnosticEventWithTrustedTraceContext({
      type: "exec.process.completed",
      target: "host",
      mode: "child",
      outcome: "completed",
      durationMs: 17,
      commandLength: 8,
    });
    await waitForDiagnosticEventsDrained();
    const receiver = startLocalOtlpReceiver(["private-command", "private-name"]);
    const port = await receiver.listen();
    cleanup.defer(() => receiver.close());
    const { diagnostics, lease } = createExporterDiagnosticsForTest("diagnostics-otel");
    cleanup.defer(() => lease.revoke());
    const service = createDiagnosticsOtelService();
    const ctx: OpenClawPluginServiceContext = {
      stateDir: state.stateDir,
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      internalDiagnostics: diagnostics,
      config: {
        diagnostics: {
          enabled: true,
          otel: {
            enabled: true,
            traces: true,
            logs: false,
            metrics: true,
            protocol: "http/protobuf",
            endpoint: "http://127.0.0.1:" + port,
          },
        },
      },
    };
    await service.start(ctx);
    await writeFile(join(state.workspaceDir, "report.txt"), "private-content");
    const scripts = createCronScriptRuntime({
      config: {
        diagnostics: { enabled: true },
        agents: { defaults: { workspace: state.workspaceDir } },
      },
    });
    let rejectAlert: (() => Promise<void>) | undefined;
    const noticeDispatched = Promise.withResolvers<void>();
    const repair = vi.fn(async () => {
      logMessageDispatchStarted({ channel: "webchat", source: "replyResolver" });
      logMessageProcessed({ channel: "webchat", outcome: "completed", durationMs: 1 });
    });
    const cron = new CronService(
      cronTestDeps({
        storePath: state.statePath("cron", "jobs.json"),
        defaultAgentId: "main",
        cronEnabled: false,
        isExecutionIdle: () => false,
        runCommandJob: (params) => {
          if (params.job.displayName !== "Watchdog") {
            return runCronCommandJob(params);
          }
          const timeout = new Error("deadline");
          timeout.name = "TimeoutError";
          return runCronCommandJob({ ...params, abortSignal: AbortSignal.abort(timeout) });
        },
        admitScheduledOccurrence: async () => TEST_SCHEDULED_OCCURRENCE,
        evaluateCronTrigger: scripts.evaluateTrigger,
        runCronFailureRepair: repair,
        sendCronFailureAlert: async ({ onDeliverySettled }) => {
          rejectAlert = async () => {
            await onDeliverySettled({
              delivered: false,
              status: "not-delivered",
              error: "offline",
            });
          };
        },
        captureSessionEventTarget: async () => ({
          agentId: "main",
          sessionKey: "agent:main:main",
          sessionId: "script-wake",
          generation: "original",
        }),
        enqueueSessionEvent: async (_text, options) => {
          if (options?.jobId) {
            await evictRetainedContexts();
          }
          logMessageDispatchStarted({ channel: "webchat", source: "replyResolver" });
          logMessageProcessed({ channel: "webchat", outcome: "completed", durationMs: 1 });
          if (options?.jobId) {
            noticeDispatched.resolve();
          }
          return { ok: true };
        },
        runScriptJob: async (request) => {
          const result = await scripts.executePayload(request);
          return result.kind === "error"
            ? { status: "error", error: result.error }
            : { status: "ok", wake: result.wake };
        },
      }),
    );
    cleanup.defer(() => cron.stop());
    const jobs = [];
    try {
      for (const code of [0, 7]) {
        const job = await cron.add(
          cronTestInput({
            name: "private-name",
            displayName: code ? undefined : "Weekly report",
            failureAlert: { after: 1 },
            payload: {
              kind: "command",
              argv: [process.execPath, "-e", "process.exit(" + code + ")", "private-command"],
            },
            delivery: { mode: "none" },
          }),
        );
        await expect(cron.run(job.id, "force")).resolves.toMatchObject({ ran: true });
        expect(cron.getJob(job.id)?.state.lastRunStatus).toBe(code ? "error" : "ok");
        jobs.push({ id: job.id, code });
      }
      expect(rejectAlert).toBeDefined();
      await evictRetainedContexts();
      await rejectAlert?.();
      await noticeDispatched.promise;
      const quiet = await cron.add(
        cronTestInput({
          displayName: "Quiet monitor",
          agentId: "main",
          wakeMode: "now",
          owner: { agentId: "main", sessionKey: "agent:main:dashboard:monitor" },
          failureAlert: { after: 1 },
          trigger: {
            script: 'return {fire:false,checks:[{id:"reader",requestRepair:"Reader stopped"}]};',
          },
          delivery: { mode: "none" },
        }),
        { scheduledToolPolicy: { version: 1, mode: "trusted" } },
      );
      await cron.run(quiet.id, "force");
      expect(repair, cron.getJob(quiet.id)?.state.lastError).toHaveBeenCalledOnce();
      expect(cron.getJob(quiet.id)?.state.lastRunAtMs).toBeUndefined();
      const script = await cron.add(
        cronTestInput({
          displayName: "Read report",
          payload: {
            kind: "script",
            toolsAllow: ["read"],
            script: 'await read({path: "report.txt"}); return {wake: "now"};',
          },
          delivery: { mode: "none" },
        }),
        { scheduledToolPolicy: { version: 1, mode: "trusted" } },
      );
      await expect(cron.run(script.id, "force")).resolves.toMatchObject({ ran: true });
      expect(
        cron.getJob(script.id)?.state.lastRunStatus,
        cron.getJob(script.id)?.state.lastError,
      ).toBe("ok");
      const idle = await cron.add(
        cronTestInput({
          displayName: "Idle only",
          idleOnly: true,
          schedule: { kind: "at", at: new Date(Date.now() + 60_000).toISOString() },
          payload: { kind: "command", argv: [process.execPath, "-v"] },
          delivery: { mode: "none" },
        }),
      );
      await cron.run(idle.id, "force");
      expect(cron.getJob(idle.id)?.enabled).toBe(true);
      const watchdog = await cron.add(
        cronTestInput({
          displayName: "Watchdog",
          payload: { kind: "command", argv: [process.execPath, "-v"] },
          delivery: { mode: "none" },
        }),
      );
      using launch = vi.spyOn(commandExec, "runCommandWithTimeout").mockResolvedValueOnce({
        code: null,
        signal: "SIGTERM",
        killed: true,
        termination: "signal",
        stdout: "",
        stderr: "",
      });
      await cron.run(watchdog.id, "force");
      expect(launch).toHaveBeenCalledOnce();
      expect(cron.getJob(watchdog.id)?.state.lastError).toBe("command timed out");
      await waitForDiagnosticEventsDrained();
    } finally {
      await service.stop?.(ctx);
    }
    const spans = receiver.capturedSpans;
    expect.soft(sdkExec).toEqual([17]);
    expect.soft(internalExec).toEqual([17]);
    const metrics = receiver.capturedMetrics.map((metric) => metric.name);
    expect(metrics).toContain("openclaw.tool.execution.duration_ms");
    expect(metrics).not.toContain("openclaw.exec.duration_ms");
    expect(receiver.capturedBodyText.metrics?.join("")).not.toMatch(
      /openclaw[.]cron[.]job_(id|name)/,
    );
    const attempts = spans.filter((span) => span.name === "openclaw.cron.run");
    expect(attempts).toHaveLength(6);
    expect(new Set(attempts.map((span) => span.traceId)).size).toBe(6);
    const monitor = attempts.find(
      (s) => s.attributes["openclaw.cron.job_name"] === "Quiet monitor",
    );
    expect(monitor?.spanId).toBeTruthy();
    expect(monitor?.statusCode).not.toBe(2);
    const checks = spans.filter((s) => s.name === "openclaw.cron.check");
    expect(checks).toMatchObject([
      {
        traceId: monitor?.traceId,
        parentSpanId: monitor?.spanId,
        statusCode: 2,
        attributes: { "openclaw.cron.job_id": monitor?.attributes["openclaw.cron.job_id"] },
      },
    ]);
    expect(
      spans.filter(
        (s) => s.name === "openclaw.message.processed" && s.traceId === monitor?.traceId,
      ),
    ).toMatchObject([{ parentSpanId: checks[0]?.spanId }]);
    const idle = attempts.find((s) => s.attributes["openclaw.cron.job_name"] === "Idle only");
    expect.soft(idle?.statusCode).not.toBe(2);
    expect.soft(idle?.attributes["openclaw.outcome"]).toBe("deferred");
    expect
      .soft(spans.some((s) => s.parentSpanId === idle?.spanId && s.name === "openclaw.exec"))
      .toBe(false);
    const watchdog = attempts.find((s) => s.attributes["openclaw.cron.job_name"] === "Watchdog");
    const interrupted = spans.find(
      (s) => s.parentSpanId === watchdog?.spanId && s.name === "openclaw.exec",
    );
    expect.soft(interrupted?.attributes["openclaw.exec.timed_out"]).toBe(true);
    expect(receiver.capturedBodyText.traces?.join("")).not.toMatch(
      /private-(command|name|content)/,
    );
    const read = attempts.find(
      (span) => span.attributes["openclaw.cron.job_name"] === "Read report",
    );
    expect(read?.spanId).toBeTruthy();
    expect
      .soft(
        spans.filter((s) => s.name === "openclaw.message.processed" && s.traceId === read?.traceId),
      )
      .toMatchObject([{ parentSpanId: read?.spanId }]);
    expect(spans.filter((span) => span.name === "openclaw.tool.execution")).toMatchObject([
      { traceId: read?.traceId, parentSpanId: read?.spanId },
    ]);
    for (const { id, code } of jobs) {
      const attempt = attempts.find((span) => span.attributes["openclaw.cron.job_id"] === id);
      expect(attempt?.spanId).toBeTruthy();
      expect(attempt?.attributes["openclaw.cron.job_name"]).toBe(
        code ? undefined : "Weekly report",
      );
      expect(attempt?.statusCode === 2).toBe(code !== 0);
      const notices = spans.filter(
        (span) => span.name === "openclaw.message.processed" && span.traceId === attempt?.traceId,
      );
      expect(notices.map((span) => span.parentSpanId)).toEqual(code ? [attempt?.spanId] : []);
      expect(
        spans.filter(
          (span) => span.parentSpanId === attempt?.spanId && span.name === "openclaw.exec",
        ),
      ).toMatchObject([
        { traceId: attempt?.traceId, attributes: { "openclaw.exec.exit_code": code } },
      ]);
    }
  });
});

async function evictRetainedContexts() {
  for (let count = 0; count < 1025; count++) {
    await runWithBackgroundCompletionTrace("session-observer", async () => undefined);
  }
}
