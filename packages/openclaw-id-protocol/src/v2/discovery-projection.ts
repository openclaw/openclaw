import { base64urlToBytes, bytesToBase64url, utf8, type Bytes } from "../bytes.js";
import { sha256 } from "../crypto.js";
import { canonicalize, type JsonValue } from "../jcs.js";
import { isIrohEndpointKey, type IrohEndpointKey } from "../keys.js";
import {
  MAX_MEMBERS,
  MAX_MEMBER_PEER_KEYS,
  MAX_NODES,
  MAX_OWNER_DEVICES,
  MAX_OWNER_DEVICE_PEER_KEYS,
  type MemberRole,
} from "../statements/types.js";
import { isMemberRole } from "../statements/validate.js";
import type { MlDsa87Verifier } from "./browser-device.js";
import {
  checkPinnedBinding,
  verifyGrantPublication,
  type GrantCheckpoint,
  type GrantPublicationState,
} from "./grant-publication.js";
import { digest } from "./ownership.js";

type Evidence = Record<string, JsonValue> & { kind: string };
type Sign = (message: Bytes) => Promise<Bytes>;
type Pinned = Pick<GrantPublicationState, "binding" | "bindingDigest">;
export type DiscoveryProjection = {
  members: readonly { accountId: string; role: MemberRole }[];
  ownerPeerKeys: readonly IrohEndpointKey[];
  memberPeerKeys: readonly IrohEndpointKey[];
  nodePeerKeys: readonly IrohEndpointKey[];
};
export type DiscoveryCheckpoint = GrantCheckpoint & { readonly projectionDigest: string };
export type DiscoveryProjectionState = Pinned & { previous: DiscoveryCheckpoint | null };
export type DiscoveryRouteCheckpoint = Readonly<{
  bindingDigest: string;
  revision: number;
  routeDigest: string;
}>;
export type DiscoveryRouteState = Pinned & { previous: DiscoveryRouteCheckpoint | null };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function list(value: unknown, limit: number): unknown[] {
  if (!Array.isArray(value) || value.length > limit) {
    throw new Error("Invalid Discovery list");
  }
  return value;
}

function rows(value: unknown, owner: string) {
  if (!record(value) || Object.keys(value).length !== 4) {
    throw new Error("Invalid Discovery projection");
  }
  const accounts = new Set([owner]);
  const members = Array.from(list(value.members, MAX_MEMBERS), (member) => {
    if (
      !record(member) ||
      Object.keys(member).length !== 2 ||
      typeof member.accountId !== "string" ||
      !member.accountId.length ||
      member.accountId.length > 256 ||
      accounts.has(member.accountId) ||
      !isMemberRole(member.role)
    ) {
      throw new Error("Invalid Discovery member");
    }
    accounts.add(member.accountId);
    return { accountId: member.accountId, role: member.role };
  }).toSorted((a, b) => (a.accountId < b.accountId ? -1 : 1));
  const seen = new Set<string>();
  function peers(input: unknown, max: number) {
    return Array.from(list(input, max), (key) => {
      if (!isIrohEndpointKey(key) || seen.has(key)) {
        throw new Error("Invalid or duplicate Discovery peer");
      }
      seen.add(key);
      return key;
    }).toSorted();
  }
  return {
    members,
    ownerPeerKeys: peers(value.ownerPeerKeys, MAX_OWNER_DEVICES * MAX_OWNER_DEVICE_PEER_KEYS),
    memberPeerKeys: peers(value.memberPeerKeys, members.length * MAX_MEMBER_PEER_KEYS),
    nodePeerKeys: peers(value.nodePeerKeys, MAX_NODES),
  };
}

function message(domain: string, body: JsonValue) {
  return utf8(`openclaw/${domain}/v2\0${canonicalize(body)}`);
}

async function signed(body: Evidence, sign: Sign) {
  const signature = await sign(message(body.kind, body));
  if (signature.length !== 4627) {
    throw new Error("Invalid Gateway signature");
  }
  return canonicalize({ ...body, signature: bytesToBase64url(signature) });
}

async function authentic(
  text: string,
  body: Evidence,
  signature: unknown,
  gatewayKey: string,
  verifier: MlDsa87Verifier,
) {
  return (
    typeof signature === "string" &&
    signature.length === 6170 &&
    text === canonicalize({ ...body, signature }) &&
    (await verifier.verify(
      base64urlToBytes(gatewayKey),
      message(body.kind, body),
      base64urlToBytes(signature),
    ))
  );
}

