import { avoidTrailingHighSurrogateBreak } from "@openclaw/normalization-core/utf16-slice";
import type {
  CronScratchGetResult,
  CronScratchSetResult,
} from "../../../packages/gateway-protocol/src/schema/cron.types.js";
import { parseDurationMs } from "../../cli/parse-duration.js";
import {
  createAutomationResultRecorder,
  createAutomationRunGuard,
  isCronNextCheckProposalAvailable,
  recordCronNextCheckProposal,
} from "../../infra/agent-run-registry.automation.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { isCronSessionKey } from "../../sessions/session-key-utils.js";
import {
  DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
  resolveToolResultBudget,
  toolResultFitsBudget,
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

function scratchFits(text: string, budget: ToolResultBudget, maxBytes?: number): boolean {
  return (
    (maxBytes === undefined || Buffer.byteLength(text) <= maxBytes) &&
    toolResultFitsBudget(text, budget)
  );
}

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
    if (scratchFits(text, budget, maxBytes)) {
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
    if ((end > start || end === content.length) && scratchFits(text, budget, maxBytes)) {
      return textResult(text, offset === undefined && maxChars === undefined ? snapshot : page);
    }
    if (width <= 1) {
      const message = "The output budget is too small to return a scratch page.";
      if (offset === undefined && maxChars === undefined) {
        const compact = JSON.stringify(snapshot);
        return textResult(scratchFits(compact, budget, maxBytes) ? compact : message, snapshot);
      }
      throw new ToolInputError(message);
    }
    width = Math.floor(width / 2);
  }
}

