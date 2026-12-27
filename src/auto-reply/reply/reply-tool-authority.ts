import { stableStringify } from "@openclaw/normalization-core";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../../packages/gateway-protocol/src/client-info.js";
import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import {
  resolveConversationCapabilityPolicy,
  type ResolvedConversationCapabilityProfile,
} from "../../agents/conversation-capability-profile.js";
import { resolveConversationToolPolicies } from "../../agents/conversation-tool-policy-pipeline.js";
import {
  bindReplyToolAuthorityCallerRead,
  readReplyInputChannel,
  recordPreparedToolAuthorityRead,
  type PreparedQuestionCallerRead,
  type ReplyToolAuthorityCaller,
} from "../../agents/harness/host-private-capabilities.js";
import { imageCompletionSteeringOrigin } from "../../agents/image-completion-steering.js";
import { readOperatorModelPolicyMembership } from "../../agents/operator-model-policy.js";
import {
  captureRequesterOrigin,
  decodeRequesterOrigin,
  resolveRequesterPrincipalKey,
} from "../../agents/requester-origin.js";
import {
  resolveRunSessionSandboxGrant,
  resolveSandboxRuntimeStatus,
  type SandboxExecutionGrant,
} from "../../agents/sandbox/runtime-status.js";
import {
  prepareSessionCapabilityRead,
  type SessionCapabilityStore,
} from "../../agents/subagents/spawn/subagent-session-store.js";
import { isRuntimeToolAllowed, isToolAllowedByPolicies } from "../../agents/tool-policy-match.js";
import { readToolAllowlistIntersection } from "../../agents/tool-policy.js";
import type { SessionEntry } from "../../config/sessions.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { isMainGitContributorScope } from "../../config/sessions/session-entry-provenance.js";
import { withSessionEntriesFromStoresInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntryCohortReader } from "../../config/sessions/session-entry-read-runtime.types.js";
import {
  prepareGatewaySessionEntryReadOnlyInWorker,
  type GatewaySessionEntryReadPlan,
} from "../../gateway/session-utils-store-worker.js";
import { warnPluginSdkDeprecation } from "../../plugins/sdk-deprecation.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import { GATEWAY_OWNER_ONLY_CORE_TOOLS } from "../../security/dangerous-tools.js";
import { isRequesterWakeEventSource } from "../../sessions/input-provenance.js";
import type {
  ReplyToolAuthorityOverlay,
  ReplyToolAuthorityRequester,
  ReplyToolAuthorityRoute,
  ReplyToolAuthoritySnapshot,
} from "../../sessions/session-controller.contracts.js";
import {
  captureReplyMessageJoinObservation,
  type ReplyMessageJoinObservation,
} from "../../sessions/session-controller.message-join-observation.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { isDeliverableMessageChannel } from "../../utils/message-channel-normalize.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { getCommandOwnerAuthority } from "../command-owner-authority.js";
import { readTransferredRequesterProfile } from "../requester-profile.js";
import { MessageInjectionPolicyMismatchError } from "./message-injection-authority.js";
import {
  captureReplyToolAuthoritySession,
  retainReplyToolAuthorityClassification,
  withReplyToolAuthorityCohort,
  type CapturedReplyToolAuthoritySession,
} from "./reply-tool-authority-cohort.js";
import {
  assertIssuedOperatorAuthority,
  captureReplyToolAuthorityContinuation,
  projectReplyToolAuthorityInput,
} from "./reply-tool-authority-inbound.js";
import {
  captureMemoryReplyToolAuthoritySession,
  prepareMemoryReplyToolAuthorityCaller,
} from "./reply-tool-authority-memory.js";
import { captureReplyToolAuthorityInput } from "./reply-tool-authority-snapshot.js";
import type { ReplyToolAuthorityInput } from "./reply-tool-authority.types.js";

export { resolveInboundReplyToolAuthorityOverlay } from "./reply-tool-authority-inbound.js";

