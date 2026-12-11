import { expectDefined, stableStringify } from "@openclaw/normalization-core";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type {
  CurrentInboundPromptContext,
  RuntimeContextFragment,
} from "../../../agents/internal-runtime-context.js";
import { resolveRequesterPrincipalKey } from "../../../agents/requester-origin.js";
import { readSandboxRuntimeStatusesForDelivery } from "../../../agents/sandbox/runtime-status.js";
import { withPreparedSessionCapabilityRead } from "../../../agents/subagents/spawn/subagent-session-store.js";
import { readToolAllowlistIntersection } from "../../../agents/tool-policy.js";
import { normalizeChatType } from "../../../channels/chat-type.js";
import { combineChannelAdmissionEvidence } from "../../../channels/message-access/admission-evidence.js";
import { combineGatewayLocalUserIngress } from "../../../gateway/local-user-ingress.js";
import { channelRouteDedupeKey } from "../../../plugin-sdk/channel-route.js";
import { resolveGlobalSingleton } from "../../../shared/global-singleton.js";
import { normalizeMessageChannel } from "../../../utils/message-channel.js";
import { projectActiveGoalContext } from "../inbound-meta.js";
import { replyCallbackCustody } from "../reply-callback-custody.js";
import {
  resolveReplyOperatorAuthorityKey,
  resolveReplyPersonalToolTargets,
  resolveReplyToolAuthorityContext,
} from "../reply-tool-authority.js";
import { consumeQueuedGroupHistory, readQueuedGroupHistory } from "./group-history.js";
import {
  FollowupRunDeferredError,
  isFollowupRunAborted,
  type FollowupRun,
  type InternalFollowupRun,
  type QueuedFollowupReplyBatch,
} from "./types.js";

export function hasPreparedCurrentTurnImages(run: InternalFollowupRun): boolean {
  return run.currentTurnImagesPrepared === true;
}

const queuedAdmissionOwnerState = resolveGlobalSingleton(
  Symbol.for("openclaw.queuedAdmissionOwnerState"),
  () => ({
    keys: new WeakMap<NonNullable<FollowupRun["turnAdoptionLifecycle"]>, string>(),
    nextId: 1,
  }),
);

function resolveTurnAdoptionLifecycleDeliveryKey(
  lifecycle: FollowupRun["turnAdoptionLifecycle"],
): string {
  if (!lifecycle) {
    return "";
  }
  const explicitOwnerKey = lifecycle.ownerKey ?? "";
  // Closed admission marker — never infer exclusive from onAbandoned presence.
  // Cancel-only owners share collect identity via ownerKey alone.
  if (lifecycle.admission !== "exclusive") {
    return explicitOwnerKey;
  }
  let admissionOwnerKey = queuedAdmissionOwnerState.keys.get(lifecycle);
  if (!admissionOwnerKey) {
    admissionOwnerKey = `admission:${queuedAdmissionOwnerState.nextId++}`;
    queuedAdmissionOwnerState.keys.set(lifecycle, admissionOwnerKey);
  }
  return JSON.stringify([explicitOwnerKey, admissionOwnerKey]);
}

// Keep this key aligned with the fields that affect per-message authorization or
// exec-context propagation in collect-mode batching. Display-only sender fields
// stay out of the key so profile/name drift does not force conservative splits.
// Fields like authProfileId, elevatedLevel, ownerNumbers, and config are
// intentionally excluded because they are session-level or not consulted in
// per-message authorization checks.
export function resolveFollowupAuthorizationKey(run: FollowupRun): string {
  const execution = run.run;
  return JSON.stringify([
    resolveRequesterPrincipalKey({
      ...execution,
      messageChannel: run.originatingChannel,
      operatorAuthority: run.operatorAuthority,
    }),
    resolveReplyOperatorAuthorityKey(run.operatorAuthority),
    stableStringify(run.operatorAuthority?.participationCeiling ?? null),
    execution.senderId ?? "",
    execution.mcpRequesterProfileId ?? "",
    JSON.stringify(execution.channelContext ?? null),
    stableStringify(execution.conversationToolPolicy ?? null),
    execution.senderE164 ?? "",
    execution.senderIsOwner === true,
    Boolean(run.createChannelCronAuthority),
    Boolean(run.createPersonalCronEditor),
    execution.execOverrides?.host ?? "",
    execution.execOverrides?.security ?? "",
    execution.execOverrides?.ask ?? "",
    execution.execOverrides?.node ?? "",
    execution.execOverrides?.nodeCwd ?? "",
    execution.bashElevated?.enabled === true,
    execution.bashElevated?.allowed === true,
    execution.bashElevated?.defaultLevel ?? "",
    execution.approvalReviewerDeviceId ?? "",
  ]);
}

