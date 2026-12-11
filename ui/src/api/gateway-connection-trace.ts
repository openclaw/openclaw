let nextGeneration = 0;

const closeReasons = new Set([
  "connect timeout",
  "connect challenge timeout",
  "connect challenge missing nonce",
  "inbound silence probe timeout",
  "early Gateway handoff retired",
  "terminal open watchdog timeout",
  "event sequence gap",
  "chat stream baseline missing",
  "session row baseline missing",
  "scope upgrade approved",
  "Talk detach close failed",
  "terminal replay failed",
]);

export function createGatewayConnectionTrace() {
  if (
    typeof window === "undefined" ||
    new URLSearchParams(window.location.search).get("gatewayTrace") !== "1"
  ) {
    return undefined;
  }
  const generation = ++nextGeneration;
  return (phase: string, initiator?: string, code?: number, reason?: string) => {
    console.info(
      "[gateway-trace] " +
        JSON.stringify({
          generation,
          atMs: Date.now(),
          phase,
          initiator,
          code,
          reason: reason === undefined ? undefined : closeReasons.has(reason) ? reason : "other",
        }),
    );
  };
}
