import { z } from "zod";

const sha = z.string().regex(/^[a-f0-9]{40}$/u);
export const timingRunSchema = z.object({
  id: z.number().int().positive(),
  run_attempt: z.number().int().positive(),
  created_at: z.iso.datetime(),
  status: z.literal("completed"),
  conclusion: z.string().nullable(),
  event: z.string(),
  head_branch: z.string().min(1),
  head_sha: sha,
});

const capturedRunSchema = timingRunSchema.extend({
  conclusion: z.enum(["success", "failure"]),
  source: z.enum(["main", "release", "pull-request", "tooling", "packed-release"]),
  logs: z.array(
    z.discriminatedUnion("kind", [
      z.object({ kind: z.enum(["uiE2e", "repoE2e"]), text: z.string() }),
      z.object({
        kind: z.enum(["compact", "tooling", "direct", "release-packed"]),
        text: z.string(),
        labels: z.array(z.string()),
      }),
    ]),
  ),
});

export type CapturedTimingRun = z.infer<typeof capturedRunSchema>;
export type TimingSource = CapturedTimingRun["source"];

// This is a same-job transport for raw observations, never a publication receipt.
export const timingCaptureSchema = z
  .object({
    version: z.literal(1),
    complete: z.literal(true),
    repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/u),
    collectorRevision: sha,
    lower: z.iso.datetime(),
    upper: z.iso.datetime(),
    seedTooling: z.boolean(),
    runs: z.array(capturedRunSchema),
  })
  .superRefine((capture, context) => {
    const lower = Date.parse(capture.lower);
    const upper = Date.parse(capture.upper);
    const ids = new Set<number>();
    const invalid = (message: string) => context.addIssue({ code: "custom", message });
    if (upper - lower !== 7 * 86_400_000) {
      invalid("Capture must retain its frozen seven-day UTC window");
    }
    for (const run of capture.runs) {
      if (
        ids.has(run.id) ||
        Date.parse(run.created_at) < lower ||
        Date.parse(run.created_at) > upper
      ) {
        invalid(`Duplicate or out-of-window captured run ${run.id}`);
      }
      ids.add(run.id);
      const expectedEvent =
        run.source === "main"
          ? "schedule"
          : run.source === "pull-request" || run.source === "tooling"
            ? "pull_request"
            : "workflow_dispatch";
      if (
        run.event !== expectedEvent ||
        (run.source === "main" && run.head_branch !== "main") ||
        ((run.source === "release" || run.source === "tooling") && run.conclusion !== "success") ||
        capture.seedTooling !== (run.source === "tooling")
      ) {
        invalid(`Invalid captured source for run ${run.id}`);
      }
      const kinds =
        run.source === "main"
          ? ["compact", "uiE2e"]
          : run.source === "release"
            ? ["repoE2e"]
            : run.source === "pull-request"
              ? ["compact", "direct"]
              : run.source === "tooling"
                ? ["tooling", "direct"]
                : ["compact", "release-packed"];
      if (run.logs.some((log) => !kinds.includes(log.kind))) {
        invalid(`Invalid captured log kind for run ${run.id}`);
      }
    }
  });
