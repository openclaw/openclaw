import { randomUUID } from "node:crypto";
import { assertOperatorModelAllowed } from "../agents/admitted-run-context.js";
import { resolveAgentEffectiveModelPrimary } from "../agents/agent-scope.js";
import { listReadOnlyCoreToolIds } from "../agents/core-tool-facts.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import { resolveDefaultModelForAgent } from "../agents/model-selection-config.js";
import { resolveAgentTimeoutMs } from "../agents/timeout.js";
import { isRuntimeToolAllowed } from "../agents/tool-policy-match.js";
import { resolveCronJobEffectiveAgentId } from "../cron/agent-id.js";
import { resolveCronJobConfigRevision } from "../cron/config-revision.js";
import {
  buildCronReviewPrompt,
  cronAgentReviewedRecently,
  CRON_REVIEW_INTERVAL_MS,
  CRON_REVIEW_MIN_RUNS,
  isCronReviewCandidate,
  parseCronReviewReply,
  type CronCompletedRun,
  type CronReviewOffer,
} from "../cron/review/review.js";
import { cronRunRecordToRunLogEntry } from "../cron/run-history-detail.js";
import { cronStoreKey } from "../cron/store/key.js";
import {
  readCronRunHistoryCandidates,
  readCronRunHistoryRecords,
} from "../cron/store/read-only.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runWithGatewayDetachedWorkContinuation } from "../process/gateway-work-admission.js";
import type { GatewayContextResolver, GatewayRequestContext } from "./server-methods/types.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "./session-utils-store-worker.js";

const log = createSubsystemLogger("gateway/cron-review");
const BRIEF_RUNS = 10;
const reviewingAgents = new Set<string>();
const attemptsByCron = new WeakMap<object, Map<string, number>>();

/** Starts a background review of the automation that just ran, when its agent is due one. */
export function startCronRunReview(
  run: CronCompletedRun,
  resolveGatewayContext: GatewayContextResolver | undefined,
): void {
  if (reviewingAgents.has(run.agentId)) {
    run.release();
    return;
  }
  reviewingAgents.add(run.agentId);
  void runWithGatewayDetachedWorkContinuation(
    () => reviewCronRun(run, resolveGatewayContext),
    "cron:automation-review",
  )
    .catch(() => {
      log.warn(`automation review of job ${run.job.id} stopped before completing`);
    })
    .finally(() => {
      reviewingAgents.delete(run.agentId);
      run.release();
    });
}

async function readReviewRuns(context: GatewayRequestContext, run: CronCompletedRun) {
  const storeKey = context.cron.getStoreKey?.() ?? cronStoreKey(context.cronStorePath);
  const since = run.job.state.review?.reviewedAtMs ?? 0;
  const { records } = await readCronRunHistoryCandidates(storeKey, run.job.id);
  const earlier = records.filter(
    (record) => record.createdAt > since && record.sessionKey !== run.runSessionKey,
  );
  if (earlier.length + 1 < CRON_REVIEW_MIN_RUNS) {
    return undefined;
  }
  const newest = earlier.slice(-BRIEF_RUNS).map((record) => record.id);
  return (await readCronRunHistoryRecords(storeKey, newest, "summary"))
    .flatMap((record) => cronRunRecordToRunLogEntry(record) ?? [])
    .toSorted((a, b) => b.ts - a.ts);
}

