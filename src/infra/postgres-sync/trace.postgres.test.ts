import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { withDatabaseEngineSelection } from "../database-engine/context.js";
import { resolveDatabaseFamilyEngines } from "../database-engine/registry.js";
import {
  areDiagnosticsEnabledForProcess,
  onTrustedInternalDiagnosticEvent,
  registerDiagnosticExporterListener,
  type DiagnosticExporterPrivateData,
  setDiagnosticsEnabledForProcess,
  waitForDiagnosticEventsDrained,
  type DiagnosticEventPrivateData,
} from "../diagnostic-events.js";
import { markTrustedOtelDiagnosticListener } from "../diagnostic-otel-listener-provenance.js";
import {
  createDiagnosticTraceContext,
  runWithDiagnosticTraceContext,
} from "../diagnostic-trace-context.js";
import { registerDiagnosticTracePropagationBridge } from "../diagnostic-trace-propagation.js";
import { SqliteWorkerBroker } from "../sqlite-worker-broker.js";
import { usePostgresTestHarness } from "./postgres.test-support.js";
import type { TraceOperations } from "./trace.worker.test-support.js";

const { connection, prefix, directories, client } = usePostgresTestHarness("trace");

it.skipIf(!connection)(
  "attributes only the current worker request's PostgreSQL statements, including failures",
  async () => {
    const databasePath = path.join(directories.make("pg-trace-"), "anchor.sqlite");
    await writeFile(databasePath, "");
    const broker = new SqliteWorkerBroker();
    const enabled = areDiagnosticsEnabledForProcess();
    setDiagnosticsEnabledForProcess(true);
    const events: DiagnosticExporterPrivateData["postgres"][] = [];
    const other: DiagnosticEventPrivateData[] = [];
    const stopOther = onTrustedInternalDiagnosticEvent(
      (event, _metadata, data) => {
        if (event.type === "worker.request" && event.phase === "completed" && event.trace) {
          other.push(data);
        }
      },
      { include: ["worker.request"] },
    );
    const stop = registerDiagnosticExporterListener(
      markTrustedOtelDiagnosticListener((event, _metadata, data: DiagnosticExporterPrivateData) => {
        if (event.type === "worker.request" && event.phase === "completed" && event.trace) {
          events.push(data.postgres);
        }
      }),
      { include: ["worker.request"] },
    );
    try {
      const store = await withDatabaseEngineSelection(
        {
          effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine: "postgres" } }),
          postgres: { connection: connection!, schemaPrefix: prefix },
        },
        () =>
          broker.open<TraceOperations>({
            moduleUrl: new URL("./trace.worker.test-support.ts", import.meta.url),
            databasePath,
            input: { connection, schema: prefix + "_agent_0123456789abcdef" },
          }),
      );
      if (!store) {
        throw new Error("Expected worker to open");
      }
      const run = (input = "73") => store.execute({ type: "query", input });
      const trace = createDiagnosticTraceContext();
      const exported = createDiagnosticTraceContext();
      const traced = (postgresTraceComment: boolean, input?: string) => {
        const unregister = registerDiagnosticTracePropagationBridge({
          postgresTraceComment,
          resolveTraceContext: () => exported,
        });
        return runWithDiagnosticTraceContext(trace, () => run(input)).finally(unregister);
      };
      const plain =
        "SELECT current_query() AS sql, current_setting('application_name') AS name, $1::int AS value";
      const inherited = await client.query<{ application_name: string }>("SHOW application_name");
      const label = new URL(connection!).searchParams.getAll("application_name").at(-1);
      const suffix = `:agent:${process.pid}`;
      const name = label
        ? label.replace(/[^ -~]/gu, encodeURIComponent).slice(0, 63 - suffix.length) + suffix
        : inherited.rows[0]!.application_name || prefix + suffix;
      const untagged = { sql: plain, name, prepared: 1 };
      expect(await traced(false)).toEqual(untagged);
      expect(await traced(true)).toEqual({
        ...untagged,
        sql: `/*traceparent='00-${exported.traceId}-${exported.spanId}-01'*/ ${plain}`,
      });
      expect(await run()).toEqual(untagged);
      expect(await traced(true, "batch")).toBe(false);
      await traced(false, "bulk");
      expect(await traced(true, "read-only")).toEqual([
        expect.stringMatching(/division by zero/),
        expect.stringMatching(/transaction is aborted/),
      ]);
      await expect(traced(true, "private-value")).rejects.toThrow(/invalid input syntax/);
      await waitForDiagnosticEventsDrained();
      const statement = { operation: "SELECT", store: "agent", outcome: "ok" };
      const success = { statements: [statement, statement], dropped: 0 };
      expect(events).toMatchObject([
        success,
        success,
        {
          statements: [
            { ...statement, operation: "BEGIN" },
            statement,
            { ...statement, operation: "ROLLBACK" },
          ],
        },
        { dropped: 2 },
        {
          statements: [
            { ...statement, operation: "BEGIN" },
            { ...statement, outcome: "error" },
            { ...statement, operation: "ROLLBACK" },
          ],
        },
        { failed: true, statements: [{ ...statement, outcome: "error" }] },
      ]);
      expect(JSON.stringify(events)).not.toContain(name);
      expect(JSON.stringify(events)).not.toContain(prefix);
      expect(other).toHaveLength(events.length);
      expect(other.every((data) => !Object.hasOwn(data, "postgres"))).toBe(true);
      expect(events[3]?.statements).toHaveLength(1024);
      expect(events[4]).not.toHaveProperty("failed");
      expect(JSON.stringify(events)).not.toMatch(
        /current_query|application_name|pg_prepared_statements|private-value|not;a;command/,
      );
      events.length = 0;
      await expect(traced(false, "connect-failure")).rejects.toThrow(
        /PostgreSQL connection failed/,
      );
      expect(await traced(false, "sqlite")).toBe(1);
      await waitForDiagnosticEventsDrained();
      expect(events).toEqual([
        {
          traceparent: `00-${exported.traceId}-${exported.spanId}-01`,
          statements: [],
          dropped: 0,
          failed: true,
        },
        undefined,
      ]);
      await store.close();
    } finally {
      stopOther();
      stop();
      setDiagnosticsEnabledForProcess(enabled);
      await broker.close();
    }
  },
);
