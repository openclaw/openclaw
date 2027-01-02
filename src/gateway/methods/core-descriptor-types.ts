import type {
  GatewayMethodDescriptor,
  GatewayMethodOperation,
  GatewayReadSharing,
  GatewayMethodScope,
  GatewayMethodSessionAccess,
} from "./descriptor.js";
export type CoreGatewayMethodSpec = Partial<GatewayReadSharing> & {
  name: string;
  operation: GatewayMethodOperation;
  family?: string;
  scope: GatewayMethodScope;
  since?: string;
  advertise?: false;
  startup?: true;
  lifetime?: GatewayMethodDescriptor["lifetime"];
  controlPlaneWrite?: true;
  compatibilityRestored?: true;
  description?: string;
  sessionAccess?: GatewayMethodSessionAccess;
  profileAccess?: "required";
};

type CoreGatewayMethodPolicy = Pick<
  CoreGatewayMethodSpec,
  | "operation"
  | "shareKey"
  | "shareInvalidationEvents"
  | "shareMaxAgeMs"
  | "advertise"
  | "startup"
  | "lifetime"
  | "controlPlaneWrite"
  | "compatibilityRestored"
  | "description"
  | "sessionAccess"
  | "profileAccess"
>;
export type CoreGatewayMethodSpecRow = readonly [
  name: string,
  family: string | null,
  scope: GatewayMethodScope,
  since: string,
  policy: CoreGatewayMethodPolicy,
];
