import { avoidTrailingHighSurrogateBreak } from "@openclaw/normalization-core/utf16-slice";
import type {
  CronScratchGetResult,
  CronScratchSetResult,
} from "../../../packages/gateway-protocol/src/schema/cron.types.js";
import { parseDurationMs } from "../../cli/parse-duration.js";
import {
  createAutomationResultRecorder,
  createAutomationRunGuard,
  recordCronNextCheckProposal,
} from "../../infra/agent-run-registry.automation.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import {
  DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
  resolveToolResultBudget,
  toolResultFitsReader,
  type ToolResultBudget,
} from "../tool-result-limits.js";
import {
  jsonResult,
  readNonNegativeIntegerParam,
  readPositiveIntegerParam,
  readToolStringParam,
  textResult,
  ToolInputError,
} from "./common.js";
import type { CronToolOptions } from "./cron-tool.types.js";
import type { callGatewayTool, GatewayCallOptions } from "./gateway.js";

const NEXT_CHECK_DURATION_ERROR = 'Set `in` to a duration greater than zero, for example `"5m"`.';

function scratchReadResult(
  snapshot: CronScratchGetResult,
  params: Record<string, unknown>,
  budget: ToolResultBudget,
  maxBytes?: number,
) {
  const offset = readNonNegativeIntegerParam(params, "offset");
  const expectedRevision = readNonNegativeIntegerParam(params, "expectedRevision");
  if (offset && expectedRevision === undefined) {
    throw new ToolInputError("Continue scratch_get with expectedRevision from the first page.");
  }
  if (expectedRevision !== undefined && expectedRevision !== snapshot.currentRevision) {
    throw new ToolInputError(
      "Scratch changed. Discard earlier pages and restart scratch_get without offset or expectedRevision.",
    );
  }
  const content = snapshot.scratch?.content ?? "";
  const start = offset ?? 0;
  const maxChars = readPositiveIntegerParam(params, "maxChars");
  if (start > content.length || avoidTrailingHighSurrogateBreak(content, 0, start) !== start) {
    throw new ToolInputError("Invalid scratch offset. Use nextOffset from the previous page.");
  }
  if (offset === undefined && maxChars === undefined) {
    const text = JSON.stringify({ ...snapshot, totalChars: content.length });
    if (toolResultFitsReader(text, budget, maxBytes)) {
      return textResult(text, snapshot);
    }
  }
  let width = Math.min(
    content.length - start,
    maxChars ?? Infinity,
    budget.maxChars,
    maxBytes ?? Infinity,
  );
  for (;;) {
    const end = avoidTrailingHighSurrogateBreak(content, start, start + width);
    const page = {
      ...snapshot,
      scratch: snapshot.scratch && { ...snapshot.scratch, content: content.slice(start, end) },
      offset: start,
      nextOffset: end < content.length ? end : null,
      totalChars: content.length,
      ...(end < content.length
        ? {
            nextRead: {
              action: "scratch_get",
              offset: end,
              expectedRevision: snapshot.currentRevision,
              ...(maxChars === undefined ? {} : { maxChars }),
            },
          }
        : {}),
    };
    const text = JSON.stringify(page);
    if ((end > start || end === content.length) && toolResultFitsReader(text, budget, maxBytes)) {
      return textResult(text, offset === undefined && maxChars === undefined ? snapshot : page);
    }
    if (width <= 1) {
      const message = "The output budget is too small to return a scratch page.";
      if (offset === undefined && maxChars === undefined) {
        const compact = JSON.stringify(snapshot);
        return textResult(
          toolResultFitsReader(compact, budget, maxBytes) ? compact : message,
          snapshot,
        );
      }
      throw new ToolInputError(message);
    }
    width = Math.floor(width / 2);
  }
}

