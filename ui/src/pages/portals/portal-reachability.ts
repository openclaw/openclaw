import { listen } from "../../lib/reactive/listener.ts";
import { resolveUiTimeoutMs } from "../../lib/ui-timeouts.ts";

const PORTAL_REACHABILITY_TIMEOUT_MS = 4_000;

export type PortalReachability = "reachable" | "unreachable" | "blocked";

export async function probePortalReachable(url: string): Promise<PortalReachability> {
  const target = URL.parse(url);
  if (!target) {
    return "unreachable";
  }
  let blocked = false;
  const onViolation = (event: Event) => {
    if (URL.parse((event as SecurityPolicyViolationEvent).blockedURI)?.origin === target.origin) {
      blocked = true;
    }
  };
  const stopViolation =
    typeof document === "undefined"
      ? undefined
      : listen(document, "securitypolicyviolation", onViolation);
  try {
    await fetch(url, {
      mode: "no-cors",
      signal: AbortSignal.timeout(
        resolveUiTimeoutMs("ui.portals.reachability", PORTAL_REACHABILITY_TIMEOUT_MS),
      ),
    });
    return "reachable";
  } catch {
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    return blocked ? "blocked" : "unreachable";
  } finally {
    stopViolation?.();
  }
}
