import type { Channel } from "../../../packages/openclaw-id-protocol/src/index.js";
import { sha256HexPrefixCore } from "../../infra/crypto-digest.js";
import { emitTrustedSecurityEvent } from "../../infra/diagnostic-events.js";
import type { AuthorityRefusal } from "../openclaw-id/authority-result.js";
import {
  resolveOpenClawIdClientChannel,
  resolveOpenClawIdSignInRoute,
} from "../openclaw-id/channel.js";
import type { GatewayClient } from "./client-types.js";
import {
  currentPersonalProfileClient,
  preparePersonalProfileAction,
} from "./personal-profile-authorization.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export type RemoteAccessSetupRoute = "local" | "personal_admin";

export type RemoteAccessSetup = {
  route: RemoteAccessSetupRoute;
  channel: Extract<Channel, "local_operator">;
  profileId?: string;
  assertCurrent: () => void;
};

const refusal = (code: string, detail: string): AuthorityRefusal => ({ ok: false, code, detail });

const isLabsOn = (opts: Pick<GatewayRequestHandlerOptions, "context">) =>
  opts.context.getRuntimeConfig().gateway?.openclawId?.enabled === true;

export function resolveRemoteAccessSetupRoute(
  client: GatewayClient | null | undefined,
): RemoteAccessSetupRoute | null {
  if (resolveOpenClawIdClientChannel(client) === "local_operator") {
    return "local";
  }
  return resolveOpenClawIdSignInRoute(client) === "device" &&
    client?.connect.scopes?.includes("operator.admin")
    ? "personal_admin"
    : null;
}

export async function prepareRemoteAccessSetup(
  opts: Pick<GatewayRequestHandlerOptions, "client" | "context" | "signal">,
): Promise<RemoteAccessSetup | AuthorityRefusal> {
  const route = resolveRemoteAccessSetupRoute(opts.client);
  if (route === "local") {
    return { route, channel: "local_operator", assertCurrent: () => {} };
  }
  if (resolveOpenClawIdSignInRoute(opts.client) !== "device") {
    return refusal(
      "not_local_operator",
      "Turn on remote access from the computer that runs this claw, or as an admin signed in through a personal sign-in such as Tailscale",
    );
  }
  const changed = () => new Error("this connection changed");
  try {
    if (!route) {
      throw changed();
    }
    const action = await preparePersonalProfileAction(opts, "operator.admin");
    const client = opts.client;
    const assertCurrent = () => {
      action.assertCurrent();
      currentPersonalProfileClient(opts, "operator.admin", action.owner);
      if (
        !isLabsOn(opts) ||
        resolveRemoteAccessSetupRoute(client) !== "personal_admin" ||
        client?.authenticatedUserProfile?.profileId !== action.owner
      ) {
        throw changed();
      }
    };
    assertCurrent();
    return { route, channel: "local_operator", profileId: action.owner, assertCurrent };
  } catch {
    return refusal(
      "not_admin",
      "Only an admin signed in through a personal sign-in can turn on remote access",
    );
  }
}

function hashed(value: string | undefined): string | undefined {
  return value ? `sha256:${sha256HexPrefixCore(value, 12)}` : undefined;
}

export function auditRemoteAccessSetup(
  opts: Pick<GatewayRequestHandlerOptions, "client" | "context">,
  params: {
    action: string;
    setup: RemoteAccessSetup | null;
    outcome: "success" | "denied" | "failure";
    code?: string;
  },
) {
  const client = opts.client;
  const route = params.setup?.route ?? resolveRemoteAccessSetupRoute(client) ?? "refused";
  const via =
    route === "local"
      ? "loopback"
      : resolveOpenClawIdClientChannel(client) === "tunnel"
        ? "openclaw-id-tunnel"
        : (client?.authPolicy?.authMethod ?? "unknown");
  const profileId = params.setup?.profileId ?? client?.authenticatedUserProfile?.profileId;
  const user = client?.authenticatedUserId;
  const line = [
    `openclaw-id: remote access ${params.action} ${params.outcome}`,
    params.code ? `code=${params.code}` : undefined,
    `route=${route}`,
    `via=${via}`,
    profileId ? `profile=${profileId}` : undefined,
    user ? `user=${user}` : undefined,
  ]
    .filter(Boolean)
    .join(" ");
  if (params.outcome === "success") {
    opts.context.logGateway.info(line);
  } else {
    opts.context.logGateway.warn(line);
  }
  emitTrustedSecurityEvent({
    category: "auth",
    action: `openclaw_id.remote_access.${params.action}`,
    outcome: params.outcome,
    severity: params.outcome === "success" ? "medium" : "low",
    actor: {
      kind: "operator",
      ...(hashed(profileId) ? { idHash: hashed(profileId) } : {}),
      channel: via,
      ...(route === "personal_admin" ? { role: "admin" } : {}),
    },
    target: { kind: "gateway", name: "openclaw-id" },
    policy: {
      id: "openclaw_id.remote_access_setup",
      decision: params.outcome === "denied" ? "deny" : "allow",
      ...(params.code ? { reason: params.code } : {}),
    },
    control: { id: "openclaw_id.root_ceremony", family: "authorization" },
    attributes: { route },
  });
}