export function createCronAutomationActions(opts?: CronToolOptions) {
  const budget = resolveToolResultBudget(opts?.modelContextWindowTokens) ?? {
    maxChars: DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
    maxContextChars: Infinity,
  };
  const selfJobId = opts?.selfRemoveOnlyJobId?.trim();
  const automationRun =
    opts?.runId && selfJobId
      ? getAgentRunContext(opts.runId)?.cronRunsByJobId?.get(selfJobId)
      : undefined;
  const activeRun = Boolean(automationRun?.assertCurrent && !automationRun.closed);
  const assertCurrentRun =
    opts?.runId && selfJobId && automationRun
      ? createAutomationRunGuard(opts.runId, selfJobId)
      : undefined;
  const nextCheckEnabled = Boolean(activeRun && automationRun?.nextCheckEnabled);
  const recordResult =
    opts?.runId && selfJobId && activeRun
      ? createAutomationResultRecorder(opts.runId, selfJobId)
      : undefined;
  return {
    activeRun,
    nextCheckEnabled,
    assertCurrent: assertCurrentRun,
    execute: async (
      action: string,
      params: Record<string, unknown>,
      callGateway: typeof callGatewayTool,
      gatewayOpts: GatewayCallOptions,
    ) => {
      assertCurrentRun?.();
      switch (action) {
        case "scratch_get":
        case "scratch_set": {
          if (!selfJobId || !activeRun || !assertCurrentRun) {
            throw new Error(
              "scratch actions are only available inside the currently running automation; use the automation editor for other jobs",
            );
          }
          const maxBytes = await opts?.getToolResultMaxBytes?.();
          if (action === "scratch_get") {
            return scratchReadResult(
              await callGateway<CronScratchGetResult>("cron.scratch.get", gatewayOpts, {
                id: selfJobId,
              }),
              params,
              budget,
              maxBytes,
            );
          }
          if (typeof params.content !== "string" && params.content !== null) {
            throw new Error("scratch_set requires complete content or null to clear");
          }
          const expectedRevision = readNonNegativeIntegerParam(params, "expectedRevision");
          if (expectedRevision === undefined) {
            throw new Error("scratch_set requires expectedRevision from scratch_get");
          }
          const result = await callGateway<CronScratchSetResult>("cron.scratch.set", gatewayOpts, {
            id: selfJobId,
            content: params.content,
            expectedRevision,
          });
          const text = JSON.stringify(result);
          return textResult(
            result.ok && !toolResultFitsReader(text, budget, maxBytes)
              ? JSON.stringify({ ok: true, currentRevision: result.currentRevision })
              : text,
            result,
          );
        }
        case "current_run": {
          // The occurrence identity is path-free; the receipt it digests never leaves the scheduler.
          const execution = activeRun ? automationRun?.execution : undefined;
          if (!execution) {
            throw new Error(
              "current_run is only available inside the currently running automation",
            );
          }
          return jsonResult({ ...execution });
        }
        case "record_result": {
          if (!selfJobId || !recordResult) {
            throw new Error(
              "record_result is only available inside the currently running automation",
            );
          }
          if (params.stop === true && params.outcome === "no_change") {
            throw new ToolInputError(
              "Set outcome to done and add a summary that tells the user why this automation is stopping.",
            );
          }
          const result = recordResult(
            {
              outcome: params.outcome,
              ...(params.summary !== undefined ? { summary: params.summary } : {}),
            },
            params.checks,
          );
          if (params.stop === true && automationRun) {
            automationRun.nextCheckMs = Infinity;
          }
          return jsonResult({ ok: true, ...result });
        }
        case "next_check": {
          const jobId = selfJobId;
          const runId = opts?.runId?.trim();
          if (!jobId || !runId || !activeRun || !assertCurrentRun) {
            throw new Error("cron next_check is only available to the currently running job");
          }
          if (automationRun?.nextCheckMs === Infinity) {
            throw new ToolInputError(
              "This automation turns off after this run, so it has no next check.",
            );
          }
          const rawDuration = readToolStringParam(params, "in");
          if (rawDuration === undefined) {
            throw new ToolInputError(
              'Set `in` to a non-empty duration string, for example `"5m"`.',
            );
          }
          let delayMs: number;
          try {
            delayMs = parseDurationMs(rawDuration);
          } catch {
            throw new Error(NEXT_CHECK_DURATION_ERROR);
          }
          if (delayMs <= 0) {
            throw new Error(NEXT_CHECK_DURATION_ERROR);
          }
          recordCronNextCheckProposal(runId, jobId, delayMs);
          return jsonResult({ ok: true, delayMs });
        }
        default:
          throw new Error(`Unknown automation invocation action: ${action}`);
      }
    },
  };
}
