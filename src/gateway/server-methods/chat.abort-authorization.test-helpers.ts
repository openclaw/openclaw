import { handleChatAbortRequest } from "./chat-abort-handler.js";
import {
  createActiveRun,
  createChatAbortContext,
  invokeChatAbortHandler,
} from "./chat.abort.test-helpers.js";
export {
  expectAbortPayload,
  requireLastRespondCall,
} from "./chat.abort-persistence.test-helpers.js";

export async function invokeAbort({
  context,
  sessionKey = "main",
  runId,
  connId,
  deviceId,
  preserveSideRuns,
  scopes = ["operator.write"],
}: {
  context: ReturnType<typeof createChatAbortContext>;
  sessionKey?: string;
  runId?: string;
  connId: string;
  deviceId: string;
  preserveSideRuns?: boolean;
  scopes?: string[];
}) {
  return await invokeChatAbortHandler({
    handler: handleChatAbortRequest,
    context,
    request: {
      sessionKey,
      ...(runId ? { runId } : {}),
      ...(preserveSideRuns ? { preserveSideRuns: true } : {}),
    },
    client: { connId, connect: { device: { id: deviceId }, scopes } },
  });
}

export function createSingleAbortContext(options: { storeScope?: string } = {}) {
  return createChatAbortContext({
    sources: new Map([
      [
        "run-1",
        createActiveRun("main", {
          storeScope: options.storeScope,
          owner: { connId: "conn-owner", deviceId: "dev-owner" },
        }),
      ],
    ]),
  });
}
