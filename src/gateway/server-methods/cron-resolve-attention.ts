import { validateCronResolveAttentionParams } from "../../../packages/gateway-protocol/src/index.js";
import { scopedCronJobHandler } from "./cron-job-access.js";

class AttentionChanged extends Error {}

const isRetainedAttention = (
  result: { outcome: string; atMs: number } | undefined,
  resultAtMs: number,
) =>
  (result?.outcome === "blocked" || result?.outcome === "needs_attention") &&
  result.atMs === resultAtMs;

/**
 * Resolves the retained blocked or needs_attention result an operator saw, for every operator.
 * The scheduler applies it under its store lock, so a newer result recorded meanwhile stays.
 * Occurrence history is untouched; connected clients get the usual cron "updated" event.
 */
export const cronResolveAttentionHandler = scopedCronJobHandler(
  "cron.resolveAttention",
  validateCronResolveAttentionParams,
  async ({ params, respond, context }, { jobId }) => {
    const { resultAtMs } = params;
    try {
      await context.cron.updateWithPrecondition(
        jobId,
        { resolveAttentionAtMs: resultAtMs },
        (current) => {
          if (!isRetainedAttention(current.state.lastMeaningfulResult, resultAtMs)) {
            throw new AttentionChanged();
          }
        },
      );
    } catch (err) {
      if (err instanceof AttentionChanged) {
        respond(true, { resolved: false }, undefined);
        return;
      }
      throw err;
    }
    respond(true, { resolved: true }, undefined);
  },
);
