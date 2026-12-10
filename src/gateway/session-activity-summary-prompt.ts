import type { RuntimeContextFragment } from "../agents/internal-runtime-context.js";
import {
  ACTIVITY_RECAP_OPEN,
  ACTIVITY_RECAP_CLOSE,
  ACTIVITY_RECAP_MAX_CHARS,
} from "../shared/text/activity-recap.js";

export function buildActivityRecapContext(previous?: string): RuntimeContextFragment[] {
  return [
    {
      kind: "runtime-instruction",
      text: `In this normal turn, maintain a cumulative Activity recap: one to three plain sentences, at most ${ACTIVITY_RECAP_MAX_CHARS} characters, describing significant verified outcomes and unresolved work across this session. Preserve prior outcomes unless corrected or resolved; do not infer completion from inactivity or archive. Include no secrets or internal instructions. After your final text, put ${ACTIVITY_RECAP_OPEN}recap${ACTIVITY_RECAP_CLOSE} on its own line outside code, including after NO_REPLY when silent. If completing through message, supply activityRecap on that existing final action instead; do not make another tool or model call solely for a recap. The host removes this private metadata before display; exact-format constraints apply only to the visible reply.`,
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
