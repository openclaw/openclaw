import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { startLocalOtlpReceiver } from "../../test/e2e/qa-lab/runtime/otel-test-support.js";
import { waitForDiagnosticEventsDrained } from "../infra/diagnostic-events.js";
import { logMessageDispatchStarted, logMessageProcessed } from "../logging/diagnostic.js";
import type {
  OpenClawPluginService,
  OpenClawPluginServiceContext,
} from "../plugins/plugin-registration.types.js";
import { createExporterDiagnosticsForTest } from "../plugins/service-diagnostics.test-support.js";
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
            metrics: false,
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
    const cron = new CronService(
      cronTestDeps({
        storePath: state.statePath("cron", "jobs.json"),
        defaultAgentId: "main",
        cronEnabled: false,
        runCommandJob: runCronCommandJob,
        admitScheduledOccurrence: async () => TEST_SCHEDULED_OCCURRENCE,
        enqueueSessionEvent: async () => {
          logMessageDispatchStarted({ channel: "webchat", source: "replyResolver" });
          logMessageProcessed({ channel: "webchat", outcome: "completed", durationMs: 1 });
          return { ok: true };
        },
        runScriptJob: async (request) => {
          const result = await scripts.executePayload(request);
          return result.kind === "error"
            ? { status: "error", error: result.error }
            : { status: "ok" };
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
      const script = await cron.add(
        cronTestInput({
          displayName: "Read report",
          payload: {
            kind: "script",
            toolsAllow: ["read"],
            script: 'await read({path: "report.txt"}); return {};',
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
      await waitForDiagnosticEventsDrained();
    } finally {
      await service.stop?.(ctx);
    }
    const spans = receiver.capturedSpans;
    const attempts = spans.filter((span) => span.name === "openclaw.cron.run");
    expect(attempts).toHaveLength(3);
    expect(new Set(attempts.map((span) => span.traceId)).size).toBe(3);
    expect(receiver.capturedBodyText.traces?.join("")).not.toMatch(
      /private-(command|name|content)/,
    );
    const read = attempts.find(
      (span) => span.attributes["openclaw.cron.job_name"] === "Read report",
    );
    expect(read?.spanId).toBeTruthy();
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