export function resolveFollowupReplyDeliveryKey(run: InternalFollowupRun): string {
  return JSON.stringify([
    channelRouteDedupeKey({
      channel: run.originatingChannel,
      to: run.originatingTo,
      accountId: run.originatingAccountId,
      threadId: run.originatingThreadId,
    }),
    run.originatingDeliveryTo ?? "",
    resolveFollowupReplyAnchor(run) ?? "",
    run.originatingReplyToMode ?? "",
    normalizeChatType(run.originatingChatType) ?? "",
  ]);
}

/** Storage grouping is policy-independent; drain prepares current screen/theme authority. */
export function resolveFollowupDeliveryStorageKey(run: FollowupRun): string {
  const execution = run.run;
  const provenance = execution.inputProvenance;
  return JSON.stringify([
    resolveFollowupReplyDeliveryKey(run),
    hasPreparedCurrentTurnImages(run),
    // Approved sources skip the write hook; never carry unstaged input past it.
    Boolean(run.userTurnTranscriptRecorder?.getPendingInputMessage?.()),
    run.originatingChatId ?? "",
    resolveFollowupAuthorizationKey(run),
    run.turnAdoptionLifecycle?.ownerKey ?? "",
    normalizeOptionalString(execution.runtimePolicySessionKey ?? execution.sessionKey) ?? "",
    execution.provider,
    execution.model,
    execution.messageProvider ?? "",
    JSON.stringify([...new Set(execution.clientCaps ?? [])].toSorted()),
    stableStringify(execution.toolBindings ?? null),
    execution.chatType ?? "",
    execution.agentAccountId ?? "",
    execution.conversationRoutePeerId ?? "",
    execution.groupId ?? "",
    execution.groupChannel ?? "",
    execution.groupSpace ?? "",
    JSON.stringify([...new Set(execution.memberRoleIds ?? [])].toSorted()),
    execution.spawnedBy ?? "",
    execution.traceAuthorized === true,
    execution.traceLevelOverride ?? "",
    execution.thinkLevel ?? "",
    execution.thinkLevelOverride ?? "",
    execution.fastMode ?? "",
    execution.fastModeOverride === true,
    execution.fastModeAutoOnSecondsOverride === true,
    execution.fastModeAutoOnSeconds ?? "",
    execution.verboseLevel ?? "",
    execution.verboseLevelOverride ?? "",
    execution.reasoningLevel ?? "",
    execution.elevatedLevel ?? "",
    provenance?.kind ?? "",
    provenance?.originSessionId ?? "",
    provenance?.sourceSessionKey ?? "",
    provenance?.sourceChannel ?? "",
    provenance?.sourceTool ?? "",
    stableStringify(execution.trustedInternalHandoff ?? null),
    stableStringify(execution.scheduledToolPolicy ?? null),
    stableStringify(execution.runtimePluginToolGrant ?? null),
    stableStringify(run.toolsAllow ?? null),
    stableStringify(
      run.toolsAllow ? (readToolAllowlistIntersection(run.toolsAllow) ?? null) : null,
    ),
    run.disableTools === true,
    execution.extraSystemPrompt ?? "",
    execution.extraSystemPromptStatic ?? "",
    execution.sourceReplyDeliveryMode ?? "",
    execution.taskSuggestionDeliveryMode ?? "",
    execution.silentReplyPromptMode ?? "",
    execution.enforceFinalTag === true,
    execution.skipProviderRuntimeHints === true,
    execution.silentExpected === true,
    run.currentInboundEventKind ?? "",
    execution.terminalReplyExpectation ?? "",
    execution.suppressNextUserMessagePersistence === true,
    execution.suppressTranscriptOnlyAssistantPersistence === true,
    execution.blockReplyBreak,
    resolveTurnAdoptionLifecycleDeliveryKey(run.turnAdoptionLifecycle),
  ]);
}

