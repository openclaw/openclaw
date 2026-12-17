import { Type, type Static } from "typebox";
import { MAX_AUTOMATION_CHECKS } from "../config/cron-limits.js";

const checkId = Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$" });
export const AutomationChecksSchema = Type.Array(
  Type.Union([
    Type.Object(
      { id: checkId, requestRepair: Type.String({ pattern: "\\S", maxLength: 500 }) },
      { additionalProperties: false },
    ),
    Type.Object({ id: checkId, verified: Type.Literal(true) }, { additionalProperties: false }),
  ]),
  {
    maxItems: MAX_AUTOMATION_CHECKS,
    description:
      'Report all checks and the overall outcome in one record_result call. For partial success: {"action":"record_result","outcome":"done","summary":"Processed available items","checks":[{"id":"calendar","requestRepair":"Reader failed"}]}. Hold the broken check’s checkpoint. The creating conversation handles repair. After recovery use the same ID with verified:true. No match or waiting is normal.',
  },
);
export type AutomationChecks = Static<typeof AutomationChecksSchema>;
