import path from "node:path";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { bindWorkerToolPreparation } from "../agents/harness/host-private-capabilities.js";
import { bindPreparedToolAuthority } from "../agents/harness/tool-authority-preparation.js";
import { prepareOperatorModelPolicy } from "../agents/operator-model-policy.js";
import {
  createQueueTestRun,
  toolAuthorityOverlay,
} from "../auto-reply/reply/reply-tool-authority.test-support.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { FollowupRun, ReplyMessageInjectionTarget } from "./session-controller.contracts.js";
import { beginReplyMessageInjectionTarget } from "./session-controller.message-injection.js";
import type { prepareReplyMessageContinuation } from "./session-controller.message-join.js";

export const route = { provider: "openai", model: "synthetic-model" };

export async function prepareJoinSession(
  workspaceDir: string,
  sessionKey: string,
  sessionId: string,
) {
  const storePath = path.join(workspaceDir, "sessions.json");
  const config = { session: { store: storePath }, tools: { allow: ["read", "exec"] } };
  setRuntimeConfigSnapshot(config);
  await replaceSessionEntry({ storePath, sessionKey }, { sessionId, updatedAt: 1 });
  return { config, storePath };
}

export function createMessageJoinIncumbent(params: {
  config: Awaited<ReturnType<typeof prepareJoinSession>>["config"];
  sessionId: string;
  sessionKey: string;
  senderId: string;
  prompt: string;
}) {
  const { config, sessionId, sessionKey, senderId, prompt } = params;
  const workspaceDir = path.dirname(config.session.store);
  const modelPolicy = prepareOperatorModelPolicy({
    cfg: config,
    policy: { allow: [`${route.provider}/${route.model}`] },
  });
  const authority = (
    profileId: string,
    scopes = ["operator.admin", "operator.read", "operator.write"],
  ) => createTestOperatorAuthority({ profileId, scopes, gatewayAccessGrant: null, modelPolicy });
  const entry: SessionEntry = { sessionId, updatedAt: 1 };
  const incumbent = createQueueTestRun({ prompt, originatingChannel: "webchat" });
  incumbent.operatorAuthority = authority("synthetic-owner");
  Object.assign(incumbent.run, {
    agentId: "main",
    config,
    sessionId,
    sessionKey,
    sessionFile: path.join(workspaceDir, "synthetic.jsonl"),
    workspaceDir,
    ...route,
    messageProvider: "webchat",
    messageChannel: "webchat",
    chatType: "direct",
    senderId,
    senderIsOwner: true,
    clientCaps: [],
    traceAuthorized: false,
  });
  return { incumbent, entry, authority };
}

export function messageJoinCaller(incoming: FollowupRun) {
  const {
    traceAuthorized: _trace,
    allowCollaborativeSteering: _collaboration,
    ...caller
  } = toolAuthorityOverlay(incoming);
  return caller;
}

type Continuation = Awaited<ReturnType<typeof prepareReplyMessageContinuation>>;

export function injectPreparedCorrection(
  target: ReplyMessageInjectionTarget,
  prompt: string,
  prepared: Extract<Continuation, { kind: "prepared" }>,
) {
  return beginReplyMessageInjectionTarget(target, prompt, {
    isInboundUserMessage: true,
    terminalReplyExpectation: "required",
    toolAuthorityFingerprint: prepared.fingerprint,
    toolAuthorityPreparation: bindPreparedToolAuthority(
      bindWorkerToolPreparation({
        authorityKind: "source-bound" as const,
        assertCurrent: () => prepared.read(),
        compatAssertCurrent: () => prepared.read(),
        prepareCurrent: prepared.prepareCurrent,
      }),
    ),
  });
}
