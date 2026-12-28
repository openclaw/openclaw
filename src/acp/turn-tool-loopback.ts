import type {
  AcpRuntimeToolLoopback,
  AcpRuntimeToolLoopbackRequest,
} from "@openclaw/acp-core/runtime/types";
import {
  readAdmittedRunOperatorAuthority,
  type AdmittedRunContext,
} from "../agents/admitted-run-context.js";
import type { HarnessToolLoopback } from "../agents/harness/host-tool-loopback.js";
import { copyToolGrant } from "../agents/tool-policy-shared.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import type { UserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.types.js";
import { projectToolGrant, type ToolGrant } from "../shared/tool-grant.js";

/** Verified facts captured once at ACP turn admission; retries reuse them. */
type AcpTurnToolFacts = {
  admittedRunContext: AdmittedRunContext;
  runId: string;
  config: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  sessionId?: string;
  sessionEntry?: SessionEntry;
  storePath?: string;
  workspaceDir?: string;
  toolsAllow?: ToolGrant<readonly string[]>;
  inputProvenance?: InputProvenance;
  userTurnTranscriptRecorder?: UserTurnTranscriptRecorder;
  spawnedBy?: string;
  requester: {
    channel?: string;
    accountId?: string;
    to?: string;
    threadId?: string | number;
    senderId?: string;
    senderName?: string;
    senderUsername?: string;
    senderE164?: string;
    groupId?: string;
  };
  isActive: () => boolean;
};

type AcpTurnToolLoopbackAttempt = {
  signal: AbortSignal;
  assertCurrent: () => void;
  onUnsafeReplay?: () => void;
};

export type AcpTurnToolLoopbackBinder = {
  bind: (attempt: AcpTurnToolLoopbackAttempt) => {
    open: (request: AcpRuntimeToolLoopbackRequest) => Promise<AcpRuntimeToolLoopback | undefined>;
    close: () => Promise<void>;
  };
};

export function createAcpTurnToolLoopback(facts: AcpTurnToolFacts): AcpTurnToolLoopbackBinder {
  const { requester, userTurnTranscriptRecorder } = facts;
  const senderIsOwner = readAdmittedRunOperatorAuthority(facts.admittedRunContext)?.grant.owner;
  const getCurrentUserMessages = userTurnTranscriptRecorder
    ? () => {
        const message = userTurnTranscriptRecorder.getPersistedMessage?.();
        return message ? [message] : [];
      }
    : undefined;
  const attemptFacts = Object.freeze({
    admittedRunContext: facts.admittedRunContext,
    runId: facts.runId,
    agentId: facts.agentId,
    sessionKey: facts.sessionKey,
    sessionId: facts.sessionId,
    sessionEntry: facts.sessionEntry,
    storePath: facts.storePath,
    workspaceDir: facts.workspaceDir,
    ...projectToolGrant(copyToolGrant(facts.toolsAllow)),
    inputProvenance: facts.inputProvenance,
    spawnedBy: facts.spawnedBy,
    senderIsOwner: senderIsOwner === true,
    messageChannel: requester.channel,
    agentAccountId: requester.accountId,
    currentChannelId: requester.to,
    currentThreadTs: requester.threadId === undefined ? undefined : String(requester.threadId),
    senderId: requester.senderId,
    senderName: requester.senderName,
    senderUsername: requester.senderUsername,
    senderE164: requester.senderE164,
    groupId: requester.groupId,
  });
  return {
    bind: (attempt) => {
      const opened: Array<Promise<HarnessToolLoopback | undefined>> = [];
      const assertActive = () => {
        attempt.signal.throwIfAborted();
        attempt.assertCurrent();
        if (!facts.isActive()) {
          throw new Error("The agent run ended. Start a new turn to retry.");
        }
      };
      return {
        open: async (request) => {
          assertActive();
          const pending = (async () => {
            const { openHarnessToolLoopback } =
              await import("../agents/harness/host-tool-loopback.js");
            return await openHarnessToolLoopback({
              attempt: attemptFacts,
              config: facts.config,
              selection: request.tools,
              assertActive,
              signal: attempt.signal,
              ...(getCurrentUserMessages ? { getCurrentUserMessages } : {}),
            });
          })();
          opened.push(pending);
          const loopback = await pending;
          assertActive();
          if (!loopback) {
            return undefined;
          }
          const { buildLoopbackStdioBridgeLaunch } =
            await import("../mcp/loopback-stdio-bridge-config.js");
          return Object.freeze({
            url: loopback.url,
            headers: loopback.headers,
            stdio: buildLoopbackStdioBridgeLaunch(loopback),
            toolNames: loopback.toolNames,
          });
        },
        close: async () => {
          const results = await Promise.allSettled(
            opened.splice(0).map(async (pending) => await (await pending)?.close()),
          );
          if (
            results.some(
              (result) =>
                result.status === "rejected" ||
                (result.value &&
                  (result.value.toolCallCount !== 0 || result.value.didSendViaMessagingTool)),
            )
          ) {
            attempt.onUnsafeReplay?.();
          }
        },
      };
    },
  };
}
