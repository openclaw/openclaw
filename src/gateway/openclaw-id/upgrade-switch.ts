import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  DISCOVERY_ENDPOINTS,
  DISCOVERY_SIGNATURE_HEADER,
  parseClawDescriptor,
  prepareClawBinding,
  signClawSuccession,
  signDiscoveryRequest,
  signStatement,
  type ClawSuccession,
  type SignedStatement,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { OpenClawIdSetupError } from "./authority-result.js";
import type { StoredClaw } from "./claw-store.js";
import type { ClientTrust, SetupRequest } from "./client-trust.js";
import { GatewayKeyRefusedError, loadGatewaySigner } from "./gateway-key.js";

type Handover = { unlink: SignedStatement<"ClawUnlink">; succession: ClawSuccession };
export type UpgradeSwitch = Handover & {
  successor: ClientTrust;
  expiresAtMs: number;
  binding: SignedStatement<"ServerBinding">;
  request: {
    code: string;
    receipt: string;
    request: SetupRequest;
    publication: string;
    projection: string;
    route: string;
    predecessor: Handover;
  };
};

export async function prepareSwitch(
  record: StoredClaw,
  successor: ClientTrust,
  code: string,
  expiresAtMs: number,
  audience: string,
  stateDir: string,
): Promise<UpgradeSwitch> {
  const { binding, hostname, claw_id } = record;
  const pending = successor.delivery?.pending;
  if (
    !record.authority ||
    !binding ||
    !hostname ||
    binding.body.claw_id !== claw_id ||
    binding.body.hostname !== hostname ||
    binding.signer !== record.authority.anchor.root_pub ||
    record.discovery.published_binding_seq !== binding.body.binding_seq ||
    !record.discovery.owner_account_id ||
    !pending?.request ||
    !pending.receipt ||
    successor.delivery?.accepted ||
    pending.request.kind !== "setup" ||
    pending.request.initial.accountId !== record.discovery.owner_account_id ||
    pending.request.initial.hostname !== hostname ||
    pending.request.audience !== audience ||
    !pending.evidence.publication ||
    !pending.evidence.route ||
    pending.target.serverKey === binding.body.k_srv ||
    !code ||
    !Number.isSafeInteger(expiresAtMs) ||
    expiresAtMs <= Date.now()
  ) {
    throw new OpenClawIdSetupError("upgrade_binding_changed");
  }
  const plan = await prepareClawBinding(pending.request);
  const { bindingDigest, clawId, generation, rootPin } = successor.binding;
  if (
    !isDeepStrictEqual(plan.binding, successor.publicBinding) ||
    plan.bindingDigest !== bindingDigest ||
    plan.binding.clawId !== clawId ||
    plan.binding.generation !== generation ||
    plan.binding.rootPin !== rootPin ||
    pending.target.checkpoint.bindingDigest !== bindingDigest ||
    pending.target.route.bindingDigest !== bindingDigest
  ) {
    throw new OpenClawIdSetupError("upgrade_binding_changed");
  }
  const { signer } = await loadGatewaySigner(stateDir, binding.body.k_gw).catch(
    (error: unknown) => {
      if (error instanceof GatewayKeyRefusedError) {
        throw new OpenClawIdSetupError("upgrade_gateway_key_unavailable");
      }
      throw error;
    },
  );
  const { binding_seq } = binding.body;
  const unlink = await signStatement("ClawUnlink", { claw_id, binding_seq }, signer);
  const succession = await signClawSuccession(
    {
      audience,
      hostname,
      predecessorClawId: claw_id,
      predecessorBindingSeq: binding_seq,
      successorClawId: clawId,
      successorBindingDigest: bindingDigest,
    },
    signer,
  );
  const { publication, projection, route } = pending.evidence;
  return {
    successor,
    expiresAtMs,
    binding,
    unlink,
    succession,
    request: {
      code,
      receipt: pending.receipt,
      request: pending.request,
      publication,
      projection,
      route,
      predecessor: { unlink, succession },
    },
  };
}

async function lookup(
  change: UpgradeSwitch,
  signal: AbortSignal,
  stateDir: string,
): Promise<"retiring" | "failed" | "switching" | "live"> {
  const { binding, succession } = change;
  const { audience } = succession.body;
  const pathFor = (path: string) => path.replace("{claw_id}", binding.body.claw_id);
  const options = { method: "GET", redirect: "error", cache: "no-store", signal } as const;
  let response = await fetch(
    new URL(pathFor(DISCOVERY_ENDPOINTS.getDescriptor.path), audience),
    options,
  );
  const registration = response.status === 401 || response.status === 403;
  if (registration) {
    const { signer } = await loadGatewaySigner(stateDir, binding.body.k_gw);
    const path = pathFor(DISCOVERY_ENDPOINTS.getRegistration.path);
    const signature = await signDiscoveryRequest(
      { method: options.method, path, body: new Uint8Array(), ts: Math.floor(Date.now() / 1000) },
      signer,
    );
    response = await fetch(new URL(path, audience), {
      ...options,
      headers: { [DISCOVERY_SIGNATURE_HEADER]: signature },
    });
  }
  const result: unknown = await response.json();
  if (!isRecord(result)) {
    return "switching";
  }
  if (response.status === 410 && isRecord(result.error) && result.error.code === "unlinked") {
    return isDeepStrictEqual(result.error.unlink, change.unlink) &&
      isDeepStrictEqual(result.error.succession, succession)
      ? "retiring"
      : "failed";
  }
  const parsed = parseClawDescriptor(result.descriptor);
  if (
    response.status !== 200 ||
    (registration &&
      (result.claw_id !== binding.body.claw_id ||
        result.owner_account_id !== change.request.request.initial.accountId)) ||
    !parsed.ok ||
    parsed.descriptor.claw_id !== binding.body.claw_id ||
    parsed.descriptor.root_pub !== binding.signer ||
    !isDeepStrictEqual(parsed.descriptor.binding, binding)
  ) {
    return "switching";
  }
  return "live";
}

export type SwitchAttempt = "initial" | "recovery" | "blocked";

export async function resolveSwitch(
  change: UpgradeSwitch,
  attempt: SwitchAttempt,
  signal: AbortSignal,
  stateDir: string,
): Promise<"retiring" | "failed" | "available" | "switching"> {
  try {
    const pastCutoff = Date.now() >= change.expiresAtMs + 60_000;
    if (attempt === "blocked" && !pastCutoff) {
      return "switching";
    }
    const deadline = AbortSignal.any([
      signal,
      AbortSignal.timeout(resolveTimeoutMs("gateway.upgrade-switch", 30_000)),
    ]);
    deadline.throwIfAborted();
    if (attempt !== "initial") {
      const state = await lookup(change, deadline, stateDir);
      if (state !== "live") {
        return attempt === "blocked" && state === "retiring" ? "switching" : state;
      }
      if (pastCutoff) {
        return "available";
      }
    }
    if (Date.now() >= change.expiresAtMs) {
      return "switching";
    }
    const response = await fetch(new URL("/v2/claws", change.succession.body.audience), {
      method: "POST",
      redirect: "error",
      signal: deadline,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(change.request),
    });
    return response.ok &&
      isDeepStrictEqual(await response.json(), change.successor.delivery?.pending?.target)
      ? "retiring"
      : "switching";
  } catch {
    return "switching";
  }
}
