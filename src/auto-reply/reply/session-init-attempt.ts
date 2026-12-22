import { runExclusiveSessionStoreWrite } from "../../config/sessions/store-writer.js";
import { measureDiagnosticsTimelineSpan } from "../../infra/diagnostics-timeline.js";
import { getSessionBindingService } from "../../infra/outbound/session-binding-service.js";
import { assertPreparedConversationBindingRouteCurrent } from "./session-conversation-binding.js";
import type {
  InitSessionLifecycleMutation,
  InitSessionStateAttemptOutcome,
} from "./session-init.types.js";
import {
  prepareReplySessionInitialization,
  resolveInitSessionStateAttemptContext,
  type InitSessionStateParams,
  type InitSessionStateAttemptContext,
} from "./session-initialization-admission.js";

export async function prepareSessionInitAttempt(
  params: InitSessionStateParams,
  initSessionStateAttemptLocked: (
    params: InitSessionStateParams,
    attemptContext: InitSessionStateAttemptContext,
    lifecycleMutationIdentity: InitSessionLifecycleMutation | undefined,
  ) => Promise<InitSessionStateAttemptOutcome>,
) {
  const attemptContext = await measureDiagnosticsTimelineSpan("reply.session.binding", () =>
    resolveInitSessionStateAttemptContext(params, "initialization"),
  );
  params.signal?.throwIfAborted();
  const binding = attemptContext.conversationBinding;
  if (binding) {
    await getSessionBindingService().touchAsync(binding.bindingId, undefined, binding.conversation);
    await assertPreparedConversationBindingRouteCurrent(params.ctx);
  }
  params.signal?.throwIfAborted();
  const parentSessionKey = await measureDiagnosticsTimelineSpan("reply.session.hydrate", () =>
    prepareReplySessionInitialization(params, attemptContext),
  );
  // Parent forks and legacy-main retirement can touch other sessions.
  const storeWriterIdentity =
    !parentSessionKey &&
    ((params.cfg.session?.dmScope ?? "main") === "main" || !attemptContext.inputDeliveryKey)
      ? attemptContext.sessionKey
      : undefined;
  // Guarded revision checks only serialize correctly when the snapshot and
  // commit share the same writer lane.
  const runLockedAttempt = (
    lifecycleMutationIdentity?: InitSessionLifecycleMutation,
    writerIdentity?: string,
  ) =>
    measureDiagnosticsTimelineSpan("reply.session.writer", () =>
      runExclusiveSessionStoreWrite(
        attemptContext.storePath,
        async () =>
          await measureDiagnosticsTimelineSpan("reply.session.initialize", () =>
            initSessionStateAttemptLocked(params, attemptContext, lifecycleMutationIdentity),
          ),
        { identities: writerIdentity ? [writerIdentity] : undefined, signal: params.signal },
      ),
    );
  return { attemptContext, runLockedAttempt, storeWriterIdentity };
}

export async function stopParentOnly(applyParentStop: () => Promise<boolean>) {
  await applyParentStop();
  return { stopped: 0, failed: 0 };
}
