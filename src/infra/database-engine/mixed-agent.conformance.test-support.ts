import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import { Client } from "pg";
import { afterAll, beforeAll, beforeEach, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { resetConfigRuntimeState } from "../../config/runtime-snapshot.js";
import { installGatewayDatabaseEngine } from "../../gateway/server-database-engine.js";
import { closeOpenClawAgentDatabases } from "../../state/openclaw-agent-db-lifecycle.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import {
  areDiagnosticsEnabledForProcess,
  registerDiagnosticExporterListener,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
  type DiagnosticExporterPrivateData,
} from "../diagnostic-events.js";
import { markTrustedOtelDiagnosticListener } from "../diagnostic-otel-listener-provenance.js";
import type { DiagnosticWorkerRequestFields } from "../diagnostic-process-types.js";
import {
  createDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "../diagnostic-trace-context.js";
import { registerDiagnosticTracePropagationBridge } from "../diagnostic-trace-propagation.js";
import { withEngineStoreAdmission } from "./admission-scope.js";
import { resetDatabaseEngineSelectionForTest } from "./context.test-support.js";
import type { DatabaseEngineId } from "./types.js";

const configured: unknown = getEnvironmentData("openclaw.test.state.conformance.connection");
export async function traceWrites(run: (sample: () => void) => Promise<void>, prefix = "session.") {
  const enabled = areDiagnosticsEnabledForProcess();
  setDiagnosticsEnabledForProcess(true);
  const trace = createDiagnosticTraceContext();
  const events: {
    request: string;
    spanId: string | undefined;
    timing: DiagnosticWorkerRequestFields["timing"];
    owner: DiagnosticExporterPrivateData["workerDatabase"];
    postgres: DiagnosticExporterPrivateData["postgres"];
  }[] = [];
  const stop = registerDiagnosticExporterListener(
    markTrustedOtelDiagnosticListener((event, _metadata, data: DiagnosticExporterPrivateData) => {
      if (
        event.type === "worker.request" &&
        event.phase === "completed" &&
        event.trace?.traceId === trace.traceId &&
        event.requestClass.startsWith(prefix)
      ) {
        events.push({
          request: event.requestClass,
          spanId: event.trace.spanId,
          timing: event.timing,
          owner: data.workerDatabase,
          postgres: data.postgres,
        });
      }
    }),
    { include: ["worker.request"] },
  );
  let sampled = false;
  const unregister = registerDiagnosticTracePropagationBridge({
    resolveTraceContext: () => (sampled ? trace : undefined),
  });
  try {
    await runWithDiagnosticTraceContext(trace, () =>
      run(() => {
        sampled = true;
      }),
    );
    await waitForDiagnosticEventsDrained();
    return events;
  } finally {
    unregister();
    stop();
    setDiagnosticsEnabledForProcess(enabled);
  }
}

export const mixedAgentConnection = typeof configured === "string" ? configured : undefined;
export const mixedAgentPairs = [
  { stateEngine: "sqlite", agentEngine: "sqlite" },
  { stateEngine: "postgres", agentEngine: "postgres" },
  { stateEngine: "postgres", agentEngine: "sqlite" },
  { stateEngine: "sqlite", agentEngine: "postgres" },
] as const;

export function useMixedAgentPair(stateEngine: DatabaseEngineId, agentEngine: DatabaseEngineId) {
  let root: string;
  const prefix = `mixed_agent_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const dirs = useAutoCleanupTempDirTracker((cleanup) =>
    afterAll(async () => {
      try {
        withEngineStoreAdmission(() => closeOpenClawAgentDatabases(root));
        await cleanupSessionStateForTest({ stateDir: root });
        if (mixedAgentConnection) {
          const client = new Client({ connectionString: mixedAgentConnection });
          await client.connect();
          try {
            const schemas = await client.query<{ nspname: string }>(
              "SELECT nspname FROM pg_namespace WHERE left(nspname, $1) = $2",
              [prefix.length + 1, `${prefix}_`],
            );
            for (const { nspname } of schemas.rows) {
              await client.query(`DROP SCHEMA "${nspname.replaceAll('"', '""')}" CASCADE`);
            }
          } finally {
            await client.end();
          }
        }
      } finally {
        resetDatabaseEngineSelectionForTest();
        resetConfigRuntimeState();
        vi.unstubAllEnvs();
        cleanup();
      }
    }),
  );
  beforeAll(async () => {
    root = dirs.make("mixed-agent-pair-");
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
    fs.writeFileSync(
      process.env.OPENCLAW_CONFIG_PATH!,
      JSON.stringify(
        stateEngine === "postgres" || agentEngine === "postgres"
          ? {
              database: {
                engine: "sqlite",
                families: { state: { engine: stateEngine }, agent: { engine: agentEngine } },
                postgres: { connection: mixedAgentConnection!, schemaPrefix: prefix },
              },
            }
          : {},
      ),
    );
    resetDatabaseEngineSelectionForTest();
    resetConfigRuntimeState();
    await installGatewayDatabaseEngine();
  });
  beforeEach(() => {
    vi.stubEnv("OPENCLAW_STATE_DIR", root);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(root, "openclaw.json"));
  });
  return {
    get root() {
      return root;
    },
  };
}
