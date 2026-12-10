import { once } from "node:events";
import { MessagePort, parentPort, workerData } from "node:worker_threads";
import type { SessionTranscriptHydrationChunk } from "../config/sessions/session-transcript-hydration.types.js";
import { streamSessionTranscriptHydration } from "../config/sessions/session-transcript-hydration.worker.js";
import { installDatabaseEngineSelection } from "../infra/database-engine/context.js";
import {
  installSqliteDatabaseAdmissions,
  withSqliteDatabaseAdmissionExchange,
} from "../infra/sqlite-database-admission.js";
import { exchangeSqliteDatabaseAdmissions } from "../infra/sqlite-worker-database-admission-relay.js";

if (parentPort) {
  const port = parentPort;
  const { admissions, selection, target } = workerData;
  installDatabaseEngineSelection(selection);
  installSqliteDatabaseAdmissions(admissions);
  const [relay] = await once(port, "message");
  if (!(relay instanceof MessagePort)) {
    throw new TypeError("Expected a PostgreSQL admission relay port");
  }
  const hydrate = () =>
    withSqliteDatabaseAdmissionExchange(
      (facts, location, create) => exchangeSqliteDatabaseAdmissions(relay, facts, location, create),
      async () => {
        const chunks: SessionTranscriptHydrationChunk[] = [];
        const result = await streamSessionTranscriptHydration(
          {
            kind: "transcript-hydration",
            database: { agentId: target.agentId, path: target.path },
            resolvedScope: {
              agentId: target.agentId,
              sessionId: target.sessionId,
              path: target.path,
            },
            target: { sessionId: target.sessionId },
            includeEventJson: true,
          },
          async (value, transferList) => {
            chunks.push(structuredClone(value, { transfer: transferList.slice() }));
          },
          {
            signal: new AbortController().signal,
            runNativeSection: async (operation) => operation(),
            throwIfCancelled() {},
          },
        );
        const texts = chunks.flatMap((chunk) =>
          chunk.frames.map((frame) => Buffer.from(frame.data).toString("utf8")),
        );
        return {
          kind: result.kind,
          eventCount: result.eventCount,
          texts,
        };
      },
    );
  try {
    const next = once(port, "message");
    const first = await hydrate();
    port.postMessage(first, []);
    await next;
    const second = await hydrate();
    port.postMessage(second, []);
  } catch (error) {
    port.postMessage({ error: error instanceof Error ? error.message : String(error) }, []);
  } finally {
    relay.close();
    port.close();
  }
}
