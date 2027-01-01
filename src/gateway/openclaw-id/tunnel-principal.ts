import type {
  MemberRole,
  NodeDescription,
} from "../../../packages/openclaw-id-protocol/src/statements/types.js";
import type { GatewayOperatorRoleDefinition } from "../../config/types.gateway.js";
import { freezeJsonSnapshot } from "../../shared/immutable-data.js";
import { notifyListeners, registerListener } from "../../shared/listeners.js";
import { OperatorRefusalError } from "../operator-refusal.js";
import { sameScheduleLineage, type GenerationLineage } from "./schedule-lineage.js";

type Listing = { clawId: string; rootPub: string; listedSeq: number; ownerDevice?: string };
type ClientAuthority = Listing | (GenerationLineage & { grantId: string });

export type OpenClawIdTunnelPrincipal =
  | { kind: "owner"; peerKey: string; authority?: ClientAuthority }
  | { kind: "node"; peerKey: string; authority?: ClientAuthority }
  | {
      kind: "member";
      peerKey: string;
      accountId: string;
      role: MemberRole;
      authority?: ClientAuthority;
    };

export function sameAuthority(a: ClientAuthority, b: ClientAuthority) {
  if (!sameScheduleLineage(a, b)) {
    return false;
  }
  if ("v" in a || "v" in b) {
    return "v" in a && "v" in b && a.grantId === b.grantId;
  }
  return a.listedSeq === b.listedSeq && a.ownerDevice === b.ownerDevice;
}

export type OpenClawIdTunnelPrincipalResolver = (
  peerKey: string,
) => Promise<OpenClawIdTunnelPrincipal | undefined>;

export type OpenClawIdTunnelPrincipalLookup = (
  peerKey: string,
) => OpenClawIdTunnelPrincipal | undefined;

let resolver: OpenClawIdTunnelPrincipalResolver | undefined;
export type RecordedAccess = "person" | "device";
export type ScheduledOwnerLookup = (
  recorded: OpenClawIdTunnelPrincipal,
  access: RecordedAccess,
) => (GenerationLineage & { grantId: string }) | undefined | null;
let scheduledOwner: ScheduledOwnerLookup | undefined;
let lookup: OpenClawIdTunnelPrincipalLookup | undefined;
let prepareLookup: (() => Promise<void>) | undefined;
let recordActivity: ((peerKey: string) => void) | undefined;
let memberAccountLookup: ((accountId: string) => boolean) | undefined;

export function setOpenClawIdMemberAccountLookup(
  next: ((accountId: string) => boolean) | undefined,
): void {
  memberAccountLookup = next;
}

/** False while OpenClaw ID is starting, switching versions or stopped. */
export function isOpenClawIdMembershipReady(): boolean {
  return memberAccountLookup !== undefined;
}

export function isOpenClawIdProfileMember(accountIds: readonly string[] | undefined): boolean {
  return accountIds?.some((accountId) => memberAccountLookup?.(accountId) === true) ?? false;
}
const changes = new Set<() => void>();

export function notifyOpenClawIdTunnelPrincipalsChanged(): void {
  notifyListeners(changes, undefined);
}

export function onOpenClawIdTunnelPrincipalsChanged(listener: () => void): () => void {
  return registerListener(changes, listener);
}

export function setOpenClawIdTunnelPrincipalResolver(
  next: OpenClawIdTunnelPrincipalResolver | undefined,
): void {
  resolver = next;
}

export function isOpenClawIdTunnelPrincipalAdmitted(
  principal: OpenClawIdTunnelPrincipal | undefined,
): principal is OpenClawIdTunnelPrincipal {
  return principal !== undefined;
}

export async function resolveOpenClawIdTunnelPrincipal(
  peerKey: string,
): Promise<OpenClawIdTunnelPrincipal | undefined | null> {
  if (!resolver) {
    return null;
  }
  const principal = await resolver(peerKey);
  return isOpenClawIdTunnelPrincipalAdmitted(principal) ? principal : undefined;
}

export function setOpenClawIdTunnelPrincipalLookup(
  next: OpenClawIdTunnelPrincipalLookup | undefined,
  prepare?: () => Promise<void>,
  currentScheduledOwner?: ScheduledOwnerLookup,
): void {
  scheduledOwner = currentScheduledOwner;
  lookup = next;
  prepareLookup = prepare;
  notifyOpenClawIdTunnelPrincipalsChanged();
}

export async function prepareOpenClawIdTunnelPrincipalLookup(): Promise<OpenClawIdTunnelPrincipalLookup> {
  await prepareLookup?.();
  return (peerKey) => {
    const principal = lookup?.(peerKey);
    return isOpenClawIdTunnelPrincipalAdmitted(principal) ? principal : undefined;
  };
}

export function readOpenClawIdTunnelPrincipal(
  peerKey: string,
): OpenClawIdTunnelPrincipal | undefined | null {
  return lookup ? lookup(peerKey) : null;
}

const channelGuards = new WeakMap<OpenClawIdTunnelPrincipal, () => boolean>();

export function guardBrowserChannel(principal: OpenClawIdTunnelPrincipal, current: () => boolean) {
  channelGuards.set(principal, current);
}

export function browserChannelGuard(principal: OpenClawIdTunnelPrincipal) {
  return channelGuards.get(principal);
}

export function snapshotTunnelPrincipal(principal: OpenClawIdTunnelPrincipal) {
  return browserChannelGuard(principal)
    ? principal
    : freezeJsonSnapshot(structuredClone(principal));
}