const IN_RUN_ACTIONS: ReadonlySet<string> = new Set([
  "scratch_get",
  "scratch_set",
  "record_result",
]);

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
  /**
   * Whether the bound `automations` schema advertises `next_check` at all.
   * `createCronToolSchema` (`cron-tool-schema.ts:512-530`) only narrows the
   * action enum for a self-remove-only listing, which requires a cron session
   * key (`resolveCronToolListing`, `cron-tool-schema.ts:23-32`). Every other
   * listing — including a scheduled job targeting an existing non-cron
   * conversation — uses the full `CRON_ACTIONS` enum, so `next_check` is
   * advertised there whether or not this run is paced.
   */
  const schemaAdvertisesNextCheck =
    nextCheckEnabled ||
    !(opts?.selfRemoveOnlyJobId?.trim() && isCronSessionKey(opts?.agentSessionKey));
  // `next_check` recovery needs both facts to hold:
  //   1. the bound schema exposes the action at all (`nextCheckEnabled`, fixed
  //      at construction in `cron-tool-schema.ts:525`) — without it the
  //      dispatcher rejects `{ action: "next_check" }` on input validation
  //      before any executor check runs, so a retry could never succeed;
  //   2. the proposal owner would accept the write right now, which recovery
  //      reads from the same `recordCronNextCheckProposal` decision the
  //      executor uses instead of keeping a second copy of the pacing rule.
  const nextCheckLive = (): boolean => {
    if (!nextCheckEnabled) {
      return false;
    }
    const runId = opts?.runId?.trim();
    return Boolean(runId && selfJobId && isCronNextCheckProposalAvailable(runId, selfJobId));
  };
  const recordResult =
    opts?.runId && selfJobId && activeRun
      ? createAutomationResultRecorder(opts.runId, selfJobId)
      : undefined;
  /**
   * The single action-eligibility decision both recovery and execution use.
   * Returns the action-specific dependencies the executor needs to run the
   * action (narrowed, non-optional values), or `undefined` when the action is
   * not recognized as an in-run command (`status`, `list`, management
   * actions, …). Returns `null` when the action is recognized but the run is
   * not eligible right now (run closed, recorder absent, …).
   *
   * The executor's dispatch cases call this and consume the returned
   * dependencies directly, so there is no second guard to keep in sync and
   * TypeScript narrowing is preserved. Payload validation (e.g. scratch_set
   * content) and effect authorization (e.g. `recordCronNextCheckProposal`'s
   * pacing check) stay at their existing executor boundaries.
   */
  type InRunActionEligibility =
    | { action: "scratch_get" | "scratch_set"; selfJobId: string }
    | { action: "record_result"; recordResult: ReturnType<typeof createAutomationResultRecorder> }
    | { action: "next_check"; runId: string; jobId: string }
    | null;
  const resolveInRunAction = (action: string): InRunActionEligibility | undefined => {
    const runId = opts?.runId?.trim();
    switch (action) {
      case "scratch_get":
      case "scratch_set":
        if (!selfJobId || !activeRun || !assertCurrentRun) {
          return null;
        }
        break;
      case "record_result":
        if (!recordResult) {
          return null;
        }
        break;
      case "next_check":
        if (!selfJobId || !runId || !activeRun || !assertCurrentRun) {
          return null;
        }
        break;
      default:
        return undefined;
    }
    try {
      assertCurrentRun?.();
    } catch {
      return null;
    }
    switch (action) {
      case "scratch_get":
      case "scratch_set":
        return { action, selfJobId: selfJobId! };
      case "record_result":
        return { action, recordResult: recordResult! };
      case "next_check":
        return { action, runId: runId!, jobId: selfJobId! };
      default:
        return undefined;
    }
  };
  /**
   * Live read of the in-run actions this bound tool's executor accepts right
   * now, derived from `resolveInRunAction` — the same eligibility decision the
   * executor's dispatch cases use. `next_check` additionally requires that the
   * bound schema exposes the action and that the proposal owner would accept the
   * write (`nextCheckLive`), so recovery never recommends a retry the
   * dispatcher's input validation or `recordCronNextCheckProposal` would refuse.
   * `record_result` is withheld once a result has been accepted: the recorder
   * refuses a conflicting outcome (see #211548), so recovery must not steer
   * the model into a retry that could turn a quiet completed run into a
   * failed one. The executor keeps its identical-repeat idempotency.
   */
  const readAvailableInRunActions = (): ReadonlySet<string> => {
    const available = new Set<string>();
    for (const action of IN_RUN_ACTIONS) {
      if (action === "record_result" && automationRun?.result) {
        continue;
      }
      if (resolveInRunAction(action)) {
        available.add(action);
      }
    }
    if (nextCheckLive() && resolveInRunAction("next_check")) {
      available.add("next_check");
    }
    return available;
  };
  /**
   * Like `readAvailableInRunActions` but answers the schema question rather
   * than the write question. Used for schema inspection (`tool_describe`): an
   * action is worth pointing at even when a write would be refused, such as
   * `record_result` after an accepted result.
   *
   * `next_check` is gated on whether the bound schema actually advertises it
   * (`schemaAdvertisesNextCheck`), never on whether this run may write it: a
   * hint that opens a schema without the action is worse than generic
   * discovery, and withholding the hint on a schema that does list it sends
   * the model to `dispatch_action` instead of the schema.
   */
  const readVisibleInRunActions = (): ReadonlySet<string> => {
    const visible = new Set<string>();
    for (const action of IN_RUN_ACTIONS) {
      if (resolveInRunAction(action)) {
        visible.add(action);
      }
    }
    if (schemaAdvertisesNextCheck && resolveInRunAction("next_check")) {
      visible.add("next_check");
    }
    return visible;
  };
  return {
    activeRun,
    nextCheckEnabled,
    assertCurrent: assertCurrentRun,
    readAvailableInRunActions,
    readVisibleInRunActions,
    execute: async (
      action: string,
      params: Record<string, unknown>,
      callGateway: typeof callGatewayTool,
      gatewayOpts: GatewayCallOptions,
    ) => {
      switch (action) {
        case "scratch_get":
        case "scratch_set": {
          const eligible = resolveInRunAction(action);
          if (
            !eligible ||
            (eligible.action !== "scratch_get" && eligible.action !== "scratch_set")
          ) {
            throw new Error(
              "scratch actions are only available inside the currently running automation; use the automation editor for other jobs",
            );
          }
          const maxBytes = await opts?.getToolResultMaxBytes?.();
          if (action === "scratch_get") {
            return scratchReadResult(
              await callGateway<CronScratchGetResult>("cron.scratch.get", gatewayOpts, {
                id: eligible.selfJobId,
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
            id: eligible.selfJobId,
            content: params.content,
            expectedRevision,
          });
          const text = JSON.stringify(result);
          return textResult(
            result.ok && !scratchFits(text, budget, maxBytes)
              ? JSON.stringify({ ok: true, currentRevision: result.currentRevision })
              : text,
            result,
          );
        }
        case "record_result": {
          const eligible = resolveInRunAction(action);
          if (!eligible || eligible.action !== "record_result") {
            throw new Error(
              "record_result is only available inside the currently running automation",
            );
          }
          const outcome = params.outcome;
          const result = eligible.recordResult({
            outcome,
            ...(params.summary !== undefined ? { summary: params.summary } : {}),
          });
          return jsonResult({ ok: true, ...result });
        }
        case "next_check": {
          const eligible = resolveInRunAction(action);
          if (!eligible || eligible.action !== "next_check") {
            throw new Error("cron next_check is only available to the currently running job");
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
          recordCronNextCheckProposal(eligible.runId, eligible.jobId, delayMs);
          return jsonResult({ ok: true, delayMs });
        }
        default:
          throw new Error(`Unknown automation invocation action: ${action}`);
      }
    },
  };
}