export async function prepareNextDeliveryGroup(
  readItems: () => FollowupRun[],
  assertDrainCurrent: () => void,
): Promise<{ items: FollowupRun[]; assertCurrent: () => void }> {
  const items = readItems().slice();
  const assertCurrent = () => {
    assertDrainCurrent();
    for (const item of items) {
      if (isFollowupRunAborted(item)) {
        throw new FollowupRunDeferredError("Queued delivery source changed during preparation");
      }
    }
  };
  assertCurrent();
  if (items.length <= 1) {
    return { items, assertCurrent };
  }
  const first = items[0]!.run;
  const hasPersonalTools = (item: FollowupRun) =>
    Boolean(item.run.gatewayUiCommandTarget && !item.disableTools);
  // Identical captured sandbox inputs need no store read unless personal tools need a target.
  const needsSandboxRead = items.some((item) => {
    const { run } = item;
    return (
      hasPersonalTools(item) ||
      run.agentId !== first.agentId ||
      run.sessionKey !== first.sessionKey ||
      run.runtimePolicySessionKey !== first.runtimePolicySessionKey ||
      run.config.session !== first.config.session ||
      run.config.agents !== first.config.agents ||
      run.config.tools?.sandbox !== first.config.tools?.sandbox
    );
  });
  const statuses = needsSandboxRead
    ? await readSandboxRuntimeStatusesForDelivery(
        items.map(({ run }) => ({
          cfg: run.config,
          agentId: run.agentId,
          sessionKey: run.sessionKey,
          classificationSessionKey: run.runtimePolicySessionKey ?? run.sessionKey,
        })),
        { ...process.env },
        assertCurrent,
      )
    : undefined;
  return await withPreparedSessionCapabilityRead(() => {
    const group: FollowupRun[] = [];
    let firstKey: string | undefined;
    for (const [index, item] of items.entries()) {
      const status = statuses && expectDefined(statuses[index], "prepared sandbox status");
      const profile =
        status && hasPersonalTools(item)
          ? resolveReplyToolAuthorityContext(item, undefined, status).capabilityProfile
          : undefined;
      const storageKey = resolveFollowupDeliveryStorageKey(item);
      const personalTargets = profile ? resolveReplyPersonalToolTargets(item, profile) : undefined;
      const key = JSON.stringify([
        storageKey,
        status?.deliveryPolicyKey,
        personalTargets ? stableStringify(personalTargets.screenTarget ?? null) : undefined,
        personalTargets?.themeProfileId ?? "",
      ]);
      if (firstKey !== undefined && key !== firstKey) {
        break;
      }
      firstKey = key;
      group.push(item);
    }
    assertCurrent();
    return { items: group, assertCurrent };
  });
}

export function resolveFollowupSourceMessageId(run: FollowupRun): string | undefined {
  const origin = normalizeMessageChannel(run.originatingChannel);
  const kind = run.run.inputProvenance?.kind;
  return origin &&
    origin === normalizeMessageChannel(run.run.messageProvider) &&
    (kind === undefined || kind === "external_user")
    ? run.messageId
    : undefined;
}

export function resolveFollowupReplyAnchor(run: FollowupRun): string | undefined {
  if (run.originatingReplyToMode === "off") {
    return undefined;
  }
  const replyToId = normalizeOptionalString(run.originatingReplyToId);
  if (replyToId) {
    return replyToId;
  }
  if (run.originatingReplyThreading?.implicitCurrentMessage === "allow") {
    return resolveFollowupSourceMessageId(run);
  }
  if (normalizeMessageChannel(run.originatingChannel) !== "slack") {
    return undefined;
  }
  const threadId = run.originatingThreadId;
  const hasRoutedThread =
    typeof threadId === "number"
      ? Number.isFinite(threadId)
      : normalizeOptionalString(threadId) !== undefined;
  // Slack standalone turns have no parent reply id, but enabled reply policies
  // still need the message id so collect groups cannot cross independent roots.
  // A routed thread already owns that boundary and remains collectable across turns.
  return hasRoutedThread ? undefined : normalizeOptionalString(run.messageId);
}

function collectCurrentInboundContext(
  items: readonly FollowupRun[],
): FollowupRun["currentInboundContext"] {
  const contexts = items.flatMap((item, index) =>
    item.currentInboundContext ? [{ context: item.currentInboundContext, index }] : [],
  );
  if (items.length <= 1) {
    return contexts[0]?.context;
  }
  const renderField = (field: "text" | "resumableText", assessed = false) => {
    const blocks = contexts.flatMap(({ context, index }) => {
      const value = assessed
        ? (context.participationAssessed?.text ?? context.text)
        : context[field];
      return value ? [`Queued #${index + 1} context:\n${value}`] : [];
    });
    return blocks.length > 0 ? blocks.join("\n\n") : undefined;
  };
  const text = renderField("text");
  if (!text) {
    return undefined;
  }
  const resumableText = renderField("resumableText");
  const injectedGoalContexts = [
    ...new Set(contexts.flatMap(({ context }) => context.injectedGoalContexts ?? [])),
  ];
  return {
    text,
    ...(resumableText ? { resumableText } : {}),
    ...(contexts.some(({ context }) => context.participationAssessed)
      ? {
          participationAssessed: {
            text: renderField("text", true)!,
            fragments: contexts.flatMap(({ context, index }) => [
              { kind: "runtime-instruction" as const, text: `Queued #${index + 1} context:` },
              ...(context.participationAssessed?.fragments ??
                context.fragments ?? [{ kind: "conversation-data" as const, text: context.text }]),
            ]),
          },
        }
      : {}),
    fragments: contexts.flatMap(({ context, index }) => {
      const fragments: RuntimeContextFragment[] = [
        { kind: "runtime-instruction", text: `Queued #${index + 1} context:` },
      ];
      return fragments.concat(
        context.fragments ?? [{ kind: "conversation-data", text: context.text }],
      );
    }),
    promptJoiner: "\n\n",
    ...(injectedGoalContexts.length > 0 ? { injectedGoalContexts } : {}),
  };
}

