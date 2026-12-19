import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  nativeMlDsa87,
  verifyDiscoveryRoute,
  type ClawBinding,
  type DiscoveryRouteCheckpoint,
  sameGeneration,
} from "../../packages/openclaw-id-protocol/src/index.js";
import { OpenClawIdNodeRemovedError } from "./openclaw-id-discovery.js";
import { isNodeDigest, isNodeIdField, type NodeV2Pin } from "./openclaw-id-v2-target.js";

function matchesPin(value: unknown, pin: NodeV2Pin): value is ClawBinding {
  return (
    isRecord(value) &&
    value.v === 2 &&
    value.kind === "claw-binding" &&
    value.profile === "ML-DSA-87" &&
    value.role === "owner" &&
    value.clawId === pin.clawId &&
    value.hostname === pin.hostname &&
    typeof value.generation === "string" &&
    sameGeneration({ generation: value.generation }, pin) &&
    isNodeIdField(value.accountId) &&
    isNodeDigest(value.rootPin) &&
    isNodeDigest(value.grantDigest) &&
    typeof value.ownerKey === "string" &&
    typeof value.gatewayKey === "string" &&
    typeof value.revision === "number" &&
    Number.isSafeInteger(value.revision) &&
    value.revision >= 0 &&
    typeof value.keyRevision === "number" &&
    Number.isSafeInteger(value.keyRevision) &&
    value.keyRevision >= 0 &&
    (value.revision === 0
      ? value.predecessorDigest === null
      : isNodeDigest(value.predecessorDigest))
  );
}

export async function verifyNodeV2Route(
  raw: unknown,
  pin: NodeV2Pin & { scopeDigest: string; grantId?: string; route?: DiscoveryRouteCheckpoint },
) {
  const invalid = new Error(
    "Invalid or stale OpenClaw ID v2 node route; check the invitation and Gateway",
  );
  if (!isRecord(raw) || !isRecord(raw.result)) {
    throw invalid;
  }
  const { ok, grantId, scopeDigest } = raw.result;
  if (ok === false) {
    throw new OpenClawIdNodeRemovedError();
  }
  if (
    ok !== true ||
    !isNodeIdField(grantId) ||
    (pin.grantId !== undefined && grantId !== pin.grantId) ||
    scopeDigest !== pin.scopeDigest ||
    !isRecord(raw.claw)
  ) {
    throw invalid;
  }
  const { current, routeText, serverKey } = raw.claw;
  if (
    !isRecord(current) ||
    !matchesPin(current.binding, pin) ||
    current.bindingDigest !== pin.bindingDigest ||
    !isRecord(current.route) ||
    current.route.bindingDigest !== pin.bindingDigest ||
    typeof routeText !== "string" ||
    routeText.length > 8192
  ) {
    throw invalid;
  }
  const { revision, routeDigest } = current.route;
  if (
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    (pin.route &&
      (revision < pin.route.revision ||
        (revision === pin.route.revision && routeDigest !== pin.route.routeDigest)))
  ) {
    throw invalid;
  }
  let previous: DiscoveryRouteCheckpoint | null = null;
  if (revision > 0) {
    let signed: unknown;
    try {
      signed = JSON.parse(routeText);
    } catch {
      throw invalid;
    }
    if (
      !isRecord(signed) ||
      !isNodeDigest(signed.predecessorDigest) ||
      (pin.route &&
        revision === pin.route.revision + 1 &&
        signed.predecessorDigest !== pin.route.routeDigest)
    ) {
      throw invalid;
    }
    previous = {
      bindingDigest: pin.bindingDigest,
      revision: revision - 1,
      routeDigest: signed.predecessorDigest,
    };
  }
  const binding = current.binding;
  const route = await verifyDiscoveryRoute(
    { binding, bindingDigest: pin.bindingDigest, previous },
    routeText,
    nativeMlDsa87,
  );
  if (
    !route ||
    route.serverKey !== serverKey ||
    route.checkpoint.routeDigest !== routeDigest ||
    route.checkpoint.revision !== revision
  ) {
    throw invalid;
  }
  return { binding, route, grantId };
}
