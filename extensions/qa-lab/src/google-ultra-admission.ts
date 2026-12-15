export const QA_GOOGLE_ULTRA_SCENARIO_ID = "google-ai-ultra-oauth";
export const QA_GOOGLE_ULTRA_STATE_DIR = "OPENCLAW_QA_GOOGLE_ULTRA_STATE_DIR";
export const QA_GOOGLE_ULTRA_ADMITTED_STATE_DIR = "OPENCLAW_QA_GOOGLE_ULTRA_ADMITTED_STATE_DIR";
export const QA_GOOGLE_ULTRA_LIVE_MODEL = "google/gemini-3.5-flash-lite";
export const QA_GOOGLE_ULTRA_LOCAL_CLI_REQUIRED =
  "Google AI Ultra live QA requires an explicit local QA CLI invocation with an approved state directory.";

export function selectsGoogleUltraLiveQa(
  providerMode: string | undefined,
  scenarioIds: readonly string[] | null | undefined,
) {
  return (
    providerMode === "live-frontier" && scenarioIds?.includes(QA_GOOGLE_ULTRA_SCENARIO_ID) === true
  );
}

export function stripGoogleUltraQaStateEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env };
  delete clean[QA_GOOGLE_ULTRA_STATE_DIR];
  delete clean[QA_GOOGLE_ULTRA_ADMITTED_STATE_DIR];
  return clean;
}
