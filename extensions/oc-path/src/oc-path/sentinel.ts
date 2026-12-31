export const REDACTED_SENTINEL = "__OPENCLAW_REDACTED__";

export class OcEmitSentinelError extends Error {
  constructor(path: string) {
    super(`emit refused to write "${REDACTED_SENTINEL}" sentinel literal at ${path}`);
    this.name = "OcEmitSentinelError";
  }
}

export function guardSentinel(value: unknown, ocPath: string | (() => string)): void {
  if (typeof value === "string" && value.includes(REDACTED_SENTINEL)) {
    throw new OcEmitSentinelError(typeof ocPath === "function" ? ocPath() : ocPath);
  }
}
