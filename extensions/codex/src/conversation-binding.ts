import { embeddedAgentLog, formatErrorMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { PluginHookInboundClaimEvent } from "openclaw/plugin-sdk/plugin-entry";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import {
  CODEX_APP_SERVER_UNSUBSCRIBE_TIMEOUT_MS,
  closeCodexStartupClientBestEffort,
  interruptCodexTurnAndWaitBestEffort,
  retireUnsafeCodexTurnClientBestEffort,
  unsubscribeCodexThreadBestEffort,
} from "./app-server/attempt-client-cleanup.js";
import { hasQuotaReserve } from "./app-server/auth-profile-selection.js";
import {
  normalizeCodexAppServerBindingModelProvider,
  resolveCodexAppServerAuthProfileIdForAgent,
  resolveModelBackedReviewerPolicyProvider,
} from "./app-server/auth-profile.js";
import {
  consumeCodexAppServerLiveThread,
  isCodexAppServerClientRuntimeLive,
} from "./app-server/client-runtime.js";
import type { CodexAppServerLiveThreadOwnership } from "./app-server/client-thread-owner.js";
import {
  isCodexAppServerIndeterminateRequestCancellationError,
  isCodexAppServerOverloadError,
  type CodexAppServerClient,
} from "./app-server/client.js";
import { codexSandboxPolicyForTurn } from "./app-server/config.js";
import {
  assertCodexThreadAcceptsDirectInput,
  assertCodexThreadStartResponse,
  CodexThreadDirectInputError,
} from "./app-server/protocol-validators.js";
import type { CodexTurnStartResponse } from "./app-server/protocol.js";
import {
  applyCodexThreadGoalsPolicy,
  codexQuotaReserveThreadConfig,
  recordCodexThreadGoalsPolicy,
} from "./app-server/quota-reserve-gate.js";
import { CodexAppServerRpcError, isCodexThreadReadMissingError } from "./app-server/rpc-error.js";
import { assertNativeConversationApprovalPolicySupported } from "./app-server/sandbox-guard.js";
import {
  assertCodexBindingMayBeReplaced,
  type CodexAppServerBindingStore,
  type CodexAppServerThreadBinding,
} from "./app-server/session-binding.js";
import {
  getLeasedSharedCodexAppServerClient,
  releaseCodexAppServerClientLease,
  withCodexAppServerClientRequestScope,
  type CodexAppServerClientLease,
  type CodexAppServerClientOptions,
} from "./app-server/shared-client.js";
import {
  CODEX_NATIVE_PERSONALITY_NONE,
  resolveCodexAppServerRequestModelSelection,
} from "./app-server/thread-model-selection.js";
import {
  isSameCodexAppServerThreadOwner,
  releaseCodexAppServerBindingSubscription,
  retainCodexAppServerBindingSubscription,
  withExclusiveCodexAppServerThread,
} from "./app-server/thread-ownership.js";
import { resumeCodexAppServerThread } from "./app-server/thread-resume.js";
import {
  getCodexAppServerTurnRouter,
  type CodexThreadRouteReservation,
} from "./app-server/turn-router.js";
import type { CodexAppServerConversationBindingData } from "./conversation-binding-data.js";
import {
  buildConversationThreadRequestForClient,
  CODEX_CONVERSATION_THREAD_DEVELOPER_INSTRUCTIONS,
  prepareCodexConversationBinding,
  resolveConversationAppServerRuntime,
  resolveConversationAuthProfileId,
  type CodexConversationConfig,
} from "./conversation-binding-preparation.js";
import {
  buildCodexConversationAgentLookup,
  trackCodexConversationActiveTurn,
} from "./conversation-control.js";
import {
  CodexConversationTurnTimeoutError,
  createCodexConversationTurnCollector,
} from "./conversation-turn-collector.js";
import { buildCodexConversationTurnInput } from "./conversation-turn-input.js";

const DEFAULT_BOUND_TURN_TIMEOUT_MS = 20 * 60_000;

class CodexConversationUnloadedThreadError extends Error {
  constructor(
    readonly threadId: string,
    cause: CodexAppServerRpcError,
  ) {
    super(cause.message, { cause });
  }
}

async function runBoundTurn(params: {
  bindingStore: CodexAppServerBindingStore;
  data: CodexAppServerConversationBindingData;
  prompt: string;
  event: PluginHookInboundClaimEvent;
  pluginConfig?: unknown;
  config?: CodexConversationConfig;
  sessionKey?: string;
  incognito: boolean;
  timeoutMs?: number;
  resumeThreadId?: string;
}): Promise<ReplyPayload> {
  const agentLookup = buildCodexConversationAgentLookup({
    agentDir: params.data.agentDir,
    config: params.config,
  });
  const identity = { kind: "conversation" as const, bindingId: params.data.bindingId };
  const binding = await params.bindingStore.readAsync(identity);
  if (!binding?.threadId) {
    throw new Error("bound Codex conversation has no thread binding");
  }
  if (params.resumeThreadId && binding.threadId !== params.resumeThreadId) {
    throw new Error(
      "Codex conversation binding changed before recovery; review it before resending.",
    );
  }
  return await withExclusiveCodexAppServerThread({
    bindingStore: params.bindingStore,
    identity,
    threadId: binding.threadId,
    run: async () => {
      const current = await params.bindingStore.readAsync(identity);
      if (!isSameCodexAppServerThreadOwner(current, binding)) {
        throw new Error("Codex conversation binding changed before its turn.");
      }
      assertCodexBindingMayBeReplaced(binding, "running a conversation-bound Codex thread");
      let threadId = binding.threadId;
      const requestedWorkspaceDir = binding.cwd || params.data.workspaceDir;
      const authProfileId = await resolveConversationAuthProfileId({
        authProfileId: binding.authProfileId,
        source: params.data.source,
        ...agentLookup,
      });
      const reviewerModelProvider = await resolveModelBackedReviewerPolicyProvider({
        authProfileId,
        modelProvider: binding.modelProvider,
        ...agentLookup,
      });
      const {
        runtime,
        workspaceDir,
        assertCurrent,
        release,
        source,
        incognito: sourceIncognito,
      } = await resolveConversationAppServerRuntime({
        pluginConfig: params.pluginConfig,
        config: params.config,
        agentId: params.data.source?.agentId ?? params.data.agentId,
        sessionKey: params.data.legacyBinding ? params.sessionKey : params.data.source?.sessionKey,
        source: params.data.source,
        workspaceDir: requestedWorkspaceDir,
        modelProvider: reviewerModelProvider,
        model: binding.model,
        agentDir: params.data.agentDir,
      });
      using _ = { [Symbol.dispose]: release };
      const incognito = sourceIncognito ?? params.incognito;
      const { sessionRoot, approvalPolicy, sandbox } = runtime;
      const permissionProfile = runtime.networkProxy?.profileName;
      const networkProxyConfigFingerprint = runtime.networkProxy?.configFingerprint;
      const networkProxyBindingChanged =
        binding.networkProxyProfileName !== permissionProfile ||
        binding.networkProxyConfigFingerprint !== networkProxyConfigFingerprint;
      if (params.resumeThreadId && networkProxyBindingChanged) {
        throw new Error(
          "Codex conversation policy changed before recovery; rebind the conversation and resend your message.",
        );
      }
      const serviceTier = binding.serviceTier ?? runtime.serviceTier;
      let useStickyNetworkProfile = permissionProfile !== undefined && !networkProxyBindingChanged;
      assertNativeConversationApprovalPolicySupported(runtime);
      const modelSelection = binding.model
        ? await resolveCodexAppServerRequestModelSelection({
            model: binding.model,
            modelProvider: binding.modelProvider,
            authProfileId,
            ...agentLookup,
          })
        : undefined;
      const threadRequestRuntime = {
        runtime,
        workspaceDir,
        assertCurrent,
        source,
        incognito,
        ...modelSelection,
      };

      // Resolve once, so the goal policy is derived from the account the client signs in with.
      const clientAuthProfileId =
        authProfileId ??
        (hasQuotaReserve(agentLookup.config) && runtime.start.homeScope !== "user"
          ? await resolveCodexAppServerAuthProfileIdForAgent({
              ...agentLookup,
              enforceQuotaReserve: true,
            })
          : undefined);
      const clientOptions = {
        assertCurrentAsync: assertCurrent,
        startOptions: runtime.start,
        timeoutMs: runtime.requestTimeoutMs,
        authProfileId: clientAuthProfileId,
        ...agentLookup,
      } satisfies CodexAppServerClientOptions;
      const quotaReserveConfig = await codexQuotaReserveThreadConfig({
        authProfileId: runtime.start.homeScope === "user" ? null : (clientAuthProfileId ?? null),
        config: agentLookup.config,
        agentDir: agentLookup.agentDir,
        session: params.data.source,
      });
      const client = await getLeasedSharedCodexAppServerClient(clientOptions);
      const clientLease: CodexAppServerClientLease = { client };
      let activeTurnId: string | undefined;
      let activeTurnCleanup: () => void = () => undefined;
      let isolatedSubscriptionClient: CodexAppServerClient | undefined;
      let turnRoute: CodexThreadRouteReservation | undefined;
      let liveThreadOwnership:
        | {
            client: CodexAppServerClient;
            threadId: string;
            ownership: CodexAppServerLiveThreadOwnership;
          }
        | undefined;
      let ownsNativeSubscription = false;
      let threadGoalsOff = quotaReserveConfig !== undefined;
      let turnSucceeded = false;
      const withCurrent = async (write: () => void) => {
        await assertCurrent();
        write();
      };
      const assertResumeInputAllowed = async () => {
        const { thread } = await client.request(
          "thread/read",
          { threadId, includeTurns: false },
          { timeoutMs: runtime.requestTimeoutMs, withCurrent },
        );
        assertCodexThreadAcceptsDirectInput(thread);
      };
      try {
        if (!networkProxyBindingChanged && binding.clientId !== client.getInstanceId()) {
          await assertResumeInputAllowed();
        }
        if (!incognito && isCodexAppServerClientRuntimeLive(client)) {
          const ownership = await consumeCodexAppServerLiveThread(client, threadId);
          const policy = await applyCodexThreadGoalsPolicy({
            client,
            threadId,
            goalsOff: threadGoalsOff,
            ownership,
            start: runtime.start,
            timeoutMs: runtime.requestTimeoutMs,
          });
          threadGoalsOff = policy.goalsOff;
          if (ownership && !policy.released) {
            liveThreadOwnership = { client, threadId, ownership };
            ownsNativeSubscription = true;
          }
        } else if (quotaReserveConfig) {
          // An in-memory thread cannot be unloaded, so it must already have goals off.
          await applyCodexThreadGoalsPolicy({
            client,
            threadId,
            goalsOff: true,
            start: runtime.start,
            timeoutMs: runtime.requestTimeoutMs,
          });
        }
        if (
          params.resumeThreadId ||
          networkProxyBindingChanged ||
          binding.clientId !== client.getInstanceId() ||
          (isCodexAppServerClientRuntimeLive(client) && !incognito && !liveThreadOwnership)
        ) {
          if (!networkProxyBindingChanged && binding.clientId === client.getInstanceId()) {
            await assertResumeInputAllowed();
          }
          const result = await withCodexAppServerClientRequestScope({
            lease: clientLease,
            options: clientOptions,
            run: async (requestClient, connectionRequestOptions) => {
              const requestOptions = () => {
                const options = connectionRequestOptions();
                return {
                  ...options,
                  withCurrent: async (write: () => void) => {
                    await assertCurrent();
                    write();
                  },
                };
              };
              const threadRequest = await buildConversationThreadRequestForClient(
                requestClient,
                {
                  ...threadRequestRuntime,
                  quotaReserveConfig,
                },
                serviceTier,
                requestOptions,
              );
              if (networkProxyBindingChanged) {
                return await requestClient.request(
                  "thread/start",
                  {
                    ...threadRequest,
                    developerInstructions: CODEX_CONVERSATION_THREAD_DEVELOPER_INSTRUCTIONS,
                    experimentalRawEvents: true,
                    ...(incognito ? { ephemeral: true } : {}),
                  },
                  requestOptions(),
                );
              }
              return await resumeCodexAppServerThread({
                client: requestClient,
                onSubscriptionReleased: () => {
                  isolatedSubscriptionClient = requestClient;
                },
                abandonClient: async () => {
                  await closeCodexStartupClientBestEffort(requestClient);
                  isolatedSubscriptionClient = requestClient;
                },
                request: { threadId, ...threadRequest },
                requestResume: (request) =>
                  requestClient.request("thread/resume", request, requestOptions()),
              });
            },
          });
          const response = networkProxyBindingChanged
            ? assertCodexThreadStartResponse(result)
            : result;
          threadId = response.thread.id;
          ownsNativeSubscription = true;
          recordCodexThreadGoalsPolicy(client, threadId, threadGoalsOff);
          assertCodexThreadAcceptsDirectInput(response.thread);
          if (
            networkProxyBindingChanged &&
            liveThreadOwnership &&
            (liveThreadOwnership.threadId !== threadId || liveThreadOwnership.client !== client)
          ) {
            const previousOwnership = liveThreadOwnership;
            try {
              await previousOwnership.ownership.release(previousOwnership.threadId);
            } catch (error) {
              const restored =
                isCodexAppServerClientRuntimeLive(previousOwnership.client) &&
                (await retainCodexAppServerBindingSubscription(
                  previousOwnership.client,
                  previousOwnership.threadId,
                  previousOwnership.ownership,
                ).catch(() => false));
              if (!restored) {
                await closeCodexStartupClientBestEffort(previousOwnership.client);
              }
              liveThreadOwnership = undefined;
              throw error;
            }
            liveThreadOwnership = undefined;
          } else if (
            networkProxyBindingChanged
              ? binding.threadId !== threadId
              : !isSameCodexAppServerThreadOwner(binding, {
                  threadId,
                  clientId: client.getInstanceId(),
                })
          ) {
            await releaseCodexAppServerBindingSubscription(binding, {
              withCurrent,
              retainedClientId: client.getInstanceId(),
            });
          }
          const patch = {
            ...(incognito ? { conversationIncognito: true } : {}),
            clientId: client.getInstanceId(),
            ...(authProfileId !== binding.authProfileId ? { authProfileId } : {}),
            cwd: response.thread.cwd ?? (networkProxyBindingChanged ? workspaceDir : binding.cwd),
            model: response.model ?? modelSelection?.model ?? binding.model,
            reasoningEffort: response.reasoningEffort,
            modelProvider: await normalizeCodexAppServerBindingModelProvider({
              authProfileId,
              modelProvider:
                response.modelProvider ?? modelSelection?.modelProvider ?? binding.modelProvider,
              ...agentLookup,
            }),
          } satisfies Partial<CodexAppServerThreadBinding>;
          const committed = await params.bindingStore.mutate(
            identity,
            networkProxyBindingChanged
              ? {
                  kind: "set",
                  binding: {
                    threadId,
                    ...patch,
                    authProfileId,
                    serviceTier: serviceTier ?? undefined,
                    networkProxyProfileName: runtime.networkProxy?.profileName,
                    networkProxyConfigFingerprint: runtime.networkProxy?.configFingerprint,
                    conversationStartId: binding.conversationStartId,
                    conversationSourceTransferComplete: binding.conversationSourceTransferComplete,
                    historyCoveredThrough: binding.historyCoveredThrough,
                  },
                }
              : { kind: "patch", threadId: binding.threadId, patch },
            source,
          );
          if (!committed) {
            throw new Error(
              networkProxyBindingChanged
                ? "Codex conversation binding changed while rotating its thread."
                : "Codex conversation binding changed while resuming on a new client.",
            );
          }
          if (networkProxyBindingChanged) {
            useStickyNetworkProfile = runtime.networkProxy !== undefined;
          }
        } else if (incognito && !binding.conversationIncognito) {
          const recorded = await params.bindingStore.mutate(
            identity,
            { kind: "patch", threadId, patch: { conversationIncognito: true } },
            source,
          );
          if (!recorded) {
            throw new Error(
              "Codex conversation binding changed while recording its source lifecycle.",
            );
          }
        }
        const turnCollector = createCodexConversationTurnCollector(threadId);
        turnRoute = getCodexAppServerTurnRouter(client).reserveThread({
          threadId,
          onNotification: turnCollector.handleNotification,
        });
        turnRoute.armTurn();
        const response: CodexTurnStartResponse = await client
          .request(
            "turn/start",
            {
              threadId,
              input: buildCodexConversationTurnInput({
                prompt: params.prompt,
                event: params.event,
              }),
              cwd: workspaceDir,
              ...(sessionRoot ? { runtimeWorkspaceRoots: [sessionRoot] } : {}),
              approvalPolicy,
              approvalsReviewer: runtime.approvalsReviewer,
              ...(useStickyNetworkProfile
                ? {}
                : {
                    sandboxPolicy: codexSandboxPolicyForTurn(sandbox, sessionRoot ?? workspaceDir),
                  }),
              ...(modelSelection?.model ? { model: modelSelection.model } : {}),
              personality: CODEX_NATIVE_PERSONALITY_NONE,
              ...(serviceTier ? { serviceTier } : {}),
            },
            { timeoutMs: runtime.requestTimeoutMs, withCurrent },
          )
          .catch((error: unknown) => {
            if (
              !incognito &&
              error instanceof CodexAppServerRpcError &&
              error.method === "turn/start" &&
              error.code === -32_600 &&
              error.message === `thread not found: ${threadId}`
            ) {
              throw new CodexConversationUnloadedThreadError(threadId, error);
            }
            throw error;
          });
        activeTurnId = response.turn.id;
        activeTurnCleanup = trackCodexConversationActiveTurn({
          identity,
          client,
          requestTimeoutMs: runtime.requestTimeoutMs,
          threadId,
          turnId: activeTurnId,
        });
        turnCollector.setTurnId(activeTurnId);
        await turnRoute.bindTurn(activeTurnId);
        const completion = await turnCollector.wait({
          timeoutMs: params.timeoutMs ?? DEFAULT_BOUND_TURN_TIMEOUT_MS,
        });
        const replyText = completion.replyText.trim();
        turnSucceeded = true;
        return { text: replyText || "Codex completed without a text reply." };
      } catch (error) {
        if (params.resumeThreadId && isCodexThreadReadMissingError(error, threadId)) {
          throw new Error(
            "The bound Codex thread is unavailable. Your message was not submitted; rebind the conversation and resend it.",
            { cause: error },
          );
        }
        if (isCodexAppServerOverloadError(error) && error.method === "thread/resume") {
          throw error;
        }
        if (error instanceof CodexThreadDirectInputError) {
          if (incognito && ownsNativeSubscription) {
            const released = await unsubscribeCodexThreadBestEffort(client, {
              threadId,
              timeoutMs: CODEX_APP_SERVER_UNSUBSCRIBE_TIMEOUT_MS,
            });
            if (!released) {
              await retireUnsafeCodexTurnClientBestEffort(
                client,
                "parent-owned thread unsubscribe",
              );
            }
          }
          throw error;
        }
        if (
          (error instanceof CodexConversationTurnTimeoutError && activeTurnId) ||
          (turnRoute && isCodexAppServerIndeterminateRequestCancellationError(error))
        ) {
          const completed = await interruptCodexTurnAndWaitBestEffort(client, {
            threadId,
            turnId: activeTurnId ?? "",
          });
          if (!completed) {
            await retireUnsafeCodexTurnClientBestEffort(client, "turn interrupt");
            isolatedSubscriptionClient = client;
          }
        }
        if (incognito) {
          const bindingReleased = await params.bindingStore.mutate(identity, {
            kind: "clear",
            threadId,
          });
          if (bindingReleased && isolatedSubscriptionClient !== client) {
            const unsubscribed = await unsubscribeCodexThreadBestEffort(client, {
              threadId,
              timeoutMs: CODEX_APP_SERVER_UNSUBSCRIBE_TIMEOUT_MS,
            });
            if (!unsubscribed) {
              await retireUnsafeCodexTurnClientBestEffort(client, "thread unsubscribe");
            }
          }
        }
        throw error;
      } finally {
        activeTurnCleanup();
        turnRoute?.release();
        try {
          if (
            ownsNativeSubscription &&
            isolatedSubscriptionClient !== client &&
            !incognito &&
            isCodexAppServerClientRuntimeLive(client)
          ) {
            const currentLiveThreadOwnership =
              liveThreadOwnership?.client === client && liveThreadOwnership.threadId === threadId
                ? liveThreadOwnership.ownership
                : undefined;
            let retained = false;
            if (turnSucceeded) {
              retained = await params.bindingStore.withLease(identity, async () => {
                const latest = params.bindingStore.read(identity);
                if (latest?.threadId !== threadId || latest.clientId !== client.getInstanceId()) {
                  return false;
                }
                return await retainCodexAppServerBindingSubscription(
                  client,
                  threadId,
                  currentLiveThreadOwnership,
                );
              });
            }
            if (!retained) {
              const released = currentLiveThreadOwnership
                ? await currentLiveThreadOwnership.release(threadId).then(() => true)
                : await unsubscribeCodexThreadBestEffort(client, {
                    threadId,
                    timeoutMs: CODEX_APP_SERVER_UNSUBSCRIBE_TIMEOUT_MS,
                  });
              if (!released) {
                await closeCodexStartupClientBestEffort(client);
              }
            }
          }
        } catch (error) {
          embeddedAgentLog.warn("codex conversation subscription cleanup failed", {
            threadId,
            reason: formatErrorMessage(error),
          });
          await closeCodexStartupClientBestEffort(client);
        } finally {
          releaseCodexAppServerClientLease(clientLease);
        }
      }
    },
  });
}

export async function runBoundTurnWithMissingThreadRecovery(
  params: Parameters<typeof runBoundTurn>[0],
): Promise<ReplyPayload> {
  await prepareCodexConversationBinding(params);
  try {
    return await runBoundTurn(params);
  } catch (error) {
    if (!(error instanceof CodexConversationUnloadedThreadError)) {
      throw error;
    }
    return await runBoundTurn({ ...params, resumeThreadId: error.threadId });
  }
}
