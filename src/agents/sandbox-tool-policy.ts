import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import type { SandboxToolPolicy } from "./sandbox/types.js";

export const IMPLICIT_ALLOW_ALL_FROM_ALSO_ALLOW = Symbol.for(
  "openclaw.toolPolicy.implicitAllowAllFromAlsoAllow",
);

export type SandboxToolPolicyConfig = {
  allow?: string[];
  alsoAllow?: string[];
  deny?: string[];
  [IMPLICIT_ALLOW_ALL_FROM_ALSO_ALLOW]?: boolean;
};

export function pickSandboxToolPolicy(
  config?: SandboxToolPolicyConfig,
): SandboxToolPolicy | undefined {
  if (!config) {
    return undefined;
  }
  const base = Array.isArray(config.allow) ? config.allow : undefined;
  const extra = Array.isArray(config.alsoAllow) ? config.alsoAllow : undefined;
  const allowFromAlsoAllowOnly =
    config[IMPLICIT_ALLOW_ALL_FROM_ALSO_ALLOW] ||
    (!base && extra && extra.length > 0 && !extra.some((entry) => entry.trim() === "*"));
  const allow = extra?.length ? uniqueStrings([...(base?.length ? base : ["*"]), ...extra]) : base;
  const deny = Array.isArray(config.deny) ? config.deny : undefined;
  if (!allow && !deny) {
    return undefined;
  }
  const policy = { allow, deny } as SandboxToolPolicy & {
    [IMPLICIT_ALLOW_ALL_FROM_ALSO_ALLOW]?: true;
  };
  if (allowFromAlsoAllowOnly) {
    Object.defineProperty(policy, IMPLICIT_ALLOW_ALL_FROM_ALSO_ALLOW, {
      value: true,
    });
  }
  return policy;
}
