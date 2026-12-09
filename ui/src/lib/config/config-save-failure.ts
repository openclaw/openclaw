// Settings and Search use this only after their routes load.
export type ConfigSaveFailureStatus = "error" | "rejected" | "recovery" | "deferred";

export function isConfigSaveFailureStatus(
  state: string | undefined,
): state is ConfigSaveFailureStatus {
  return state === "error" || state === "rejected" || state === "recovery" || state === "deferred";
}
