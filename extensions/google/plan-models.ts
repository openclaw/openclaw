export const GOOGLE_PLAN_DEFAULT_MODEL_ID = "gemini-4-hydrogen";

export const GOOGLE_PLAN_MODEL_IDS: ReadonlySet<string> = new Set([
  "gemini-helium",
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-3.5-flash-lite",
  "gemini-flash-lite-latest",
]);

/** Stable only opts Helium into streamed tool arguments on createPerUserQuota. */
export const GOOGLE_PLAN_STREAMED_TOOL_ARGUMENT_MODEL_IDS: ReadonlySet<string> = new Set([
  "gemini-helium",
]);
