import type { Server as HttpServer } from "node:http";
import type {
  AuthorityEvent,
  Channel,
  Ed25519PublicKey,
  IrohEndpointKey,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import type { GatewayOpenClawIdConfig } from "../../config/types.gateway.js";
import type { OpenClawIdNodePairingProvenance } from "../../infra/device-pairing.types.js";
import { notifyListeners, registerListener } from "../../shared/listeners.js";
import { isOpenClawIdEnabled } from "../../shared/openclaw-id-policy.js";
// Gateway owner of experimental OpenClaw ID remote access (Labs).
// While the Labs switch is off this module does nothing: it starts no child
// process, opens no sockets and contacts no OpenClaw ID, Discovery or relay
// service. Everything heavier is imported only after the switch turns on.
import type { AuthorityAccepted, AuthorityRefusal } from "./authority-result.js";
import type {
  IdentityUpgradeAdmission,
  IdentityUpgradePreparation,
  LinkCommit,
  LinkPreparation,
  OpenClawIdAuthority,
} from "./authority.js";
import type { ClawNameRequest } from "./claw-name-check.js";
import type { OpenClawIdAccount, StoredClaw } from "./claw-store.js";
import { createOpenClawIdConnectionAccess } from "./connection-identity.js";
import { setDeviceTokenBindingOwner } from "./device-token-binding.js";
import { createEndpointKeyPin } from "./endpoint-key-pin.js";
import type { TunnelApiHandler } from "./ingress-listener.js";
import type { InviteRegistration } from "./invite-profile.js";
import { linkSummaryOf } from "./link-summary.js";
import type { OpenClawIdPeerActivity } from "./member-activity.js";
import { publishMemberProfileRoleChanges } from "./member-role-change.js";
import { createMemberRolePresetActivation } from "./member-role-presets.js";
import { createOwnerAttentionAlerts, type OwnerAttention } from "./owner-attention.js";
import { createOwnerExpiryTimer } from "./owner-expiry.js";
import { armLocalExpiry, createPeopleExpiry, ownerLifecycleEvents } from "./owner-lifecycle.js";
import { createPublicationRetry } from "./publication-retry.js";
import type { PublishOutcome } from "./publisher.js";
import { createRebindPublication } from "./rebind-publication.js";
import { signOutTunnelPeer } from "./remote-signout.js";
import { createServiceGatewayKey } from "./service-gateway-key.js";
import { createServiceRebindOwner } from "./service-rebind-owner.js";
import { appliedConfigKey, resolveSettings, sameSettings } from "./service-settings.js";
import { openClawIdTunnelStatus, type OpenClawIdStatus } from "./service-status.js";
import { createTokenBindingPublisher } from "./service-token-bindings.js";
import { createTunnelPrincipalPublisher } from "./service-tunnel-principals.js";
import { createServiceUnlink } from "./service-unlink.js";
import type { DeviceTokenRef } from "./token-binding-operations.js";
import {
  isOpenClawIdTunnelPrincipalAdmitted,
  notifyOpenClawIdTunnelPrincipalsChanged,
} from "./tunnel-principal.js";
import type { TunnelRuntime } from "./tunnel-runtime.js";

/** Why the Gateway closes a peer's connections: a membership removal or the peer's own sign-out. */
export type OpenClawIdConnectionCloseCause = "removed" | "signed-out";

/** Side effects of membership changes that other Gateway owners perform. */
export type OpenClawIdEffects = {
  /** Retires this identity's admitted sessions; existing grants and tokens retain their owners. */
  retireIdentityConnections?: (devicePub: Ed25519PublicKey) => void;
  /**
   * Captures the Gateway connections relayed for these device keys. Called before
   * access is withdrawn, so their runs can still be found by connection.
   */
  captureConnections: (peerKeys: readonly string[]) => string[];
  /**
   * Cancels the active runs started over these connections; transcripts keep
   * the cut. Resolves with the number of runs it stopped.
   */
  cancelRuns?: (connectionIds: readonly string[]) => Promise<number>;
  /** A committed canonical member-role reduction ends that person's work on every ingress. */
  cancelProfileWork?: (profileId: string) => Promise<void>;
  /**
   * Closes these Gateway connections. The cause selects the close reason; it is
   * a membership removal unless the peer signed itself out.
   */
  closeConnections: (
    connectionIds: readonly string[],
    cause?: OpenClawIdConnectionCloseCause,
  ) => void;
  /** Revokes device tokens (device id and role) that were bound to removed keys. */
  /** Revokes tunnel-issued tokens; returns those confirmed revoked (or already absent). */
  revokeDeviceTokens: <T extends { deviceId: string; role: string }>(
    tokens: readonly T[],
  ) => Promise<T[]>;
  /** Drop node-only grants and surface state for a removed peer. */
  removeNodePairings?: (peerKeys: readonly string[]) => Promise<void>;
  /** Retry orphaned grants after restart or a local owner reset. */
  reconcileNodePairings?: (
    isCurrent: (source: OpenClawIdNodePairingProvenance) => boolean,
  ) => Promise<void>;
  /** Live activity of these device keys (connections, last seen, active runs). */
  describeActivity?: (peerKeys: readonly string[]) => Record<string, OpenClawIdPeerActivity>;
};

/** What an accepted removal cut, so the owner's page can say exactly what changed. */
export type OpenClawIdRemovalSummary = {
  /** Device keys whose access was withdrawn. */
  devices: number;
  /** Relayed Gateway connections that were closed. */
  connectionsClosed: number;
  /** Active runs that were stopped (transcripts keep the cut). */
  runsCancelled: number;
};

type OpenClawIdLogger = {
  info: (message: string) => void;
  warn: (message: string) => void;
};

const refusal = (code: string, detail: string): AuthorityRefusal => ({ ok: false, code, detail });

/** Creates the OpenClaw ID owner. It stays inert until the Labs switch is on. */
export function createOpenClawIdService(params: {
  getConfig: () => GatewayOpenClawIdConfig | undefined;
  getStateDir: () => string;
  /** The Gateway's primary HTTP listener; relayed requests are handed to it. */
  getGatewayServer: () => HttpServer | undefined;
  log: OpenClawIdLogger;
  /** Startup's already-reconciled activation owner, including any write failure. */
  memberRolePresets?: ReturnType<typeof createMemberRolePresetActivation>;
  /** Test seam for the persisted authority. */
  createAuthority?: () => Promise<OpenClawIdAuthority>;
  /** Alerts the claw's owners to a new owner Inbox row; it is still decided on an owner device. */
  onOwnerAttention?: (item: OwnerAttention, isCurrent: () => boolean) => void;
}) {
  let status: OpenClawIdStatus = { state: "off" };
  const memberRolePresets =
    params.memberRolePresets ?? createMemberRolePresetActivation(params.log);
  let appliedKey: string | undefined;
  let runtime: TunnelRuntime | undefined;
  let authority: OpenClawIdAuthority | undefined;
  let loadingAuthority: Promise<OpenClawIdAuthority> | undefined;
  let lastPublish: PublishOutcome | undefined;
  // K_srv selected by linking or seen in a binding. Keep it when uncertain storage
  // withdraws authority, so a child restart cannot create another endpoint identity.
  const endpointKeyPin = createEndpointKeyPin();
  const rebindPublication = createRebindPublication();
  let loadEffects: (() => Promise<OpenClawIdEffects>) | undefined;
  let effectsPromise: Promise<OpenClawIdEffects> | undefined;
  let mailbox: { stop(): void } | undefined;
  // Aborted when remote access stops: cancels Discovery requests in flight.
  let lifecycle = new AbortController();
  // A full stop ends this Gateway's OpenClaw ID lifetime; late loads must not resume it.
  let closed = false;
  let homeRelayUrl: string | undefined;
  const enabled = () => !closed && isOpenClawIdEnabled(params.getConfig());
  let stopAuthorityChanges: (() => void) | undefined;
  const peopleListeners = new Set<() => void>();
  const ownerAttention = createOwnerAttentionAlerts({
    onAttention: params.onOwnerAttention,
    enabled,
    record: () => authority?.current(),
    memberProfiles: async (ids) => (await createdAuthority()).memberProfiles(ids),
    warn: params.log.warn,
  });
  const peopleChanged = () => {
    notifyOpenClawIdTunnelPrincipalsChanged();
    notifyListeners(peopleListeners, undefined);
    ownerAttention.observe();
  };
  // Reuse the single-deadline scheduler; expiry is derived from the committed record.
  const peopleExpiry = createPeopleExpiry({
    next: () => authority?.nextPeopleExpiry(),
    enabled,
    changed: peopleChanged,
  });
  // Serializes start/stop so overlapping config reloads apply in order.
  let queue: Promise<void> = Promise.resolve();
  const ownerExpiry = createOwnerExpiryTimer({
    onExpired: () =>
      expireOwners().catch((error: unknown) =>
        params.log.warn(`openclaw-id: owner expiry failed: ${String(error)}`),
      ),
  });

  // Retries failed Discovery publications until the mirror catches up (OCF-313).
  const publicationRetry = createPublicationRetry({
    publish: () => publish(),
    current: () => authority?.current(),
    setPending: async (pending) =>
      await (await getAuthority()).recordDiscovery({ publish_pending: pending }),
    log: params.log,
  });

  const stopRoleChanges = publishMemberProfileRoleChanges({
    enabled: () => enabled() && Boolean(authority?.current()?.authority),
    changed: peopleChanged,
    publish: () => publicationRetry.request(),
    warn: params.log.warn,
  });

  // The removal effects load once; they also start remembering run custody.
  const getEffects = () => (effectsPromise ??= loadEffects?.());

  // The persisted authority, created once and not yet observed for People changes.
  const createdAuthority = async (): Promise<OpenClawIdAuthority> => {
    // Connection and run events can request the owner together during startup.
    loadingAuthority ??=
      params.createAuthority?.() ??
      import("./authority.js").then(({ createOpenClawIdAuthority }) =>
        createOpenClawIdAuthority(undefined, enabled, async (profileId) =>
          (await getEffects())?.cancelProfileWork?.(profileId),
        ),
      );
    return (authority ??= await loadingAuthority);
  };

  const getAuthority = async (): Promise<OpenClawIdAuthority> => {
    const current = await createdAuthority();
    if (closed) {
      return current;
    }
    const firstObserver = !stopAuthorityChanges;
    if (firstObserver) {
      stopAuthorityChanges = current.onPeopleChanged(() => {
        peopleChanged();
        peopleExpiry.arm();
      });
    }
    // Installing a listener is not hydration: every concurrent consumer joins the same load.
    const observing = stopAuthorityChanges;
    await current.load();
    ownerAttention.baseline();
    // Reads must not replace a due People timer with the next, still-future deadline.
    if (firstObserver && observing === stopAuthorityChanges) {
      peopleExpiry.arm();
      await armOwnerExpiry(current);
    }
    return current;
  };

  const gatewayKey = createServiceGatewayKey({ getStateDir: params.getStateDir, getAuthority });

  // Local membership needs inactivity upkeep even when remote access cannot start.
  const armOwnerExpiry = (owner: OpenClawIdAuthority) =>
    armLocalExpiry(owner, () => stopAuthorityChanges, params.getConfig, ownerExpiry);

  const stopRuntime = async () => {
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
    if (runtime) {
      const { seq, admitted } = await owner.admittedPeerKeys();
      runtime?.pushMembership(seq, admitted);
    }
    await armOwnerExpiry(owner);
  };

  // Drops keys unused past the inactivity windows and ends the open sessions of owner
  // devices whose certificates expired, then re-arms.
  const expireOwners = async () => {
    const events = await ownerLifecycleEvents(await getAuthority(), params.getConfig(), params.log);
    await (events ? applyEvents(events) : pushMembership());
  };

  // Accepted writes have side effects; an accepted removal also reports what it cut.
  const applyResult = async <T extends AuthorityAccepted | AuthorityRefusal>(
    result: T,
  ): Promise<T | (T & { removal: OpenClawIdRemovalSummary })> => {
    if (!result.ok) {
      return result;
    }
    const removal = await applyEvents(result.events);
    return removal ? { ...result, removal } : result;
  };

  const reconcile = async () => {
    const config = params.getConfig();
    await memberRolePresets.reconcile(!closed && isOpenClawIdEnabled(config));
    // A reconcile queued behind a full stop leaves this Gateway's lifetime closed.
    if (closed || !config || !isOpenClawIdEnabled(config)) {
      stopLocalAuthority();
      await stopRuntime();
      status = { state: "off" };
      return;
    }
    const owner = await getAuthority();
    await owner.initializeMemberProfileRoles();
    localPrincipals.publish();
    await armOwnerExpiry(owner);
    // Pending unlinks go out once the claw record is loaded, even before remote access starts.
    unlinkSteps.resume();
    const settings = resolveSettings(config, params.getStateDir());
    if ("missing" in settings) {
      await stopRuntime();
      status = { state: "unconfigured", missing: settings.missing };
      return;
    }
    if (
      runtime &&
      sameSettings(runtime.settings, settings) &&
      appliedKey === appliedConfigKey(config)
    ) {
      return;
    }
    await stopRuntime();
    try {
      await armOwnerExpiry(await getAuthority());
      unlinkSteps.resume();
      // A linked claw whose Gateway key is gone stays off rather than sign with a new key.
      const keyRefusal = await gatewayKey.refusal();
      if (keyRefusal) {
        status = { state: "keys_refused", key: "gateway", reason: keyRefusal };
        ownerAttention.observeStatus(status);
        params.log.warn(
          `openclaw-id: Gateway key refused (${keyRefusal}); remote access is off, the Gateway keeps running. Restore the original key file, then restart the Gateway`,
        );
        return;
      }
      // Loaded before any member connects, so removal finds runs of closed connections.
      await getEffects();
      // A token issued over the tunnel must find its binding writer, so it exists first.
      await publishTokenBindings();
      const { startTunnelRuntime } = await import("./tunnel-runtime.js");
      homeRelayUrl = settings.relayUrl;
      const runtimeSignal = lifecycle.signal;
      runtime = await startTunnelRuntime({
        settings,
        gatewayServer: params.getGatewayServer,
        membership: await (await getAuthority()).admittedPeerKeys(),
        boundEndpointKey: () => endpointKeyPin.read(authority?.current()),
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
        handleApi: handleTunnelApi,
      });
      status = openClawIdTunnelStatus(runtime.supervisor.status());
      ownerAttention.observeStatus(status);
      appliedKey = appliedConfigKey(config);
      await startMailbox();
      await revokeBoundTokens(await (await getAuthority()).orphanedTokens());
      await reconcileNodePairings();
      // Publication runs beside the lifecycle, so a stalled Discovery cannot hold stop.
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

  // Publishes the descriptor and a fresh snapshot; best effort, never authority.
  const publish = async (enrollmentCode?: string): Promise<PublishOutcome | undefined> => {
    // Captured on admission: a stop while this prepares cancels it, and a later start cannot adopt it.
    const signal = lifecycle.signal;
    const config = params.getConfig();
    if (!isOpenClawIdEnabled(config)) {
      return undefined;
    }
    const owner = await getAuthority();
    let record = owner.current();
    const relayUrl = homeRelayUrl ?? config?.relayUrls?.[0] ?? config?.relayUrl;
    if (!config?.discoveryUrl || !relayUrl || !record?.authority) {
      return undefined;
    }
    const [{ publishClaw }, { createDiscoveryClient }] = await Promise.all([
      import("./publisher.js"),
      import("./discovery-client.js"),
    ]);
    const key = await gatewayKey.tryLoad();
    if (!key.ok) {
      // Nothing is published under another key; the request stays pending.
      const { reason: code, message } = key.refused;
      lastPublish = { state: "failed", code, message, retryable: false };
      peopleChanged();
      return localPrincipals.observePublication(lastPublish);
    }
    const { signer } = key;
    const code = rebindPublication.code(enrollmentCode);
    if (signal.aborted || !isOpenClawIdEnabled(params.getConfig())) {
      return undefined;
    }
    const client = createDiscoveryClient({ baseUrl: config.discoveryUrl, signer, signal });
    const { reconcileRegistration } = await import("./registration-recovery.js");
    const recoveryFailure = await reconcileRegistration(owner, client, code !== undefined);
    // Recovery persisted the account before publication; consume the authority's current record.
    record = owner.current()!;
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
    lastPublish = localPrincipals.observePublication(outcome);
    peopleChanged();
    ownerAttention.observePublication(outcome);
    // Mirror progress for this claw only: one unlinked meanwhile is gone from the record.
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
      // Registered before failing: keep the account, so a retry needs no enrollment code.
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

  // Revokes tokens, then drops only the confirmed bindings: a token whose revocation
  // failed stays bound to its removed key, so no ingress accepts it, and is retried
  // at the next start.
  const revokeBoundTokens = async (tokens: DeviceTokenRef[]) => {
    const effects = await getEffects();
    if (!effects || tokens.length === 0) {
      return;
    }
    await (await getAuthority()).unbindTokens(await effects.revokeDeviceTokens(tokens));
  };

  // Compare durable listing provenance, not relay availability or the Labs switch.
  const reconcileNodePairings = async () => {
    const owner = await getAuthority();
    if (closed) {
      return;
    }
    const effects = await getEffects();
    if (closed) {
      return;
    }
    await effects?.reconcileNodePairings?.((source) => owner.isCurrentNodeListing(source));
  };

  // Performs the side effects of an accepted write in a fixed order: find the
  // removed keys' connections, withdraw tunnel access, cancel their runs, close
  // their sessions, revoke their tokens, then publish a new snapshot. Returns
  // what a removal cut, or undefined when the write removed no keys.
  const applyEvents = async (
    events: AuthorityEvent[],
  ): Promise<OpenClawIdRemovalSummary | undefined> => {
    const effects = await getEffects();
    for (const event of events) {
      if (event.type === "identity_floor_changed") {
        effects?.retireIdentityConnections?.(event.device_pub);
      }
    }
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

  // Mails owner notices through Discovery once the claw is registered there.
  const notifyOwners = async (events: AuthorityEvent[]) => {
    // The admitting lifetime is captured before any await, so a stop during import ends the notice.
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

  const tokenBindings = createTokenBindingPublisher({
    authority: createdAuthority,
    log: params.log,
    closed: () => closed,
  });

  const localPrincipals = createTunnelPrincipalPublisher({
    authority: getAuthority,
    current: () => authority,
    enabled,
    status: () => status,
    warn: (message) => params.log.warn(message),
  });

  // Only disabling the feature or closing this Gateway ends its local membership source.
  const stopLocalAuthority = () => {
    rebindOwner.stop();
    unlinkSteps.stop();
    ownerExpiry.stop();
    peopleExpiry.stop();
    stopAuthorityChanges?.();
    stopAuthorityChanges = undefined;
    localPrincipals.stop();
  };

  const publishTokenBindings = async () => {
    const owner = await getAuthority();
    tokenBindings.publish(owner);
    localPrincipals.publish();
  };

  // Reads the Discovery mailbox once the claw is registered there.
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
    // A reader started for a stopped lifetime would also block the next lifetime's reader.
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
      // A stale-seq root statement means the mirror is behind: republish, tell the sender.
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
      // Discovery is reachable again: publish anything still pending.
      onConnected: () =>
        void publicationRetry
          .resume()
          .catch((error: unknown) =>
            params.log.warn(`openclaw-id: publication failed: ${String(error)}`),
          ),
      log: params.log,
    });
  };

  // Serves the tunnel API (owner devices behind the loader) over the authority.
  const handleTunnelApi: TunnelApiHandler = async (req, res, peerKey) => {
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

  // K_srv of the running tunnel child, needed for the binding.
  const runningServerKey = (): IrohEndpointKey | undefined => {
    if (status.state !== "on" || status.tunnel.state !== "running") {
      return undefined;
    }
    // SAFETY: the tunnel supervisor reports endpointKey as the formatted iroh:<hex> key.
    return status.tunnel.endpointKey as IrohEndpointKey;
  };

  // Make reachable's name lookup at Discovery, signed with K_gw; local only. The
  // lifetime is captured on admission, so turning remote access off cancels it.
  const checkClawName = async (channel: Channel | undefined, request: ClawNameRequest) => {
    const signal = lifecycle.signal;
    const config = params.getConfig();
    const { checkClawName: check } = await import("./claw-name-check.js");
    return await check({ channel, request, config, signal, gatewayKey });
  };

  const ownerLinkStatus = async (options?: { includeSandboxReadiness?: true }) => {
    const { readOwnerLinkStatus } = await import("./owner-link-view.js");
    return readOwnerLinkStatus({
      includeSandboxReadiness: options?.includeSandboxReadiness,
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
    enabled,
    restartRemoteAccess: () =>
      (queue = queue.then(restartForRebind, restartForRebind)).then(() => status),
  };
  const rebindOwner = createServiceRebindOwner({ ...machine, holdCode: rebindPublication.hold });
  const unlinkSteps = createServiceUnlink({ ...machine, applyEvents });

  localPrincipals.publish();

  return {
    /** Subscribes to committed People changes and time-derived invite/owner expiry. */
    onPeopleChanged: (listener: () => void) => registerListener(peopleListeners, listener),
    ...connectionAccess,
    /** Records display claims produced by the Gateway's verified sign-in flow, never RPC params. */
    async recordVerifiedAccount(account: OpenClawIdAccount): Promise<void> {
      await (await getAuthority()).recordVerifiedAccount(account);
    },
    /** Connects removal side effects owned by the Gateway's connection and run owners (loaded on first use). */
    bindEffects(load: () => Promise<OpenClawIdEffects>): void {
      loadEffects = load;
      // This binding happens after token hydration and also when Labs is off.
      void reconcileNodePairings().catch((error: unknown) =>
        params.log.warn(`openclaw-id: could not reconcile node pairings: ${String(error)}`),
      );
    },
    /** Serves one tunnel API request from an admitted device (the ingress listener's handler). */
    serveTunnelApi: handleTunnelApi,
    /** Applies the current config: start, reconfigure or stop. */
    reconcileRuntimePolicy(): Promise<void> {
      queue = queue.then(reconcile, reconcile);
      return queue;
    },
    observeConfigApplication: memberRolePresets.observeConfigApplication,
    /** Current status; never touches the network. */
    status: () => memberRolePresets.status(status),

    /**
     * What any admitted client may read about the link: whether the claw is linked,
     * its address and pinned owner key (both public). No people, devices, activity
     * or publication account; those are owner-only (`linkStatus`).
     */
    async linkSummary() {
      if (!isOpenClawIdEnabled(params.getConfig())) {
        return { linked: false as const };
      }
      return linkSummaryOf(await (await getAuthority()).load());
    },

    /**
     * Owner-only link state for the People page and owner devices: identity, pinned
     * root, seq, active owner devices, members with their activity, invites and the
     * publication. Callers must check `isOwnerClient` first.
     */
    linkStatus: ownerLinkStatus,

    /** Public signed binding for an owner-device SAS handoff; callers must enforce owner access. */
    async ownerBinding() {
      return (await getAuthority()).current()?.binding ?? null;
    },

    /**
     * Step 1 of "Make reachable": the claw identity, keys and the address for the
     * owner's chosen name, which the owner root will sign.
     */
    async prepareLink(
      channel: Channel | undefined,
      request: ClawNameRequest & { guard?: () => void },
    ): Promise<LinkPreparation | AuthorityRefusal> {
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

    /**
     * Step 2: pin fp(R), admit owner device D1, store the binding, then publish.
     * `guard` throws once the caller's live ceremony authority is gone; checked at the write.
     */
    async commitLink(
      channel: Channel | undefined,
      input: LinkCommit,
      enrollmentCode?: string,
      guard?: () => void,
    ): Promise<(AuthorityAccepted & { publication?: PublishOutcome }) | AuthorityRefusal> {
      const kSrv = runningServerKey();
      if (!kSrv) {
        return refusal("tunnel_not_running", "the tunnel is not running yet");
      }
      const { pub: kGw }: { pub: Ed25519PublicKey } = await gatewayKey.load();
      // A link write can persist and then lose both its acknowledgement and reconciliation.
      // Retain the running identity before awaiting settlement, not only after success.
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

    rebind: rebindOwner.run,

    /** Unlink from OpenClaw ID on this computer: the warning's counts, and the unlink itself. */
    unlink: unlinkSteps,

    /** Retries publication with a code (after linking, or `needs_link_code`) held until success. */
    async publish(enrollmentCode?: string): Promise<PublishOutcome | undefined> {
      return await publicationRetry.publishAdopted(() => publish(enrollmentCode));
    },

    /** Applies an owner-signed statement sent directly by a client (never the mailbox). */
    async submitStatement(
      channel: Channel | undefined,
      input: unknown,
      admission?: IdentityUpgradeAdmission,
    ): Promise<(AuthorityAccepted & { removal?: OpenClawIdRemovalSummary }) | AuthorityRefusal> {
      if (!channel) {
        return refusal("not_direct", "membership changes come from an owner device on this claw");
      }
      const owner = await getAuthority();
      const result = await applyResult(await owner.submit(input, channel, admission));
      if (result.ok && owner.current()?.authority?.identity_key_sets) {
        tokenBindings.publish(owner);
      }
      return result;
    },

    async prepareIdentityUpgrade(
      input: IdentityUpgradePreparation,
      admission: IdentityUpgradeAdmission,
    ) {
      return (await getAuthority()).prepareIdentityUpgrade(input, admission);
    },
    async identityUpgradeStatus(devicePub: Ed25519PublicKey, admission: IdentityUpgradeAdmission) {
      return (await getAuthority()).identityUpgradeStatus(devicePub, admission);
    },

    /**
     * Registers an owner-signed InviteCap with its proof key. Only directly from an
     * owner device (tunnel or loopback); Discovery never sees the proof key.
     */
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

    /** Registers a signed, single-use node invitation without generating or signing credentials. */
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

    /** Reads the saved device-token bindings; device-token checks wait for it. */
    loadTokenBindings: () => tokenBindings.loadAtStart(),

    /** Stops everything this owner started. */
    stop(): Promise<void> {
      closed = true;
      stopRoleChanges();
      const stop = async () => {
        stopLocalAuthority();
        await stopRuntime();
        // Tokens issued over the tunnel stay bound to their device key after the switch
        // turns off; enforcement ends only with this Gateway lifetime.
        setDeviceTokenBindingOwner(undefined);
        status = { state: "off" };
      };
      queue = queue.then(stop, stop);
      return queue;
    },
  };
}

export type OpenClawIdService = ReturnType<typeof createOpenClawIdService>;
