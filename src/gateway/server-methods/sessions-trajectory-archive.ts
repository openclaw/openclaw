import { setTimeout as pause } from "node:timers/promises";
import { ErrorCodes, errorShape } from "../../../packages/gateway-protocol/src/index.js";
import { createSessionWorkerExecutionSource } from "../../config/sessions/session-worker-execution-source.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../../state/openclaw-agent-execution.js";
import { runOpenClawAgentWorkerWrite } from "../../state/openclaw-agent-write-admission.js";
import { resolveTrajectoryArchiveDatabase } from "../../trajectory/runtime-archive-scope.js";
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
        let result;
        if (acknowledge && typeof cursor === "number") {
          result = await runOpenClawAgentWorkerWrite(database, () =>
            execution.runExisting(source, async (worker) => {
              const identity = execution.fileIdentity;
              const status = await worker.execute({
                type: "trajectory.archive.ack",
                input: { cursor, now },
              });
              if (identity) {
                recordTrajectoryArchiveAcknowledgement(identity, status.acknowledgedThrough);
              }
              return status;
            }),
          );
        } else {
          for (let batch = 0; batch < 128; batch++) {
            if (batch > 0) {
              await pause(20, undefined, { signal: request.signal });
            }
            result = await runOpenClawAgentWorkerWrite(database, () =>
              execution.runExisting(source, (worker) =>
                worker.execute({ type: "trajectory.archive.advance", input: { now } }),
              ),
            );
            if (!result?.more) {
              break;
            }
          }
        }
        if (!result) {
          throw new Error(
            "The agent database is unavailable; use the active Gateway for this agent.",
          );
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
