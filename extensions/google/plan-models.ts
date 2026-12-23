/**
 * Google AI Ultra plan release models. Plan tokens cannot call models.list, so Google
 * publishes this fixed list (Connect with Gemini docs, "Release model catalog").
 */
export const GOOGLE_PLAN_SEARCH_DEFAULT_MODEL_ID = "gemini-4-hydrogen";

export const GOOGLE_PLAN_MODEL_IDS: ReadonlySet<string> = new Set([
  "gemini-helium",
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-3.5-flash-lite",
  "gemini-flash-lite-latest",
]);

/** Models verified to stream tool-call arguments on both the plan and AI Studio API-key routes. */
export const GOOGLE_STREAMED_TOOL_ARGUMENT_MODEL_IDS: ReadonlySet<string> = new Set([
  "gemini-helium",
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-3.5-flash-lite",
]);
