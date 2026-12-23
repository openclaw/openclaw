import {
  normalizeStringEntries,
  uniqueStrings,
} from "@openclaw/normalization-core/string-normalization";
import {
  isConfiguredCommandOwner,
  prepareCommandOwnerAuthority,
} from "../../auto-reply/command-auth.js";
import { prepareChannelOperatorAuthority } from "../../gateway/channel-operator-authority.js";
import { wrapCurrentPluginInstance } from "../../plugins/plugin-instance-scope.js";
import { DEFAULT_ACCOUNT_ID } from "../../routing/account-id.js";
import { prepareUserChannelIdentityAuthority } from "../../state/user-channel-identity-operations.js";
import { recordChannelIngressResolution } from "./admission-evidence.js";
import { decideChannelIngress } from "./decision.js";
import { resolveChannelIngressEffectiveAllowFromLists } from "./effective-allow-from.js";
import type { ChannelIngressHostOwner, ChannelParticipantInput } from "./ingress-host-owner.js";
import {
  allReferencedAccessGroupNames,
  normalizeEffectiveEntries,
  resolveRuntimeAccessGroupMembershipFacts,
} from "./runtime-access-groups.js";
import {
  createIdentityAdapter,
  createIdentitySubject,
  defineStableChannelIngressIdentity,
} from "./runtime-identity.js";
import { routeFactsFromDescriptors, projectRouteAccess } from "./runtime-routes.js";
import type {
  ChannelMessageIngressCommandInput,
  ChannelIngressEventPresetInput,
  ChannelIngressActivationAccess,
  ChannelIngressCommandAccess,
  ChannelIngressResolver,
  ChannelIngressResolverMessageParams,
  ChannelIngressSenderAccess,
  CreateChannelIngressResolverParams,
  ResolveChannelMessageIngressParams,
  ResolveStableChannelMessageIngressParams,
  ResolvedChannelMessageIngress,
} from "./runtime-types.js";
import { resolveChannelIngressState } from "./state.js";
import { readChannelIngressStoreAllowFrom } from "./store-allow-from.js";
import type { ChannelIngressPolicyInput, ResolvedIngressAllowlist } from "./types.js";

export { channelIngressRoutes } from "./runtime-routes.js";

function resolveCommandInput(
  input: ChannelIngressResolverMessageParams["command"],
  useAccessGroups: boolean | null | undefined,
): ChannelMessageIngressCommandInput | undefined {
  if (input === false || input == null || input.requested === false) {
    return undefined;
  }
  const { requested: _requested, cfg: _cfg, ...command } = input;
  return {
    ...command,
    useAccessGroups: input.useAccessGroups ?? useAccessGroups ?? true,
    allowTextCommands: input.allowTextCommands ?? false,
    hasControlCommand: input.hasControlCommand ?? true,
  };
}

