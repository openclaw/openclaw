import fs from "node:fs/promises";
import type { Channel } from "../../../packages/openclaw-id-protocol/src/index.js";
import type { GatewayOpenClawIdConfig } from "../../config/types.gateway.js";
import type { AuthorityRefusal } from "./authority-result.js";
import type { OpenClawIdAuthority } from "./authority.js";
import { createDiscoveryClient } from "./discovery-client.js";
import { gatewayKeyPath, loadStagedGatewaySigner, stageGatewayKey } from "./gateway-key.js";
import type { RebindPreparation } from "./rebind-operations.js";
import { reconcileRegistration } from "./registration-recovery.js";
import type { createServiceGatewayKey } from "./service-gateway-key.js";
import type { OpenClawIdStatus } from "./service-status.js";
import { ed25519PublicKeyHex, loadKeyFile, stagedKeyPath } from "./tunnel-child/keyfile.js";
import { discardStagedEndpointKey, stageEndpointKey } from "./tunnel-runtime.js";

const cancelled = () =>
  refusal(
    "rebind_cancelled",
    "OpenClaw ID stopped or was disabled; start again while it is enabled",
  );

const refusal = (code: string, detail: string): AuthorityRefusal => ({ ok: false, code, detail });

const notLocal = () =>
  refusal("not_local_operator", "moving to new keys only works on the computer running this claw");

async function stageKeys(stateDir: string) {
  return { kGw: await stageGatewayKey(stateDir), kSrv: await stageEndpointKey(stateDir) };
}

export type RebindAction = "prepare" | "commit" | "cancel";
export type RebindInput = { binding?: unknown; code?: string };

export type RebindCommitResult = { ok: true; moved: true; bindingSeq: number } & (
  | { followUpError?: never }
  | { published: null; followUpError: string; nextStep: "openclaw id status" }
);

export type PublishedLookup = { descriptor: unknown } | { error: string; detail: string };

type Deps = {
  getStateDir: () => string;
  getConfig: () => GatewayOpenClawIdConfig | undefined;
  getAuthority: () => Promise<OpenClawIdAuthority>;
  gatewayKey: ReturnType<typeof createServiceGatewayKey>;
  restartRemoteAccess: () => Promise<OpenClawIdStatus>;
  holdCode: (code: string | undefined) => void;
  log: { info: (message: string) => void };
};

