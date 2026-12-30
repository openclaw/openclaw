import { listen } from "../../lib/reactive/listener.ts";

const PORTAL_REACHABILITY_TIMEOUT_MS = 4_000;

export type PortalReachability = "reachable" | "unreachable" | "blocked";

export async function probePortalReachable(url: string): Promise<PortalReachability> {
  const target = URL.parse(url);
  if (!target) {
    return "unreachable";
  }
  const failure = Promise.withResolvers<PortalReachability>();
  const signal = AbortSignal.timeout(PORTAL_REACHABILITY_TIMEOUT_MS);
  const stopTimeout = listen(signal, "abort", () => failure.resolve("unreachable"));
  const onViolation = (event: SecurityPolicyViolationEvent) => {
    if (
      event.disposition === "enforce" &&
      event.effectiveDirective === "connect-src" &&
      URL.parse(event.blockedURI)?.origin === target.origin
    ) {
      failure.resolve("blocked");
    }
  };
  const stopViolation =
    typeof document === "undefined"
      ? undefined
      : listen(document, "securitypolicyviolation", onViolation);
  try {
    await fetch(url, {
      mode: "no-cors",
      signal,
    });
    return "reachable";
  } catch {
    return stopViolation ? await failure.promise : "unreachable";
  } finally {
    stopViolation?.();
    stopTimeout();
  }
}
