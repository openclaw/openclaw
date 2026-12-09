export function resolveRelayAuthRelease(
  raw,
  builtAt = new Date().toISOString(),
  releaseBuild = false,
  privateQa = false,
) {
  if (!raw) {
    return {
      phase: "grace",
      clientsAvailableAt: null,
      graceReleasedAt: null,
      strictNotBefore: null,
    };
  }
  const value = JSON.parse(raw);
  if (value?.phase === "strict-rehearsal") {
    if (releaseBuild || !privateQa || Object.keys(value).length !== 1) {
      throw new Error("Browser relay strict rehearsal is not a publishable release");
    }
    return {
      phase: "strict",
      rehearsal: true,
      clientsAvailableAt: null,
      graceReleasedAt: null,
      strictNotBefore: null,
    };
  }
  const buildTime = Date.parse(builtAt);
  if (!Number.isFinite(buildTime)) {
    throw new Error("Browser relay build timestamp is invalid");
  }
  if (!value || !["grace", "strict"].includes(value.phase)) {
    throw new Error("Browser relay release phase must be grace or strict");
  }
  const date = (name) => {
    const result = Date.parse(value[name]);
    if (
      typeof value[name] !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value[name]) ||
      !Number.isFinite(result) ||
      result > buildTime
    ) {
      throw new Error(`Browser relay release ${name} must be a published UTC date`);
    }
    return result;
  };
  if (
    typeof value.extensionVersion !== "string" ||
    !value.extensionVersion.trim() ||
    typeof value.mcporterVersion !== "string" ||
    !value.mcporterVersion.trim()
  ) {
    throw new Error("Browser relay release requires both published client versions");
  }
  const available = date("clientsAvailableAt");
  const grace = date("graceReleasedAt");
  const strictNotBefore = new Date(Math.max(available, grace) + 30 * 86_400_000).toISOString();
  if (value.phase === "strict" && buildTime < Date.parse(strictNotBefore)) {
    throw new Error(`Browser relay strict release cannot be built before ${strictNotBefore}`);
  }
  return {
    phase: value.phase,
    extensionVersion: value.extensionVersion,
    mcporterVersion: value.mcporterVersion,
    clientsAvailableAt: new Date(available).toISOString(),
    graceReleasedAt: new Date(grace).toISOString(),
    strictNotBefore,
  };
}
