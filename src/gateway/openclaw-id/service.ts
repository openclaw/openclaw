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
import type { AuthorityAccepted, AuthorityRefusal } from "./authority-result.js";
import type {
  LinkCommit,
  LinkPreparation,
  OpenClawIdAuthority,
  TunnelInviteOwner,
} from "./authority.js";
import type { ClawNameRequest } from "./claw-name-check.js";
import type { OpenClawIdAccount, StoredClaw } from "./claw-store.js";
import { createOpenClawIdConnectionAccess } from "./connection-identity.js";
import { setDeviceTokenBindingOwner } from "./device-token-binding.js";
import { createEndpointKeyPin } from "./endpoint-key-pin.js";
import type { TunnelApiHandler } from "./ingress-listener.js";
import type {
  InvitePublicationResult,
  InvitePublicationTarget,
  InviteRegistration,
  InviteRegistrationResult,
} from "./invite-profile.js";
import { linkSummaryOf } from "./link-summary.js";
import type { OpenClawIdPeerActivity } from "./member-activity.js";
import { publishMemberProfileRoleChanges } from "./member-role-change.js";
import { createMemberRolePresetActivation } from "./member-role-presets.js";
import { createOwnerAttentionAlerts, type OwnerAttention } from "./owner-attention.js";
import { createOwnerExpiryTimer } from "./owner-expiry.js";
import { armLocalExpiry, createPeopleExpiry, ownerLifecycleEvents } from "./owner-lifecycle.js";
import { createPublicationRetry } from "./publication-retry.js";
import { createInviteRecipientPublisher } from "./publish-invite-recipients.js";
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

export type OpenClawIdConnectionCloseCause = "removed" | "signed-out";

