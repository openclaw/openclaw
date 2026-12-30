import {
  fingerprint,
  parseStatement,
  signStatement,
  snapshotBody,
  verifyBindingForPin,
  type ClawDescriptor,
  type IrohEndpointKey,
  type Ed25519PublicKey,
  type StatementSigner,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { StoredClaw } from "./claw-store.js";
import { DiscoveryRequestError, type DiscoveryClient } from "./discovery-client.js";
import { canonicalMemberProfiles, type OpenClawIdMemberProfiles } from "./member-profiles.js";

export type PublishOutcome =
  | {
      state: "published";
      ownerAccountId: string | null;
      snapshotSeq: number;
      snapshotIssuedAt: number;
      refreshAt?: number;
    }
  | { state: "needs_enrollment_code" }
  | {
      state: "failed";
      code: string;
      message: string;
      retryable: boolean;
      retryAt?: number;
      ownerAccountId?: string;
      superseded?: {
        bindingSeq: number;
        publishedBindingSeq: number;
        kSrv: IrohEndpointKey;
        kGw: Ed25519PublicKey;
      };
    };

const RETRYABLE_STATUSES = new Set([408, 409, 425, 429]);

export function isRetryableDiscoveryError(error: unknown): boolean {
  // SAFETY: error is a thrown value; reading an optional code property of an object is checked by ===.
  if ((error as { code?: unknown }).code === "stale_snapshot") {
    return false;
  }
  // SAFETY: status is checked with typeof before use.
  const status = (error as { status?: unknown }).status;
  if (typeof status !== "number") {
    return true;
  }
  return status >= 500 || RETRYABLE_STATUSES.has(status);
}

function needsLinkCode(): Extract<PublishOutcome, { state: "failed" }> {
  return {
    state: "failed",
    code: "needs_link_code",
    message: "publishing the new keys needs a link code from your OpenClaw ID account",
    retryable: false,
  };
}

function failure(error: unknown): Extract<PublishOutcome, { state: "failed" }> {
  return {
    state: "failed",
    // SAFETY: code is optional and falls back to "unavailable" when absent.
    code: (error as { code?: string }).code ?? "unavailable",
    message: error instanceof Error ? error.message : String(error),
    retryable: isRetryableDiscoveryError(error),
  };
}

async function supersededBy(
  error: unknown,
  record: StoredClaw,
  now: number,
): Promise<Extract<PublishOutcome, { state: "failed" }> | undefined> {
  if (
    !(error instanceof DiscoveryRequestError) ||
    (error.code !== "stale_binding" && error.code !== "conflict") ||
    error.binding === undefined ||
    !record.authority ||
    !record.binding
  ) {
    return undefined;
  }
  const ours = record.binding.body;
  const root_pub = record.authority.anchor.root_pub;
  const parsed = parseStatement(error.binding, "ServerBinding");
  const checked = parsed.ok
    ? await verifyBindingForPin(
        { root_pub, binding: parsed.statement },
        {
          claw_id: record.claw_id,
          root_fp: await fingerprint(root_pub),
          binding_seq: ours.binding_seq,
        },
        { now, host: ours.hostname },
      )
    : undefined;
  if (!checked?.ok) {
    return {
      state: "failed",
      code: "discovery_integrity",
      message: `Discovery refused this claw's binding (${error.code}) but the binding it publishes does not verify under the claw's root${checked ? ` (${checked.code})` : ""}`,
      retryable: false,
    };
  }
  const theirs = checked.binding;
  if (theirs.k_gw === ours.k_gw && theirs.k_srv === ours.k_srv) {
    return undefined;
  }
  return {
    state: "failed",
    code: "binding_superseded",
    message: `Discovery lists newer keys for this claw (binding ${theirs.binding_seq}) that this computer doesn't have`,
    retryable: false,
    superseded: {
      bindingSeq: ours.binding_seq,
      publishedBindingSeq: theirs.binding_seq,
      kSrv: theirs.k_srv,
      kGw: theirs.k_gw,
    },
  };
}

function buildDescriptor(
  record: StoredClaw,
  relayUrl: string,
  now: number,
): ClawDescriptor | undefined {
  if (!record.authority || !record.binding) {
    return undefined;
  }
  return {
    v: 1,
    claw_id: record.claw_id,
    transport: "iroh",
    relay_url: relayUrl,
    root_pub: record.authority.anchor.root_pub,
    binding: record.binding,
    published_at: now,
  };
}

export async function publishClaw(params: {
  record: StoredClaw;
  readMemberProfiles?: OpenClawIdMemberProfiles["read"];
  relayUrl: string;
  client: DiscoveryClient;
  signer: StatementSigner;
  enrollmentCode?: string;
}): Promise<PublishOutcome> {
  const now = Math.floor(Date.now() / 1000);
  const descriptor = buildDescriptor(params.record, params.relayUrl, now);
  const state = params.record.authority;
  if (!descriptor || !state) {
    return {
      state: "failed",
      code: "not_linked",
      message: "this claw is not linked",
      retryable: false,
    };
  }
  const bindingSeq = descriptor.binding.body.binding_seq;
  let ownerAccountId = params.record.discovery.owner_account_id;
  const registeredBefore = ownerAccountId !== null;
  let descriptorFailure: Extract<PublishOutcome, { state: "failed" }> | undefined;
  const profiles = await (params.readMemberProfiles ?? canonicalMemberProfiles.read)(
    Object.keys(state.members),
  );
  const body = snapshotBody(state, bindingSeq, now);
  body.members = body.members.map((member) => ({
    ...member,
    role: profiles[member.account_id]?.effectiveRole ?? "unassigned",
  }));
  const snapshot = await signStatement("MembershipSnapshot", body, params.signer);
  const rebindPending =
    bindingSeq > 1 && params.record.discovery.published_binding_seq < bindingSeq;
  try {
    if (!ownerAccountId) {
      if (!params.enrollmentCode) {
        return { state: "needs_enrollment_code" };
      }
      ownerAccountId = (await params.client.registerClaw(params.enrollmentCode, descriptor))
        .owner_account_id;
    } else if (rebindPending) {
      if (!params.enrollmentCode) {
        return needsLinkCode();
      }
      await params.client.publishDescriptor(descriptor, { snapshot, code: params.enrollmentCode });
      return { state: "published", ownerAccountId, snapshotSeq: state.seq, snapshotIssuedAt: now };
    } else {
      await params.client.publishDescriptor(descriptor);
    }
  } catch (error) {
    // SAFETY: error is a thrown value; an optional code property is compared with ===.
    if (rebindPending && (error as { code?: unknown }).code === "code_invalid") {
      return needsLinkCode();
    }
    const superseded = await supersededBy(error, params.record, now);
    if (superseded) {
      return superseded;
    }
    descriptorFailure = failure(error);
    if (!ownerAccountId || params.record.discovery.published_binding_seq !== bindingSeq) {
      return descriptorFailure;
    }
  }
  try {
    await params.client.publishSnapshot(descriptor.claw_id, snapshot);
  } catch (error) {
    const failed = descriptorFailure ?? failure(error);
    if (failed.code === "stale_snapshot" && params.record.discovery.publish_pending) {
      failed.retryable = true;
    }
    return !registeredBefore && ownerAccountId ? { ...failed, ownerAccountId } : failed;
  }
  return (
    descriptorFailure ?? {
      state: "published",
      ownerAccountId,
      snapshotSeq: state.seq,
      snapshotIssuedAt: now,
    }
  );
}
