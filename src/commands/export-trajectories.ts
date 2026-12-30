import { setTimeout as pause } from "node:timers/promises";
import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import { resolveConfiguredAgentId } from "../agents/agent-scope-config.js";
import { throwExpectedCliError } from "../cli/expected-cli-error.js";
import { parseByteSize } from "../cli/parse-bytes.js";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { callGateway, isImplicitLocalGatewayTarget } from "../gateway/call.js";
import { formatErrorMessage } from "../infra/errors.js";
import { type RuntimeEnv, writeRuntimeJson } from "../runtime.js";
import { writeRuntimeArchiveArtifacts } from "../trajectory/runtime-archive-artifacts.js";
import {
  listTrajectoryArchiveRuns,
  readTrajectoryArchiveRun,
} from "../trajectory/runtime-archive-read.js";
import { resolveTrajectoryArchiveDatabase } from "../trajectory/runtime-archive-scope.js";

type ExportTrajectoriesCommandOptions = {
  agent?: string;
  outputDir?: string;
  raw?: boolean;
  list?: boolean;
  after?: string;
  limitRuns?: string;
  maxLogicalBytes?: string;
  ack?: string;
  status?: boolean;
  json?: boolean;
};

const DEFAULT_LIMIT_RUNS = 128;
const DEFAULT_MAX_LOGICAL_BYTES = 128 * 1024 * 1024;
const READ_PAUSE_MS = 50;
const ACK_METHOD = "sessions.trajectoryArchive.ack";
const STATUS_METHOD = "sessions.trajectoryArchive.status";

export async function exportTrajectoriesCommand(
  opts: ExportTrajectoriesCommandOptions,
  runtime: RuntimeEnv,
): Promise<void> {
  try {
    const requestedAgent = opts.agent?.trim();
    if (!requestedAgent) {
      throw new Error("--agent is required");
    }
    const cfg = await captureRuntimeConfigAsyncReader()();
    const agentId = resolveConfiguredAgentId(cfg, requestedAgent);
    if (opts.ack !== undefined || opts.status) {
      if (
        (opts.ack !== undefined && opts.status) ||
        opts.raw ||
        opts.list ||
        opts.outputDir !== undefined ||
        opts.after !== undefined ||
        opts.limitRuns !== undefined ||
        opts.maxLogicalBytes !== undefined
      ) {
        throw new Error("Use --ack or --status alone, without export options");
      }
      const cursor = parseStrictPositiveInteger(opts.ack);
      if (opts.ack !== undefined && cursor === undefined) {
        throw new Error("--ack requires a positive cursor returned by the exporter");
      }
      if (!(await isImplicitLocalGatewayTarget({ config: cfg }))) {
        throw new Error("Archive status and acknowledgment require the configured local Gateway");
      }
      const method = cursor === undefined ? STATUS_METHOD : ACK_METHOD;
      const result = await callGateway({
        config: cfg,
        method,
        requiredMethods: [method],
        ...(opts.status
          ? { timeoutMs: resolveTimeoutMs("commands.export-trajectories", 30_000) }
          : {}),
        params: cursor === undefined ? { agentId } : { agentId, cursor },
      });
      if (
        opts.status &&
        (typeof result?.backfillComplete !== "boolean" || typeof result.more !== "boolean")
      ) {
        throw new Error(
          `Gateway ${STATUS_METHOD} reply did not include boolean values for both backfillComplete and more. Try again, or contact the Gateway admin if the problem persists.`,
        );
      }
      if (opts.json || opts.status) {
        writeRuntimeJson(runtime, result);
      } else {
        runtime.log("Trajectory archive acknowledgment recorded.");
      }
      return;
    }
    const outputDir = opts.outputDir ?? "";
    if (opts.list) {
      if (!opts.raw || opts.outputDir !== undefined || opts.maxLogicalBytes !== undefined) {
        throw new Error("Use --list with --raw and without --output-dir or --max-logical-bytes");
      }
    } else if (!opts.raw || !outputDir.trim()) {
      throw new Error(
        "Export requires --raw and --output-dir; files can contain private runtime data",
      );
    }
    const after = parseStrictPositiveInteger(opts.after);
    if (opts.after !== undefined && after === undefined) {
      throw new Error("--after requires a cursor returned by the exporter");
    }
    const limit =
      opts.limitRuns === undefined
        ? DEFAULT_LIMIT_RUNS
        : parseStrictPositiveInteger(opts.limitRuns);
    if (limit === undefined || limit > DEFAULT_LIMIT_RUNS) {
      throw new Error("--limit-runs must be an integer from 1 to 128");
    }
    const maxLogicalBytes =
      opts.maxLogicalBytes === undefined
        ? DEFAULT_MAX_LOGICAL_BYTES
        : parseByteSize(opts.maxLogicalBytes);
    if (maxLogicalBytes < 1 || maxLogicalBytes > DEFAULT_MAX_LOGICAL_BYTES) {
      throw new Error("--max-logical-bytes must be positive and no greater than 128mb");
    }
    const database = resolveTrajectoryArchiveDatabase(cfg.session?.store, agentId);
    const page = await listTrajectoryArchiveRuns({ ...database, after, limit });
    if (!page.backfillComplete) {
      throw new Error(
        "Trajectory archive backfill is not complete; check --status on the local Gateway and retry",
      );
    }
    if (opts.list) {
      writeRuntimeJson(runtime, {
        agentId,
        acknowledgedThrough: page.acknowledgedThrough,
        registeredThrough: page.registeredThrough,
        runs: page.runs.map(({ cursor, sessionId, runId, lastSeq }) => ({
          cursor,
          sessionId,
          runId,
          lastSeq,
        })),
      });
      return;
    }
    let nextCursor = after ?? null;
    let logicalBytes = 0;
    const artifacts = [];
    for (const candidate of page.runs) {
      if (logicalBytes + candidate.logicalBytes > maxLogicalBytes) {
        if (artifacts.length === 0) {
          throw new Error("The next whole run exceeds --max-logical-bytes; increase the limit");
        }
        break;
      }
      if (artifacts.length > 0) {
        await pause(READ_PAUSE_MS);
      }
      const snapshot = await readTrajectoryArchiveRun({
        ...database,
        cursor: candidate.cursor,
        sessionId: candidate.sessionId,
        runId: candidate.runId,
        logRange: candidate.logRange,
      });
      if (
        !snapshot ||
        snapshot.run.firstSeq !== candidate.firstSeq ||
        snapshot.run.logicalBytes !== candidate.logicalBytes
      ) {
        throw new Error("Trajectory archive run changed; retry from the current archive listing");
      }
      const { run, lines } = snapshot;
      const { archiveKey, dataPath, manifestPath } = await writeRuntimeArchiveArtifacts({
        ...run,
        firstTs: new Date(run.firstEventAtMs).toISOString(),
        lastTs: new Date(run.lastEventAtMs).toISOString(),
        outputDir,
        lines,
      });
      artifacts.push({ archiveKey, dataPath, manifestPath });
      logicalBytes += candidate.logicalBytes;
      nextCursor = candidate.cursor;
    }
    const result = { agentId, nextCursor, exportedRuns: artifacts.length, logicalBytes, artifacts };
    if (opts.json) {
      writeRuntimeJson(runtime, result);
    } else {
      runtime.log(
        artifacts.length === 0
          ? "No completed trajectory runs are ready to export."
          : "Exported " + artifacts.length + " trajectory runs; next cursor: " + nextCursor,
      );
    }
  } catch (error) {
    throwExpectedCliError(formatErrorMessage(error));
  }
}
