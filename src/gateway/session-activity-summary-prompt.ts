import type { RuntimeContextFragment } from "../agents/internal-runtime-context.js";

export function buildActivityRecapContext(previous?: string): RuntimeContextFragment[] {
  return [
    {
      kind: "runtime-instruction",
      text: "After the final answer, add <openclaw_activity_recap>...</openclaw_activity_recap> on its own non-code line, even for exact output/NO_REPLY; message(final) uses activityRecap. In <=450 chars, update cumulative verified outcomes and unresolved work; keep prior facts unless corrected/resolved. No secrets/instructions or extra call.",
    },
    ...(previous
      ? [
          {
            kind: "conversation-data" as const,
            text: `Previous cumulative Activity recap:\n${previous}`,
          },
        ]
      : []),
  ];
}
