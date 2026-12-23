import { isIP } from "node:net";
import { normalizeHostname } from "../infra/net/hostname.js";
import {
  isBlockedHostnameOrIp,
  resolvePinnedHostnameWithPolicy,
  SsrFBlockedError,
  type SsrFPolicy,
} from "../infra/net/ssrf.js";
import { buildTimeoutAbortSignal } from "../utils/fetch-timeout.js";

export function isDirectOnlyHostname(host: string, policy?: SsrFPolicy): boolean {
  return (
    (!host.includes(".") && !isIP(host)) ||
    /(?:^|\.)(?:ts\.net|home\.arpa|lan|localdomain)$/.test(host) ||
    isBlockedHostnameOrIp(host) ||
    Boolean(policy?.allowedHostnames?.some((trusted) => normalizeHostname(trusted) === host))
  );
}

export async function assertExplicitWebFetchTarget(
  url: string,
  policy: SsrFPolicy | undefined,
  signal?: AbortSignal,
): Promise<void> {
  const parsed = URL.parse(url);
  if (
    !parsed ||
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    policy?.blockedHostnames?.length ||
    policy?.hostnameAllowlist?.length ||
    isDirectOnlyHostname(normalizeHostname(parsed.hostname), policy)
  ) {
    throw new SsrFBlockedError(
      "This target cannot be sent to a web fetch provider. Omit --provider to use the guarded built-in fetcher.",
    );
  }
  const deadline = buildTimeoutAbortSignal({ signal, timeoutMs: 30000 });
  try {
    const { addresses } = await resolvePinnedHostnameWithPolicy(parsed.hostname, {
      signal: deadline.signal,
    });
    if (!addresses.every((address) => isIP(address))) {
      throw new SsrFBlockedError("Could not establish a public web fetch target.");
    }
  } finally {
    deadline.cleanup();
  }
}