export type OpenClawIdEffects = {
  captureConnections: (peerKeys: readonly string[]) => string[];
  cancelRuns?: (connectionIds: readonly string[]) => Promise<number>;
  cancelProfileWork?: (profileId: string) => Promise<void>;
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

export function createOpenClawIdService(params: {
  getConfig: () => GatewayOpenClawIdConfig | undefined;
  getStateDir: () => string;
  getGatewayServer: () => HttpServer | undefined;
  log: OpenClawIdLogger;
  memberRolePresets?: ReturnType<typeof createMemberRolePresetActivation>;
  createAuthority?: () => Promise<OpenClawIdAuthority>;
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
  const endpointKeyPin = createEndpointKeyPin();
  const rebindPublication = createRebindPublication();
  let loadEffects: (() => Promise<OpenClawIdEffects>) | undefined;
  let effectsPromise: Promise<OpenClawIdEffects> | undefined;
  let mailbox: { stop(): void } | undefined;
  let lifecycle = new AbortController();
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
  const authorityPeopleChanged = () => {
    peopleChanged();
    void inviteRecipients.sync();
  };
  const peopleExpiry = createPeopleExpiry({
    next: () => authority?.nextPeopleExpiry(),
    enabled,
    changed: () => {
      void authority
        ?.expireInviteSubmitters()
        .catch((error: unknown) => {
          params.log.warn(`openclaw-id: invitation cleanup failed: ${String(error)}`);
          return false;
        })
        .then((committed) => {
          if (!committed && enabled()) {
            authorityPeopleChanged();
          }
        });
    },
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

  const getEffects = () => (effectsPromise ??= loadEffects?.());

  const createdAuthority = async (): Promise<OpenClawIdAuthority> => {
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
        authorityPeopleChanged();
        peopleExpiry.arm();
      });
    }
    const observing = stopAuthorityChanges;
    await current.load();
    ownerAttention.baseline();
    if (firstObserver && observing === stopAuthorityChanges) {
      void inviteRecipients.sync();
      peopleExpiry.arm();
      await armOwnerExpiry(current);
    }
    return current;
  };

  const gatewayKey = createServiceGatewayKey({ getStateDir: params.getStateDir, getAuthority });

  const inviteRecipients = createInviteRecipientPublisher({
    current: () => authority?.current(),
    issuer: () => (enabled() ? params.getConfig()?.issuerUrl : undefined),
    signer: gatewayKey.forBinding,
    signal: () => lifecycle.signal,
    warn: params.log.warn,
  });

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
    inviteRecipients.stop();
    gatewayKey.clear();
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

  const reconcile = async () => {
    const config = params.getConfig();
    await memberRolePresets.reconcile(!closed && isOpenClawIdEnabled(config));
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
      void inviteRecipients.sync();
      return;
    }
    await stopRuntime();
    try {
      await armOwnerExpiry(await getAuthority());
      unlinkSteps.resume();
      const keyRefusal = await gatewayKey.refusal();
      if (keyRefusal) {
        status = { state: "keys_refused", key: "gateway", reason: keyRefusal };
        ownerAttention.observeStatus(status);
        params.log.warn(
          `openclaw-id: Gateway key refused (${keyRefusal}); remote access is off, the Gateway keeps running. Restore the original key file, then restart the Gateway`,
        );
        return;
      }
      await getEffects();
      await publishTokenBindings();
      void inviteRecipients.sync();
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
    const settled = (update: Partial<StoredClaw["discovery"]>) =>
      owner.recordDiscovery(update, record.claw_id);
    if (outcome.state === "published") {
      void inviteRecipients.sync();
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
    if (closed) {
      return;
    }
    await effects?.reconcileNodePairings?.((source) => owner.isCurrentNodeListing(source));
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

  const registerMemberInvite = async (
    owner: OpenClawIdAuthority,
    channel: Channel,
    input: InviteRegistration,
    caller?: TunnelInviteOwner,
  ): Promise<InviteRegistrationResult> => {
    const result = await owner.registerInvite(input, channel, caller);
    if (!result.ok) {
      return result;
    }
    const { target, ...registration } = result;
    const checkTarget = inviteTargetCheck(owner, target);
    if (result.events.length > 0) {
      await applyEvents(result.events);
    }
    const ready = await inviteRecipients.sync();
    const current = checkTarget();
    if (!current.ok) {
      return current;
    }
    if (current.status === "missing") {
      return refusal("invite_unknown", "the saved invitation is no longer available");
    }
    return ready
      ? registration
      : refusal(
          "invite_publication_pending",
          "The invitation was saved, but the sign-in service has not accepted it yet. If it stays pending, ask the Gateway operator to check or upgrade the configured OpenClaw ID issuer.",
        );
  };

  const inviteTargetCheck = (owner: OpenClawIdAuthority, target: InvitePublicationTarget) => {
    const record = owner.current();
    return (): AuthorityRefusal | { ok: true; status?: "missing"; profileId?: string } => {
      const current = owner.current();
      if (
        !record?.binding ||
        current?.claw_id !== target.clawId ||
        current.binding !== record.binding ||
        current.authority?.anchor.root_pub !== record.authority?.anchor.root_pub
      ) {
        return refusal("wrong_claw", "the claw changed; reopen Remote access to continue");
      }
      const invite = current.authority?.invites[target.inviteId];
      if (!invite) {
        return current.authority?.node_invites[target.inviteId]
          ? refusal("invite_used", "the invitation ID is already in use")
          : { ok: true, status: "missing" };
      }
      if (invite.cap.secret_hash !== target.secretHash) {
        return refusal("invite_unknown", "the saved invitation is no longer available");
      }
      if (invite.status !== "open") {
        return refusal("invite_used", "the saved invitation has already been used");
      }
      if (invite.cap.expires_at <= Date.now() / 1000) {
        return refusal("expired", "the saved invitation has expired");
      }
      const profile = current.invite_reports?.[target.inviteId]?.existingProfile;
      return { ok: true, ...(profile?.placeholder ? { profileId: profile.id } : {}) };
    };
  };

  const retryInvitePublication = async (
    target: InvitePublicationTarget,
    isOwner: () => boolean,
    assertCurrent?: () => void,
  ): Promise<InvitePublicationResult> => {
    if (!isOwner()) {
      return refusal("not_owner", "only an owner device can retry an invitation");
    }
    const owner = await getAuthority();
    const checkTarget = inviteTargetCheck(owner, target);
    await owner.waitForWrites();
    if (!isOwner()) {
      return refusal("not_owner", "only an owner device can retry an invitation");
    }
    const selected = checkTarget();
    if (!selected.ok || selected.status === "missing") {
      return selected.ok ? { ok: true, status: "missing" } : selected;
    }
    assertCurrent?.();
    const ready = await inviteRecipients.sync();
    const current = checkTarget();
    return current.ok
      ? { ...current, status: current.status ?? (ready ? "ready" : "pending") }
      : current;
  };

  const handleTunnelApi: TunnelApiHandler = async (req, res, peerKey) => {
    const { handleTunnelApiRequest } = await import("./tunnel-api.js");
    const owner = await getAuthority();
    const caller = owner.captureTunnelOwner(peerKey, enabled);
    await handleTunnelApiRequest(req, res, peerKey, {
      admitted: isOpenClawIdTunnelPrincipalAdmitted(owner.currentPeer(peerKey)),
      membership: async (key) => (await owner.memberView(key)) ?? (await owner.ownerView(key)),
      isOwner: () => caller?.isCurrent() ?? false,
      submit: async (statement) => applyResult(await owner.submit(statement, "tunnel")),
      registerInvite: (input) => registerMemberInvite(owner, "tunnel", input, caller),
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
    onPeopleChanged: (listener: () => void) => registerListener(peopleListeners, listener),
    ...connectionAccess,
    async recordVerifiedAccount(account: OpenClawIdAccount): Promise<void> {
      await (await getAuthority()).recordVerifiedAccount(account);
    },
    bindEffects(load: () => Promise<OpenClawIdEffects>): void {
      loadEffects = load;
      void reconcileNodePairings().catch((error: unknown) =>
        params.log.warn(`openclaw-id: could not reconcile node pairings: ${String(error)}`),
      );
    },
    serveTunnelApi: handleTunnelApi,
    reconcileRuntimePolicy(): Promise<void> {
      queue = queue.then(reconcile, reconcile);
      return queue;
    },
    observeConfigApplication: memberRolePresets.observeConfigApplication,
    status: () => memberRolePresets.status(status),

    async linkSummary() {
      if (!isOpenClawIdEnabled(params.getConfig())) {
        return { linked: false as const };
      }
      return linkSummaryOf(await (await getAuthority()).load());
    },

    linkStatus: ownerLinkStatus,

    async ownerBinding() {
      return (await getAuthority()).current()?.binding ?? null;
    },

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

    unlink: unlinkSteps,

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

    retryInvitePublication,

    async registerInvite(channel: Channel | undefined, input: InviteRegistration) {
      if (!channel) {
        return refusal("not_direct", "invites are registered from an owner device on this claw");
      }
      return await registerMemberInvite(await getAuthority(), channel, input);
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

    stop(): Promise<void> {
      closed = true;
      stopRoleChanges();
      const stop = async () => {
        stopLocalAuthority();
        await stopRuntime();
        setDeviceTokenBindingOwner(undefined);
        status = { state: "off" };
      };
      queue = queue.then(stop, stop);
      return queue;
    },
  };
}

export type OpenClawIdService = ReturnType<typeof createOpenClawIdService>;
