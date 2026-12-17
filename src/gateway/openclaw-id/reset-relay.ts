import {
  bytesToBase64url,
  canonicalize,
  nativeMlDsa87,
  prepareClawReset,
  type Bytes,
  type IrohEndpointKey,
  type ResetEvidence,
  type ResetRequest,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { GrantDelivery } from "./grant-publisher.js";
import type { ResetApproval, ResetPublication } from "./publication-reset.js";

type Head = NonNullable<GrantDelivery["accepted"]>;
type Sign = (message: Bytes) => Promise<Bytes>;
export type ResetImpactCounts = {
  hostname: string | null;
  members: number | null;
  ownerDevices: number | null;
  memberDevices: number | null;
  nodes: number | null;
  openInvites: number | null;
  pendingApprovals: number | null;
};
export type RelayedKeys = {
  generation: string;
  ownerKey: string;
  rootPin: string;
  recoveryKey: string;
  acknowledged: { impact: boolean; savedKit: boolean };
};
type RelayedApproval = { operationId: string; resetDigest: string; owner: string };
type RequestState = {
  state: string;
  keys?: RelayedKeys;
  approval?: RelayedApproval;
};

/** Discovery's ceremony relay, Gateway side. Every call names the live registration holder. */
export type CeremonyRelay = {
  createReset(
    clawId: string,
    holder: string,
    body: { gatewayKeyId: string; impact: ResetImpactCounts; expiresAtMs: number },
    signal: AbortSignal,
  ): Promise<{ requestId: string; code: string }>;
  readReset(
    clawId: string,
    holder: string,
    requestId: string,
    signal: AbortSignal,
  ): Promise<RequestState>;
  postPlan(
    clawId: string,
    holder: string,
    requestId: string,
    body: { plan: ResetRequest; evidence: ResetEvidence },
    signal: AbortSignal,
  ): Promise<void>;
  publish(
    clawId: string,
    holder: string,
    requestId: string,
    body: { proof: string } & ResetEvidence,
    signal: AbortSignal,
  ): Promise<void>;
  readOutcome(
    operationId: string,
    signal: AbortSignal,
  ): Promise<{
    resetDigest: string;
    checkpoints: { projection: Head["checkpoint"]; route: Head["route"] };
  } | null>;
};

export type ResetRelayState =
  | "idle"
  | "waiting_keys"
  | "keys"
  | "planned"
  | "approved"
  | "committing"
  | "publication_pending"
  | "published"
  | "expired"
  | "cancelled"
  | "failed";

export type ResetRelayStatus = {
  state: ResetRelayState;
  requestId?: string;
  code?: string;
  approveUrl?: string;
  expiresAtMs?: number;
  operationId?: string;
  error?: string;
};

type Staged = { gatewayKey: string; gatewayKeyId: string; sign: Sign };

/** What the live authority lends the coordinator. It owns every key and the trust record. */
export type ResetRelayHost = {
  clawId(): string | null;
  holder(): string | null;
  impact(): Promise<ResetImpactCounts>;
  stage(): Promise<Staged>;
  discard(staged: Staged): Promise<void>;
  retiringSign(): Sign | null;
  prepareReset(signal: AbortSignal): Promise<ResetApproval | null>;
  commitReset(proof: string, signal: AbortSignal): Promise<boolean>;
  publish(signal: AbortSignal): Promise<unknown>;
  cancelPrepared(operationId: string): void;
  adopt(staged: Staged): void;
  promote(staged: Staged): Promise<void>;
  loaderOrigin(): string | null;
  onChange(): void;
};

const APPROVAL_WINDOW_MS = 10 * 60_000;
const POLL_MS = 1_000;

/**
 * Runs one locally started full reset through Discovery: relays the owner's fresh public keys
 * in, the exact plan and successor evidence out, the owner's approval back in, then commits
 * locally and publishes. It implements the approval half of `PublicationResetOwner`.
 */
export function createResetRelay(relay: CeremonyRelay, host: ResetRelayHost) {
  let status: ResetRelayStatus = { state: "idle" };
  let run: AbortController | undefined;
  let staged: Staged | undefined;
  let keys: RelayedKeys | undefined;
  let approval: RelayedApproval | undefined;
  let plan: ResetApproval | undefined;
  let published = false;
  let localStart = false;
  let successorServerKey: IrohEndpointKey | undefined;

  const set = (next: ResetRelayStatus) => {
    status = next;
    host.onChange();
  };
  const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          reject(signal.reason);
        },
        { once: true },
      );
    });

  async function drive(
    signal: AbortSignal,
    clawId: string,
    requestId: string,
    expiresAtMs: number,
  ) {
    const holder = () => {
      const held = host.holder();
      if (!held) {
        throw new Error("This Gateway does not hold the claw's registration");
      }
      return held;
    };
    while (!keys) {
      if (Date.now() >= expiresAtMs) {
        return set({ ...status, state: "expired" });
      }
      const read = await relay.readReset(clawId, holder(), requestId, signal).catch(() => null);
      if (read?.state === "cancelled" || read?.state === "expired") {
        return set({ ...status, state: read.state });
      }
      if (read?.keys) {
        keys = read.keys;
        break;
      }
      await sleep(POLL_MS, signal);
    }
    set({ ...status, state: "keys" });
    plan = (await host.prepareReset(signal)) ?? undefined;
    if (!plan) {
      throw new Error("The reset could not be prepared from the current trust");
    }
    await relay.postPlan(
      clawId,
      holder(),
      requestId,
      { plan: plan.request, evidence: plan.evidence },
      signal,
    );
    set({ ...status, state: "planned", operationId: plan.request.operationId });
    while (!approval) {
      if (Date.now() >= Math.min(expiresAtMs, plan.expiresAtMs)) {
        host.cancelPrepared(plan.request.operationId);
        return set({ ...status, state: "expired" });
      }
      const read = await relay.readReset(clawId, holder(), requestId, signal).catch(() => null);
      if (read?.state === "cancelled" || read?.state === "expired") {
        host.cancelPrepared(plan.request.operationId);
        return set({ ...status, state: read.state });
      }
      if (
        read?.approval?.operationId === plan.request.operationId &&
        read.approval.resetDigest === plan.resetDigest
      ) {
        approval = read.approval;
        break;
      }
      await sleep(POLL_MS, signal);
    }
    set({ ...status, state: "approved" });
    const retiring = host.retiringSign();
    if (!staged || !retiring) {
      throw new Error("The reset keys are unavailable");
    }
    const prepared = await prepareClawReset(plan.request);
    const proof = await prepared.prepareProof(plan.evidence, nativeMlDsa87);
    if (proof.resetDigest !== approval.resetDigest) {
      throw new Error("The approved reset does not match the prepared plan");
    }
    const text = canonicalize({
      binding: prepared.binding,
      owner: approval.owner,
      gateway: bytesToBase64url(await staged.sign(proof.gateway)),
      currentGateway: bytesToBase64url(await retiring(proof.currentGateway)),
    });
    set({ ...status, state: "committing" });
    if (!(await host.commitReset(text, signal))) {
      throw new Error("The reset was refused before it changed anything");
    }
    host.adopt(staged);
    set({ ...status, state: "publication_pending" });
    for (;;) {
      try {
        await host.publish(signal);
        break;
      } catch {
        await sleep(POLL_MS, signal);
      }
    }
    await host.promote(staged);
    set({ ...status, state: "published" });
  }

  const owner = {
    directLocalOwner: () => localStart,
    inputsFor(
      replacementBase: { grantId: string; scopeDigest: string },
      serverKey: IrohEndpointKey,
      audience: string,
    ) {
      if (!keys || !staged || !localStart) {
        return null;
      }
      const { generation, ownerKey, rootPin, recoveryKey } = keys;
      successorServerKey = serverKey;
      return {
        replacement: {
          generation,
          ownerKey,
          rootPin,
          recoveryKey,
          gatewayKey: staged.gatewayKey,
          ...replacementBase,
        },
        audience,
        serverKey,
        inviteIds: [],
        approvalIds: [],
        sessionIds: [],
      };
    },
    confirmsImpact: () => localStart && keys?.acknowledged.impact === true,
    acknowledgesSavedKit: () => keys?.acknowledged.savedKit === true,
    approvesAccount: (candidate: ResetApproval) =>
      approval?.operationId === candidate.request.operationId &&
      approval.resetDigest === candidate.resetDigest,
    verifiesKeyCustodyAndFreshness: (candidate: ResetApproval) =>
      Boolean(staged) &&
      candidate.replacement.gatewayKey === staged?.gatewayKey &&
      candidate.request.current.binding.gatewayKey !== staged?.gatewayKey,
    async readOutcome(operationId: string, resetDigest: string, signal: AbortSignal) {
      const outcome = await relay.readOutcome(operationId, signal).catch(() => undefined);
      if (outcome === undefined) {
        return null;
      }
      if (outcome === null) {
        return "unapplied" as const;
      }
      if (outcome.resetDigest !== resetDigest || !successorServerKey) {
        return null;
      }
      published = true;
      host.onChange();
      return {
        operationId,
        resetDigest,
        head: {
          checkpoint: outcome.checkpoints.projection,
          route: outcome.checkpoints.route,
          serverKey: successorServerKey,
        },
      };
    },
    async publishIfApproved(publication: ResetPublication, signal: AbortSignal) {
      const clawId = host.clawId();
      const holder = host.holder();
      if (!clawId || !holder || !status.requestId) {
        throw new Error("Reset publication needs the predecessor registration");
      }
      await relay.publish(
        clawId,
        holder,
        status.requestId,
        { proof: publication.proof, ...publication.evidence },
        signal,
      );
      published = true;
      host.onChange();
    },
  };

  return {
    owner,
    /** True once Discovery has published the reset; the lease then follows the successor pin. */
    published: () => published,
    status: (): ResetRelayStatus => ({ ...status }),
    async start() {
      const clawId = host.clawId();
      const holder = host.holder();
      if (!clawId || !holder) {
        throw new Error("This Gateway does not hold the claw's registration");
      }
      if (run && !["published", "expired", "cancelled", "failed", "idle"].includes(status.state)) {
        throw new Error("A reset is already in progress");
      }
      const origin = host.loaderOrigin();
      if (!origin) {
        throw new Error("Reset approval needs the OpenClaw ID loader address");
      }
      run?.abort();
      const controller = new AbortController();
      run = controller;
      keys = undefined;
      approval = undefined;
      plan = undefined;
      published = false;
      localStart = true;
      staged = await host.stage();
      const impact = await host.impact();
      const expiresAtMs = Date.now() + APPROVAL_WINDOW_MS;
      const { requestId, code } = await relay.createReset(
        clawId,
        holder,
        { gatewayKeyId: staged.gatewayKeyId, impact, expiresAtMs },
        controller.signal,
      );
      set({
        state: "waiting_keys",
        requestId,
        code,
        expiresAtMs,
        approveUrl: `${origin}/reset#code=${code}`,
      });
      void drive(controller.signal, clawId, requestId, expiresAtMs).catch(
        async (error: unknown) => {
          if (controller.signal.aborted) {
            return;
          }
          set({
            ...status,
            state: "failed",
            error: error instanceof Error ? error.message : String(error),
          });
          if (staged && status.state !== "publication_pending") {
            await host.discard(staged).catch(() => undefined);
          }
        },
      );
      return this.status();
    },
    cancel() {
      if (!run || !["waiting_keys", "keys", "planned", "approved"].includes(status.state)) {
        return false;
      }
      run.abort();
      if (plan) {
        host.cancelPrepared(plan.request.operationId);
      }
      localStart = false;
      set({ ...status, state: "cancelled" });
      if (staged) {
        void host.discard(staged).catch(() => undefined);
      }
      return true;
    },
    stop() {
      run?.abort();
    },
  };
}
