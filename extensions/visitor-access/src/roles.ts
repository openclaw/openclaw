import type { PluginRuntime } from "../api.js";
import { VisitorAccessError } from "./errors.js";

type VisitorRuntimeConfig = ReturnType<PluginRuntime["config"]["current"]>;
export type GatewayRoles = NonNullable<VisitorRuntimeConfig["gateway"]>["roles"];
type GatewayRole = NonNullable<GatewayRoles>["definitions"][string];

export function profileUsesVisitorRole(
  roles: GatewayRoles,
  profile: { id: string; role?: string | null },
): boolean {
  return (
    profile.id !== "gateway-owner" &&
    (!profile.role ||
      profile.role === roles?.default ||
      !Object.hasOwn(roles?.definitions ?? {}, profile.role))
  );
}

function visitorRoleProblems(role: GatewayRole): string[] {
  const problems: string[] = [];
  if (role.accessPolicyPlugin !== "visitor-access") {
    problems.push('Set accessPolicyPlugin to "visitor-access".');
  }
  if (role.sessions.others !== "view" && role.sessions.others !== "invited") {
    problems.push('Set sessions.others to "invited" or "view".');
  }
  if (role.sandbox !== "required") {
    problems.push('Set sandbox to "required".');
  }
  if (role.modelPolicy === undefined) {
    problems.push(
      "Set modelPolicy explicitly. Use {} for the source agent's primary and fallback models, or configure exclusions before enabling guest access.",
    );
  }
  if (role.agents !== "*" && role.agents.length === 0) {
    problems.push("Allow at least one agent in the role’s agents list.");
  }
  if (!role.scopes.includes("operator.sessions.write")) {
    problems.push("Add operator.sessions.write to scopes.");
  }
  if (
    role.scopes.some(
      (scope) => scope !== "operator.sessions.read" && scope !== "operator.sessions.write",
    )
  ) {
    problems.push(
      "Remove scopes other than operator.sessions.write and optional operator.sessions.read.",
    );
  }
  return problems;
}

export function isRestrictedVisitorRole(role: GatewayRole): boolean {
  return visitorRoleProblems(role).length === 0;
}

export class VisitorRoleError extends VisitorAccessError {}

export function resolveVisitorRole(config: VisitorRuntimeConfig) {
  const roles = config.gateway?.roles;
  const name = roles?.default;
  if (!name || !roles) {
    throw new VisitorRoleError(
      "Visitor Access needs a restricted guest role. Define staff and guest roles in gateway.roles.definitions. Assign staff roles before changing the default. Set gateway.roles.default to the guest role name.",
    );
  }
  const role = Object.hasOwn(roles.definitions, name) ? roles.definitions[name] : undefined;
  if (!role) {
    throw new VisitorRoleError(
      "The role named by gateway.roles.default is not defined in gateway.roles.definitions. Define the restricted guest role or correct the default name.",
    );
  }
  const problems = visitorRoleProblems(role);
  if (problems.length) {
    const recovery =
      role.accessPolicyPlugin === "visitor-access"
        ? "Correct the existing guest role in place."
        : "If this is your dedicated guest role, correct it in place. For a staff default: Keep staff roles unchanged and configure a separate guest role in gateway.roles.definitions. Assign staff roles before changing gateway.roles.default.";
    throw new VisitorRoleError(
      `${recovery} Missing guest role requirements: ${problems.join(" ")}`,
    );
  }
  return { name, role };
}