export function createServiceRebind(deps: Deps) {
  const settledRegistration = async (
    owner: OpenClawIdAuthority,
  ): Promise<AuthorityRefusal | undefined> => {
    if (owner.current()?.discovery.owner_account_id) {
      return undefined;
    }
    const unsettled = refusal(
      "registration_unsettled",
      "Discovery may already have this claw: publish it first (openclaw id publish), then move it to new keys",
    );
    const discoveryUrl = deps.getConfig()?.discoveryUrl;
    const key = await deps.gatewayKey.tryLoad();
    if (!discoveryUrl || !key.ok) {
      return unsettled;
    }
    const client = createDiscoveryClient({ baseUrl: discoveryUrl, signer: key.signer });
    return (await reconcileRegistration(owner, client)) ? unsettled : undefined;
  };

  const linkedOwner = async (channel: Channel | undefined) => {
    if (channel !== "local_operator") {
      return notLocal();
    }
    const owner = await deps.getAuthority();
    if (!owner.current()?.binding) {
      return refusal("not_linked", "this claw is not linked");
    }
    return owner;
  };

  const published = async (clawId: string, code: string | undefined): Promise<PublishedLookup> => {
    const discoveryUrl = deps.getConfig()?.discoveryUrl;
    if (!code || !discoveryUrl) {
      return { error: "no_code", detail: "no link code was given" };
    }
    try {
      const signer = await loadStagedGatewaySigner(deps.getStateDir());
      const client = createDiscoveryClient({ baseUrl: discoveryUrl, signer });
      return { descriptor: (await client.getPublishedDescriptor(clawId, code)).descriptor };
    } catch (error) {
      // SAFETY: code is optional and falls back to "unavailable" when absent.
      const failure = (error as { code?: string }).code ?? "unavailable";
      return { error: failure, detail: error instanceof Error ? error.message : String(error) };
    }
  };

  const prepare = async (
    channel: Channel | undefined,
    code: string | undefined,
    isCurrent: () => boolean,
  ): Promise<(RebindPreparation & { published: PublishedLookup }) | AuthorityRefusal> => {
    const owner = await linkedOwner(channel);
    if ("ok" in owner) {
      return owner;
    }
    const unsettled = await settledRegistration(owner);
    if (unsettled) {
      return unsettled;
    }
    if (!isCurrent()) {
      return cancelled();
    }
    const keys = await stageKeys(deps.getStateDir());
    if (!isCurrent()) {
      return cancelled();
    }
    const prep = await owner.prepareRebind(keys);
    const result =
      "ok" in prep ? prep : { ...prep, published: await published(prep.claw_id, code) };
    return isCurrent() ? result : cancelled();
  };

  const commit = async (
    channel: Channel | undefined,
    binding: unknown,
    code: string | undefined,
    isCurrent: () => boolean,
  ): Promise<RebindCommitResult | AuthorityRefusal> => {
    const owner = await linkedOwner(channel);
    if ("ok" in owner) {
      return owner;
    }
    const unsettled = await settledRegistration(owner);
    if (unsettled) {
      return unsettled;
    }
    if (!isCurrent()) {
      return cancelled();
    }
    const keys = await stageKeys(deps.getStateDir());
    if (!isCurrent()) {
      return cancelled();
    }
    const result = await owner.commitRebind(binding, channel, keys, isCurrent);
    if (!result.ok) {
      return result;
    }
    const committed = { ok: true, moved: true, bindingSeq: result.bindingSeq } as const;
    try {
      deps.log.info(`openclaw-id: moved to new keys (binding ${result.bindingSeq})`);
      deps.holdCode(code);
      const status = await deps.restartRemoteAccess();
      if (status.state === "failed" || status.state === "keys_refused") {
        throw new Error(status.reason);
      }
      return committed;
    } catch (error) {
      return {
        ...committed,
        published: null,
        followUpError: error instanceof Error ? error.message : String(error),
        nextStep: "openclaw id status",
      };
    }
  };

  const cancel = async (channel: Channel | undefined): Promise<{ ok: true } | AuthorityRefusal> => {
    const owner = await linkedOwner(channel);
    if ("ok" in owner) {
      return owner;
    }
    const bound = owner.current()?.binding?.body;
    const stateDir = deps.getStateDir();
    const stagedGateway = stagedKeyPath(gatewayKeyPath(stateDir));
    const gatewayKey = await loadKeyFile(stagedGateway);
    if (gatewayKey && `ed25519:${ed25519PublicKeyHex(gatewayKey)}` !== bound?.k_gw) {
      await fs.rm(stagedGateway, { force: true });
    }
    gatewayKey?.fill(0);
    await discardStagedEndpointKey(stateDir, bound?.k_srv ?? "");
    return { ok: true };
  };

  let lane: Promise<unknown> = Promise.resolve();
  return {
    run(
      action: RebindAction,
      channel: Channel | undefined,
      input: RebindInput,
      isCurrent: () => boolean,
    ) {
      const step = (): Promise<
        RebindPreparation | AuthorityRefusal | RebindCommitResult | { ok: true }
      > =>
        !isCurrent()
          ? Promise.resolve(cancelled())
          : action === "prepare"
            ? prepare(channel, input.code, isCurrent)
            : action === "commit"
              ? commit(channel, input.binding, input.code, isCurrent)
              : cancel(channel);
      const result = lane.then(step, step);
      lane = result.catch(() => {});
      return result;
    },
  };
}

export type ServiceRebind = ReturnType<typeof createServiceRebind>;
