import { AsyncLocalStorage } from "node:async_hooks";
import { outsideExecutionCapacity } from "../agents/embedded-agent-runner/run/execution-capacity.js";
import type { OperationalRunInstanceRef } from "../agents/operational-run-instance.js";
import type { ReplyPayload } from "../auto-reply/reply-payload.js";
import { SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import { readScheduledSystemDeclaration } from "../cron/execution-context-registry.js";
import { runOncePerAgentRun } from "../infra/agent-events.js";
import type { DiagnosticEmbeddedRunOwner } from "../infra/diagnostic-model-request-provenance.js";
import { emitCoreSemanticRunProgressDiagnosticEvent } from "../infra/diagnostic-semantic-run-progress.js";
import { withGuardedFetchRequestAuthority } from "../infra/net/fetch-request-authority.js";
import { scheduledNoticePrompt } from "../infra/scheduled-notice.js";
import {
  closeDiagnosticEmbeddedRunOwner,
  createDiagnosticEmbeddedRunOwner,
} from "../logging/diagnostic-run-activity.js";
import type { SessionControllerWatchdog } from "../sessions/session-controller.watchdog.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { readClaimingHookAdmission, withClaimingHookAdmission } from "./hook-claim-admission.js";
import { getGlobalHookRunner } from "./hook-runner-global.js";
import type {
  PluginHookAgentContext,
  PluginHookBeforeAgentReplyEvent,
  PluginHookBeforeAgentReplyResult,
} from "./hook-types.js";
import { isPluginHookAgentTrigger } from "./hook-types.js";

const BEFORE_AGENT_REPLY_OBSERVER_KEY = Symbol.for("openclaw.beforeAgentReply.observer");

type BeforeAgentReplyObserver = {
  beforeDispatch: () => Promise<boolean | void>;
  afterDispatch: (
    result: PluginHookBeforeAgentReplyResult | undefined,
  ) => Promise<PluginHookBeforeAgentReplyResult | undefined>;
};

type BeforeAgentReplyObserverScope = BeforeAgentReplyObserver & { runId?: string };

const beforeAgentReplyObserver = resolveGlobalSingleton<
  AsyncLocalStorage<BeforeAgentReplyObserverScope>
>(BEFORE_AGENT_REPLY_OBSERVER_KEY, () => new AsyncLocalStorage());

export function withBeforeAgentReplyObserver<T>(
  observer: BeforeAgentReplyObserver,
  run: () => T,
): T {
  return beforeAgentReplyObserver.run({ ...observer }, run);
}

export function buildHandledBeforeAgentReplyPayloads(reply?: ReplyPayload): ReplyPayload[] {
  return [reply ?? { text: SILENT_REPLY_TOKEN }];
}

export function runBeforeAgentReplyForTurn(params: {
  runId: string;
  trigger?: string;
  event: PluginHookBeforeAgentReplyEvent;
  context: PluginHookAgentContext;
  assertCurrent?: () => void;
  signal?: AbortSignal;
  operationalRunInstance?: OperationalRunInstanceRef;
  awaitSessionDiffBaseline?: () => Promise<void>;
  onDispatch?: () => void;
  onDeclined?: () => void;
  onProgress?: (detail?: string) => void;
  diagnosticOwner?: DiagnosticEmbeddedRunOwner;
  watchdog?: Pick<SessionControllerWatchdog, "attachAttempt">;
}): Promise<PluginHookBeforeAgentReplyResult | undefined> {
  const trigger = params.trigger;
  if (!isPluginHookAgentTrigger(trigger)) {
    return Promise.resolve(undefined);
  }
  const context: PluginHookAgentContext = {
    ...params.context,
    trigger,
    systemDeclaration: readScheduledSystemDeclaration(params.operationalRunInstance),
  };
  const inherited = readClaimingHookAdmission(context);
  const assertCurrent = params.assertCurrent
    ? () => {
        inherited?.assertCurrent?.();
        params.assertCurrent?.();
      }
    : inherited?.assertCurrent;
  const run = () =>
    runOncePerAgentRun(params.runId, "before_agent_reply", async () => {
      const hookRunner = getGlobalHookRunner();
      if (!hookRunner?.hasHooks("before_agent_reply", context)) {
        return undefined;
      }
      await params.awaitSessionDiffBaseline?.();
      assertCurrent?.();
      const observerScope = beforeAgentReplyObserver.getStore();
      const observer =
        observerScope && (!observerScope.runId || observerScope.runId === params.runId)
          ? observerScope
          : undefined;
      if (observer && !observer.runId) {
        observer.runId = params.runId;
      }
      if ((await observer?.beforeDispatch()) === false) {
        return undefined;
      }
      assertCurrent?.();
      const prepare = scheduledNoticePrompt(params.runId);
      if (prepare) {
        await prepare();
        assertCurrent?.();
      }
      params.onDispatch?.();
      assertCurrent?.();
      const ownedWatchdogAttempt =
        !params.diagnosticOwner && params.watchdog
          ? params.watchdog.attachAttempt({
              assertCurrent: () => assertCurrent?.(),
            })
          : undefined;
      const sessionId = context.sessionId?.trim();
      const ownedDiagnosticOwner =
        !params.diagnosticOwner && ownedWatchdogAttempt && sessionId
          ? createDiagnosticEmbeddedRunOwner({
              runId: params.runId,
              sessionId,
              sessionKey: context.sessionKey,
              watchdogAttempt: ownedWatchdogAttempt,
            })
          : undefined;
      const progressOwner = params.diagnosticOwner ?? ownedDiagnosticOwner;
      let dispatchActive = false;
      if (params.onProgress || progressOwner || ownedWatchdogAttempt) {
        context.reportProgress = (detail?: string) => {
          if (!dispatchActive) {
            return;
          }
          try {
            assertCurrent?.();
          } catch {
            return;
          }
          params.onProgress?.(detail);
          const trimmed = detail?.trim();
          const reason = trimmed ? `before_agent_reply:${trimmed}` : "before_agent_reply:progress";
          if (progressOwner) {
            emitCoreSemanticRunProgressDiagnosticEvent(
              {
                runId: params.runId,
                sessionId: progressOwner.sessionId,
                sessionKey: context.sessionKey,
                reason,
              },
              progressOwner,
            );
            return;
          }
          ownedWatchdogAttempt?.progress("semantic", reason);
        };
      }
      let result: PluginHookBeforeAgentReplyResult | undefined;
      dispatchActive = true;
      const invocation = new AbortController();
      const signal = params.signal
        ? AbortSignal.any([params.signal, invocation.signal])
        : invocation.signal;
      const assertActive = () => {
        signal.throwIfAborted();
        assertCurrent?.();
      };
      const invocationContext = {
        ...context,
        hookInvocation: Object.freeze({
          signal,
          assertActive,
          async waitFor<T>(operation: () => Promise<T>): Promise<T> {
            assertActive();
            const wait = (progressOwner?.watchdogAttempt ?? ownedWatchdogAttempt)?.beginWait({
              kind: "runtime_owned",
              isCurrent: () => dispatchActive && !signal.aborted,
            });
            try {
              return await outsideExecutionCapacity(async () => {
                assertActive();
                const value = await operation();
                assertActive();
                return value;
              });
            } finally {
              wait?.close();
            }
          },
        }),
      };
      try {
        result = await hookRunner.runBeforeAgentReply(params.event, invocationContext);
      } finally {
        dispatchActive = false;
        invocation.abort(new Error("Reply hook invocation ended."));
        if (ownedDiagnosticOwner) {
          closeDiagnosticEmbeddedRunOwner(ownedDiagnosticOwner);
        }
        ownedWatchdogAttempt?.close();
      }
      assertCurrent?.();
      if (!result?.handled) {
        params.onDeclined?.();
      }
      assertCurrent?.();
      if (observer) {
        result = await observer.afterDispatch(result);
      }
      assertCurrent?.();
      return result;
    });
  return assertCurrent
    ? withGuardedFetchRequestAuthority(assertCurrent, async (scopedAssertCurrent) => {
        withClaimingHookAdmission(context, { ...inherited, assertCurrent: scopedAssertCurrent });
        const result = await run();
        scopedAssertCurrent?.();
        return result;
      })
    : run();
}
