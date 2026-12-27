import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";
import type { GatewayClient } from "../../src/gateway/client.ts";
import type { StressInput } from "./team-shape-restart-report.ts";

export type RestartAuditSnapshot = {
  stage: string;
  at: number;
  healthMs?: number;
  activity?: unknown;
  executions?: unknown[];
  metrics?: string[];
  completedAt?: number;
  errors?: { probe: string; message: string }[];
};

export async function captureRestartAudit({
  stage,
  signal,
  client,
  instance,
  inputs,
  errors,
  auditSnapshots,
}: {
  stage: string;
  signal: AbortSignal;
  client: Pick<GatewayClient, "request">;
  instance: { port: number; gatewayToken: string };
  inputs: readonly Pick<StressInput, "ack">[];
  errors: string[];
  auditSnapshots: RestartAuditSnapshot[];
}) {
  signal.throwIfAborted();
  const sample: RestartAuditSnapshot = { stage, at: Date.now() };
  auditSnapshots.push(sample);
  const probe = async (name: string, read: () => Promise<void>) => {
    signal.throwIfAborted();
    try {
      await read();
    } catch (error) {
      if (signal.aborted) {
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      (sample.errors ??= []).push({ probe: name, message });
      errors.push(`audit evidence ${stage}/${name}: ${message}`);
    }
  };
  const metricsProbe = probe("metrics", async () => {
    const response = await fetch(`http://127.0.0.1:${instance.port}/api/diagnostics/prometheus`, {
      headers: { authorization: `Bearer ${instance.gatewayToken}` },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (!response.ok) {
      throw new Error(`Audit metrics scrape returned HTTP ${response.status}`);
    }
    sample.metrics = (await response.text())
      .split("\n")
      .filter((line) =>
        /^openclaw_(audit_|diagnostic_async_queue_|telemetry_exporter_)/u.test(line),
      );
  });
  try {
    await probe("health", async () => {
      const began = performance.now();
      await client.request("health", {}, { signal });
      sample.healthMs = performance.now() - began;
    });
    await probe("activity", async () => {
      sample.activity = await client.request("audit.activity.list", { limit: 200 }, { signal });
    });
    const runIds = [
      ...new Set(
        inputs.flatMap(({ ack }) =>
          isRecord(ack) && typeof ack.runId === "string" ? [ack.runId] : [],
        ),
      ),
    ].slice(-8);
    const executions: unknown[] = [];
    sample.executions = executions;
    for (const runId of runIds) {
      await probe("execution", async () => {
        executions.push(await client.request("audit.run.inspect", { runId }, { signal }));
      });
    }
  } finally {
    await metricsProbe;
  }
  signal.throwIfAborted();
  sample.completedAt = Date.now();
}
