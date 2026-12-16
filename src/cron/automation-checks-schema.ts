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
      "record_result: for a broken check in this job, hold its checkpoint and ask the creating conversation to fix it with {id, requestRepair: reason}. Use a stable check id. Report {id, verified: true} only after that check succeeds. No match or waiting on someone is normal.",
  },
);
export type AutomationChecks = Static<typeof AutomationChecksSchema>;