async function projectionStatement(
  state: DiscoveryProjectionState,
  publication: string,
  input: unknown,
  verifier: MlDsa87Verifier,
) {
  const binding = { ...state.binding };
  const previous = state.previous === null ? null : { ...state.previous };
  const projection = rows(input, binding.accountId);
  const checkpoint = await verifyGrantPublication(
    { binding, bindingDigest: state.bindingDigest, previous },
    publication,
    verifier,
  );
  if (!checkpoint) {
    throw new Error("Invalid Discovery publication");
  }
  const projectionDigest = bytesToBase64url(await sha256(message("discovery-rows", projection)));
  const predecessorDigest = previous === null ? null : digest(previous.projectionDigest);
  if (
    previous?.membershipRevision === checkpoint.membershipRevision &&
    projectionDigest !== predecessorDigest
  ) {
    throw new Error("Discovery projection changed at the same membership revision");
  }
  const body = {
    v: 2,
    profile: "ML-DSA-87",
    kind: "discovery-projection",
    bindingDigest: checkpoint.bindingDigest,
    publicationDigest: checkpoint.publicationDigest,
    predecessorDigest,
    projection,
  };
  return { body, gatewayKey: binding.gatewayKey, checkpoint: { ...checkpoint, projectionDigest } };
}

export async function signDiscoveryProjection(
  state: DiscoveryProjectionState,
  publication: string,
  projection: DiscoveryProjection,
  sign: Sign,
  verifier: MlDsa87Verifier,
) {
  const { body } = await projectionStatement(state, publication, projection, verifier);
  return signed(body, sign);
}

export async function verifyDiscoveryProjection(
  state: DiscoveryProjectionState,
  publication: string,
  text: string,
  verifier: MlDsa87Verifier,
) {
  try {
    if (typeof text !== "string" || text.length > 1024 * 1024) {
      return null;
    }
    const input: unknown = JSON.parse(text);
    if (!record(input)) {
      return null;
    }
    const { body, gatewayKey, checkpoint } = await projectionStatement(
      state,
      publication,
      input.projection,
      verifier,
    );
    if (!(await authentic(text, body, input.signature, gatewayKey, verifier))) {
      return null;
    }
    return { projection: body.projection, checkpoint: Object.freeze(checkpoint) };
  } catch {
    return null;
  }
}

async function routeStatement(state: DiscoveryRouteState, serverKey: unknown) {
  const binding = { ...state.binding };
  const bindingDigest = digest(state.bindingDigest);
  const previous = state.previous === null ? null : { ...state.previous };
  if (
    !isIrohEndpointKey(serverKey) ||
    (previous === null
      ? binding.revision !== 0
      : !Number.isSafeInteger(previous.revision) ||
        previous.revision < 0 ||
        previous.revision === Number.MAX_SAFE_INTEGER ||
        (previous.bindingDigest !== bindingDigest &&
          previous.bindingDigest !== binding.predecessorDigest))
  ) {
    throw new Error("Invalid Discovery server route");
  }
  if (previous) {
    digest(previous.bindingDigest);
  }
  await checkPinnedBinding(binding, bindingDigest);
  const body = {
    v: 2,
    profile: "ML-DSA-87",
    kind: "discovery-route",
    bindingDigest,
    serverKey,
    revision: previous === null ? 0 : previous.revision + 1,
    predecessorDigest: previous === null ? null : digest(previous.routeDigest),
  };
  return { body, gatewayKey: binding.gatewayKey };
}

export async function signDiscoveryRoute(
  state: DiscoveryRouteState,
  serverKey: IrohEndpointKey,
  sign: Sign,
) {
  const { body } = await routeStatement(state, serverKey);
  return signed(body, sign);
}

export async function verifyDiscoveryRoute(
  state: DiscoveryRouteState,
  text: string,
  verifier: MlDsa87Verifier,
) {
  try {
    if (typeof text !== "string" || text.length > 8192) {
      return null;
    }
    const input: unknown = JSON.parse(text);
    if (!record(input)) {
      return null;
    }
    const { body, gatewayKey } = await routeStatement(state, input.serverKey);
    if (!(await authentic(text, body, input.signature, gatewayKey, verifier))) {
      return null;
    }
    const routeDigest = bytesToBase64url(await sha256(message(body.kind, body)));
    return {
      serverKey: body.serverKey,
      checkpoint: Object.freeze({
        bindingDigest: body.bindingDigest,
        revision: body.revision,
        routeDigest,
      }),
    };
  } catch {
    return null;
  }
}