function createChannelIngressResolverForOwner(
  base: CreateChannelIngressResolverParams,
  owner?: ChannelIngressHostOwner,
): ChannelIngressResolver {
  const resolve = async (
    input: ChannelIngressResolverMessageParams,
    eventDefaults?: ChannelIngressEventPresetInput,
  ) => {
    const event = {
      isGroup: input.conversation.kind !== "direct",
      ...eventDefaults,
      ...input.event,
    };
    return await resolveChannelMessageIngressForOwner(
      {
        channelId: base.channelId,
        accountId: base.accountId,
        identity: base.identity,
        subject: input.subject,
        conversation: input.conversation,
        contextBinding: input.contextBinding,
        childSessionPublication: input.childSessionPublication,
        event: {
          kind: event.kind ?? "message",
          authMode: event.authMode ?? "inbound",
          mayPair: event.mayPair ?? !(event.isGroup ?? false),
          ...(event.originSubject ? { originSubject: event.originSubject } : {}),
        },
        policy: {
          dmPolicy: input.dmPolicy ?? base.defaultDmPolicy ?? "pairing",
          groupPolicy: input.groupPolicy ?? base.defaultGroupPolicy ?? "disabled",
          groupAllowFromFallbackToAllowFrom:
            input.policy?.groupAllowFromFallbackToAllowFrom ??
            base.groupAllowFromFallbackToAllowFrom,
          minIdentifierAuthentication:
            input.policy?.minIdentifierAuthentication ?? base.minIdentifierAuthentication,
          mutableIdentifierMatching:
            input.policy?.mutableIdentifierMatching ?? base.mutableIdentifierMatching,
          ...(input.policy?.activation ? { activation: input.policy.activation } : {}),
        },
        allowFrom: input.allowFrom,
        groupAllowFrom: input.groupAllowFrom,
        route: input.route,
        routeFacts: input.routeFacts,
        accessGroups: base.accessGroups ?? base.cfg?.accessGroups,
        accessGroupMembership: [
          ...(base.accessGroupMembership ?? []),
          ...(input.accessGroupMembership ?? []),
        ],
        resolveAccessGroupMembership: base.resolveAccessGroupMembership,
        accessGroupMatchedAllowFromEntry: base.accessGroupMatchedAllowFromEntry,
        providerMissingFallbackApplied: input.providerMissingFallbackApplied,
        mentionFacts: input.mentionFacts,
        readStoreAllowFrom: base.readStoreAllowFrom,
        useDefaultPairingStore: base.useDefaultPairingStore,
        command: resolveCommandInput(input.command, base.useAccessGroups),
      },
      owner,
    );
  };
  return {
    message: async (input) => await resolve(input),
    command: async (input) =>
      await resolve(input, {
        authMode: "command",
        mayPair: false,
      }),
    event: async (input) => await resolve(input, { mayPair: false }),
  };
}

/** Evaluate policy without admitting a host participant. */
export function createChannelIngressPolicyResolver(
  base: CreateChannelIngressResolverParams,
): ChannelIngressResolver {
  return createChannelIngressResolverForOwner(base);
}

/** One trusted registry generation supplies the private owner to all ingress operations. */
export function createHostChannelIngressRuntime(owner: ChannelIngressHostOwner) {
  return Object.freeze({
    createResolver: (base: CreateChannelIngressResolverParams) =>
      createChannelIngressResolverForOwner(base, owner),
    resolve: (params: ResolveChannelMessageIngressParams) =>
      resolveChannelMessageIngressForOwner(params, owner),
    resolveStable: (params: ResolveStableChannelMessageIngressParams) =>
      createChannelIngressResolverForOwner(
        { ...params, identity: defineStableChannelIngressIdentity(params.identity) },
        owner,
      ).message(params),
  });
}

export async function resolveStableChannelIngressPolicy(
  params: ResolveStableChannelMessageIngressParams,
): Promise<ResolvedChannelMessageIngress> {
  return await createChannelIngressPolicyResolver({
    ...params,
    identity: defineStableChannelIngressIdentity(params.identity),
  }).message(params);
}

function commandOwnerAllowFrom(params: {
  command?: ChannelMessageIngressCommandInput;
  isGroup: boolean;
  configuredAllowFrom: Array<string | number>;
  effectiveAllowFrom: string[];
}): Array<string | number> {
  if (params.command?.commandOwnerAllowFrom != null) {
    return params.command.commandOwnerAllowFrom;
  }
  if (!params.isGroup) {
    return params.effectiveAllowFrom;
  }
  return params.command?.groupOwnerAllowFrom === "none" ? [] : params.configuredAllowFrom;
}

function appendAccessGroupMatchedEntry(params: {
  entries: string[];
  allowlist: ResolvedIngressAllowlist;
  matchedEntry: string | null;
}): string[] {
  return params.matchedEntry && params.allowlist.accessGroups.matched.length > 0
    ? uniqueStrings([...params.entries, params.matchedEntry])
    : params.entries;
}

export async function resolveChannelIngressPolicy(
  params: ResolveChannelMessageIngressParams,
): Promise<ResolvedChannelMessageIngress> {
  return resolveChannelMessageIngressForOwner(params);
}

