import { normalizePluginGatewayMethodScope } from "../../shared/gateway-method-policy.js";
import { ADMIN_SCOPE, type OperatorScope } from "../operator-scopes.js";
import type { GatewayClient } from "../server-methods/client-types.js";

export type GatewayReadSharing = {
  shareKey: (
    caller: {
      client: GatewayClient | null;
      read?: { shareable?: boolean };
    },
    params: Record<string, unknown>,
  ) => string | null;
  shareInvalidationEvents: readonly string[];
  shareMaxAgeMs: number;
};

export const NODE_GATEWAY_METHOD_SCOPE = "node" as const;
export const DYNAMIC_GATEWAY_METHOD_SCOPE = "dynamic" as const;

export type GatewayMethodScope =
  | OperatorScope
  | typeof NODE_GATEWAY_METHOD_SCOPE
  | typeof DYNAMIC_GATEWAY_METHOD_SCOPE;

export type GatewayMethodOwner =
  | { kind: "core"; area: string }
  | { kind: "plugin"; pluginId: string }
  | { kind: "channel"; channelId: string }
  | { kind: "aux"; area: string };

type GatewayMethodStartupAvailability = "available" | "unavailable-until-sidecars";
export type GatewayMethodProfileAccess = "independent" | "required";

export type GatewayMethodSessionAccess = {
  mode: "write";
  allowOwnSessionScope?: boolean;
  requiredTool?: string;
};

export type GatewayMethodHandler = (opts: never) => unknown;

export type GatewayMethodOperation =
  | "read"
  | "write"
  | ((params: Record<string, unknown> | undefined) => "read" | "write");

export type GatewayMethodDescriptor = Partial<GatewayReadSharing> & {
  operation?: GatewayMethodOperation;
  name: string;
  handler: GatewayMethodHandler;
  scope: GatewayMethodScope;
  owner: GatewayMethodOwner;
  profileAccess: GatewayMethodProfileAccess;
  sessionAccess?: GatewayMethodSessionAccess;
  since?: string;
  startup?: GatewayMethodStartupAvailability;
  lifetime?: "observation";
  controlPlaneWrite?: boolean;
  advertise?: boolean;
  description?: string;
};

export type GatewayMethodDescriptorInput = Omit<GatewayMethodDescriptor, "profileAccess"> & {
  profileAccess?: GatewayMethodProfileAccess;
};

export function createPluginGatewayMethodDescriptor(
  params: {
    pluginId: string;
    name: string;
    handler: GatewayMethodHandler;
    scope?: OperatorScope;
    profileAccess?: GatewayMethodProfileAccess;
    sessionAccess?: GatewayMethodSessionAccess;
  } & Partial<GatewayReadSharing>,
): GatewayMethodDescriptor {
  const normalizedScope = normalizePluginGatewayMethodScope(params.name, params.scope).scope;
  return {
    name: params.name,
    handler: params.handler,
    owner: { kind: "plugin", pluginId: params.pluginId },
    profileAccess: params.profileAccess ?? "required",
    ...(params.sessionAccess ? { sessionAccess: params.sessionAccess } : {}),
    ...(params.shareKey
      ? {
          shareKey: params.shareKey,
          shareInvalidationEvents: params.shareInvalidationEvents,
          shareMaxAgeMs: params.shareMaxAgeMs,
        }
      : {}),
    scope: normalizedScope ?? ADMIN_SCOPE,
  };
}

export type GatewayMethodServices = {
  readonly workerEnvironmentService: boolean;
  readonly workerPlacementDispatchService: boolean;
};

export type GatewayMethodRegistryView = {
  readonly methodServices?: GatewayMethodServices;
  pluginRegistry?: object;
  getDescriptor: (name: string) => GatewayMethodDescriptor | undefined;
  getHandler: (name: string) => GatewayMethodHandler | undefined;
  listMethods: () => string[];
  listAdvertisedMethods: () => string[];
  getScope: (name: string) => GatewayMethodScope | undefined;
  getSessionAccess?: (name: string) => GatewayMethodSessionAccess | undefined;
  getReadSharing?: (name: string) => GatewayReadSharing | undefined;
  isStartupUnavailable: (name: string) => boolean;
  isObservation: (name: string) => boolean;
  isControlPlaneWrite: (name: string) => boolean;
  requiresAuthenticatedProfile: (name: string) => boolean;
  descriptors: () => readonly GatewayMethodDescriptor[];
};
