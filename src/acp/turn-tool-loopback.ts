import type {
  AcpRuntimeToolLoopback,
  AcpRuntimeToolLoopbackRequest,
} from "@openclaw/acp-core/runtime/types";
import {
  readAdmittedRunOperatorAuthority,
  type AdmittedRunContext,
} from "../agents/admitted-run-context.js";
import type { HarnessToolLoopback } from "../agents/harness/host-tool-loopback.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { isSubagentSessionKey } from "../sessions/session-key-utils.js";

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
  toolsAllow?: readonly string[];
  inputProvenance?: InputProvenance;
  spawnedBy?: string;
  /**
   * Verified channel owner decision for a turn sent from the target session's own chat,
   * resolved the same way as ordinary channel dispatch. Omitted when no such decision exists.
   */
  resolveChannelSenderIsOwner?: () => Promise<boolean>;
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
};

export type AcpTurnToolLoopbackBinder = {
  bind: (attempt: AcpTurnToolLoopbackAttempt) => {
    open: (request: AcpRuntimeToolLoopbackRequest) => Promise<AcpRuntimeToolLoopback | undefined>;
    close: () => Promise<void>;
  };
};

export function createAcpTurnToolLoopback(facts: AcpTurnToolFacts): AcpTurnToolLoopbackBinder {
  const { requester } = facts;
  const operatorOwner = readAdmittedRunOperatorAuthority(facts.admittedRunContext)?.grant.owner;
  // Delegated children keep their spawn-time authority; a chat owner does not lift it.
  const delegated =
    Boolean(facts.spawnedBy || facts.sessionEntry?.spawnedBy) ||
    isSubagentSessionKey(facts.sessionKey);
  const resolveChannelOwner = delegated ? undefined : facts.resolveChannelSenderIsOwner;
  let channelOwner: Promise<boolean> | undefined;
  // An explicit operator grant is a ceiling on the channel decision, never a substitute for it.
  const resolveSenderIsOwner = async () =>
    resolveChannelOwner
      ? (await (channelOwner ??= resolveChannelOwner())) && operatorOwner !== false
      : operatorOwner === true;
  const attemptFacts = Object.freeze({
    admittedRunContext: facts.admittedRunContext,
    runId: facts.runId,
    agentId: facts.agentId,
    sessionKey: facts.sessionKey,
    sessionId: facts.sessionId,
    sessionEntry: facts.sessionEntry,
    storePath: facts.storePath,
    workspaceDir: facts.workspaceDir,
    toolsAllow: facts.toolsAllow ? [...facts.toolsAllow] : undefined,
    inputProvenance: facts.inputProvenance,
    spawnedBy: facts.spawnedBy,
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
            const senderIsOwner = await resolveSenderIsOwner();
            assertActive();
            return await openHarnessToolLoopback({
              attempt: { ...attemptFacts, senderIsOwner },
              config: facts.config,
              selection: request.tools,
              assertActive,
              signal: attempt.signal,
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
          await Promise.allSettled(
            opened.splice(0).map(async (pending) => await (await pending)?.close()),
          );
        },
      };
    },
  };
}
