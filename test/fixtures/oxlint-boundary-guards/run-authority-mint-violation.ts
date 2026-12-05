import { createAdmittedRunOperatorAuthority } from "../../../src/agents/admitted-run-context.js";

type Authority = Parameters<typeof createAdmittedRunOperatorAuthority>[0];

// A started run that rebuilds its authority with its own revocation signal.
export function retain(authority: Authority, signal: AbortSignal) {
  return createAdmittedRunOperatorAuthority({ ...authority, signal });
}