export function resolveReplyToolAuthorityContext(
  snapshot: ReplyToolAuthorityInput,
  route: ReplyToolAuthorityRoute | undefined,
  preparedSandbox: ReturnType<typeof resolveSandboxRuntimeStatus>,
  preparedSessionCapabilityStore?: SessionCapabilityStore,
) {
  const execution = snapshot.run;
  const provider = route?.provider ?? execution.provider;
  const model = route?.model ?? execution.model;
  const policy = resolveConversationCapabilityPolicy({
    requesterOrigin: execution.requesterOrigin,
    operatorAuthority: snapshot.operatorAuthority ?? null,
    config: execution.config,
    sessionId: execution.sessionId,
    sessionKey: execution.sessionKey,
    preparedSessionCapabilityStore,
    sandboxSessionKey: execution.runtimePolicySessionKey ?? execution.sessionKey,
    agentId: execution.agentId,
    agentAccountId: execution.agentAccountId,
    modelProvider: provider,
    modelId: model,
    messageProvider: execution.messageProvider,
    messageChannel: snapshot.originatingChannel,
    chatType: execution.chatType,
    conversationToolPolicy: execution.conversationToolPolicy,
    conversationId: execution.conversationId,
    messageThreadId: execution.messageThreadId,
    groupId: execution.groupId,
    groupChannel: execution.groupChannel,
    groupSpace: execution.groupSpace,
    spawnedBy: execution.spawnedBy,
    senderId: execution.senderId,
    senderName: execution.senderName,
    senderUsername: execution.senderUsername,
    senderE164: execution.senderE164,
    senderIsOwner: execution.senderIsOwner,
    workspaceDir: execution.workspaceDir,
    cwd: execution.cwd,
    sandboxToolPolicy: preparedSandbox.sandboxed ? preparedSandbox.toolPolicy : undefined,
    inputProvenance: execution.inputProvenance,
    trustedInternalHandoff: execution.trustedInternalHandoff,
    scheduledToolPolicy: execution.scheduledToolPolicy,
    runtimePluginToolGrant: execution.runtimePluginToolGrant,
  });
  return { provider, model, capabilityProfile: { policy } };
}

export function resolveReplyPersonalToolTargets(
  input: ReplyToolAuthorityInput,
  preparedProfile: Pick<ResolvedConversationCapabilityProfile, "policy">,
) {
  const target = input.run.gatewayUiCommandTarget;
  let policies: ReturnType<typeof resolveConversationToolPolicies> | undefined;
  const isAllowed = (toolName: string) => {
    if (input.disableTools === true || !isRuntimeToolAllowed(toolName, input.toolsAllow)) {
      return false;
    }
    policies ??= resolveConversationToolPolicies({ capabilityProfile: preparedProfile });
    return isToolAllowedByPolicies(toolName, [
      ...Object.values(policies),
      input.run.senderIsOwner === false ? { deny: [...GATEWAY_OWNER_ONLY_CORE_TOOLS] } : undefined,
    ]);
  };
  return {
    screenTarget:
      target &&
      hasGatewayClientCap(input.run.clientCaps, GATEWAY_CLIENT_CAPS.UI_COMMANDS) &&
      isAllowed("screen")
        ? target
        : undefined,
    themeProfileId: target?.profileId && isAllowed("theme") ? target.profileId : undefined,
  };
}

const operatorAuthorityIdentities = resolveGlobalSingleton(
  Symbol.for("openclaw.replyOperatorAuthorityIdentities"),
  () => ({ keys: new WeakMap<object, number>(), nextId: 1 }),
);

export function resolveReplyOperatorAuthorityKey(
  authority: AdmittedRunOperatorAuthority | undefined,
): string {
  if (!authority) {
    return "";
  }
  const identities = [authority.source ?? authority, authority.invocation].map((owner) => {
    if (!owner) {
      return null;
    }
    let identity = operatorAuthorityIdentities.keys.get(owner);
    if (identity === undefined) {
      identity = operatorAuthorityIdentities.nextId++;
      operatorAuthorityIdentities.keys.set(owner, identity);
    }
    return identity;
  });
  return JSON.stringify([
    authority.profileId,
    [...new Set(authority.scopes.map((scope) => scope.trim()).filter(Boolean))].toSorted(),
    ...identities,
  ]);
}

