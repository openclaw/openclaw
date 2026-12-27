import { isDeepStrictEqual } from "node:util";
import type { IrohEndpointKey } from "../../../packages/openclaw-id-protocol/src/index.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { GatewayOpenClawIdConfig } from "../../config/types.gateway.js";
import { OpenClawIdStartError } from "./authority-result.js";
import { createCeremonyRelay } from "./ceremony-relay.js";
import type { createLiveAuthority, LiveAuthorityInputs } from "./live-authority.js";
import type { OwnerAttention } from "./owner-attention.js";
import { createProductionSetup, type UpgradeSetup } from "./production-setup.js";
import { createLeaseTransport, createRegistrationLease } from "./registration-lease.js";
import {
  ed25519PublicKeyHex,
  loadBoundKey,
  loadOrCreateEndpointKey,
} from "./tunnel-child/keyfile.js";
import { tunnelKeyPath } from "./tunnel-runtime.js";

export const upgradedStateDir = (stateDir: string) => `${stateDir}/openclaw-id/v2`;

type Live = Awaited<ReturnType<typeof createLiveAuthority>>;

async function endpointKey(stateDir: string, bound?: IrohEndpointKey): Promise<IrohEndpointKey> {
  const file = tunnelKeyPath(stateDir);
  const result = bound
    ? await loadBoundKey(file, bound.slice("iroh:".length))
    : await loadOrCreateEndpointKey(file);
  if ("refused" in result) {
    throw new OpenClawIdStartError(`OpenClaw ID v2 endpoint key refused: ${result.refused}`);
  }
  try {
    return `iroh:${ed25519PublicKeyHex(result.key)}`;
  } finally {
    result.key.fill(0);
  }
}

export function createProductionAuthority(
  config: GatewayOpenClawIdConfig | undefined,
  stateDir: string,
  lifetime: AbortSignal,
  onAttention?: (item: OwnerAttention, isCurrent: () => boolean) => void | Promise<boolean>,
  upgrade?: UpgradeSetup,
) {
  if (
    !config?.discoveryUrl ||
    !config.loaderDomain ||
    !config.issuerUrl ||
    !(config.relayUrls?.length || config.relayUrl)
  ) {
    throw new Error("OpenClaw ID v2 requires Discovery, issuer, loader domain and relay settings");
  }
  const audience = new URL(config.discoveryUrl).origin;
  const loaderDomain = config.loaderDomain;
  let owner: Live | undefined;
  let serverKey: IrohEndpointKey | null = null;
  let lease: ReturnType<typeof createRegistrationLease> | undefined;
  const current = () => owner?.authority.current()?.client_trust;
  const setup = createProductionSetup(audience, loaderDomain, () => owner, lifetime, upgrade);
  const request: typeof fetch = (url, init) =>
    fetch(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.any([
        ...(init?.signal ? [init.signal] : []),
        AbortSignal.timeout(resolveTimeoutMs("gateway.production-authority", 15_000)),
      ]),
    });

  async function publish(clawId: string, signal: AbortSignal, body?: unknown, code?: string) {
    const trust = current();
    const delivery = trust?.delivery;
    const registration = lease?.status();
    if (
      !trust ||
      trust.binding.clawId !== clawId ||
      !delivery ||
      (!code && registration?.state !== "held")
    ) {
      throw new Error("OpenClaw ID publication requires the current registration");
    }
    const path = code
      ? "/v2/claws"
      : `/v2/claws/${encodeURIComponent(clawId)}/${body ? "evidence" : "head"}`;
    const response = await request(new URL(path, audience), {
      method: body ? "POST" : "GET",
      headers: {
        ...(body ? { "content-type": "application/json" } : {}),
        ...(!code && registration?.state === "held"
          ? { "x-openclaw-registration-holder": registration.holder }
          : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });
    if (!response.ok) {
      throw new Error(`Discovery publication failed: ${response.status}`);
    }
    const result: unknown = await response.json();
    const head =
      body && !code && result && typeof result === "object" && "head" in result
        ? result.head
        : result;
    const expected = [delivery.pending?.target, delivery.accepted].find(
      (entry) => entry && isDeepStrictEqual(entry, head),
    );
    if (!expected) {
      throw new Error("Discovery returned an unexpected publication checkpoint");
    }
    return expected;
  }

  const inputs: LiveAuthorityInputs = {
    ...setup.inputs,
    stagingUpgrade: Boolean(upgrade),
    serverKey: () => serverKey,
    ceremony: {
      audience,
      relay: createCeremonyRelay(audience, request),
      get loaderOrigin() {
        const hostname = current()?.publicBinding?.hostname;
        return hostname ? `https://${hostname}` : null;
      },
    },
    exclusiveRegistration(signer) {
      lease = createRegistrationLease({
        transport: createLeaseTransport(audience, request),
        audience,
        signer,
        retryMs: 5_000,
      });
      return lease;
    },
    async notifyOwners(clawId, notice) {
      const isCurrent = () =>
        current()?.binding.clawId === clawId && lease?.status().state === "held";
      return (
        isCurrent() &&
        (await onAttention?.({ kind: "kit-used", id: `${clawId}:${notice.ref}` }, isCurrent)) ===
          true
      );
    },
    publication: {
      async read(clawId, signal) {
        if (setup.codeFor(clawId)) {
          return null;
        }
        return publish(clawId, signal);
      },
      async send(clawId, evidence, signal, receipt, binding) {
        if (receipt || binding) {
          const code = setup.codeFor(clawId);
          if (!code || !receipt || !binding || binding.initial.clawId !== clawId) {
            throw new Error("Missing OpenClaw ID setup confirmation");
          }
          return publish(clawId, signal, { ...evidence, code, receipt, request: binding }, code);
        }
        return publish(clawId, signal, evidence);
      },
    },
  };
  return {
    inputs,
    setup: setup.api,
    async start(live: Live) {
      const trust = live.authority.current()?.client_trust;
      if (trust && !trust.publicBinding?.hostname.endsWith(`.${loaderDomain}`)) {
        throw new OpenClawIdStartError(
          "OpenClaw ID binding does not match the configured loader domain",
        );
      }
      const bound =
        trust?.delivery?.accepted?.serverKey ?? trust?.delivery?.pending?.target.serverKey;
      serverKey = await endpointKey(
        upgrade || live.authority.current()?.upgradedEndpoint
          ? upgradedStateDir(stateDir)
          : stateDir,
        bound,
      );
      lifetime.throwIfAborted();
      owner = live;
      if (!upgrade) {
        lease?.start();
      }
    },
  };
}
