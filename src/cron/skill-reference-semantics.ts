import { sha256Base64Url } from "../infra/crypto-digest.js";

export type SkillReferenceSemantics = `explicit-v1:${string}`;

export function stampSkillReferenceSemantics(message: string): SkillReferenceSemantics {
  return `explicit-v1:${sha256Base64Url(message)}`;
}

export function hasSkillReferenceOptIn(marker: string | undefined, message: string): boolean {
  return marker === stampSkillReferenceSemantics(message);
}

export function isStaleSkillReferenceMarker(config: Record<string, unknown>): boolean {
  return (
    typeof config.skillReferenceSemantics === "string" &&
    /^explicit-v1:[A-Za-z0-9_-]{43}$/.test(config.skillReferenceSemantics) &&
    hasInvalidSkillReferenceMarker(config)
  );
}

export function hasInvalidSkillReferenceMarker(config: Record<string, unknown>): boolean {
  if (!Object.hasOwn(config, "skillReferenceSemantics")) {
    return false;
  }
  const probe = { ...config };
  stripInvalidSkillReferenceMarker(probe);
  return !Object.hasOwn(probe, "skillReferenceSemantics");
}

export function stripInvalidSkillReferenceMarker(config: Record<string, unknown>): void {
  const payload =
    config.payload !== null && typeof config.payload === "object" && !Array.isArray(config.payload)
      ? (config.payload as Record<string, unknown>)
      : undefined;
  const message =
    config.pluginCommand === undefined &&
    (payload?.kind === "agentTurn" ||
      (payload?.kind === "accessAgentTurn" && config.cyberAccessProgram !== undefined))
      ? payload.message
      : undefined;
  if (
    typeof message !== "string" ||
    !hasSkillReferenceOptIn(
      typeof config.skillReferenceSemantics === "string"
        ? config.skillReferenceSemantics
        : undefined,
      message,
    )
  ) {
    delete config.skillReferenceSemantics;
  }
}
