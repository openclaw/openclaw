import type { Server as HttpServer } from "node:http";
import type {
  AuthorityEvent,
  Channel,
  Ed25519PublicKey,
  IrohEndpointKey,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { sameGeneration } from "../../../packages/openclaw-id-protocol/src/v2/generation.js";
import type { GatewayOpenClawIdConfig } from "../../config/types.gateway.js";
import type { ScheduledWorkImpact } from "../../cron/service/openclaw-id-impact.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { withPostgresWriter } from "../../infra/database-engine/writer-operation.js";
import type { OpenClawIdNodePairingProvenance } from "../../infra/device-pairing.types.js";
import { notifyListeners, registerListener } from "../../shared/listeners.js";
import { isOpenClawIdEnabled, offeredOpenClawIdProtocol } from "../../shared/openclaw-id-policy.js";
import type { UnknownCommands } from "../../shared/openclaw-id-reset.js";
import type { OperatorStopResult } from "../chat-abort-stop-work.js";
import {
  DISCOVERY_V2_UNSUPPORTED,
  OpenClawIdStartError,
  SIGN_IN_CLIENT_MISSING,
  UPGRADE_REQUIRES_HTTPS,
  type AuthorityAccepted,
  type AuthorityRefusal,
} from "./authority-result.js";
import type { LinkCommit, LinkPreparation, OpenClawIdAuthority } from "./authority.js";
import type { ClawNameRequest } from "./claw-name-check.js";
import type { OpenClawIdAccount, StoredClaw } from "./claw-store.js";
import { pendingInitialSetup, type ClientTrust } from "./client-trust.js";
import { createOpenClawIdConnectionAccess } from "./connection-identity.js";
import { setDeviceTokenBindingOwner } from "./device-token-binding.js";
import { createEndpointKeyPin } from "./endpoint-key-pin.js";
import type { TunnelApiHandler } from "./ingress-listener.js";
import type { InviteRegistration } from "./invite-profile.js";
import { linkSummaryOf } from "./link-summary.js";
import type { createLiveAuthority, LiveAuthorityInputs } from "./live-authority.js";
import type { OpenClawIdPeerActivity } from "./member-activity.js";
import { publishMemberProfileRoleChanges } from "./member-role-change.js";
import { createMemberRolePresetActivation } from "./member-role-presets.js";
import { createOwnerAttentionAlerts, type OwnerAttention } from "./owner-attention.js";
import { createOwnerExpiryTimer } from "./owner-expiry.js";
import { armLocalExpiry, createPeopleExpiry, ownerLifecycleEvents } from "./owner-lifecycle.js";
import { createPublicationRetry } from "./publication-retry.js";
import type { PublishOutcome } from "./publisher.js";
import { createRebindPublication } from "./rebind-publication.js";
import type { RegistrationLeaseState } from "./registration-lease.js";
import { signOutTunnelPeer } from "./remote-signout.js";
import type { ScheduleLineage } from "./schedule-lineage.js";
import { createServiceGatewayKey } from "./service-gateway-key.js";
import { createServiceRebindOwner } from "./service-rebind-owner.js";
import { appliedConfigKey, resolveSettings, sameSettings } from "./service-settings.js";
import { openClawIdTunnelStatus, type OpenClawIdStatus } from "./service-status.js";
import { createTokenBindingPublisher } from "./service-token-bindings.js";
import { createTunnelPrincipalPublisher } from "./service-tunnel-principals.js";
import { createServiceUnlink } from "./service-unlink.js";
import type { DeviceTokenRef } from "./token-binding-operations.js";
import { KeyFileRefusedError } from "./tunnel-child/keyfile.js";
import {
  isOpenClawIdTunnelPrincipalAdmitted,
  notifyOpenClawIdTunnelPrincipalsChanged,
} from "./tunnel-principal.js";
import type { TunnelRuntime } from "./tunnel-runtime.js";

const WORK_STOP_WARN_MS = 30_000;

export type OpenClawIdConnectionCloseCause = "removed" | "signed-out";

export type OpenClawIdEffects = {
  captureConnections: (peerKeys: readonly string[]) => string[];
  cancelRuns?: (connectionIds: readonly string[]) => Promise<number>;
  stopPredecessorWork?: (lineage: ScheduleLineage) => Promise<OperatorStopResult>;
  /** Commands on this computer with no record of who started them, or null if it can't tell. */
  countUnknownCommands?: () => number | null;
  onCommandsChanged?: (listener: () => void) => () => void;
  cancelProfileWork?: (profileId: string) => Promise<void>;
  deletePushSubscriptions?: (peerKeys: readonly string[]) => Promise<void>;
  stopRemovedMember?: (profileId: string, activeGrantIds: ReadonlySet<string>) => Promise<void>;
  closeConnections: (
    connectionIds: readonly string[],
    cause?: OpenClawIdConnectionCloseCause,
  ) => void;
  revokeDeviceTokens: <T extends { deviceId: string; role: string }>(
    tokens: readonly T[],
  ) => Promise<T[]>;
  removeNodePairings?: (peerKeys: readonly string[]) => Promise<void>;
  reconcileNodePairings?: (
    isCurrent: (source: OpenClawIdNodePairingProvenance) => boolean,
  ) => Promise<void>;
  describeActivity?: (peerKeys: readonly string[]) => Record<string, OpenClawIdPeerActivity>;
};

export type OpenClawIdRemovalSummary = {
  devices: number;
  connectionsClosed: number;
  runsCancelled: number;
};

type OpenClawIdLogger = {
  info: (message: string) => void;
  warn: (message: string) => void;
};

const refusal = (code: string, detail: string): AuthorityRefusal => ({ ok: false, code, detail });

const V2_SETTING_NAMES = {
  issuerUrl: "issuer URL",
  discoveryUrl: "discovery URL",
  loaderDomain: "loader domain",
  relayUrl: "relay URL",
};

function unconfiguredProductionStatus(config: GatewayOpenClawIdConfig | undefined) {
  const missing = (["issuerUrl", "discoveryUrl", "loaderDomain", "relayUrl"] as const).filter(
    (key) => !(key === "relayUrl" ? (config?.relayUrls?.[0] ?? config?.relayUrl) : config?.[key]),
  );
  return missing.length ? { state: "unconfigured" as const, missing } : undefined;
}

function authorityFailureStatus(error: unknown) {
  const reason =
    error instanceof OpenClawIdStartError
      ? error.message
      : error instanceof KeyFileRefusedError
        ? error.guidance
        : "OpenClaw ID couldn't start on the Gateway. Check the Gateway log for the cause, fix it, then restart the Gateway.";
  return { state: "failed" as const, reason };
}

function endedEnrollments(previous: ClientTrust, next: ClientTrust): string[] {
  return previous.subjects.flatMap((s) =>
    s.devices
      .filter(
        (d) =>
          !next.subjects.some(
            (n) =>
              n.registration.grantId === s.registration.grantId &&
              n.devices.some(
                (peer) => peer.peerKey === d.peerKey && peer.keys.ed25519 === d.keys.ed25519,
              ),
          ),
      )
      .map((d) => d.peerKey),
  );
}

export function createOpenClawIdService(params: {
  getConfig: () => GatewayOpenClawIdConfig | undefined;
  getStateDir: () => string;
  getGatewayServer: () => HttpServer | undefined;
  log: OpenClawIdLogger;
  memberRolePresets?: ReturnType<typeof createMemberRolePresetActivation>;
  scheduledWorkImpact?: ScheduledWorkImpact;
  resetScheduler?: () => import("./client-trust.js").ResetScheduler | undefined;
  createAuthority?: () => Promise<OpenClawIdAuthority>;
  v2?: LiveAuthorityInputs;
  onOwnerAttention?: (item: OwnerAttention, isCurrent: () => boolean) => void | Promise<boolean>;
}) {
  let v2: LiveAuthorityInputs | "production" | undefined = params.v2;
  let selection: Promise<void> | undefined;
  let transportProblem: Promise<string | undefined> | undefined;
  let initialRead: (() => Promise<StoredClaw | undefined>) | undefined;
  const readyForSetup = (record: StoredClaw | undefined) => {
    const config = params.getConfig();
    return (
      config?.enabled &&
      offeredOpenClawIdProtocol(config) === "v2" &&
      !record?.pending_unlinks?.length &&
      !record?.token_bindings?.length &&
      !record?.authority &&
      !record?.binding &&
      !record?.upgrade
    );
  };
  const selectProtocol = async () => {
    if (params.v2 || params.createAuthority) {
      return;
    }
    if (!v2 && authority && readyForSetup(authority.current())) {
      stopLocalAuthority();
      selection = activateProduction();
      queue = queue.then(restartForRebind, restartForRebind);
    }
    const pending = (selection ??= (async () => {
      const lifetime = authorityLifetime.signal;
      const { readStoredClaw } = await import("./claw-store.js");
      const initialRecord = await withPostgresWriter(readStoredClaw);
      if (lifetime.aborted) {
        return;
      }
      initialRead = async () => {
        initialRead = undefined;
        return initialRecord;
      };
      if (initialRecord?.client_trust || readyForSetup(initialRecord)) {
        v2 = "production";
        browserEffects = await getEffects();
      }
    })());
    try {
      await pending;
    } catch (error) {
      if (selection === pending) {
        selection = undefined;
      }
      throw error;
    }
  };
  let policyGeneration = 0;
  let authorityLifetime = new AbortController();
  let upgradeHold: string | undefined;
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let staging: ReturnType<typeof import("./service-upgrade.js").stageUpgrade> | undefined;
  const paused = () => {
    const stage = authority?.current()?.upgrade;
    return stage !== undefined && "change" in stage;
  };
  let production:
    | ReturnType<typeof import("./production-authority.js").createProductionAuthority>
    | undefined;
  if (v2 && params.createAuthority) {
    throw new Error("Conflicting OpenClaw ID authority providers");
  }
  let status: OpenClawIdStatus = { state: "off" };
  const memberRolePresets =
    params.memberRolePresets ?? createMemberRolePresetActivation(params.log);
  let appliedKey: string | undefined;
  let runtime: TunnelRuntime | undefined;
  let stopRegistrationChanges: (() => void) | undefined;
  let authority: OpenClawIdAuthority | undefined;
  let live: Awaited<ReturnType<typeof createLiveAuthority>>["api"] | undefined;
  let admittedBrowser: ReturnType<NonNullable<typeof live>["browserMembership"]> = null;
  let browserEffects: OpenClawIdEffects | undefined;
  let loadingAuthority: Promise<OpenClawIdAuthority> | undefined;
  let lastPublish: PublishOutcome | undefined;
  const endpointKeyPin = createEndpointKeyPin();
  const rebindPublication = createRebindPublication();
  let loadEffects: (() => Promise<OpenClawIdEffects>) | undefined;
  let effectsPromise: Promise<OpenClawIdEffects> | undefined;
  let mailbox: { stop(): void } | undefined;
  let lifecycle = new AbortController();
  let closed = false;
  let homeRelayUrl: string | undefined;
  const enabled = () =>
    !authorityLifetime.signal.aborted && isOpenClawIdEnabled(params.getConfig());
  const remoteEnabled = () => enabled() && !paused();
  let stopAuthorityChanges: (() => void) | undefined;
  const peopleListeners = new Set<() => void>();
  const ownerAttention = createOwnerAttentionAlerts({
    onAttention:
      params.onOwnerAttention &&
      ((item, isCurrent) => {
        void params.onOwnerAttention?.(item, isCurrent);
      }),
    enabled,
    record: () => authority?.current(),
    memberProfiles: async (ids) => (await createdAuthority()).memberProfiles(ids),
    warn: params.log.warn,
  });
  const resumePredecessorAlerts = () => {
    localPrincipals.publish();
    ownerAttention.observe();
  };
  let resumingPredecessor = false;
  const peopleChanged = () => {
    notifyOpenClawIdTunnelPrincipalsChanged();
    notifyListeners(peopleListeners, undefined);
    ownerAttention.observe();
  };
  const peopleExpiry = createPeopleExpiry({
    next: () => authority?.nextPeopleExpiry(),
    enabled,
    changed: peopleChanged,
  });
  let queue: Promise<void> = Promise.resolve();
  const ownerExpiry = createOwnerExpiryTimer({
    onExpired: () =>
      expireOwners().catch((error: unknown) =>
        params.log.warn(`openclaw-id: owner expiry failed: ${String(error)}`),
      ),
  });

  const publicationRetry = createPublicationRetry({
    publish: () => publish(),
    current: () => authority?.current(),
    setPending: async (pending) => {
      const owner = await getAuthority();
      if (!owner.current()?.client_trust) {
        await owner.recordDiscovery({ publish_pending: pending });
      }
    },
    log: params.log,
  });

  const stopRoleChanges = publishMemberProfileRoleChanges({
    enabled: () => enabled() && Boolean(authority?.current()?.authority),
    changed: peopleChanged,
    publish: () => publicationRetry.request(),
    warn: params.log.warn,
  });

  const getEffects = () => (effectsPromise ??= loadEffects?.());

  const activateProduction = async () => {
    v2 = "production";
    authority = undefined;
    loadingAuthority = undefined;
    setDeviceTokenBindingOwner(undefined);
    browserEffects = await getEffects();
  };

  /** The removal is already saved, so stopping the member's work never delays or fails it. */
  const stopRemovedMember = (profileId: string, activeGrantIds: ReadonlySet<string>) => {
    const warn = (reason: string) =>
      params.log.warn(`openclaw-id: work of a removed member may still run: ${reason}`);
    const overdue = setTimeout(() => warn("it has not stopped yet"), WORK_STOP_WARN_MS);
    overdue.unref?.();
    void Promise.resolve(getEffects())
      .then((effects) => effects?.stopRemovedMember?.(profileId, activeGrantIds))
      .catch((error: unknown) => warn(String(error)))
      .finally(() => clearTimeout(overdue));
  };

  const createdAuthority = async (): Promise<OpenClawIdAuthority> => {
    const lifetime = authorityLifetime.signal;
    await selectProtocol();
    if (lifetime !== authorityLifetime.signal) {
      lifetime.throwIfAborted();
    }
    if (authority) {
      return authority;
    }
    const onReduced = async (profileId: string, activeGrantIds?: ReadonlySet<string>) => {
      if (activeGrantIds) {
        return stopRemovedMember(profileId, activeGrantIds);
      }
      await (await getEffects())?.cancelProfileWork?.(profileId);
    };
    const active = () => !lifetime.aborted && enabled();
    const scheduler = () => (closed ? undefined : params.resetScheduler?.());
    loadingAuthority ??=
      params.createAuthority?.() ??
      (v2
        ? import("./live-authority.js").then(async ({ createLiveAuthority }) => {
            const stateDir = params.getStateDir();
            let inputs: LiveAuthorityInputs;
            if (v2 === "production") {
              const { createProductionAuthority } = await import("./production-authority.js");
              production = createProductionAuthority(
                params.getConfig(),
                stateDir,
                lifetime,
                params.onOwnerAttention,
              );
              inputs = production.inputs;
            } else {
              if (!v2) {
                throw new Error("Missing OpenClaw ID authority");
              }
              inputs = v2;
            }
            const owner = await createLiveAuthority(
              inputs,
              stateDir,
              active,
              onReduced,
              scheduler,
              initialRead,
              stopGenerationWork,
            );
            let started = false;
            try {
              if (!lifetime.aborted) {
                await production?.start(owner);
                started = !lifetime.aborted;
              }
            } finally {
              if (!started) {
                owner.api.reset.stop();
                await owner.api.registration.stop();
              }
            }
            if (!started) {
              return owner.authority;
            }
            live = owner.api;
            const stopLease = owner.api.registration.subscribe(() => {
              refreshBrowserChannels();
              queue = queue.then(reconcile, reconcile).then(peopleChanged, peopleChanged);
            });
            const stopReset = owner.api.reset.subscribe(peopleChanged);
            const stopEnrollment = owner.api.enrollment.subscribe(peopleChanged);
            const enrolling = new AbortController();
            let serving = false;
            const enrollTimer = setInterval(() => {
              if (serving) {
                return;
              }
              serving = true;
              void Promise.allSettled([
                owner.api.enrollment.serve(enrolling.signal),
                owner.api.serveJoins(enrolling.signal),
              ])
                .then((results) => {
                  if (results.some((result) => result.status === "rejected")) {
                    params.log.warn("openclaw-id: relayed enrollment failed");
                  }
                })
                .finally(() => {
                  serving = false;
                });
            }, 1_000);
            enrollTimer.unref?.();
            stopRegistrationChanges = () => {
              stopLease();
              stopReset();
              stopEnrollment();
              clearInterval(enrollTimer);
              enrolling.abort();
              owner.api.reset.stop();
            };
            return owner.authority;
          })
        : import("./authority.js").then(async ({ createOpenClawIdAuthority }) => {
            const owner = createOpenClawIdAuthority(
              undefined,
              active,
              onReduced,
              scheduler,
              initialRead,
            );
            const stored = await owner.load();
            if (stored?.upgrade) {
              ownerAttention.baseline(stored);
            }
            if (stored?.upgrade && !("change" in stored.upgrade)) {
              const { discardAttempt } = await import("./service-upgrade.js");
              await discardAttempt(owner, stored, () => lifetime.throwIfAborted());
              resumingPredecessor = true;
            }
            return owner;
          }));
    const loaded = await loadingAuthority;
    if (!lifetime.aborted) {
      authority = loaded;
    }
    return loaded;
  };

  const getAuthority = async (): Promise<OpenClawIdAuthority> => {
    const current = await createdAuthority();
    if (closed || current !== authority || paused()) {
      return current;
    }
    const firstObserver = !stopAuthorityChanges;
    if (firstObserver) {
      let priorTrust = current.current()?.client_trust;
      let revision = priorTrust?.revision;
      current.setBeforeTrustChange(async (previous, next) => {
        const listed = new Set<string>(
          next.subjects.flatMap((s) => s.devices.map((d) => d.peerKey)),
        );
        const replaced = endedEnrollments(previous, next).filter((peer) => listed.has(peer));
        if (replaced.length) {
          await Promise.resolve(getEffects())
            .then((effects) => effects?.deletePushSubscriptions?.(replaced))
            .catch(() =>
              params.log.warn("openclaw-id: could not delete a replaced device's notifications"),
            );
        }
      });
      stopAuthorityChanges = current.onPeopleChanged(() => {
        const trust = current.current()?.client_trust;
        const previous = priorTrust;
        priorTrust = trust;
        if (previous && trust && previous.digest !== trust.digest) {
          const gone = previous.subjects.flatMap((s) =>
            s.devices
              .filter(
                (d) =>
                  !trust.subjects.some(
                    (n) =>
                      n.registration.grantId === s.registration.grantId &&
                      n.devices.some(
                        (peer) =>
                          peer.peerKey === d.peerKey &&
                          peer.keys.ed25519 === d.keys.ed25519 &&
                          peer.scopeDigest === d.scopeDigest,
                      ),
                  ),
              )
              .map((d) => d.peerKey),
          );
          const removedNodes = (previous.nodes ?? [])
            .filter((n) => !trust.nodes?.some((other) => other.grantId === n.grantId))
            .map((n) => n.peerKey);
          if (!sameGeneration(previous.binding, trust.binding)) {
            const { clawId, generation } = previous.binding;
            void stopGenerationWork({ v: 2, clawId, generation }).catch(() =>
              params.log.warn("openclaw-id: stopping work after a reset was not confirmed"),
            );
          }
          const removed = [...gone, ...removedNodes];
          if (removed.length) {
            const effects = browserEffects;
            const ended = previous.subjects
              .filter(
                (s) =>
                  !trust.subjects.some((n) => n.registration.grantId === s.registration.grantId),
              )
              .flatMap((s) => s.devices.map((d) => d.peerKey))
              .concat(removedNodes);
            const endedRuns = (ended.length && effects?.captureConnections(ended)) || [];
            effects?.closeConnections(effects.captureConnections(removed));
            if (admittedBrowser && admittedBrowser.isCurrent()) {
              admittedBrowser.admitted = admittedBrowser.admitted.filter(
                (peer) => !removed.includes(peer),
              );
              runtime?.pushMembership(trust.revision, admittedBrowser.admitted);
            }
            const replaced = endedEnrollments(previous, trust);
            void (async () => {
              const sink = effects ?? (await getEffects());
              if (replaced.length) {
                await sink?.deletePushSubscriptions?.(replaced);
              }
              if (!effects && sink) {
                sink.closeConnections(sink.captureConnections(removed));
              }
              if (removedNodes.length) {
                await sink?.removeNodePairings?.(removedNodes);
              }
              if (endedRuns.length) {
                await sink?.cancelRuns?.(endedRuns);
              }
            })().catch(() => params.log.warn("openclaw-id: access removal cleanup unconfirmed"));
          }
        }
        refreshBrowserChannels();
        if (trust?.delivery && revision !== trust.revision && runtime && enabled()) {
          void publicationRetry
            .request()
            .catch(() => params.log.warn("openclaw-id: publication pending"));
        }
        if (trust && revision !== trust.revision) {
          void armOwnerExpiry(current).catch(() =>
            params.log.warn("openclaw-id: expiry scheduling failed"),
          );
        }
        revision = trust?.revision;
        peopleChanged();
        peopleExpiry.arm();
      });
    }
    const observing = stopAuthorityChanges;
    await current.load();
    if (resumingPredecessor && enabled()) {
      resumingPredecessor = false;
      resumePredecessorAlerts();
    } else {
      ownerAttention.baseline();
    }
    if (firstObserver && observing === stopAuthorityChanges) {
      peopleExpiry.arm();
      await armOwnerExpiry(current);
    }
    return current;
  };

  const gatewayKey = createServiceGatewayKey({ getStateDir: params.getStateDir, getAuthority });

  const armOwnerExpiry = (owner: OpenClawIdAuthority) =>
    armLocalExpiry(owner, () => stopAuthorityChanges, params.getConfig, ownerExpiry);

  function withdrawBrowserChannels() {
    const previous = admittedBrowser;
    admittedBrowser = null;
    if (!previous) {
      return;
    }
    runtime?.pushMembership(previous.seq, []);
    if (browserEffects) {
      try {
        browserEffects.closeConnections(browserEffects.captureConnections(previous.admitted));
      } catch {
        params.log.warn("openclaw-id: Gateway connection closure unconfirmed");
      }
    }
  }
  function refreshBrowserChannels() {
    if (!live || !runtime) {
      return;
    }
    if (admittedBrowser?.isCurrent()) {
      if (admittedBrowser.seq === live.status()?.revision) {
        return;
      }
      const next = live.browserMembership();
      if (next) {
        admittedBrowser = next;
        runtime.pushMembership(next.seq, next.admitted);
      }
      return;
    }
    withdrawBrowserChannels();
    admittedBrowser = live.browserMembership();
    if (admittedBrowser) {
      runtime.pushMembership(admittedBrowser.seq, admittedBrowser.admitted);
    }
  }

  const stopRuntime = async () => {
    withdrawBrowserChannels();
    appliedKey = undefined;
    lifecycle.abort();
    lifecycle = new AbortController();
    const current = runtime;
    runtime = undefined;
    homeRelayUrl = undefined;
    publicationRetry.stop();
    mailbox?.stop();
    mailbox = undefined;
    await current?.stop();
  };

  const pushMembership = async () => {
    const owner = await getAuthority();
    if (live) {
      refreshBrowserChannels();
    } else if (runtime) {
      const { seq, admitted } = await owner.admittedPeerKeys();
      runtime?.pushMembership(seq, admitted);
    }
    await armOwnerExpiry(owner);
  };

  const expireOwners = async () => {
    const events = await ownerLifecycleEvents(await getAuthority(), params.getConfig(), params.log);
    await (events ? applyEvents(events) : pushMembership());
  };

  const applyResult = async <T extends AuthorityAccepted | AuthorityRefusal>(
    result: T,
  ): Promise<T | (T & { removal: OpenClawIdRemovalSummary })> => {
    if (!result.ok) {
      return result;
    }
    const removal = await applyEvents(result.events);
    return removal ? { ...result, removal } : result;
  };

  let endedAccess: string | undefined;
  let stopUnconfirmed = false;
  let stopCountUpdates: (() => void) | undefined;
  let stopAttempt: { ended: string; work?: Promise<void> } | undefined;
  /** A reset asks for this when it commits and again when it publishes. Both share one attempt. */
  const stopGenerationWork = (lineage: ScheduleLineage): Promise<void> => {
    const ended = "v" in lineage ? lineage.generation : lineage.rootPub;
    if (stopAttempt?.ended === ended && stopAttempt.work) {
      return stopAttempt.work;
    }
    const attempt: typeof stopAttempt = { ended };
    stopAttempt = attempt;
    attempt.work = runStopAttempt(lineage, ended, () => stopAttempt === attempt).finally(() => {
      attempt.work = undefined;
    });
    return attempt.work;
  };
  const runStopAttempt = async (
    lineage: ScheduleLineage,
    ended: string,
    isLatest: () => boolean,
  ) => {
    const stopping = Promise.resolve(getEffects()).then((effects) => {
      if (!effects?.stopPredecessorWork) {
        throw new Error("Remote-work cleanup is unavailable");
      }
      return effects.stopPredecessorWork(lineage);
    });
    const result = await racePromiseWithAbortSignal(
      Promise.resolve(stopping),
      authorityLifetime.signal,
    );
    const unconfirmed = result?.status === "unconfirmed";
    // One that finishes late says nothing about the reset or unlink after it.
    if (
      isLatest() &&
      (unconfirmed !== stopUnconfirmed || (!unconfirmed && ended !== endedAccess))
    ) {
      stopUnconfirmed = unconfirmed;
      endedAccess = unconfirmed ? endedAccess : ended;
      peopleChanged();
    }
    if (unconfirmed) {
      throw new Error("a stop was not confirmed");
    }
  };

  const stopRetiredWork = async (trust: NonNullable<StoredClaw["client_trust"]>) => {
    const { clawId, generation } = trust.binding;
    const lineage = trust.pendingReset?.lineage ?? { v: 2 as const, clawId, generation };
    const nodes = (trust.nodes ?? []).map((node) => node.peerKey);
    const cancelRemoteRuns = async () => {
      const effects = await getEffects();
      if (effects?.cancelRuns) {
        const peers = trust.subjects.flatMap((subject) =>
          subject.devices.map((device) => device.peerKey),
        );
        await effects.cancelRuns(effects.captureConnections([...peers, ...nodes]));
      }
    };
    const results = await Promise.allSettled([
      cancelRemoteRuns(),
      stopGenerationWork(lineage),
      nodes.length
        ? getEffects()?.then((effects) => effects.removeNodePairings?.(nodes))
        : undefined,
      params.resetScheduler?.()?.stopOpenClawIdRuns?.(),
    ]);
    const confirmed = results.every((result) => result.status === "fulfilled");
    if (!confirmed) {
      params.log.warn("openclaw-id: stopping work after unlink was not confirmed");
    }
    return confirmed;
  };

  const recoverUpgrade = async (owner: OpenClawIdAuthority, initial: boolean) => {
    const lifetime = authorityLifetime.signal;
    clearTimeout(recoveryTimer);
    stopLocalAuthority();
    lifecycle.abort();
    status = { state: "standby", reason: "checking" };
    const retry = () => {
      if (!closed && paused()) {
        recoveryTimer = setTimeout(() => {
          queue = queue.then(reconcile, reconcile);
        }, 5000);
        recoveryTimer.unref?.();
      }
    };
    try {
      const predecessor = owner.current();
      try {
        if (!initial && predecessor?.upgrade?.state === "switching") {
          const { stopPredecessorRuns } = await import("./upgrade-retirement.js");
          upgradeHold = await stopPredecessorRuns(predecessor, params.resetScheduler?.(), () =>
            lifetime.throwIfAborted(),
          );
        }
      } catch {
        upgradeHold =
          "Check the automation scheduler so the Gateway can confirm that runs have stopped.";
      } finally {
        await stopRuntime();
      }
      const { advanceUpgrade } = await import("./service-upgrade.js");
      const result = await advanceUpgrade(
        owner,
        upgradeHold ? "blocked" : initial ? "initial" : "recovery",
        lifetime,
        params.getStateDir(),
        params.resetScheduler?.(),
        getEffects,
      );
      if (typeof result === "object") {
        upgradeHold = result.hold ?? upgradeHold;
        retry();
        return;
      }
      upgradeHold = undefined;
      if (result === "closed") {
        status = { state: "failed", reason: "Discovery did not confirm the OpenClaw ID successor" };
        return;
      }
      if (result === "v1") {
        resumePredecessorAlerts();
      }
      if (result === "v2") {
        await activateProduction();
      }
      await (await staging)?.stop();
      staging = undefined;
      lastPublish = undefined;
      peopleChanged();
    } catch {
      params.log.warn("openclaw-id: remote access is paused while the upgrade is resolved");
      retry();
    }
  };

  const stopRegistrations = async () => {
    try {
      await live?.registration.stop();
    } finally {
      const stage = await staging?.catch(() => null);
      await stage?.stop();
    }
  };

  const retireAuthority = async (retiring = policyGeneration) => {
    authorityLifetime.abort();
    clearTimeout(recoveryTimer);
    try {
      if (!closed && loadingAuthority && !authority) {
        await Promise.allSettled([loadingAuthority]);
      }
      stopLocalAuthority();
      stopRegistrationChanges?.();
      stopRegistrationChanges = undefined;
      try {
        await stopRuntime();
      } finally {
        await stopRegistrations();
      }
    } finally {
      staging = undefined;
      live = undefined;
      production = undefined;
      authority = undefined;
      loadingAuthority = undefined;
      localOnly = undefined;
      transportProblem = undefined;
      initialRead = undefined;
      selection = undefined;
      if (!closed && retiring === policyGeneration) {
        authorityLifetime = new AbortController();
      }
      v2 = params.v2;
      lastPublish = undefined;
      rebindPublication.hold(undefined);
      status = { state: "off" };
    }
  };

  const reconcile = async (): Promise<void> => {
    const lifetime = authorityLifetime.signal;
    if (lifetime.aborted) {
      return;
    }
    await memberRolePresets.reconcile(enabled());
    const config = params.getConfig();
    if (lifetime.aborted) {
      return;
    }
    if (!config || !isOpenClawIdEnabled(config)) {
      return retireAuthority();
    }
    await selectProtocol();
    if (lifetime.aborted) {
      return;
    }
    if (v2 === "production") {
      const unconfigured = unconfiguredProductionStatus(config);
      if (unconfigured) {
        status = unconfigured;
        return;
      }
    }
    const owner = await getAuthority().catch((error: unknown) => {
      if (lifetime.aborted) {
        return null;
      }
      if (v2 !== "production") {
        throw error;
      }
      status = authorityFailureStatus(error);
      params.log.warn(`openclaw-id: could not start remote access: ${String(error)}`);
      return null;
    });
    if (!owner || lifetime.aborted) {
      return;
    }
    if (paused()) {
      await recoverUpgrade(owner, false);
      if (!paused() && !closed) {
        await reconcile();
      }
      return;
    }
    const registration = live?.registration.status();
    if (live && registration?.state === "unlinked") {
      const trust = owner.current()?.client_trust;
      const stopping =
        trust?.binding.clawId === registration.clawId ? stopRetiredWork(trust) : undefined;
      await stopRuntime();
      status = { state: "standby", reason: "checking" };
      const confirmed = await stopping;
      if (lifetime.aborted) {
        return;
      }
      if (confirmed === false) {
        status = {
          state: "failed",
          unlinkPending: true,
          reason:
            "Remote access has ended, but work that it started may still be running. Stop it in its chat, or restart the Gateway to try again.",
        };
        return;
      }
      try {
        await live.retire(registration.clawId);
      } catch {
        const reason = owner.current()
          ? "Could not finish unlinking this claw. Check local storage; the Gateway will retry automatically."
          : "Could not verify local storage after unlinking this claw. Check storage and restart the Gateway.";
        status = { state: "failed", reason };
        params.log.warn(`openclaw-id: ${reason}`);
      }
      return;
    }
    await owner.initializeMemberProfileRoles();
    if (lifetime.aborted) {
      return;
    }
    localPrincipals.publish();
    await armOwnerExpiry(owner);
    unlinkSteps.resume();
    const settings = resolveSettings(
      config,
      owner.current()?.upgradedEndpoint
        ? (await import("./production-authority.js")).upgradedStateDir(params.getStateDir())
        : params.getStateDir(),
    );
    if ("missing" in settings) {
      await stopRuntime();
      status = { state: "unconfigured", missing: settings.missing };
      return;
    }
    const standby =
      live &&
      registrationStandby(
        live.registration.status(),
        owner.current()?.client_trust?.publicBinding?.hostname,
      );
    if (standby) {
      await stopRuntime();
      status = standby;
      return;
    }
    if (
      runtime &&
      sameSettings(runtime.settings, settings) &&
      appliedKey === appliedConfigKey(config)
    ) {
      refreshBrowserChannels();
      return;
    }
    await stopRuntime();
    try {
      await armOwnerExpiry(await getAuthority());
      unlinkSteps.resume();
      const keyRefusal = live ? undefined : await gatewayKey.refusal();
      if (keyRefusal) {
        status = { state: "keys_refused", key: "gateway", reason: keyRefusal };
        ownerAttention.observeStatus(status);
        params.log.warn(
          `openclaw-id: Gateway key refused (${keyRefusal}); remote access is off, the Gateway keeps running. Restore the original key file, then restart the Gateway`,
        );
        return;
      }
      await getEffects();
      if (lifetime.aborted) {
        return;
      }
      if (!live) {
        tokenBindings.publish(owner);
        localPrincipals.publish();
      }
      const { startTunnelRuntime } = await import("./tunnel-runtime.js");
      const runtimeSignal = lifecycle.signal;
      const browser = live;
      const lostDuringStartup = () =>
        browser
          ? registrationStandby(
              browser.registration.status(),
              owner.current()?.client_trust?.publicBinding?.hostname,
            )
          : null;
      const lost = lostDuringStartup();
      if (lost) {
        status = lost;
        return;
      }
      const membership = browser ? undefined : await owner.admittedPeerKeys();
      if (lifetime.aborted) {
        return;
      }
      homeRelayUrl = settings.relayUrl;
      admittedBrowser = browser?.browserMembership() ?? null;
      const started = await startTunnelRuntime({
        settings,
        gatewayServer: params.getGatewayServer,
        membership: membership ?? {
          seq: admittedBrowser?.seq ?? 0,
          admitted: admittedBrowser?.admitted ?? [],
        },
        boundEndpointKey: () =>
          browser
            ? owner.current()?.client_trust?.delivery?.accepted?.serverKey
            : endpointKeyPin.read(authority?.current()),
        log: params.log,
        onStatus: (tunnel) => {
          if (runtimeSignal.aborted) {
            return;
          }
          if (tunnel.state === "running" && tunnel.relayUrl !== homeRelayUrl) {
            homeRelayUrl = tunnel.relayUrl;
            void publicationRetry
              .request()
              .catch((error: unknown) =>
                params.log.warn(`openclaw-id: relay publication failed: ${String(error)}`),
              );
          }
          status = openClawIdTunnelStatus(tunnel);
          ownerAttention.observeStatus(status);
        },
        ...(browser
          ? { answerBrowserChannel: browser.answerBrowserChannel }
          : { handleApi: handleTunnelApi }),
      });
      if (lifetime.aborted) {
        await started.stop();
        return;
      }
      runtime = started;
      const lostAfterStart = lostDuringStartup();
      if (lostAfterStart) {
        await stopRuntime();
        status = lostAfterStart;
        return;
      }
      refreshBrowserChannels();
      status = openClawIdTunnelStatus(runtime.supervisor.status());
      ownerAttention.observeStatus(status);
      appliedKey = appliedConfigKey(config);
      if (!browser) {
        await startMailbox();
        await revokeBoundTokens(await owner.orphanedTokens());
      }
      await reconcileNodePairings();
      if (lifetime.aborted) {
        return;
      }
      void publicationRetry
        .start()
        .catch((error: unknown) =>
          params.log.warn(`openclaw-id: publication failed: ${String(error)}`),
        );
    } catch (error) {
      status = { state: "failed", reason: error instanceof Error ? error.message : String(error) };
      params.log.warn(`openclaw-id: could not start remote access: ${status.reason}`);
    }
  };

  const publish = async (enrollmentCode?: string): Promise<PublishOutcome | undefined> => {
    const signal = lifecycle.signal;
    const config = params.getConfig();
    if (
      authorityLifetime.signal.aborted ||
      signal.aborted ||
      !isOpenClawIdEnabled(config) ||
      paused()
    ) {
      return undefined;
    }
    const owner = await getAuthority();
    if (signal.aborted || paused()) {
      return undefined;
    }
    const initial = owner.current();
    if (initial?.client_trust?.delivery && config?.discoveryUrl) {
      const outcome = await owner.clientRecovery.publish(signal).catch(() => ({
        state: "failed" as const,
        code: "publication_pending",
        message: "OpenClaw ID publication pending",
        retryable: true,
      }));
      if (!signal.aborted) {
        lastPublish = outcome;
      }
      return outcome;
    }
    const relayUrl = homeRelayUrl ?? config?.relayUrls?.[0] ?? config?.relayUrl;
    if (!config?.discoveryUrl || !relayUrl || !initial?.authority) {
      return undefined;
    }
    const [{ publishClaw }, { createDiscoveryClient }] = await Promise.all([
      import("./publisher.js"),
      import("./discovery-client.js"),
    ]);
    const key = await gatewayKey.tryLoad();
    if (signal.aborted || !enabled()) {
      return undefined;
    }
    if (!key.ok) {
      const { reason: code, message } = key.refused;
      lastPublish = { state: "failed", code, message, retryable: false };
      peopleChanged();
      return localPrincipals.observePublication(lastPublish);
    }
    const { signer } = key;
    const code = rebindPublication.code(enrollmentCode);
    const client = createDiscoveryClient({ baseUrl: config.discoveryUrl, signer, signal });
    const { reconcileRegistration, registrationClawChanged } =
      await import("./registration-recovery.js");
    const recoveryFailure = await reconcileRegistration(owner, client, code !== undefined);
    const record = owner.current();
    if (record && record.claw_id !== initial.claw_id) {
      return registrationClawChanged();
    }
    if (signal.aborted || !record) {
      return undefined;
    }
    const outcome =
      recoveryFailure ??
      (await publishClaw({
        record,
        readMemberProfiles: owner.memberProfiles,
        relayUrl,
        client,
        signer,
        enrollmentCode: code,
      }));
    if (signal.aborted) {
      return undefined;
    }
    lastPublish = localPrincipals.observePublication(outcome);
    peopleChanged();
    ownerAttention.observePublication(outcome);
    const settled = (update: Partial<StoredClaw["discovery"]>) =>
      owner.recordDiscovery(update, record.claw_id);
    if (outcome.state === "published") {
      const bindingSeq = record.binding?.body.binding_seq ?? 0;
      if (rebindPublication.published(bindingSeq, record.discovery.published_binding_seq)) {
        const event = { type: "notify_owners", event: "rebind", ref: `${bindingSeq}` } as const;
        void notifyOwners([event]).catch((error: unknown) => params.log.warn(String(error)));
      }
      await settled({
        owner_account_id: outcome.ownerAccountId,
        published_binding_seq: record.binding?.body.binding_seq ?? 0,
        published_snapshot_seq: outcome.snapshotSeq,
        published_snapshot_at: outcome.snapshotIssuedAt,
      });
      await startMailbox();
    } else if (outcome.state === "failed") {
      params.log.warn(`openclaw-id: Discovery publication failed (${outcome.code})`);
      if (outcome.ownerAccountId) {
        await settled({
          owner_account_id: outcome.ownerAccountId,
          published_binding_seq: record.binding?.body.binding_seq ?? 0,
        });
        await startMailbox();
      }
    }
    return outcome;
  };

  const revokeBoundTokens = async (tokens: DeviceTokenRef[]) => {
    const effects = await getEffects();
    if (!effects || tokens.length === 0) {
      return;
    }
    await (await getAuthority()).unbindTokens(await effects.revokeDeviceTokens(tokens));
  };

  const reconcileNodePairings = async () => {
    const owner = await getAuthority();
    if (closed) {
      return;
    }
    const effects = await getEffects();
    if (closed || paused() || authority !== owner) {
      return;
    }
    await effects?.reconcileNodePairings?.(
      (source) => paused() || owner.isCurrentNodeListing(source),
    );
  };

  const applyEvents = async (
    events: AuthorityEvent[],
  ): Promise<OpenClawIdRemovalSummary | undefined> => {
    const effects = await getEffects();
    const removed = [
      ...new Set(
        events.flatMap((event) =>
          event.type === "disconnect" || event.type === "invalidate_tokens" ? event.peer_keys : [],
        ),
      ),
    ];
    const connections = removed.length > 0 ? (effects?.captureConnections(removed) ?? []) : [];
    await pushMembership();
    let summary: OpenClawIdRemovalSummary | undefined;
    if (removed.length > 0) {
      const runsCancelled = events.some((event) => event.type === "cancel_runs")
        ? ((await effects?.cancelRuns?.(connections)) ?? 0)
        : 0;
      effects?.closeConnections(connections);
      await revokeBoundTokens((await getAuthority()).tokensBoundTo(removed));
      summary = {
        devices: removed.length,
        connectionsClosed: connections.length,
        runsCancelled,
      };
    }
    const removedNodes = [
      ...new Set(
        events.flatMap((event) => (event.type === "remove_node_pairings" ? event.peer_keys : [])),
      ),
    ];
    if (removedNodes.length > 0) {
      await effects?.removeNodePairings?.(removedNodes);
    }
    void notifyOwners(events).catch((error: unknown) =>
      params.log.warn(`openclaw-id: owner notices failed: ${String(error)}`),
    );
    if (events.some((event) => event.type === "publish_snapshot")) {
      void publicationRetry
        .request()
        .catch((error: unknown) =>
          params.log.warn(`openclaw-id: publication failed: ${String(error)}`),
        );
    }
    return summary;
  };

  const notifyOwners = async (events: AuthorityEvent[]) => {
    const signal = lifecycle.signal;
    const { discoveryNoticeTarget, sendOwnerNotices } = await import("./owner-notices.js");
    if (signal.aborted) {
      return;
    }
    await sendOwnerNotices({
      events,
      log: params.log,
      target: () =>
        discoveryNoticeTarget({ config: params.getConfig(), getAuthority, gatewayKey, signal }),
    });
  };

  let localOnly: OpenClawIdAuthority | undefined;
  const startupAuthority = async () => {
    await selectProtocol();
    if (v2 !== "production") {
      return createdAuthority();
    }
    if (enabled()) {
      try {
        return await createdAuthority();
      } catch {
        return localAuthority();
      }
    }
    return localAuthority();
  };
  const localAuthority = async () => {
    const { createOpenClawIdAuthority } = await import("./authority.js");
    return (localOnly ??= createOpenClawIdAuthority(
      undefined,
      () => false,
      undefined,
      params.resetScheduler,
    ));
  };

  const tokenBindings = createTokenBindingPublisher({
    authority: startupAuthority,
    log: params.log,
    closed: () => closed,
  });

  const localPrincipals = createTunnelPrincipalPublisher({
    authority: getAuthority,
    current: () => authority,
    enabled: remoteEnabled,
    scheduledOwner(recorded, access) {
      const current = admittedBrowser;
      if (!enabled()) {
        return undefined;
      }
      if (!authority) {
        return null;
      }
      if (!v2 || !authority.current()?.client_trust) {
        return undefined;
      }
      if (!current?.isCurrent()) {
        return null;
      }
      if (access === "person") {
        return current.person(recorded);
      }
      const principal = current.principal(recorded.peerKey);
      if (
        !principal ||
        principal.kind === "node" ||
        principal.kind !== recorded.kind ||
        !principal.authority ||
        !("v" in principal.authority)
      ) {
        return undefined;
      }
      if (
        principal.kind === "member" &&
        (recorded.kind !== "member" || principal.accountId !== recorded.accountId)
      ) {
        return undefined;
      }
      return principal.authority;
    },
    status: () => status,
    warn: (message) => params.log.warn(message),
  });

  const stopLocalAuthority = () => {
    rebindOwner.stop();
    unlinkSteps.stop();
    ownerExpiry.stop();
    peopleExpiry.stop();
    stopAuthorityChanges?.();
    stopAuthorityChanges = undefined;
    localPrincipals.stop();
  };

  const startMailbox = async () => {
    const signal = lifecycle.signal;
    const config = params.getConfig();
    const record = await (await getAuthority()).load();
    if (
      mailbox ||
      !runtime ||
      !config?.discoveryUrl ||
      !record?.authority ||
      !record.discovery.owner_account_id
    ) {
      return;
    }
    const [{ startMailboxReader, createMailboxSink }, { createDiscoveryClient }] =
      await Promise.all([import("./mailbox-reader.js"), import("./discovery-client.js")]);
    const owner = await getAuthority();
    const { signer } = await gatewayKey.load();
    if (signal.aborted || mailbox) {
      return;
    }
    const client = createDiscoveryClient({ baseUrl: config.discoveryUrl, signer, signal });
    mailbox = startMailboxReader({
      clawId: record.claw_id,
      client,
      cursor: record.discovery.mailbox_cursor,
      sink: createMailboxSink(owner, record.claw_id),
      onEffects: async (events) => {
        await applyEvents(events);
      },
      onRefused: async (message, refused) => {
        const { handleStaleSeqRefusal, isStaleSeqRefusal } = await import("./stale-seq.js");
        if (isStaleSeqRefusal(message, refused)) {
          await handleStaleSeqRefusal({
            message,
            currentSeq: owner.current()?.authority?.seq ?? 0,
            republish: () => publicationRetry.request(),
            target: async () => ({ clawId: record.claw_id, client }),
            log: params.log,
          });
        }
      },
      onConnected: () =>
        void publicationRetry
          .resume()
          .catch((error: unknown) =>
            params.log.warn(`openclaw-id: publication failed: ${String(error)}`),
          ),
      log: params.log,
    });
  };

  const handleTunnelApi: TunnelApiHandler = async (req, res, peerKey) => {
    if (paused() || v2) {
      res.writeHead(503);
      res.end();
      return;
    }
    const { handleTunnelApiRequest } = await import("./tunnel-api.js");
    const owner = await getAuthority();
    await handleTunnelApiRequest(req, res, peerKey, {
      isAdmitted: async (key) => isOpenClawIdTunnelPrincipalAdmitted(await owner.resolvePeer(key)),
      membership: async (key) => (await owner.memberView(key)) ?? (await owner.ownerView(key)),
      prepareOwnerCheck: (key) => owner.prepareOwnerPeerCheck(key),
      submit: async (statement) => applyResult(await owner.submit(statement, "tunnel")),
      registerInvite: async (input) => {
        const result = await owner.registerInvite(input, "tunnel");
        if (result.ok) {
          await applyEvents(result.events);
        }
        return result;
      },
      seq: async () => (await owner.load())?.authority?.seq ?? 0,
      registerNodeInvite: async (input, isCallerOwner) => {
        const result = await owner.registerNodeInvite(input, "tunnel", isCallerOwner);
        if (result.ok) {
          await applyEvents(result.events);
        }
        return result;
      },
      signOut: async (key) =>
        signOutTunnelPeer(key, owner, await getEffects(), params.getStateDir()),
    });
  };

  const runningServerKey = (): IrohEndpointKey | undefined => {
    if (status.state !== "on" || status.tunnel.state !== "running") {
      return undefined;
    }
    // SAFETY: the tunnel supervisor reports endpointKey as the formatted iroh:<hex> key.
    return status.tunnel.endpointKey as IrohEndpointKey;
  };

  const checkClawName = async (channel: Channel | undefined, request: ClawNameRequest) => {
    const signal = lifecycle.signal;
    const config = params.getConfig();
    const { checkClawName: check } = await import("./claw-name-check.js");
    return await check({ channel, request, config, signal, gatewayKey });
  };

  const unavailableV2Status = async () => {
    if (!enabled()) {
      return undefined;
    }
    await selectProtocol();
    if (v2 !== "production" || authority) {
      return undefined;
    }
    try {
      await createdAuthority();
      return undefined;
    } catch (error) {
      return memberRolePresets.status(
        unconfiguredProductionStatus(params.getConfig()) ?? authorityFailureStatus(error),
      );
    }
  };

  const accountUnlinkUrl = (channel: Channel | undefined, clawId: string) => {
    const domain = params.getConfig()?.loaderDomain;
    if (channel !== "local_operator" || !domain) {
      return undefined;
    }
    const url = new URL(`https://claws.${domain}/`);
    url.searchParams.set("unlink", clawId);
    return url.href;
  };

  const ownerLinkStatus = async (options?: { includeRoleReadiness?: true }) => {
    const { readOwnerLinkStatus } = await import("./owner-link-view.js");
    return readOwnerLinkStatus({
      includeRoleReadiness: options?.includeRoleReadiness,
      enabled: isOpenClawIdEnabled(params.getConfig()),
      getAuthority,
      getEffects,
      lastPublish,
      publicationRetry,
    });
  };

  const connectionAccess = createOpenClawIdConnectionAccess({
    enabled: () => isOpenClawIdEnabled(params.getConfig()),
    getAuthority,
  });

  const restartForRebind = () => stopRuntime().then(reconcile);
  const machine = {
    ...params,
    getAuthority,
    gatewayKey,
    enabled: () => !v2 && remoteEnabled(),
    restartRemoteAccess: () =>
      (queue = queue.then(restartForRebind, restartForRebind)).then(() => status),
  };
  const rebindOwner = createServiceRebindOwner({ ...machine, holdCode: rebindPublication.hold });
  const unlinkSteps = createServiceUnlink({ ...machine, applyEvents });

  localPrincipals.publish();

  return {
    refreshBrowserChannels,
    async protocolStatus(includeMembers = false, checkSetup = false) {
      const { describeProtocol, discoveryLacksV2 } = await import("./service-upgrade.js");
      const owner = enabled() ? await startupAuthority() : undefined;
      const record = await owner?.load();
      const config = params.getConfig();
      return describeProtocol(
        record,
        offeredOpenClawIdProtocol(config),
        params.resetScheduler?.(),
        includeMembers ? owner : undefined,
        upgradeHold,
        checkSetup && enabled()
          ? async () => {
              if (!config?.clientId) {
                return SIGN_IN_CLIENT_MISSING;
              }
              const missing = unconfiguredProductionStatus(config)?.missing;
              if (missing) {
                const names = missing.map((key) => V2_SETTING_NAMES[key]).join(", ");
                return `An admin needs to add these OpenClaw ID settings first: ${names}.`;
              }
              const discovery = new URL(config.discoveryUrl ?? "");
              const saved = pendingInitialSetup(record?.client_trust);
              if (saved && saved.request.audience !== discovery.origin) {
                return "This setup was started with a different Discovery server. Restore its address in Settings to finish.";
              }
              if (record?.authority) {
                if (discovery.protocol !== "https:") {
                  return UPGRADE_REQUIRES_HTTPS;
                }
                const [label, ...domain] = (record.hostname ?? "").split(".");
                if (!label || domain.join(".") !== config.loaderDomain) {
                  return "This claw's address doesn't match the OpenClaw ID loader domain in Settings. Restore the original domain to upgrade.";
                }
              }
              transportProblem ??= import("./tunnel-runtime.js").then((runtimeModule) =>
                runtimeModule.tunnelTransportProblem(params.log.warn),
              );
              const problem = await transportProblem;
              if (problem) {
                transportProblem = undefined;
              }
              const url = config?.discoveryUrl;
              return (
                problem ??
                (url && (await discoveryLacksV2(url)) ? DISCOVERY_V2_UNSUPPORTED : undefined)
              );
            }
          : undefined,
      );
    },
    async formerPeople(dismiss: boolean, guard: () => void) {
      const owner = await getAuthority();
      if (!owner.current()?.client_trust) {
        return null;
      }
      if (dismiss) {
        await owner.dismissFormerPeople(guard);
      }
      const { formerPeopleProgress } = await import("./upgrade-retirement.js");
      const record = owner.current();
      return record?.formerPeople && record.client_trust
        ? formerPeopleProgress(record.formerPeople, record.client_trust)
        : null;
    },
    async upgradeOwner() {
      if (!enabled()) {
        return null;
      }
      await selectProtocol();
      if (v2) {
        return null;
      }
      const { registeredOwner } = await import("./service-upgrade.js");
      return registeredOwner((await getAuthority()).current()) ?? null;
    },
    async localSetup({
      mayStage = true,
      accountId,
    }: { mayStage?: boolean; accountId?: string } = {}) {
      const lifetime = authorityLifetime.signal;
      if (!enabled()) {
        return null;
      }
      await selectProtocol();
      if (v2 === "production") {
        if (await unavailableV2Status()) {
          return null;
        }
        await getAuthority();
        return !lifetime.aborted && enabled() ? production?.setup : null;
      }
      const config = params.getConfig();
      if (
        v2 ||
        !config ||
        offeredOpenClawIdProtocol(config) !== "v2" ||
        unconfiguredProductionStatus(config)
      ) {
        return null;
      }
      const owner = await getAuthority();
      if (paused() || !owner.current()?.authority || owner.current()?.pending_unlinks?.length) {
        return null;
      }
      const { registeredOwner, stageUpgrade } = await import("./service-upgrade.js");
      if (!staging) {
        if (!mayStage || (accountId && registeredOwner(owner.current()) !== accountId)) {
          return null;
        }
        const pending: ReturnType<typeof stageUpgrade> = stageUpgrade({
          lifetime,
          owner,
          config,
          scheduler: () => params.resetScheduler?.(),
          warn: params.log.warn,
          effects: getEffects,
          setHold(reason) {
            upgradeHold = reason;
          },
          stateDir: params.getStateDir(),
          current: () =>
            !lifetime.aborted &&
            authority === owner &&
            remoteEnabled() &&
            !v2 &&
            staging === pending,
          discard: async () => {
            if (staging === pending) {
              staging = undefined;
            }
            await (await pending)?.stop();
          },
          async switchNow() {
            const run = async () => {
              if (!closed && owner === authority && paused()) {
                await recoverUpgrade(owner, true);
                if (!paused() && !closed) {
                  await reconcile();
                }
              }
            };
            queue = queue.then(run, run);
            await queue;
            return Boolean(v2);
          },
        });
        staging = pending;
        void pending
          .catch(() => null)
          .then((stage) => {
            if (!stage && staging === pending) {
              staging = undefined;
            }
          });
      }
      return (await staging)?.setup ?? null;
    },
    async liveAuthority() {
      if (!enabled()) {
        return null;
      }
      await selectProtocol();
      if (!v2) {
        return null;
      }
      await getAuthority();
      return enabled() ? (live ?? null) : null;
    },
    onPeopleChanged: (listener: () => void) => registerListener(peopleListeners, listener),
    ...connectionAccess,
    /** V1 shows its owner's verified profile to connected devices. V2 keeps it in the browser. */
    async recordVerifiedAccount(account: OpenClawIdAccount): Promise<void> {
      await selectProtocol();
      if (v2 === "production") {
        return;
      }
      await (await getAuthority()).recordVerifiedAccount(account);
    },
    bindEffects(load: () => Promise<OpenClawIdEffects>): void {
      loadEffects = load;
      if (params.createAuthority) {
        void reconcileNodePairings().catch(() =>
          params.log.warn("openclaw-id: connection effects unavailable"),
        );
        return;
      }
      void selectProtocol()
        .then(async () => {
          if (closed) {
            return;
          }
          if (v2) {
            browserEffects = await getEffects();
          } else {
            await reconcileNodePairings();
          }
        })
        .catch(() => params.log.warn("openclaw-id: connection effects unavailable"));
    },
    serveTunnelApi: handleTunnelApi,
    reconcileRuntimePolicy(): Promise<void> {
      if (!isOpenClawIdEnabled(params.getConfig())) {
        const retiring = ++policyGeneration;
        authorityLifetime.abort();
        lifecycle.abort();
        const disable = async () => {
          try {
            await memberRolePresets.reconcile(false);
          } finally {
            await retireAuthority(retiring);
          }
        };
        queue = queue.then(disable, disable);
      } else {
        queue = queue.then(reconcile, reconcile);
      }
      return queue;
    },
    observeConfigApplication: memberRolePresets.observeConfigApplication,
    status: () => memberRolePresets.status(status),
    unavailableV2Status,

    pendingSetup() {
      const pending = pendingInitialSetup(authority?.current()?.client_trust);
      return pending ? { hostname: pending.hostname, bindingDigest: pending.bindingDigest } : null;
    },
    async linkSummary(channel?: Channel) {
      if (!isOpenClawIdEnabled(params.getConfig())) {
        return { linked: false as const };
      }
      const record = await (await getAuthority()).load();
      if (v2) {
        const binding = record?.client_trust?.publicBinding;
        return binding && !pendingInitialSetup(record?.client_trust)
          ? {
              version: 2 as const,
              linked: true as const,
              clawId: binding.clawId,
              hostname: binding.hostname,
              accountUnlinkUrl: accountUnlinkUrl(channel, binding.clawId),
            }
          : { version: 2 as const, linked: false as const };
      }
      return linkSummaryOf(record);
    },

    linkStatus: ownerLinkStatus,
    describeMemberActivity: (keys: readonly string[]) =>
      browserEffects?.describeActivity?.(keys) ?? {},

    async ownerBinding() {
      return (await getAuthority()).current()?.binding ?? null;
    },

    async prepareLink(
      channel: Channel | undefined,
      request: ClawNameRequest & { guard?: () => void },
    ): Promise<LinkPreparation | AuthorityRefusal> {
      await selectProtocol();
      if (v2 || paused() || offeredOpenClawIdProtocol(params.getConfig()) === "v2") {
        return refusal("not_available", "Use OpenClaw ID v2 setup");
      }
      const checked = await checkClawName(channel, request);
      if ("ok" in checked) {
        return checked;
      }
      const kSrv = runningServerKey();
      if (!kSrv) {
        return refusal("tunnel_not_running", "the tunnel is not running yet");
      }
      if (!checked.available) {
        return refusal("name_taken", `${checked.hostname} is already taken`);
      }
      const { pub } = await gatewayKey.load();
      return await (
        await getAuthority()
      ).prepareLink({ kSrv, kGw: pub, hostname: checked.hostname, guard: request.guard });
    },

    checkClawName,

    async commitLink(
      channel: Channel | undefined,
      input: LinkCommit,
      enrollmentCode?: string,
      guard?: () => void,
    ): Promise<(AuthorityAccepted & { publication?: PublishOutcome }) | AuthorityRefusal> {
      await selectProtocol();
      if (v2 || paused() || offeredOpenClawIdProtocol(params.getConfig()) === "v2") {
        return refusal("not_available", "Use OpenClaw ID v2 setup");
      }
      const kSrv = runningServerKey();
      if (!kSrv) {
        return refusal("tunnel_not_running", "the tunnel is not running yet");
      }
      const { pub: kGw }: { pub: Ed25519PublicKey } = await gatewayKey.load();
      const owner = await getAuthority();
      endpointKeyPin.retain(kSrv, owner.current()?.claw_id);
      const result = await owner.commitLink(input, channel, { kSrv, kGw, guard });
      if (!result.ok) {
        return result;
      }
      await pushMembership();
      const publication = await publicationRetry
        .publishDirect(() => publish(enrollmentCode))
        .catch((error: unknown) => {
          params.log.warn(`openclaw-id: publication failed: ${String(error)}`);
          return undefined;
        });
      await publicationRetry.adopt(publication);
      return { ...result, ...(publication ? { publication } : {}) };
    },

    async rebind(...args: Parameters<typeof rebindOwner.run>) {
      await selectProtocol();
      return v2 || paused()
        ? refusal("not_available", "Legacy rebind is unavailable in OpenClaw ID v2")
        : rebindOwner.run(...args);
    },

    /** Work of the ended access couldn't be stopped, which holds up the reset or unlink. */
    stopUnconfirmed: () => stopUnconfirmed,

    /** Commands that a reset or unlink left running because nothing shows who started them. */
    async unknownCommands(): Promise<UnknownCommands | undefined> {
      const ended = endedAccess;
      if (ended === undefined) {
        return undefined;
      }
      const effects = await getEffects();
      const count = effects?.countUnknownCommands?.();
      if (count && !stopCountUpdates && !closed) {
        const stop = effects?.onCommandsChanged?.(() => {
          if (effects.countUnknownCommands?.() !== count) {
            stopCountUpdates?.();
            peopleChanged();
          }
        });
        stopCountUpdates = () => {
          stop?.();
          stopCountUpdates = undefined;
        };
      }
      return count === 0 || count === undefined ? undefined : { count, endedAccess: ended };
    },

    async resetImpact(channel: Channel | undefined) {
      if (channel !== "local_operator") {
        return refusal(
          "not_local_operator",
          "Reset preview only works on the computer that runs this claw",
        );
      }
      return (await createdAuthority()).resetImpact(params.scheduledWorkImpact);
    },

    unlink: {
      ...unlinkSteps,
      async preview(channel: Channel | undefined) {
        await selectProtocol();
        if (!v2 && !paused()) {
          return unlinkSteps.preview(channel);
        }
        if (channel !== "local_operator") {
          return refusal(
            "not_local_operator",
            "Unlink only works on the computer that runs this claw",
          );
        }
        const binding = (await getAuthority()).current()?.client_trust?.publicBinding;
        const url = binding && accountUnlinkUrl(channel, binding.clawId);
        return url
          ? { accountUnlinkUrl: url }
          : refusal("not_available", "Unlink this claw from your OpenClaw ID account");
      },
      async run(...args: Parameters<typeof unlinkSteps.run>) {
        await selectProtocol();
        return v2 || paused()
          ? refusal("not_available", "Legacy unlink is unavailable in OpenClaw ID v2")
          : unlinkSteps.run(...args);
      },
    },

    async publish(enrollmentCode?: string): Promise<PublishOutcome | undefined> {
      return await publicationRetry.publishAdopted(() => publish(enrollmentCode));
    },

    async submitStatement(
      channel: Channel | undefined,
      input: unknown,
    ): Promise<(AuthorityAccepted & { removal?: OpenClawIdRemovalSummary }) | AuthorityRefusal> {
      if (!channel) {
        return refusal("not_direct", "membership changes come from an owner device on this claw");
      }
      return await applyResult(await (await getAuthority()).submit(input, channel));
    },

    async registerInvite(channel: Channel | undefined, input: InviteRegistration) {
      if (!channel) {
        return refusal("not_direct", "invites are registered from an owner device on this claw");
      }
      const result = await (await getAuthority()).registerInvite(input, channel);
      if (result.ok) {
        await applyEvents(result.events);
      }
      return result;
    },

    async registerNodeInvite(
      channel: Channel | undefined,
      input: { cap: unknown; proofKey: Uint8Array },
    ): Promise<AuthorityAccepted | AuthorityRefusal> {
      if (!channel) {
        return refusal("not_direct", "invites are registered from an owner device on this claw");
      }
      const result = await (await getAuthority()).registerNodeInvite(input, channel);
      if (result.ok) {
        await applyEvents(result.events);
      }
      return result;
    },

    loadTokenBindings: () => tokenBindings.loadAtStart(),
    retiringScheduleLineage() {
      const record = (authority ?? localOnly)?.current();
      if (record?.authority && (paused() || record.upgrade?.state === "confirmed")) {
        return { clawId: record.claw_id, rootPub: record.authority.anchor.root_pub };
      }
      const intent = record?.client_trust?.pendingReset;
      return intent && { ...intent.lineage };
    },
    async resumeResetSuspension() {
      const owner = await startupAuthority();
      await owner.clientRecovery.resumeSuspension();
    },

    stop(): Promise<void> {
      closed = true;
      stopCountUpdates?.();
      authorityLifetime.abort();
      clearTimeout(recoveryTimer);
      stopRoleChanges();
      const stop = async () => {
        await retireAuthority();
        setDeviceTokenBindingOwner(undefined);
      };
      queue = queue.then(stop, stop);
      return queue;
    },
  };
}

export type OpenClawIdService = ReturnType<typeof createOpenClawIdService>;

function registrationStandby(
  lease: RegistrationLeaseState,
  hostname: string | undefined,
): OpenClawIdStatus | null {
  const where = hostname ? { hostname } : {};
  switch (lease.state) {
    case "held":
      return null;
    case "stale":
    case "held_elsewhere":
    case "unreachable":
      return { state: "standby", reason: lease.state, ...where };
    default:
      return { state: "standby", reason: "checking", ...where };
  }
}