async function reviewCronRun(
  run: CronCompletedRun,
  resolveGatewayContext: GatewayContextResolver | undefined,
): Promise<void> {
  const context = resolveGatewayContext?.();
  const job = context?.cron.getJob(run.job.id);
  if (!context || !job || job.payload.kind !== "agentTurn" || !isCronReviewCandidate(job)) {
    return;
  }
  const configRevision = resolveCronJobConfigRevision(run.job);
  if (resolveCronJobConfigRevision(job) !== configRevision) {
    return;
  }
  const attempts = attemptsByCron.get(context.cron) ?? new Map<string, number>();
  attemptsByCron.set(context.cron, attempts);
  if (Date.now() - (attempts.get(run.agentId) ?? -Infinity) < CRON_REVIEW_INTERVAL_MS) {
    return;
  }
  const defaultAgentId = context.cron.getDefaultAgentId();
  const agentJobs = (await context.cron.list({ includeDisabled: true })).filter(
    (candidate) => resolveCronJobEffectiveAgentId(candidate, defaultAgentId) === run.agentId,
  );
  if (cronAgentReviewedRecently(agentJobs, Date.now())) {
    return;
  }
  const runs = await readReviewRuns(context, run);
  if (!runs) {
    return;
  }
  const { cfg, agentId, operatorAuthority } = run;
  const assertCurrent = () => {
    operatorAuthority?.signal?.throwIfAborted();
    if (context.cron.getJob(job.id)?.createdAtMs !== job.createdAtMs) {
      throw new Error("The reviewed automation no longer exists.");
    }
  };
  const target = await loadGatewaySessionEntryReadOnlyInWorker({
    cfg,
    key: run.agentSessionKey,
    agentId,
    assertActive: assertCurrent,
  });
  const { entry } = target;
  if (!entry) {
    return;
  }
  const { toolsAllow } = job.payload;
  const allowed = (tool: string) => isRuntimeToolAllowed(tool, toolsAllow);
  const model = resolveDefaultModelForAgent({ cfg, agentId });
  const { profile: pinned } = splitTrailingAuthProfile(
    resolveAgentEffectiveModelPrimary(cfg, agentId) ?? "",
  );
  const profile = pinned ?? (model?.provider === run.provider ? run.authProfileId : undefined);
  const prompt = buildCronReviewPrompt(job, runs);
  const reviewedAtMs = Date.now();
  attempts.set(agentId, reviewedAtMs);
  const fork = async (tools: string[]) => {
    const { forkSessionLatestTurn } = await import("../agents/session-fork-run.js");
    return await forkSessionLatestTurn<{ text?: string; error?: unknown }>({
      cfg,
      agentId,
      owner: "cron:automation-review",
      session: {
        key: target.canonicalKey,
        storePath: target.storePath,
        sessionId: entry.sessionId,
        entry,
      },
      prompt,
      tools,
      optionalTools: listReadOnlyCoreToolIds().filter(allowed),
      ...(model
        ? {
            override: {
              provider: model.provider,
              model: profile ? `${model.model}@${profile}` : model.model,
            },
          }
        : {}),
      authorizeModelOverride: (selected) => assertOperatorModelAllowed(operatorAuthority, selected),
      operatorAuthority,
      runId: randomUUID(),
      timeoutMs: resolveAgentTimeoutMs({ cfg }),
      abortSignal: operatorAuthority?.signal ?? new AbortController().signal,
      assertCurrent,
      run: (work) => work(),
      onSettled: (outcome) => (outcome.ok ? { text: outcome.text } : { error: outcome.error }),
    });
  };
  let tools = allowed("exec") ? ["exec"] : [];
  let result = await fork(tools);
  if (result.status === "refused" && tools.length > 0) {
    tools = [];
    result = await fork(tools);
  }
  if (result.status !== "settled") {
    log.warn(`automation review of job ${job.id} refused by tool policy`);
    return;
  }
  if (result.value.error !== undefined) {
    log.warn(`automation review of job ${job.id} failed`);
    return;
  }
  assertCurrent();
  const { choice, offer } = parseCronReviewReply(result.value.text ?? "", job, (script) =>
    context.cron.acceptsScriptPayload(job, script),
  );
  log.info(
    `automation review of job ${job.id}: ${choice}${offer ? " (offered)" : ""}, tools ${tools.join(",") || "read-only"}`,
  );
  if (choice === "unreadable") {
    return;
  }
  await context.cron.recordReview(job.id, {
    reviewedAtMs,
    configRevision,
    ...(offer ? { offer: withTokensPerRun(offer, runs) } : {}),
  });
}

function withTokensPerRun(
  offer: CronReviewOffer,
  runs: readonly { usage?: { total_tokens?: number } }[],
): CronReviewOffer {
  if (offer.kind !== "script") {
    return offer;
  }
  const tokens = runs.flatMap((entry) => entry.usage?.total_tokens ?? []);
  const tokensPerRun = tokens.length
    ? Math.round(tokens.reduce((sum, value) => sum + value, 0) / tokens.length)
    : 0;
  return tokensPerRun > 0 ? { ...offer, tokensPerRun } : offer;
}
