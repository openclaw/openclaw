export const STRICT_RELAY_AUTH_RELEASE = Object.freeze({
  minimumAuthVersion: 3,
  v2ExpiresAt: null,
  phase: "strict",
  rehearsal: false,
});

export function resolveRelayAuthRelease(raw, _builtAt, releaseBuild = false) {
  if (!raw) {
    return { ...STRICT_RELAY_AUTH_RELEASE };
  }
  const value = JSON.parse(raw);
  if (value?.phase !== "rehearsal" || releaseBuild) {
    throw new Error(
      "Browser relay phases require a qualified release plan; rehearsal is not publishable",
    );
  }
  const utc = (date) =>
    typeof date === "string" &&
    /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$/.test(date) &&
    Number.isFinite(Date.parse(date)) &&
    new Date(date).toISOString() === date;
  if (
    !["grace", "strict"].includes(value.effectivePhase) ||
    !utc(value.clockAt) ||
    (value.effectivePhase === "grace" && !utc(value.v2ExpiresAt)) ||
    Object.keys(value).some(
      (key) => !["phase", "effectivePhase", "clockAt", "v2ExpiresAt"].includes(key),
    )
  ) {
    throw new Error("Invalid browser relay controlled-clock rehearsal");
  }
  return {
    minimumAuthVersion: value.effectivePhase === "grace" ? 2 : 3,
    v2ExpiresAt: value.effectivePhase === "grace" ? value.v2ExpiresAt : null,
    phase: value.effectivePhase,
    rehearsal: true,
    clockAt: value.clockAt,
  };
}
