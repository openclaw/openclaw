import { AsyncLocalStorage } from "node:async_hooks";
import type { ReplyPayload } from "../auto-reply/reply-payload.js";
import { SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import { runOncePerAgentRun } from "../infra/agent-events.js";
import { withGuardedFetchRequestAuthority } from "../infra/net/fetch-request-authority.js";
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
  awaitSessionDiffBaseline?: () => Promise<void>;
  onDispatch?: () => void | Promise<void>;
  onDeclined?: () => void;
}): Promise<PluginHookBeforeAgentReplyResult | undefined> {
  const trigger = params.trigger;
  if (!isPluginHookAgentTrigger(trigger)) {
    return Promise.resolve(undefined);
  }
  const context = { ...params.context, trigger };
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
      await params.onDispatch?.();
      assertCurrent?.();
      let result = await hookRunner.runBeforeAgentReply(params.event, context);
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
