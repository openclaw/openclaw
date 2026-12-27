import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { sanitizeTerminalText } from "openclaw/plugin-sdk/text-chunking";
import { publishCodexCatalogResume } from "../session-catalog-events.js";
import {
  assertCodexThreadResumeSubscription,
  resolveCodexUnsubscribeTimeoutMs,
  CodexAppServerUnsafeSubscriptionError,
  unsubscribeCodexThreadBestEffort,
} from "./attempt-client-cleanup.js";
import { isCodexAppServerStartupError } from "./attempt-timeouts.js";
import { forgetCodexWorkspaceReferences } from "./client-runtime.js";
import {
  CodexAppServerRpcError,
  isCodexAppServerOverloadError,
  isCodexAppServerPrewriteRequestCancellationError,
  type CodexAppServerClient,
} from "./client.js";
import { assertCodexThreadResumeResponse } from "./protocol-validators.js";
import type { CodexThreadResumeParams, CodexThreadResumeResponse } from "./protocol.js";
import {
  CodexAppServerScopedRequestRejectedError,
  isCodexThreadClosingError,
} from "./rpc-error.js";

export async function resumeCodexAppServerThread(params: {
  client: CodexAppServerClient;
  abandonClient: () => Promise<void>;
  request: CodexThreadResumeParams;
  config?: OpenClawConfig;
  timeoutMs?: number;
  signal?: AbortSignal;
  assertCurrent?: () => void;
  withCurrent?: (write: () => void) => Promise<void>;
  onSubscriptionReleased?: () => void;
  requestResume?: (request: CodexThreadResumeParams) => Promise<unknown>;
}): Promise<CodexThreadResumeResponse> {
  const threadId = params.request.threadId;
  let response: CodexThreadResumeResponse;
  try {
    response = assertCodexThreadResumeResponse(
      await (params.requestResume
        ? params.requestResume(params.request)
        : params.client.request("thread/resume", params.request, {
            ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
            ...(params.signal ? { signal: params.signal } : {}),
            assertCurrent: params.assertCurrent,
            withCurrent: params.withCurrent,
          })),
    );
    assertCodexThreadResumeSubscription(threadId, response.thread.id);
    forgetCodexWorkspaceReferences(params.client, threadId);
  } catch (error) {
    if (
      isCodexAppServerStartupError(error) ||
      error instanceof CodexAppServerScopedRequestRejectedError ||
      isCodexAppServerPrewriteRequestCancellationError(error) ||
      isCodexAppServerOverloadError(error) ||
      isCodexThreadClosingError(error, threadId)
    ) {
      throw error;
    }
    if (error instanceof CodexAppServerRpcError) {
      const subscriptionReleased = await unsubscribeCodexThreadBestEffort(params.client, {
        threadId,
        timeoutMs: resolveCodexUnsubscribeTimeoutMs(params.config ?? params.client.timeoutConfig),
        assertCurrent: params.assertCurrent,
        withCurrent: params.withCurrent,
      }).catch(() => false);
      if (subscriptionReleased) {
        params.onSubscriptionReleased?.();
        throw error;
      }
    }
    try {
      await params.abandonClient();
    } catch (abandonError) {
      throw new CodexAppServerUnsafeSubscriptionError(
        `Codex thread/resume client could not be retired for ${threadId}`,
        { cause: abandonError },
      );
    }
    if (error instanceof CodexAppServerUnsafeSubscriptionError) {
      throw error;
    }
    throw new CodexAppServerUnsafeSubscriptionError(
      error instanceof Error
        ? error.message
        : `Codex thread/resume outcome is indeterminate for ${threadId}`,
      { cause: error },
    );
  }
  await publishCodexCatalogResume(params.client, response, sanitizeTerminalText);
  return response;
}
