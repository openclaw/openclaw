import type { AcpxRuntime, AcpRuntimeDoctorReport } from "acpx/runtime";
import { spawnRetainedProcess } from "openclaw/plugin-sdk/process-runtime";

type AcpxRuntimeProbeParams = {
  getAgent: () => string;
  createRuntime: (
    agent: string,
    launchProcess: typeof spawnRetainedProcess,
  ) => Pick<AcpxRuntime, "doctor" | "shutdown">;
  assertRunning: () => void;
  runWithLease: (
    agent: string,
    run: () => Promise<AcpRuntimeDoctorReport>,
  ) => Promise<AcpRuntimeDoctorReport>;
};

export class AcpxRuntimeProbe {
  private tail: Promise<unknown> = Promise.resolve();
  private health?: { agent: string; ok: boolean };

  constructor(private readonly params: AcpxRuntimeProbeParams) {}

  isHealthy(): boolean {
    return (
      this.health !== undefined && (this.health.agent !== this.params.getAgent() || this.health.ok)
    );
  }

  async doctor(): Promise<AcpRuntimeDoctorReport> {
    const probe = this.tail.then(async () => {
      this.params.assertRunning();
      const agent = this.params.getAgent();
      let refused = false;
      const runtime = this.params.createRuntime(agent, (...args) => {
        refused = false;
        const child = spawnRetainedProcess(...args);
        child.once("error", (error: NodeJS.ErrnoException) => {
          refused = child.pid === undefined && error.code === "ERR_SPAWN_BROKER_UNAVAILABLE";
        });
        return child;
      });
      try {
        const report = await this.params.runWithLease(agent, () => runtime.doctor());
        if (report.ok || !refused) {
          this.health = { agent, ok: report.ok };
        } else {
          this.health ??= { agent, ok: true };
        }
        return report;
      } finally {
        await runtime.shutdown();
      }
    });
    this.tail = probe.catch(() => {});
    return await probe;
  }

  async shutdown(): Promise<void> {
    this.health = undefined;
    await this.tail;
  }
}