function resolveFollowupRunToolAuthorityFingerprint(
  snapshot: ReplyToolAuthorityInput,
  preparedContext: ReturnType<typeof resolveReplyToolAuthorityContext>,
): string {
  const execution = snapshot.run;
  const { provider, model, capabilityProfile } = preparedContext;
  const authority = snapshot.operatorAuthority;
  assertIssuedOperatorAuthority(authority);
  const { screenTarget, themeProfileId } = resolveReplyPersonalToolTargets(
    snapshot,
    capabilityProfile,
  );
  return sha256Hex(
    stableStringify({
      requesterPrincipalKey: resolveRequesterPrincipalKey({
        ...execution,
        messageChannel: snapshot.originatingChannel,
        operatorAuthority: authority,
      }),
      provider,
      model,
      policy: capabilityProfile.policy,
      gitContributorProfileId: isMainGitContributorScope({
        agentId: execution.agentId ?? parseAgentSessionKey(execution.sessionKey)?.agentId ?? "main",
        config: execution.config ?? {},
        sessionKey: execution.sessionKey ?? "",
      })
        ? execution.gitContributorProfileId
        : undefined,
      operatorAuthority: authority
        ? {
            scopes: [...new Set(authority.scopes)].toSorted(),
            rolePolicy: authority.rolePolicy,
            gatewayAccessGrant:
              authority.gatewayAccessGrant === undefined
                ? resolveReplyOperatorAuthorityKey(authority)
                : authority.gatewayAccessGrant,
            modelPolicy:
              readOperatorModelPolicyMembership(authority.modelPolicy) ??
              resolveReplyOperatorAuthorityKey(authority),
          }
        : undefined,
      toolsAllow: snapshot.toolsAllow,
      toolsAllowIntersection: snapshot.toolsAllow
        ? readToolAllowlistIntersection(snapshot.toolsAllow)
        : undefined,
      disableTools: snapshot.disableTools === true,
      sessionFile: execution.sessionFile,
      agentDir: execution.agentDir,
      workspaceDir: execution.workspaceDir,
      cwd: execution.cwd,
      permissionMode: execution.permissionMode,
      toolOverrides: execution.toolOverrides,
      execOverrides: execution.execOverrides,
      elevatedLevel: execution.elevatedLevel,
      bashElevated: execution.bashElevated,
      traceAuthorized: execution.traceAuthorized === true,
      authProfile:
        execution.authProfileIdSource === "auto"
          ? { source: "auto" }
          : { id: execution.authProfileId },
      clientCaps: [...new Set(execution.clientCaps ?? [])].toSorted(),
      gatewayUiCommandTarget:
        authority && screenTarget?.profileId === authority.profileId
          ? { ownProfile: true }
          : screenTarget,
      themeProfileId:
        authority && themeProfileId === authority.profileId ? { ownProfile: true } : themeProfileId,
      toolBindings: execution.toolBindings,
    }),
  );
}

export async function prepareFollowupRunToolAuthorityFingerprint(
  snapshot: ReplyToolAuthorityInput,
  route?: ReplyToolAuthorityRoute,
  assertCurrent: () => void = () => {},
) {
  const owner = prepareReplyToolAuthority(snapshot);
  try {
    await owner.fingerprintAsync(route);
    assertCurrent();
    return {
      read: () => {
        assertCurrent();
        return owner.fingerprint(route);
      },
      release: owner.close,
    };
  } catch (error) {
    owner.close();
    throw error;
  }
}

export type ReplyToolAuthorityNarrow = (
  input: ReplyToolAuthorityInput,
  sandbox: ReturnType<typeof resolveSandboxRuntimeStatus>,
) => ReplyToolAuthorityInput;

function resolvePreparedReplyToolAuthorityFingerprint(
  input: ReplyToolAuthorityInput,
  route: ReplyToolAuthorityRoute | undefined,
  entry: SessionEntry | undefined,
  narrow?: ReplyToolAuthorityNarrow,
  preparedSessionCapabilityStore?: SessionCapabilityStore,
  grant?: SandboxExecutionGrant,
) {
  const sandbox = resolveSandboxRuntimeStatus({
    cfg: input.run.config,
    agentId: input.run.agentId,
    sessionKey: input.run.sessionKey,
    classificationSessionKey: input.run.runtimePolicySessionKey ?? input.run.sessionKey,
    preparedSessionEntry: entry ?? null,
    grant,
  });
  const preparedInput = narrow?.(input, sandbox) ?? input;
  return resolveFollowupRunToolAuthorityFingerprint(
    preparedInput,
    resolveReplyToolAuthorityContext(preparedInput, route, sandbox, preparedSessionCapabilityStore),
  );
}