export function consumeCollectedGroupHistory(
  context: CurrentInboundPromptContext | undefined,
  sources: readonly InternalFollowupRun[],
): CurrentInboundPromptContext | undefined {
  if (!context) {
    return context;
  }
  const project = (items: readonly InternalFollowupRun[]): CurrentInboundPromptContext =>
    projectActiveGoalContext(
      collectCurrentInboundContext(items),
      context.injectedGoalContexts?.[0],
    ) ?? { text: "", fragments: [] };
  const projected = sources.map((source) => ({
    ...source,
    currentInboundContext: readQueuedGroupHistory(source.currentInboundContext, source),
  }));
  if (
    projected.every(
      (source, index) => source.currentInboundContext === sources[index]!.currentInboundContext,
    )
  ) {
    return context;
  }
  const previous = project(sources);
  const next = project(projected);
  const assessed = !context.participationAssessed && previous.participationAssessed;
  const before = assessed || previous;
  const after = assessed ? next.participationAssessed! : next;
  const replace = (text: string, oldText: string, newText: string) => {
    if (!text.startsWith(oldText)) {
      throw new Error("Collected history no longer matches its prepared context");
    }
    return newText + text.slice(oldText.length);
  };
  const rendered = {
    ...context,
    text: replace(context.text, before.text, after.text),
    fragments: [
      ...(after.fragments ?? []),
      ...(context.fragments?.slice(before.fragments?.length ?? 0) ?? []),
    ],
    ...(context.resumableText !== undefined
      ? {
          resumableText: replace(
            context.resumableText,
            previous.resumableText ?? "",
            next.resumableText ?? "",
          ),
        }
      : {}),
    ...(context.participationAssessed
      ? {
          participationAssessed: {
            text: replace(
              context.participationAssessed.text,
              previous.participationAssessed!.text,
              next.participationAssessed!.text,
            ),
            fragments: [
              ...next.participationAssessed!.fragments,
              ...context.participationAssessed.fragments.slice(
                previous.participationAssessed!.fragments.length,
              ),
            ],
          },
        }
      : {}),
  };
  for (const source of sources) {
    consumeQueuedGroupHistory(source.currentInboundContext, source);
  }
  return rendered;
}

function collectReplyDisposition(
  items: FollowupRun[],
): FollowupRun["queuedFollowupReplyDisposition"] {
  const primary = items.at(-1)?.queuedFollowupReplyDisposition;
  const terminalRecipients = items.slice(0, -1).flatMap((item) => {
    const disposition = item.queuedFollowupReplyDisposition;
    return disposition?.kind === "deliver" ? [disposition.deliver] : [];
  });
  if (terminalRecipients.length === 0) {
    return primary;
  }
  const deliver = primary?.kind === "deliver" ? primary.deliver : undefined;
  return {
    kind: "deliver",
    deliver: Object.assign(
      async (batch: QueuedFollowupReplyBatch) => {
        if (batch.completion.kind === "progress") {
          await deliver?.(batch);
          return;
        }
        // The content owner publishes once; every consumed source receives the outcome.
        const results = await Promise.allSettled([
          ...terminalRecipients.map(async (recipient) => recipient({ ...batch, payloads: [] })),
          Promise.resolve().then(() => deliver?.(batch)),
        ]);
        const failure = results.find((result) => result.status === "rejected");
        if (failure) {
          throw failure.reason;
        }
      },
      {
        ownsCompletion: deliver?.ownsCompletion,
        onYielded: deliver?.onYielded
          ? (runId: string) =>
              Promise.all(
                [...terminalRecipients, deliver].map(async (source) => source.onYielded?.(runId)),
              )
          : undefined,
        createSourceRetry: deliver?.createSourceRetry,
      },
    ),
  };
}

