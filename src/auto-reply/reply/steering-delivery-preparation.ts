import {
  isToolAuthorityReadCaptureActive,
  recordPreparedToolAuthorityRead,
  type PreparedToolAuthorityRead,
} from "../../agents/harness/host-private-capabilities.js";
import { retainPreparedSessionEntryPredicate } from "../../config/sessions/session-accessor.sqlite-entry-cache-publication-state.js";
import { resolveSqliteSessionKey } from "../../config/sessions/session-accessor.sqlite-scope-helpers.js";
import { captureSessionActorStorageOwner } from "../../config/sessions/session-actor-storage-binding.js";
import { captureSessionEntryReadScope } from "../../config/sessions/session-entry-read-request.js";
import { withSessionEntriesFromStoresInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import {
  collectSessionEntryLookupKeys,
  resolveSessionEntryCandidates,
} from "../../config/sessions/store-entry.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { readAutomationDisplayState } from "../../infra/agent-run-registry.automation.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { sourceDeliveryTargetsMatch } from "../../infra/outbound/source-delivery-plan.js";
import { stringifyRouteThreadId } from "../../plugin-sdk/channel-route.js";
import { normalizeAccountId } from "../../routing/account-id.js";
import type { ReplyOperation } from "../../sessions/session-controller.contracts.js";
import {
  hasScheduledReplyOwner,
  readScheduledReplyAutomation,
} from "../../sessions/session-controller.steer.js";
import { registerOpenClawAgentDatabaseAsyncResource } from "../../state/openclaw-agent-db-resources.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../utils/message-channel-constants.js";
import { isDeliverableMessageChannel } from "../../utils/message-channel-normalize.js";
import {
  MessageInjectionPolicyMismatchError,
  MessageInjectionTargetUnavailableError,
} from "./message-injection-authority.js";
import type { FollowupRun } from "./queue/types.js";
import type { ScheduledSessionAutomation } from "./session-event-contract.js";

type WriterRoute = Pick<
  FollowupRun,
  "originatingTo" | "originatingAccountId" | "originatingThreadId"
>;

function reportsOnlyToWriter(
  automation: ScheduledSessionAutomation,
  channel: string,
  writer: WriterRoute,
): boolean {
  const route = automation.readReplyRoute?.();
  const threadId = stringifyRouteThreadId(writer.originatingThreadId);
  return (
    route !== undefined &&
    !automation.resultConversation &&
    !automation.job.delivery?.completionDestination &&
    normalizeAccountId(route.accountId) === normalizeAccountId(writer.originatingAccountId) &&
    sourceDeliveryTargetsMatch({ provider: channel, to: writer.originatingTo, threadId }, route)
  );
}

export function shouldWaitForAutomation(
  runId: string | undefined,
  channel: string | undefined,
  owner?: ReplyOperation,
  writer: WriterRoute = {},
): boolean {
  if (channel === INTERNAL_MESSAGE_CHANNEL) {
    return readAutomationDisplayState(runId) !== "ordinary" || hasScheduledReplyOwner(owner);
  }
  if (!channel || !isDeliverableMessageChannel(channel)) {
    return false;
  }
  if (runId && getAgentRunContext(runId)?.sessionEventDelivery === false) {
    return true;
  }
  const automation = readScheduledReplyAutomation(owner);
  return automation !== undefined && !reportsOnlyToWriter(automation, channel, writer);
}

function prepareCurrentSteeringRead(assertCurrent: () => void) {
  return {
    assertCurrent,
    release() {},
    prepareCurrent: async () => {
      assertCurrent();
      if (isToolAuthorityReadCaptureActive()) {
        recordPreparedToolAuthorityRead({
          reads: [],
          assertPrepared: assertCurrent,
          assertLegacyCurrent: assertCurrent,
        });
      }
    },
  };
}

export function prepareSteeringDelivery(params: {
  agentId: string;
  sessionKey?: string;
  storePath?: string;
  entry?: SessionEntry;
  assertCurrent: () => void;
  retryQueued?: true;
}) {
  let admission:
    | {
        matchesExecutionSettings: (entry: SessionEntry | undefined, agentId: string) => boolean;
      }
    | undefined;
  const bindAdmission = (value: NonNullable<typeof admission>) => {
    admission = value;
  };
  const matchesExecutionSettings = (entry: SessionEntry | undefined) =>
    admission?.matchesExecutionSettings(entry, params.agentId) ?? true;
  const fallbackEntry = params.entry;
  const assertEntry = (current: SessionEntry | undefined) => {
    params.assertCurrent();
    const entry = current ?? fallbackEntry;
    if (!matchesExecutionSettings(entry)) {
      throw new MessageInjectionPolicyMismatchError(
        "execution-settings-changed",
        "Execution settings changed during steering preparation",
      );
    }
  };
  if (!params.sessionKey || !params.storePath) {
    return {
      ...prepareCurrentSteeringRead(() => assertEntry(fallbackEntry)),
      bindAdmission,
    };
  }
  const memory = captureSessionActorStorageOwner(params, { assertCurrent() {}, authorize() {} });
  if (memory) {
    const sessionKey = params.sessionKey;
    return {
      ...prepareCurrentSteeringRead(() => {
        const current =
          memory.binding?.actor.target.sessionKey === sessionKey
            ? memory.binding.actor.snapshot(memory.authority)
            : memory.owner?.readSession(sessionKey, memory.authority);
        if (!current?.entry) {
          throw new MessageInjectionTargetUnavailableError("Steering target session was closed");
        }
        assertEntry(current.entry);
      }),
      bindAdmission,
    };
  }
  const { scope } = captureSessionEntryReadScope({
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    storePath: params.storePath,
  });
  const sessionKey = resolveSqliteSessionKey(scope.sessionKey, params.agentId);
  let active = true;
  let retained: ReturnType<typeof retainPreparedSessionEntryPredicate> | undefined;
  let unregister: (() => void) | undefined;
  let preparation: Promise<void> | undefined;
  const release = () => {
    if (!active) {
      return;
    }
    active = false;
    retained?.release();
    unregister?.();
  };
  const assertCurrent = () => {
    params.assertCurrent();
    if (!active || !retained?.isCurrent()) {
      throw new MessageInjectionTargetUnavailableError("Steering target changed");
    }
  };
  const prepare = async () => {
    params.assertCurrent();
    let consumeStarted = false;
    await withSessionEntriesFromStoresInWorker(
      [
        {
          agentId: params.agentId,
          storePath: scope.storePath!,
          env: scope.env,
          projection: "exact",
          snapshotFields: [],
          sessionKeys: [...new Set([sessionKey, ...collectSessionEntryLookupKeys(sessionKey)])],
        },
      ],
      ([read]) => {
        consumeStarted = true;
        params.assertCurrent();
        if (!active || !read) {
          throw new MessageInjectionTargetUnavailableError("Steering preparation was released");
        }
        const selected = resolveSessionEntryCandidates({
          entries: read.result.entries,
          sessionKey,
          canonicalKeys: true,
        }).existing;
        assertEntry(selected?.entry);
        const identity =
          read.result.source?.databaseIdentity ?? read.result.databaseIdentity?.identity;
        if (!identity) {
          throw new MessageInjectionTargetUnavailableError(
            "Steering session source is unavailable",
            params.retryQueued ? "availability_check_failed" : undefined,
          );
        }
        retained = retainPreparedSessionEntryPredicate({
          databaseIdentity: `file:${identity}`,
          sessionKey: selected?.sessionKey ?? sessionKey,
          entry: selected?.entry,
          matches: (before, after) =>
            matchesExecutionSettings(after) &&
            before?.sessionId === after?.sessionId &&
            before?.lifecycleRevision === after?.lifecycleRevision,
        });
        unregister = registerOpenClawAgentDatabaseAsyncResource({
          agentId: read.database.agentId,
          path: read.database.path,
          revoke: release,
          close: async () => release(),
        });
      },
      { ordered: true },
    ).catch((error: unknown) => {
      if (!params.retryQueued || consumeStarted) {
        throw error;
      }
      params.assertCurrent();
      throw new MessageInjectionTargetUnavailableError(String(error), "availability_check_failed");
    });
    assertCurrent();
  };
  const descriptor: PreparedToolAuthorityRead = {
    reads: [],
    assertPrepared: assertCurrent,
    assertLegacyCurrent: assertCurrent,
  };
  return {
    bindAdmission,
    assertCurrent,
    release,
    prepareCurrent: async () => {
      preparation ??= prepare();
      await preparation;
      assertCurrent();
      if (isToolAuthorityReadCaptureActive()) {
        recordPreparedToolAuthorityRead(descriptor);
      }
    },
  };
}