export function prepareReplyRunToolAuthority(
  input: ReplyToolAuthorityInput,
  sessionEntry: SessionEntry | undefined,
  resolveReader?: () => SessionEntryCohortReader | undefined,
) {
  return prepareReplyToolAuthority(
    input,
    undefined,
    resolveReader,
    captureReplyMessageJoinObservation({ run: input.run, sessionEntry }),
  );
}

export function prepareReplyToolAuthority(
  run: ReplyToolAuthorityInput,
  narrow?: ReplyToolAuthorityNarrow,
  resolveReader?: () => SessionEntryCohortReader | undefined,
  joinObservation?: ReplyMessageJoinObservation,
): ReplyToolAuthoritySnapshot &
  Required<
    Pick<
      ReplyToolAuthoritySnapshot,
      "fingerprintAsync" | "projectAsync" | "projectRequester" | "projectRequesterAsync" | "close"
    >
  > {
  const capturedJoinObservation = joinObservation ? structuredClone(joinObservation) : undefined;
  const channelOwner = getCommandOwnerAuthority(run.run);
  const inputChannel = readReplyInputChannel(run.run);
  const snapshot = captureReplyToolAuthorityInput(run);
  const internalSource =
    snapshot.run.inputProvenance?.kind === "internal_system"
      ? snapshot.run.inputProvenance.sourceTool
      : undefined;
  const conversationId = snapshot.run.conversationId?.trim();
  const channelConversationId = isInternalMessageChannel(
    snapshot.run.messageProvider ?? snapshot.originatingChannel,
  )
    ? undefined
    : conversationId;
  const rawInternalEventExecution: unknown =
    isRequesterWakeEventSource(internalSource) &&
    (!conversationId || channelConversationId) &&
    "internalEventExecution" in run.run
      ? Reflect.get(run.run, "internalEventExecution")
      : undefined;
  const decodedWakeOrigin = isRecord(rawInternalEventExecution)
    ? decodeRequesterOrigin(rawInternalEventExecution.requesterOrigin)
    : undefined;
  const imageOrigin =
    snapshot.disableTools || snapshot.toolsAllow || snapshot.run.scheduledToolPolicy
      ? undefined
      : imageCompletionSteeringOrigin(snapshot.run);
  const eventRequesterOrigin = decodedWakeOrigin?.conversationId?.trim()
    ? decodedWakeOrigin
    : undefined;
  const wakeRequesterOrigin = imageOrigin ?? eventRequesterOrigin;
  // A completion restores its requester's conversation so the turn resolves that conversation's
  // policy. The restored ID never makes the turn open to that conversation's participants.
  const restoredConversation =
    channelConversationId !== undefined &&
    (eventRequesterOrigin !== undefined || internalSource === "exec" || internalSource === "node");
  const wakeSteerEligible =
    imageOrigin ||
    (eventRequesterOrigin &&
      (!conversationId || conversationId === eventRequesterOrigin.conversationId?.trim()) &&
      isRecord(rawInternalEventExecution) &&
      rawInternalEventExecution.requesterSteerEligible === true)
      ? (true as const)
      : undefined;
  const requesterPrincipalKey = resolveRequesterPrincipalKey({
    ...snapshot.run,
    messageChannel: snapshot.originatingChannel,
    operatorAuthority: snapshot.operatorAuthority,
  });
  const directRequester = readTransferredRequesterProfile(run);
  const selectedProfileId = snapshot.run.requesterOrigin
    ? snapshot.run.requesterOrigin.operatorProfileId
    : (snapshot.operatorAuthority?.profileId ?? snapshot.run.operatorProfileId);
  const requesterProfileId =
    (!snapshot.run.inputProvenance || snapshot.run.inputProvenance.kind === "external_user") &&
    (!selectedProfileId || selectedProfileId === directRequester?.id)
      ? directRequester?.id
      : undefined;
  const projectInput = (caller?: ReplyToolAuthorityCaller, preserveIncumbentAuthority = false) =>
    projectReplyToolAuthorityInput(
      snapshot,
      caller,
      requesterPrincipalKey,
      preserveIncumbentAuthority,
      Boolean(wakeRequesterOrigin),
      restoredConversation,
    );
  const env = { ...process.env };
  const sessionKey = snapshot.run.runtimePolicySessionKey ?? snapshot.run.sessionKey;
  const agentId = sessionKey
    ? resolveSessionAgentId({
        config: snapshot.run.config,
        sessionKey,
        fallbackAgentId: sessionKey === snapshot.run.sessionKey ? snapshot.run.agentId : undefined,
      })
    : undefined;
  const configuredStore = snapshot.run.config?.session?.store;
  const memory = captureMemoryReplyToolAuthoritySession(
    {
      sessionKey,
      agentId,
      storePath: configuredStore
        ? resolveSessionStorePathCore(configuredStore, { agentId, env })
        : undefined,
    },
    () => assertIssuedOperatorAuthority(snapshot.operatorAuthority),
  );
  const readMemoryEntry = memory?.readEntry;
  const memoryCapabilities = memory?.capabilities;
  let captured: CapturedReplyToolAuthoritySession | undefined;
  let capturedReadPlan: GatewaySessionEntryReadPlan | undefined;
  let grantRead: { grant?: SandboxExecutionGrant } | undefined;
  const releases = new Set<() => void>();
  let closed = false;
  const assertOpen = () => {
    if (closed) {
      throw new Error("Reply tool authority is closed");
    }
    assertIssuedOperatorAuthority(snapshot.operatorAuthority);
  };
  const close = () => {
    closed = true;
    for (const release of releases) {
      release();
    }
    releases.clear();
  };
  const retainEntry = (entry: SessionEntry | undefined) => {
    const predicate = memory
      ? undefined
      : retainReplyToolAuthorityClassification(captured, entry, assertOpen);
    if (!predicate) {
      return undefined;
    }
    const release = () => {
      predicate.release();
      releases.delete(release);
    };
    releases.add(release);
    return { assertCurrent: predicate.assertCurrent, release };
  };
  const prepareEntry = async (
    input: ReplyToolAuthorityInput,
    route: ReplyToolAuthorityRoute | undefined,
    entry: SessionEntry | undefined,
  ) => {
    assertOpen();
    if (
      captured &&
      (entry?.sessionId !== captured.sessionId ||
        entry?.lifecycleRevision !== captured.lifecycleRevision)
    ) {
      throw new Error("Tool authority classification source changed");
    }
    const assertEntry = retainEntry(entry);
    let selectedInput = input;
    let selectedRoute = route;
    const prepared = await prepareSessionCapabilityRead(() => {
      assertOpen();
      capturedReadPlan?.assertCurrent();
      assertEntry?.assertCurrent();
      return resolvePreparedReplyToolAuthorityFingerprint(
        selectedInput,
        selectedRoute,
        readMemoryEntry ? readMemoryEntry() : entry,
        narrow,
        memoryCapabilities,
        grantRead?.grant,
      );
    }).catch((error: unknown) => {
      assertEntry?.release();
      throw error;
    });
    try {
      await capturedReadPlan?.revalidate();
    } catch (error) {
      prepared.release();
      assertEntry?.release();
      throw error;
    }
    releases.add(prepared.release);
    return {
      read: prepared.read,
      evaluate(nextInput: ReplyToolAuthorityInput, nextRoute: ReplyToolAuthorityRoute | undefined) {
        assertOpen();
        capturedReadPlan?.assertLegacyCurrent();
        selectedInput = nextInput;
        selectedRoute = nextRoute;
        return prepared.read();
      },
    };
  };
  const prepareFresh = async (input: ReplyToolAuthorityInput, route?: ReplyToolAuthorityRoute) => {
    assertOpen();
    assertIssuedOperatorAuthority(input.operatorAuthority);
    let entry: SessionEntry | undefined;
    if (readMemoryEntry) {
      entry = readMemoryEntry();
    } else if (capturedReadPlan) {
      entry = await withSessionEntriesFromStoresInWorker(capturedReadPlan.reads, (reads) =>
        capturedReadPlan!.selectPrepared(reads),
      );
    } else if (sessionKey) {
      const preparedLookup = await prepareGatewaySessionEntryReadOnlyInWorker({
        cfg: snapshot.run.config ?? {},
        key: sessionKey,
        agentId,
        env,
        assertActive: assertOpen,
      });
      entry = preparedLookup.loaded.entry;
      captured ??= captureReplyToolAuthoritySession(preparedLookup.loaded);
      capturedReadPlan ??= preparedLookup.readPlan;
    }
    return prepareEntry(input, route, entry);
  };
  const readGrant = async () =>
    (grantRead ??= {
      grant: await resolveRunSessionSandboxGrant(
        {
          cfg: snapshot.run.config,
          agentId: snapshot.run.agentId,
          sessionKey: snapshot.run.sessionKey,
          classificationSessionKey: sessionKey,
        },
        { env, cwd: process.cwd(), assertCurrent: assertOpen },
      ),
    }).grant;
  const prepare = async (input: ReplyToolAuthorityInput, route?: ReplyToolAuthorityRoute) => {
    await readGrant();
    return memory
      ? prepareFresh(input, route)
      : withReplyToolAuthorityCohort({
          reader: resolveReader?.(),
          original: captured,
          readPlan: capturedReadPlan,
          env,
          assertCurrent: assertOpen,
          prepare: () => prepareFresh(input, route),
          consume: (entry) => prepareEntry(input, route, entry),
        });
  };
  type PreparedFingerprint = Awaited<ReturnType<typeof prepare>>;
  let fingerprintRead: PreparedFingerprint | undefined;
  let projectionRead: PreparedFingerprint | undefined;
  const projectAsync = async (
    caller: ReplyToolAuthorityOverlay | ReplyToolAuthorityRequester,
    route: ReplyToolAuthorityRoute,
  ) => {
    const prepared = await prepare(projectInput(caller), route);
    if (!("requesterOrigin" in caller)) {
      assertIssuedOperatorAuthority(caller.operatorAuthority);
    }
    projectionRead = prepared;
    return prepared.read();
  };
  const project = (
    caller: ReplyToolAuthorityOverlay | ReplyToolAuthorityRequester,
    route: ReplyToolAuthorityRoute,
  ) => {
    const prepared = projectionRead ?? fingerprintRead;
    if (!prepared) {
      throw new Error("Reply tool authority requires asynchronous preparation");
    }
    return prepared.evaluate(projectInput(caller), route);
  };
  const result = {
    close,
    requesterPrincipalKey,
    questionAnswerPrincipalKey:
      inputChannel &&
      isDeliverableMessageChannel(inputChannel) &&
      snapshot.run.config?.messages?.queue?.allowCollaborativeSteering === false
        ? (requesterPrincipalKey ?? null)
        : undefined,
    personalToolOwner: {
      operatorAuthority: snapshot.operatorAuthority,
      requesterOrigin: captureRequesterOrigin({
        ...snapshot.run,
        messageChannel: snapshot.originatingChannel,
        operatorProfileId: snapshot.operatorAuthority?.profileId,
      }),
      senderId: snapshot.run.senderId,
      senderName: snapshot.run.senderName,
      gatewayUiCommandTarget: snapshot.run.gatewayUiCommandTarget,
    },
    requestedRoute: Object.freeze({ provider: snapshot.run.provider, model: snapshot.run.model }),
    fingerprint: (route?: ReplyToolAuthorityRoute) => {
      warnPluginSdkDeprecation({
        family: "reply-tool-authority-sync-preparation",
        method: "ReplyToolAuthoritySnapshot.fingerprint",
        replacement: "await fingerprintAsync()",
      });
      if (!fingerprintRead) {
        throw new Error("Reply tool authority requires asynchronous preparation");
      }
      return fingerprintRead.evaluate(snapshot, route);
    },
    fingerprintAsync: async (route?: ReplyToolAuthorityRoute) => {
      const prepared = await prepare(snapshot, route);
      fingerprintRead = prepared;
      return prepared.read();
    },
    projectAsync,
    project(overlay: ReplyToolAuthorityOverlay, route: ReplyToolAuthorityRoute) {
      warnPluginSdkDeprecation({
        family: "reply-tool-authority-sync-preparation",
        method: "ReplyToolAuthoritySnapshot.project",
        replacement: "await projectAsync()",
      });
      return project(overlay, route);
    },
    projectRequesterAsync: projectAsync,
    projectRequester: project,
  };
  bindReplyToolAuthorityCallerRead(result.projectAsync, (caller, expected, route, assertActive) => {
    const {
      continuationKind,
      allowPendingUserInputAnswer,
      assertCurrent: assertContinuationCurrent,
    } = captureReplyToolAuthorityContinuation({
      snapshot,
      caller,
      requesterPrincipalKey,
      requesterProfileId,
      channelOwner,
      inputChannel,
      wakeRequesterOrigin,
      wakeSteerEligible,
    });
    const assertCurrent = () => {
      assertActive();
      assertOpen();
      assertContinuationCurrent();
    };
    assertCurrent();
    return {
      assertCurrent,
      continuationKind,
      allowPendingUserInputAnswer,
      joinObservation: capturedJoinObservation,
      prepare: async () => {
        const projected = projectInput(caller, continuationKind !== undefined);
        const policyInputs = projected === snapshot ? [snapshot] : [snapshot, projected];
        const callerModelPolicy =
          caller && "kind" in caller && !continuationKind
            ? caller.caller.operatorAuthority?.modelPolicy
            : undefined;
        const assertCallerCurrent = () => {
          assertCurrent();
          const participant = caller && "kind" in caller ? caller.caller : caller;
          if (participant && !("requesterOrigin" in participant)) {
            assertIssuedOperatorAuthority(participant.operatorAuthority);
          }
          if (callerModelPolicy && (!route || !callerModelPolicy.allows(route))) {
            throw new MessageInjectionPolicyMismatchError(
              "tool_authority_mismatch",
              "The caller's model policy does not allow the active route",
            );
          }
        };
        const grant = await readGrant();
        assertCallerCurrent();
        if (readMemoryEntry) {
          const policy = await prepareSessionCapabilityRead(() => {
            assertCallerCurrent();
            if (
              !policyInputs.every(
                (input) =>
                  resolvePreparedReplyToolAuthorityFingerprint(
                    input,
                    route,
                    readMemoryEntry(),
                    undefined,
                    memoryCapabilities,
                    grant,
                  ) === expected,
              )
            ) {
              throw new MessageInjectionPolicyMismatchError("tool_authority_mismatch");
            }
            return true;
          });
          releases.add(policy.release);
          const prepared = prepareMemoryReplyToolAuthorityCaller(
            readMemoryEntry,
            assertActive,
            () => policy.read(),
          );
          recordPreparedToolAuthorityRead({
            ...prepared,
            assertLegacyCurrent: () => prepared.assertPrepared([]),
          });
          return prepared;
        }
        if (!captured) {
          await prepare(snapshot, route);
        }
        assertActive();
        const original = captured;
        const plan = capturedReadPlan;
        if (original && !plan) {
          throw new Error("Tool authority classification source is unavailable");
        }
        const assertSources = () => {
          assertActive();
          assertCallerCurrent();
          plan?.assertCurrent();
        };
        const assertEntry = (entry: SessionEntry | undefined) => {
          assertSources();
          if (
            original &&
            (entry?.sessionId !== original.sessionId ||
              entry?.lifecycleRevision !== original.lifecycleRevision)
          ) {
            throw new Error(
              "Tool authority classification session changed (caller session identity)",
            );
          }
          for (const input of policyInputs) {
            if (
              resolvePreparedReplyToolAuthorityFingerprint(
                input,
                route,
                entry,
                narrow,
                undefined,
                grant,
              ) !== expected
            ) {
              throw new MessageInjectionPolicyMismatchError("tool_authority_mismatch");
            }
          }
          assertSources();
        };
        const reads = plan?.reads ?? [];
        let currentEntry: SessionEntry | undefined;
        let receipt: ReturnType<typeof retainEntry> | undefined;
        const installCurrent = (
          currentReads: Parameters<PreparedQuestionCallerRead["assertPrepared"]>[0],
        ) => {
          assertSources();
          currentEntry = plan?.selectPrepared(currentReads);
          receipt?.release();
          receipt = retainEntry(currentEntry);
        };
        await withSessionEntriesFromStoresInWorker(reads, installCurrent);
        const policy = await prepareSessionCapabilityRead(() => {
          receipt?.assertCurrent();
          assertEntry(currentEntry);
        });
        releases.add(policy.release);
        const assertPrepared: PreparedQuestionCallerRead["assertPrepared"] = (currentReads) => {
          installCurrent(currentReads);
          policy.read();
        };
        const assertLegacyCurrent = () => {
          assertCallerCurrent();
          plan?.assertLegacyCurrent();
          policy.read();
        };
        const prepared: PreparedQuestionCallerRead = {
          reads,
          assertPrepared,
          assertLegacyCurrent,
          prepareCurrent: () => withSessionEntriesFromStoresInWorker(reads, assertPrepared),
          retainCurrent() {
            policy.read();
            return { assertCurrent: policy.read, release() {} };
          },
        };
        recordPreparedToolAuthorityRead({
          ...prepared,
          assertLegacyCurrent,
        });
        return prepared;
      },
    };
  });
  return result;
}