export function collectRuntimeMetadata(items: InternalFollowupRun[], abortSignal?: AbortSignal) {
  const currentTurnSource = items.find(
    (item) =>
      item.currentInboundEventKind === "room_event" ||
      item.currentInboundAudio === true ||
      Boolean(item.currentInboundContext),
  );
  // Delivery-key equality proves every source has the same turn authority.
  // Preserve the exact carrier (including hidden intersections); never derive it from identity evidence.
  const authoritySource = items.at(-1);
  const terminalObservers = items.flatMap((item) =>
    item.runObservers?.onAgentRunTerminalOutcome
      ? [item.runObservers.onAgentRunTerminalOutcome]
      : [],
  );
  const groupParticipation =
    items.length > 0 && items.every((item) => item.groupParticipation)
      ? items.at(-1)?.groupParticipation
      : undefined;
  const deliveryCorrelations = items.flatMap((item) => item.deliveryCorrelations ?? []);
  const callbackCustodies = items.flatMap((item) => {
    const custody = item[replyCallbackCustody];
    return custody ? [custody] : [];
  });
  const explicitSkillSelections = [
    ...new Map(
      items
        .flatMap((item) => item.explicitSkillSelections ?? [])
        .map((selection) => [selection.path, selection] as const),
    ).values(),
  ];
  return {
    groupParticipation,
    sourceTurnId: authoritySource?.sourceTurnId,
    createChannelCronAuthority: authoritySource?.createChannelCronAuthority,
    createPersonalCronEditor: authoritySource?.createPersonalCronEditor,
    readAdmissionConfig: authoritySource?.readAdmissionConfig,
    operatorAuthority: authoritySource?.operatorAuthority,
    personalBootstrapEligible:
      items.length > 0 && items.every((item) => item.personalBootstrapEligible === true)
        ? true
        : undefined,
    currentInboundEventKind: currentTurnSource?.currentInboundEventKind,
    currentInboundAudio: currentTurnSource?.currentInboundAudio,
    currentInboundContext: collectCurrentInboundContext(items),
    explicitSkillSelections:
      explicitSkillSelections.length > 0 ? explicitSkillSelections : undefined,
    channelAdmissionEvidence: combineChannelAdmissionEvidence(
      items.map((item) => item.channelAdmissionEvidence),
    ),
    gatewayLocalUserIngress: combineGatewayLocalUserIngress(
      items.map((item) => item.gatewayLocalUserIngress),
    ),
    toolsAllow: authoritySource?.toolsAllow,
    disableTools: authoritySource?.disableTools,
    abortSignal,
    queueAbortSignal: items.find((item) => item.queueAbortSignal)?.queueAbortSignal,
    deliveryCorrelations: deliveryCorrelations.length > 0 ? deliveryCorrelations : undefined,
    [replyCallbackCustody]:
      callbackCustodies.length > 0
        ? {
            retain: () => {
              using holds = new DisposableStack();
              for (const custody of callbackCustodies) {
                holds.defer(custody.retain());
              }
              const retained = holds.move();
              return () => retained.dispose();
            },
          }
        : undefined,
    turnAdoptionLifecycle: items.length === 1 ? items[0]?.turnAdoptionLifecycle : undefined,
    replyOperationRunStates: items.flatMap((item) => item.replyOperationRunStates ?? []),
    queuedFollowupReplyDisposition: collectReplyDisposition(items),
    runObservers:
      terminalObservers.length === 0
        ? authoritySource?.runObservers
        : {
            ...authoritySource?.runObservers,
            onAgentRunTerminalOutcome: (
              outcome: Parameters<(typeof terminalObservers)[number]>[0],
            ) => {
              const failures: unknown[] = [];
              for (const observer of terminalObservers) {
                try {
                  observer(outcome);
                } catch (error) {
                  failures.push(error);
                }
              }
              if (failures.length > 0) {
                throw failures[0];
              }
            },
          },
  };
}

export function getFollowupOriginRouting(source: InternalFollowupRun) {
  return {
    originatingChannel: source.originatingChannel,
    originatingTo: source.originatingTo,
    originatingDeliveryTo: source.originatingDeliveryTo,
    originatingAccountId: source.originatingAccountId,
    originatingThreadId: source.originatingThreadId,
    originatingChatId: source.originatingChatId,
    originatingReplyToId: source.originatingReplyToId,
    originatingReplyToMode: source.originatingReplyToMode,
    originatingReplyThreading: source.originatingReplyThreading,
    originatingChatType: source.originatingChatType,
  };
}
