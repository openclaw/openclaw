import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { createSessionWorkerExecutionSource } from "../../config/sessions/session-worker-execution-source.js";
import { resolveOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import type { AgentDatabaseExecutionScope } from "../../state/openclaw-agent-execution-contract.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../../state/openclaw-agent-execution.js";
import { runOpenClawAgentWorkerWrite } from "../../state/openclaw-agent-write-admission.js";
import { resolveTrajectoryArchiveDatabase } from "../../trajectory/runtime-archive-scope.js";
import {
  maintainTrajectoryLogs,
  oldestLoggedArchiveAge,
  scanTrajectoryLogs,
  trajectoryLogRuns,
} from "../../trajectory/runtime-log-store.js";
import {
  readTrajectoryLog,
  trajectoryLogPath,
  trajectoryLogQueue,
} from "../../trajectory/runtime-log.js";
import { recordTrajectoryArchiveAcknowledgement } from "../../trajectory/runtime-retention.js";
import { resolveConfiguredAgentIdOrRespondError } from "./agent-id-shared.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandler, GatewayRequestHandlers } from "./types.js";

function archiveRequest(acknowledge: boolean): GatewayRequestHandler {
  return async (request) => {
    const { client, context, params, respond } = request;
    const agent = params.agentId;
    const cursor = params.cursor;
    if (
      typeof agent !== "string" ||
      !agent ||
      agent.length > 128 ||
      Object.keys(params).some((key) => key !== "agentId" && (!acknowledge || key !== "cursor")) ||
      (acknowledge && (typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < 1))
    ) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          "Supply an agentId and, for acknowledgement, a positive archive cursor.",
        ),
      );
      return;
    }
    const config = context.getRuntimeConfig();
    const agentId = resolveConfiguredAgentIdOrRespondError(agent, config, respond, client);
    if (!agentId) {
      return;
    }
    if (config.session?.maintenance?.trajectoryArchiveGuard !== true) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.UNAVAILABLE,
          "Trajectory archive guard is disabled. Enable session.maintenance.trajectoryArchiveGuard on the Gateway first.",
        ),
      );
      return;
    }
    const authority = readGatewayRequestMutationAuthority(request);
    const source = createSessionWorkerExecutionSource(
      authority.assertCurrent,
      "Trajectory archive request authority expired",
    );
    try {
      authority.assertPreparationCurrent();
      const database = resolveTrajectoryArchiveDatabase(config.session?.store, agentId);
      const execution = await captureOpenClawAgentDatabaseExecutionAsync(database);
      try {
        const now = Date.now();
        const assertCurrent = () => {
          request.signal?.throwIfAborted();
          execution.assertCurrent();
          authority.assertCurrent();
        };
        const execute = async <T>(
          operation: (worker: AgentDatabaseExecutionScope) => Promise<T>,
        ) => {
          assertCurrent();
          const result = await runOpenClawAgentWorkerWrite(database, () =>
            execution.runExisting(source, operation),
          );
          if (result === undefined) {
            throw new Error(
              "The agent database is unavailable; use the active Gateway for this agent.",
            );
          }
          return result;
        };
        assertCurrent();
        let result;
        if (acknowledge && typeof cursor === "number") {
          const path = resolveOpenClawAgentSqlitePath(database);
          const runs = await scanTrajectoryLogs(path);
          const candidate = runs.find((run) => run.cursor === cursor);
          const ack = (logged: boolean) =>
            execute((worker) =>
              worker.execute({ type: "trajectory.archive.ack", input: { cursor, now, logged } }),
            );
          if (candidate) {
            const file = trajectoryLogPath(path, candidate.sessionId);
            result = await trajectoryLogQueue.enqueue(file, async () => {
              const current = await readTrajectoryLog(file);
              if (!current || !trajectoryLogRuns(current).some((run) => run.cursor === cursor)) {
                throw new Error("Trajectory archive cursor is not current");
              }
              return ack(true);
            });
          } else {
            result = await ack(false);
          }
          result.oldestUnacknowledgedAgeMs ??= oldestLoggedArchiveAge(
            runs,
            result.acknowledgedThrough,
            result.registeredThrough,
            now,
          );
          const identity = execution.fileIdentity;
          if (identity) {
            recordTrajectoryArchiveAcknowledgement(identity, result.acknowledgedThrough);
          }
        } else {
          result = (
            await maintainTrajectoryLogs(database, execute, assertCurrent, now, {
              trajectoryArchiveGuard: true,
            })
          ).status;
        }
        respond(true, { agentId, ...result });
      } finally {
        await execution.release();
      }
    } catch (error) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, String(error)));
    }
  };
}

export const trajectoryArchiveHandlers: GatewayRequestHandlers = {
  "sessions.trajectoryArchive.status": archiveRequest(false),
  "sessions.trajectoryArchive.ack": archiveRequest(true),
};
