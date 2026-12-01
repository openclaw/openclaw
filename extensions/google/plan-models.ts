/**
 * Google AI Ultra plan release models. Plan tokens cannot call models.list, so Google
 * publishes this fixed list (Connect with Gemini docs, "Release model catalog").
 */
export const GOOGLE_PLAN_MODEL_IDS: ReadonlySet<string> = new Set([
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-3.5-flash-lite",
  "gemini-flash-lite-latest",
]);

/** Plan models the Gemini API key route does not serve. */
export const GOOGLE_PLAN_ONLY_MODEL_IDS: ReadonlySet<string> = new Set([
  "gemini-4-neon",
  "gemini-4-carbon",
]);
