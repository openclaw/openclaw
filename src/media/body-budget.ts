// Internal marker survives option spreads without widening public SDK signatures.
const bodyBudget = Symbol.for("openclaw.media.interactive-body-budget");
export const interactiveMediaBudget = { [bodyBudget]: true } as const;
export function hasInteractiveMediaBudget(options: object) {
  return bodyBudget in options;
}
export function mediaReadOptions(options: { readIdleTimeoutMs?: number }) {
  return {
    readIdleTimeoutMs: options.readIdleTimeoutMs,
    ...(hasInteractiveMediaBudget(options) ? interactiveMediaBudget : {}),
  };
}
