import type { Ed25519PublicKey, IrohEndpointKey, KeyFingerprint } from "../keys.js";
import type { MemberRole, SignedStatement, UnixSeconds } from "../statements/types.js";
import type { ClawDescriptor } from "./descriptor.js";
import type { MailboxMessage, MailboxPayload, MailboxRecipient } from "./mailbox.js";

export type DiscoveryAuth = "user" | "device" | "gateway" | "relay" | "node" | "statement";

export const DISCOVERY_ENDPOINTS = {
  createEnrollmentCode: { method: "POST", path: "/v1/enrollment-codes", auth: "user" },
  checkClawName: { method: "POST", path: "/v1/claw-names", auth: "gateway" },
  registerClaw: { method: "POST", path: "/v1/claws", auth: "gateway" },
  getRegistration: { method: "GET", path: "/v1/claws/{claw_id}/registration", auth: "gateway" },
  listClaws: { method: "GET", path: "/v1/claws", auth: "user" },
  publishDescriptor: { method: "PUT", path: "/v1/claws/{claw_id}/descriptor", auth: "gateway" },
  getPublishedDescriptor: {
    method: "POST",
    path: "/v1/claws/{claw_id}/published-descriptor",
    auth: "gateway",
  },
  getNodeDescriptor: { method: "GET", path: "/v1/claws/{claw_id}/node/descriptor", auth: "node" },
  sendNodeMail: { method: "POST", path: "/v1/claws/{claw_id}/mailbox/node", auth: "node" },
  getDescriptor: { method: "GET", path: "/v1/claws/{claw_id}/descriptor", auth: "user" },
  publishSnapshot: { method: "PUT", path: "/v1/claws/{claw_id}/snapshot", auth: "gateway" },
  getSnapshot: { method: "GET", path: "/v1/claws/{claw_id}/snapshot", auth: "user" },
  bindDevice: { method: "POST", path: "/v1/devices", auth: "device" },
  listDevices: { method: "GET", path: "/v1/devices", auth: "user" },
  unbindDevice: { method: "DELETE", path: "/v1/devices/{device_fp}", auth: "user" },
  sendMail: { method: "POST", path: "/v1/claws/{claw_id}/mailbox", auth: "user" },
  receiveMail: { method: "GET", path: "/v1/claws/{claw_id}/mailbox", auth: "gateway" },
  receiveDeviceMail: { method: "GET", path: "/v1/claws/{claw_id}/mailbox/device", auth: "device" },
  ackMail: { method: "POST", path: "/v1/claws/{claw_id}/mailbox/ack", auth: "gateway" },
  ackDeviceMail: { method: "POST", path: "/v1/claws/{claw_id}/mailbox/device/ack", auth: "device" },
  unlinkClaw: { method: "POST", path: "/v1/claws/{claw_id}/unlink", auth: "statement" },
  irohAdmit: { method: "POST", path: "/iroh/admit", auth: "relay" },
} as const satisfies Record<string, { method: string; path: string; auth: DiscoveryAuth }>;

export type DiscoveryEndpoint = keyof typeof DISCOVERY_ENDPOINTS;

export const DISCOVERY_ERRORS = {
  bad_request: 400,
  invalid_statement: 400,
  unauthorized: 401,
  forbidden: 403,
  transport_mismatch: 403,
  not_found: 404,
  conflict: 409,
  stale_binding: 409,
  stale_snapshot: 409,
  code_invalid: 410,
  unlinked: 410,
  payload_too_large: 413,
  rate_limited: 429,
  unavailable: 503,
} as const;

/** One of the {@link DISCOVERY_ERRORS} codes. */
export type DiscoveryErrorCode = keyof typeof DISCOVERY_ERRORS;

export type DiscoveryErrorBody = {
  error: {
    code: DiscoveryErrorCode;
    message: string;
    retry_after?: number;
    binding?: SignedStatement<"ServerBinding">;
    unlink?: SignedStatement<"ClawUnlink">;
  };
};

export type CreateEnrollmentCodeResponse = { code: string; expires_at: UnixSeconds };

export type CheckClawNameRequest = { code: string; name: string };
/** Response to {@link CheckClawNameRequest}. `available` is false once a claw ever used the hostname. */
export type CheckClawNameResponse = {
  name: string;
  account_tag: string;
  hostname: string;
  available: boolean;
};

export type RegisterClawRequest = { code: string; descriptor: ClawDescriptor };
/** Response to {@link RegisterClawRequest}. */
export type RegisterClawResponse = { claw_id: string; owner_account_id: string };

export type GetRegistrationResponse = RegisterClawResponse & { descriptor: ClawDescriptor };

export type ClawListEntry = {
  claw_id: string;
  hostname: string;
  name: string | null;
  relationship: "owner" | "member" | "invited";
  role: MemberRole | null;
  online: boolean;
  descriptor_published_at: UnixSeconds;
};
export type ListClawsResponse = { claws: ClawListEntry[] };

export type PublishDescriptorRequest = { descriptor: ClawDescriptor };
export type GetDescriptorResponse = { descriptor: ClawDescriptor };

export type GetNodeDescriptorResponse = GetDescriptorResponse & GetSnapshotResponse;
export type SendNodeMailRequest = {
  to: "gateway";
  payload: { kind: "node_redemption"; redemption: SignedStatement<"NodeRedemption"> };
};

export type PublishSnapshotRequest = { snapshot: SignedStatement<"MembershipSnapshot"> };
export type GetSnapshotResponse = { snapshot: SignedStatement<"MembershipSnapshot"> };

export type BindDeviceRequest = {
  device_pub: Ed25519PublicKey;
  peer_key: IrohEndpointKey;
  label: string;
  ts: UnixSeconds;
  peer_key_proof: string;
};
export type DeviceEntry = {
  device_fp: KeyFingerprint;
  device_pub: Ed25519PublicKey;
  peer_key: IrohEndpointKey;
  label: string;
  bound_at: UnixSeconds;
};
export type ListDevicesResponse = { devices: DeviceEntry[] };

export type SendMailRequest = { to: MailboxRecipient; payload: MailboxPayload };
/** Response to {@link SendMailRequest}. */
export type SendMailResponse = { message_id: string; expires_at: UnixSeconds };

export type ReceiveMailResponse = { messages: MailboxMessage[]; cursor: string };
export type AckMailRequest = { cursor: string };

export type UnlinkClawRequest = { unlink: SignedStatement<"ClawUnlink"> };
/** Response to {@link UnlinkClawRequest}. */
export type UnlinkClawResponse = { claw_id: string; hostname: string; unlinked_at: UnixSeconds };

export type IrohAdmitResponse = "true" | "false";