async function resolveChannelMessageIngressForOwner(
  params: ResolveChannelMessageIngressParams,
  owner?: ChannelIngressHostOwner,
): Promise<ResolvedChannelMessageIngress> {
  const channelId = params.channelId.trim();
  if (!channelId) {
    throw new Error("Channel ingress channel id must be non-empty.");
  }
  const promptedAt = Date.now();
  const participantOwner = owner?.channelId === channelId && owner.isLive() ? owner : undefined;
  const participantGatewayContext = participantOwner?.resolveGatewayContext?.();
  const ownerIsCurrent = () =>
    participantOwner?.isLive() === true &&
    participantOwner.resolveGatewayContext?.() === participantGatewayContext;
  const participant = params.identity.resolveParticipant?.(params.subject);
  const senderId = params.subject.stableId == null ? undefined : String(params.subject.stableId);
  const participantBinding = params.contextBinding && { ...params.contextBinding };
  const adapter = createIdentityAdapter(params.identity);
  const subject = createIdentitySubject(params.identity, params.subject);
  const routeFacts = [...routeFactsFromDescriptors(params.route), ...(params.routeFacts ?? [])];
  const storeRead = readChannelIngressStoreAllowFrom({ ...params, channelId });
  const storeAllowFrom = await storeRead.catch(() => []);
  const rawAllowFrom = normalizeStringEntries(params.allowFrom ?? []);
  const rawStoreAllowFrom = normalizeStringEntries(storeAllowFrom);
  const rawGroupAllowFrom = normalizeStringEntries(params.groupAllowFrom ?? []);
  const normalizeEffective = (entries: readonly (string | number)[], context: "dm" | "group") =>
    normalizeEffectiveEntries({ adapter, accountId: params.accountId, entries, context });
  const [normalizedAllowFrom, normalizedStoreAllowFrom, normalizedGroupAllowFrom] =
    await Promise.all([
      normalizeEffective(rawAllowFrom, "dm"),
      normalizeEffective(rawStoreAllowFrom, "dm"),
      normalizeEffective(rawGroupAllowFrom, "group"),
    ]);
  const referencedAccessGroups = allReferencedAccessGroupNames([
    rawAllowFrom,
    rawGroupAllowFrom,
    rawStoreAllowFrom,
    params.command?.commandOwnerAllowFrom ?? [],
    ...routeFacts.map((route) => route.senderAllowFrom ?? []),
  ]);
  const runtimeAccessGroupMembership = await resolveRuntimeAccessGroupMembershipFacts({
    input: params,
    channelId,
    names: referencedAccessGroups,
  });
  const accessGroupMembership = [
    ...runtimeAccessGroupMembership,
    ...(params.accessGroupMembership ?? []),
  ];
  const baseEffective = resolveChannelIngressEffectiveAllowFromLists({
    allowFrom: normalizedAllowFrom,
    groupAllowFrom: normalizedGroupAllowFrom,
    storeAllowFrom: normalizedStoreAllowFrom,
    dmPolicy: params.policy.dmPolicy,
    groupAllowFromFallbackToAllowFrom: params.policy.groupAllowFromFallbackToAllowFrom,
  });
  const rawEffective = resolveChannelIngressEffectiveAllowFromLists({
    allowFrom: rawAllowFrom,
    groupAllowFrom: rawGroupAllowFrom,
    storeAllowFrom: rawStoreAllowFrom,
    dmPolicy: params.policy.dmPolicy,
    groupAllowFromFallbackToAllowFrom: params.policy.groupAllowFromFallbackToAllowFrom,
  });
  const rawCommandGroup = resolveChannelIngressEffectiveAllowFromLists({
    allowFrom: rawAllowFrom,
    groupAllowFrom: rawGroupAllowFrom,
    dmPolicy: params.policy.dmPolicy,
    groupAllowFromFallbackToAllowFrom:
      params.command?.commandGroupAllowFromFallbackToAllowFrom ??
      params.policy.groupAllowFromFallbackToAllowFrom,
  });
  const isGroup = params.conversation.kind !== "direct";
  const policy: ChannelIngressPolicyInput = {
    ...params.policy,
    ...(params.command !== undefined ? { command: params.command } : {}),
  };
  const state = await resolveChannelIngressState({
    channelId,
    accountId: params.accountId,
    subject,
    conversation: params.conversation,
    adapter,
    accessGroups: params.accessGroups,
    accessGroupMembership,
    routeFacts,
    mentionFacts: params.mentionFacts,
    event: params.event,
    allowlists: {
      dm: rawAllowFrom,
      group: rawEffective.effectiveGroupAllowFrom,
      pairingStore: rawStoreAllowFrom,
      commandOwner: commandOwnerAllowFrom({
        command: params.command,
        isGroup,
        configuredAllowFrom: rawAllowFrom,
        effectiveAllowFrom: rawEffective.effectiveAllowFrom,
      }),
      commandGroup:
        isGroup || params.command?.directGroupAllowFrom === "effective"
          ? rawCommandGroup.effectiveGroupAllowFrom
          : [],
    },
  });
  const ingress = decideChannelIngress(state, policy);
  if (ingress.decision === "pairing") {
    await storeRead;
  }
  const matchedEntry = params.accessGroupMatchedAllowFromEntry ?? params.subject.stableId;
  const matchedAccessGroupEntry = matchedEntry == null ? null : String(matchedEntry);
  const effectiveAllowFrom = appendAccessGroupMatchedEntry({
    entries: baseEffective.effectiveAllowFrom,
    allowlist: state.allowlists.dm,
    matchedEntry: matchedAccessGroupEntry,
  });
  const effectiveGroupAllowFrom = appendAccessGroupMatchedEntry({
    entries: baseEffective.effectiveGroupAllowFrom,
    allowlist: state.allowlists.group,
    matchedEntry: matchedAccessGroupEntry,
  });
  const providerMissingFallbackApplied = params.providerMissingFallbackApplied;
  const senderGate = ingress.graph.gates.find(
    (entry) => entry.phase === "sender" && entry.kind === (isGroup ? "groupSender" : "dmSender"),
  );
  const senderReasonCode =
    !senderGate &&
    isGroup &&
    ingress.reasonCode === "route_sender_empty" &&
    effectiveGroupAllowFrom.length === 0
      ? "group_policy_empty_allowlist"
      : (senderGate?.reasonCode ?? ingress.reasonCode);
  const senderDecision =
    senderReasonCode === "dm_policy_pairing_required"
      ? "pairing"
      : senderGate?.allowed === true
        ? "allow"
        : "block";
  const senderAccess: ChannelIngressSenderAccess = {
    allowed: senderDecision === "allow",
    decision: senderDecision,
    reasonCode: senderReasonCode,
    ...(senderGate ? { gate: senderGate } : {}),
    effectiveAllowFrom,
    effectiveGroupAllowFrom,
    providerMissingFallbackApplied: providerMissingFallbackApplied ?? false,
  };
  const routeAccess = projectRouteAccess({ ingress, route: params.route });
  const commandGate = ingress.graph.gates.find(
    (entry) => entry.phase === "command" && entry.kind === "command",
  );
  const commandAccess: ChannelIngressCommandAccess = {
    requested: policy.command != null,
    authorized: policy.command != null && commandGate?.allowed === true,
    shouldBlockControlCommand: commandGate?.command?.shouldBlockControlCommand === true,
    reasonCode: commandGate?.reasonCode ?? ingress.reasonCode,
    ...(commandGate ? { gate: commandGate } : {}),
  };
  const activationGate = ingress.graph.gates.find(
    (entry) => entry.phase === "activation" && entry.kind === "mention",
  );
  const activationAccess: ChannelIngressActivationAccess = {
    ran: activationGate != null,
    allowed: activationGate?.allowed === true,
    shouldSkip: activationGate?.activation?.shouldSkip === true,
    reasonCode: activationGate?.reasonCode ?? ingress.reasonCode,
    ...(activationGate?.activation?.effectiveWasMentioned !== undefined
      ? { effectiveWasMentioned: activationGate.activation.effectiveWasMentioned }
      : {}),
    ...(activationGate?.activation?.shouldBypassMention !== undefined
      ? { shouldBypassMention: activationGate.activation.shouldBypassMention }
      : {}),
    ...(activationGate ? { gate: activationGate } : {}),
  };
  const result: ResolvedChannelMessageIngress = {
    state,
    ingress,
    senderAccess,
    routeAccess,
    commandAccess,
    activationAccess,
  };
  let participantInput: ChannelParticipantInput | undefined;
  if (
    (participant || senderId) &&
    participantBinding &&
    participantOwner &&
    ownerIsCurrent() &&
    ingress.admission === "dispatch"
  ) {
    const primary = subject.identifiers[0];
    const verifiedStable = primary?.authentication === "verified" && primary.kind === "stable-id";
    const linkedProfileOnly =
      primary?.authentication === "asserted" &&
      params.subject.authentication === undefined &&
      params.identity.linkedProfileAuthentication === "verified";
    const candidatePrincipal =
      (verifiedStable || linkedProfileOnly) && primary?.value
        ? {
            channelId,
            accountId: params.accountId ?? DEFAULT_ACCOUNT_ID,
            senderId: primary.value,
          }
        : undefined;
    const requester =
      candidatePrincipal && participantGatewayContext
        ? await prepareUserChannelIdentityAuthority(candidatePrincipal)
        : undefined;
    // The narrower attestation cannot initiate self-linking or change command-owner admission.
    const verifiedPrincipal = !linkedProfileOnly || requester ? candidatePrincipal : undefined;
    // An admitted sender can match an explicit configured owner without
    // upgrading its asserted channel identifier into an attested personal link.
    const commandOwnerPrincipal =
      (verifiedStable ? verifiedPrincipal : undefined) ??
      (subject.identifiers[0]?.authentication === "asserted" &&
      senderId &&
      participantGatewayContext &&
      isConfiguredCommandOwner(participantGatewayContext.getRuntimeConfig(), {
        channel: channelId,
        accountId: params.accountId,
        senderId,
      })
        ? { channelId, accountId: params.accountId ?? DEFAULT_ACCOUNT_ID, senderId }
        : undefined);
    const operatorAuthority =
      verifiedPrincipal && participantGatewayContext
        ? await prepareChannelOperatorAuthority(participantGatewayContext.getRuntimeConfig(), {
            identity: verifiedPrincipal,
            prepared: requester,
          })
        : undefined;
    const commandOwnerAuthority =
      commandOwnerPrincipal && participantGatewayContext
        ? await prepareCommandOwnerAuthority(participantGatewayContext.getRuntimeConfig(), {
            identity: commandOwnerPrincipal,
            prepared: linkedProfileOnly ? undefined : requester,
          })
        : undefined;
    participantInput = {
      identity: participant
        ? {
            type: "remote",
            pluginId: channelId,
            domain: participant.domain,
            idKind: participant.idKind,
            id: participant.id,
          }
        : {
            type: "observation",
            pluginId: channelId,
            accountId: params.accountId ?? null,
            senderKind: "unknown",
            id: senderId!,
          },
      binding: participantBinding,
      // Tools run later, often inside the provider plugin's stream consumer.
      // Retained channel callbacks must re-enter their own plugin instance.
      childSessionPublication: wrapCurrentPluginInstance(params.childSessionPublication),
      verifiedPrincipal,
      linkedProfileOnly,
      requesterProfile: requester
        ? {
            id: requester.linked.profileId,
            displayName: requester.linked.displayName,
            isCurrent: requester.isCurrent,
          }
        : undefined,
      operatorAuthority,
      commandOwnerAuthority,
      commandOwnerPrincipal,
      promptedAt,
      owner: participantOwner,
      gatewayContext: participantGatewayContext,
    };
  }
  return recordChannelIngressResolution({
    result,
    owner: ownerIsCurrent() ? participantOwner : undefined,
    participantInput,
    channelId,
    accountId: params.accountId,
    rawPrincipalRef: params.subject.stableId,
    scope: {
      conversation: {
        kind: params.conversation.kind,
        id: params.conversation.id,
        parentId: params.conversation.parentId,
        threadId: params.conversation.threadId,
      },
      contextBinding: params.contextBinding,
    },
    participantOutcomeAffecting:
      senderAccess.gate?.match?.matched === true &&
      (senderAccess.reasonCode === "dm_policy_allowlisted" ||
        senderAccess.reasonCode === "group_policy_allowed") &&
      !(isGroup
        ? state.allowlists.group.hasWildcard
        : state.allowlists.dm.hasWildcard || state.allowlists.pairingStore.hasWildcard),
    identifierAuthentication: ingress.graph.gates.some(
      (gate) => gate.identifierAuthentication?.affectedMatch,
    )
      ? "affected"
      : ingress.graph.gates.some((gate) => gate.identifierAuthentication?.evaluated)
        ? "evaluated"
        : "not-evaluated",
  });
}
