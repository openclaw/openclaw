import {
  parseStatement,
  type AuthorityEvent,
  type AuthorityState,
  type IrohEndpointKey,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { getRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { onOperatorRolePolicyChanged } from "../operator-role-policy.js";
import type { AuthorityRefusal } from "./authority-result.js";

class MemberRoleRefusal extends Error {
  constructor(
    readonly code: "role_undefined" | "sandbox_unavailable",
    detail: string,
  ) {
    super(detail);
  }
}

export function refuseMemberRole(error: unknown): AuthorityRefusal {
  if (error instanceof MemberRoleRefusal) {
    return { ok: false, code: error.code, detail: error.message };
  }
  throw error;
}

function changedMemberRole(input: unknown): string | undefined {
  const change = parseStatement(input, "MembershipChange");
  return change.ok && change.statement.body.target.op === "set_role"
    ? change.statement.body.target.role
    : undefined;
}

export function assertMemberRoleDefined(input: unknown) {
  const change = parseStatement(input, "MembershipChange");
  const target =
    change.ok && change.statement.body.target.op === "set_role"
      ? change.statement.body.target
      : undefined;
  const role = target?.role;
  if (
    role !== undefined &&
    !Object.hasOwn(getRuntimeConfigSnapshot()?.gateway?.roles?.definitions ?? {}, role)
  ) {
    throw new MemberRoleRefusal(
      "role_undefined",
      `The role ${role} is not defined on this claw. Choose another role on the Access page.`,
    );
  }
  return target;
}

function invitedMemberRole(cap: unknown): string | undefined {
  const parsed = parseStatement(cap, "InviteCap");
  return parsed.ok ? parsed.statement.body.role : undefined;
}

export async function assertSandboxGrantReady(grant: unknown): Promise<void> {
  const role = changedMemberRole(grant) ?? invitedMemberRole(grant);
  const cfg = getRuntimeConfigSnapshot() ?? undefined;
  const definitions = cfg?.gateway?.roles?.definitions ?? {};
  const definition =
    role !== undefined && Object.hasOwn(definitions, role) ? definitions[role] : undefined;
  if (role === undefined || definition?.sandbox !== "required") {
    return;
  }
  const { createRoleSandboxReadinessCheck, sandboxUnavailableDetail } =
    await import("./sandbox-availability.js");
  const readiness = await createRoleSandboxReadinessCheck(cfg)(definition.agents);
  if (readiness.ready === false) {
    throw new MemberRoleRefusal("sandbox_unavailable", sandboxUnavailableDetail(role, readiness));
  }
}

export function roleChangeDisconnects(
  before: AuthorityState,
  after: AuthorityState,
): AuthorityEvent[] {
  const peerKeys = Object.entries(after.members).flatMap(([accountId, member]) => {
    const previous = before.members[accountId];
    return previous && previous.role !== member.role ? member.peer_keys : [];
  });
  return peerKeys.length > 0 ? [{ type: "disconnect", peer_keys: peerKeys }] : [];
}

/** Keys that a signed change removes on purpose, not ones it replaces, expires or only reconnects. */
export function removedDevicePeers(
  input: unknown,
  events: readonly AuthorityEvent[],
): IrohEndpointKey[] {
  const parsed = parseStatement(input);
  if (!parsed.ok) {
    return [];
  }
  if (parsed.statement.type !== "Revocation") {
    const change = parseStatement(input, "MembershipChange");
    const op = change.ok && change.statement.body.target.op;
    if (op !== "remove" && op !== "revoke_device") {
      return [];
    }
  }
  return events.flatMap((event) => (event.type === "disconnect" ? event.peer_keys : []));
}

export function publishMemberProfileRoleChanges(params: {
  enabled: () => boolean;
  changed: () => void;
  publish: () => Promise<void>;
  warn: (message: string) => void;
}): () => void {
  return onOperatorRolePolicyChanged(() => {
    if (!params.enabled()) {
      return;
    }
    params.changed();
    void params
      .publish()
      .catch((error: unknown) =>
        params.warn(`openclaw-id: role label publication failed: ${String(error)}`),
      );
  });
}