export function isOpenClawIdTunnelPrincipalCurrent(principal: OpenClawIdTunnelPrincipal): boolean {
  if (!isOpenClawIdTunnelPrincipalAdmitted(principal)) {
    return false;
  }
  const channel = browserChannelGuard(principal);
  if (channel) {
    return channel();
  }
  const current = lookup?.(principal.peerKey);
  if (!current || current.kind !== principal.kind) {
    return false;
  }
  const original = principal.authority;
  const live = current.authority;
  if (live && "v" in live && (!original || current.peerKey !== principal.peerKey)) {
    return false;
  }
  if (original && (!live || !sameAuthority(original, live))) {
    return false;
  }
  return (
    current.kind === "owner" ||
    current.kind === "node" ||
    (principal.kind === "member" && current.accountId === principal.accountId)
  );
}

/** Checks the saved v2 grant itself, so work already admitted does not depend on its browser channel. */
export function isOpenClawIdScheduledPrincipalCurrent(
  principal: OpenClawIdTunnelPrincipal,
  access: RecordedAccess = "person",
): boolean | null {
  if (
    scheduledOwner &&
    principal.kind !== "node" &&
    principal.authority &&
    "v" in principal.authority
  ) {
    const current = scheduledOwner(principal, access);
    return current === null
      ? null
      : current !== undefined && sameAuthority(principal.authority, current);
  }
  return isOpenClawIdTunnelPrincipalCurrent(principal);
}

/** Binds v2 principals to their saved grant for later checks; null means membership is unavailable. */
export function admitRecordedOpenClawIdPrincipal(
  recorded: OpenClawIdTunnelPrincipal,
  access: RecordedAccess = "person",
): OpenClawIdTunnelPrincipal | undefined | null {
  const current = isOpenClawIdScheduledPrincipalCurrent(recorded, access);
  if (!current) {
    return current === null ? null : undefined;
  }
  if (!recorded.authority || !("v" in recorded.authority)) {
    return recorded;
  }
  const principal = Object.freeze({ ...recorded });
  guardBrowserChannel(
    principal,
    () => isOpenClawIdScheduledPrincipalCurrent(recorded, access) === true,
  );
  return principal;
}

export function isSameOpenClawIdTunnelPrincipal(
  left: OpenClawIdTunnelPrincipal | undefined,
  right: OpenClawIdTunnelPrincipal | undefined,
): boolean {
  if (!left || !right) {
    return left === right;
  }
  const a = left.authority;
  const b = right.authority;
  if (!a || !b || left.peerKey !== right.peerKey || left.kind !== right.kind) {
    return false;
  }
  if (!sameAuthority(a, b)) {
    return false;
  }
  if (left.kind === "member" && right.kind === "member") {
    return left.accountId === right.accountId;
  }
  return true;
}

export function openclawIdTunnelUser(principal: OpenClawIdTunnelPrincipal): string | undefined {
  return principal.kind === "member" ? `openclaw-id:${principal.accountId}` : undefined;
}

export function openclawIdTunnelRolePolicy(
  principal: OpenClawIdTunnelPrincipal | Pick<OpenClawIdTunnelPrincipal, "kind"> | undefined,
): GatewayOperatorRoleDefinition | undefined {
  return principal?.kind === "node"
    ? { scopes: [], agents: [], sessions: { others: "none" } }
    : undefined;
}

export function openclawIdSubjectRolePolicy(
  principal: OpenClawIdTunnelPrincipal | Pick<OpenClawIdTunnelPrincipal, "kind"> | undefined,
  resolveProfileRole: () => GatewayOperatorRoleDefinition | undefined,
): GatewayOperatorRoleDefinition | undefined {
  if (principal?.kind === "owner") {
    return undefined;
  }
  return (
    openclawIdTunnelRolePolicy(principal) ??
    resolveProfileRole() ??
    (principal?.kind === "member"
      ? { scopes: [], agents: [], sessions: { others: "none" } }
      : undefined)
  );
}

export function currentOwnerDevicePrincipal(
  client:
    | {
        connId?: string;
        internal?: {
          openclawIdPrincipal?: OpenClawIdTunnelPrincipal;
          syntheticClient?: boolean;
          remoteIngressPrincipal?: unknown;
        };
      }
    | null
    | undefined,
): OpenClawIdTunnelPrincipal | undefined {
  const principal = client?.internal?.openclawIdPrincipal;
  return principal?.kind === "owner" &&
    client?.connId &&
    !client.internal?.syntheticClient &&
    !client.internal?.remoteIngressPrincipal &&
    isOpenClawIdTunnelPrincipalCurrent(principal)
    ? principal
    : undefined;
}

export class OpenClawIdPrincipalChangedError extends OperatorRefusalError {
  constructor() {
    super("sign-in-ended");
  }
}

export async function prepareOpenClawIdTunnelPrincipal(
  principal: OpenClawIdTunnelPrincipal,
): Promise<void> {
  if (!browserChannelGuard(principal)) {
    await prepareLookup?.();
  }
  if (!isOpenClawIdTunnelPrincipalCurrent(principal)) {
    throw new OpenClawIdPrincipalChangedError();
  }
}

export function recordOpenClawIdTunnelActivity(principal: OpenClawIdTunnelPrincipal): void {
  if (isOpenClawIdTunnelPrincipalCurrent(principal)) {
    recordActivity?.(principal.peerKey);
  }
}

export function setOpenClawIdTunnelActivityRecorder(next: typeof recordActivity): void {
  recordActivity = next;
}

let nodeDescription: ((peerKey: string) => NodeDescription | undefined) | undefined;

export function setOpenClawIdNodeDescriptionLookup(next: typeof nodeDescription): void {
  nodeDescription = next;
}

export function openClawIdNodeDescription(peerKey: string): NodeDescription | undefined {
  return nodeDescription?.(peerKey);
}
