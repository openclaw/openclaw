import {
  buildControlUiResourcePath,
  canonicalizeControlUiUserAvatarPath,
  parseControlUiResourcePath,
} from "../../../src/gateway/control-ui-resource-routes.js";
import { fnv1aUtf16 } from "../../../src/shared/fnv1a.js";
import { configuredUiDevGateway, uiDevGatewayResourceUrl } from "../dev-gateway.ts";
import { formatSenderLabel, type SenderIdentity } from "./chat/sender-label.ts";
import { takeGraphemes } from "./graphemes.ts";
import { readAvatarGatewayContext } from "./identity-avatar-context.ts";

export type IdentityAvatarInput = SenderIdentity;

const ORIGIN_PROBE = "https://origin-probe.invalid";

export function resolveTrustedAvatarUrl(
  value: string,
  gatewayOrigin: string | null,
  resourceBasePath = readAvatarGatewayContext().resourceBasePath,
): string | null {
  try {
    let parsed = new URL(value, ORIGIN_PROBE);
    const devGateway = configuredUiDevGateway();
    if (devGateway) {
      const gatewayBasePath = new URL(devGateway.gatewayUrl).pathname.replace(/\/$/u, "");
      const userPath = canonicalizeControlUiUserAvatarPath(parsed.pathname, gatewayBasePath);
      if (userPath) {
        parsed.pathname = `${gatewayBasePath}${userPath}`;
      }
      const avatarUrl =
        parsed.origin === ORIGIN_PROBE ? `${parsed.pathname}${parsed.search}` : parsed.href;
      parsed = new URL(uiDevGatewayResourceUrl(avatarUrl), ORIGIN_PROBE);
    }
    const relativeRoute = parsed.origin === ORIGIN_PROBE;
    const userPath = canonicalizeControlUiUserAvatarPath(parsed.pathname, resourceBasePath);
    const agentPath = parseControlUiResourcePath("agentAvatar", parsed.pathname, resourceBasePath);
    const pathname = userPath
      ? `${resourceBasePath}${userPath}`
      : agentPath.matched && agentPath.value
        ? buildControlUiResourcePath("agentAvatar", resourceBasePath, agentPath.value)
        : null;
    if (!pathname) {
      return null;
    }
    const suffix = `${pathname}${parsed.search}`;
    if (relativeRoute) {
      return gatewayOrigin ? new URL(suffix, gatewayOrigin).toString() : suffix;
    }
    return gatewayOrigin && parsed.origin === gatewayOrigin ? gatewayOrigin + suffix : null;
  } catch {
    return null;
  }
}

export type ResolvedIdentityAvatar =
  | { kind: "profile"; url: string }
  | { kind: "initials"; initials: string; colorSeed: number };

export function resolveAvatarInitials(
  input: IdentityAvatarInput,
): Extract<ResolvedIdentityAvatar, { kind: "initials" }> {
  const id = input.id?.trim();
  const label =
    input.identity?.type === "observation" && input.identity.pluginId === "reef"
      ? input.identity.id
      : (formatSenderLabel(input) ?? "?");
  const words = label.trim().split(/\s+/u).filter(Boolean).slice(0, 2);
  const initials = words.map((word) => takeGraphemes(word, 1)).join("");
  return {
    kind: "initials",
    initials: initials.toUpperCase() || "?",
    colorSeed: fnv1aUtf16(id || label),
  };
}

export function resolveIdentityHue(input: IdentityAvatarInput): number {
  return resolveAvatarInitials(input).colorSeed % 360;
}

export function resolveAvatar(input: IdentityAvatarInput): ResolvedIdentityAvatar {
  const identity = input.identity;
  if (identity && identity.type !== "profile" && identity.type !== "agent") {
    return resolveAvatarInitials(input);
  }
  const { origin: gatewayOrigin, resourceBasePath } = readAvatarGatewayContext();

  const profileAvatarUrl = input.profileAvatarUrl?.trim();
  if (profileAvatarUrl) {
    const trusted = resolveTrustedAvatarUrl(profileAvatarUrl, gatewayOrigin);
    if (
      trusted &&
      (!identity ||
        parseControlUiResourcePath(
          identity.type === "agent" ? "agentAvatar" : "userAvatar",
          new URL(trusted, ORIGIN_PROBE).pathname,
          resourceBasePath,
        ).matched)
    ) {
      return { kind: "profile", url: trusted };
    }
  }

  return resolveAvatarInitials(input);
}
