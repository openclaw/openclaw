import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { tempWorkspace } from "@openclaw/fs-safe/temp";
import { clampPositiveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import type { SessionEntry } from "../../config/sessions.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolvePreferredOpenClawTmpDir } from "../../infra/tmp-openclaw-dir.js";
import { buildTimeoutAbortSignal } from "../../utils/fetch-timeout.js";
import {
  prepareSystemAgentRunAdmission,
  type AdmittedRunOperatorAuthority,
} from "../admitted-run-context.js";
import type { HookContext } from "../agent-tools.before-tool-call.types.js";
import {
  CLI_STREAM_JSON_OUTPUT_LIMITS,
  streamJsonOutputLimitErrorText,
} from "../cli-output-stream-limits.js";
import { getGatewayToolCallerIdentity } from "../tools/gateway-caller-context.js";

export async function runCliNativeWebSearch(params: {
  config: OpenClawConfig;
  agentId: string;
  agentDir: string;
  provider: string;
  modelProvider: string;
  modelId: string;
  contextWindow?: string;
  authProfileId?: string;
  sessionKey: string;
  sessionEntry: SessionEntry;
  storePath: string;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  hookContext: HookContext;
  prompt: string;
  signal: AbortSignal;
  assertCurrent: () => void;
  timeoutMs: number;
}): Promise<readonly unknown[]> {
  const timeoutMs = clampPositiveTimerTimeoutMs(params.timeoutMs);
  if (timeoutMs === undefined) {
    throw new Error("Native web search requires a positive execution timeout.");
  }
  const caller = getGatewayToolCallerIdentity();
  if (
    caller?.agentId !== params.agentId ||
    caller.sessionKey !== params.sessionKey ||
    params.hookContext.agentId !== params.agentId ||
    params.hookContext.sessionKey !== params.sessionKey ||
    (params.hookContext.sessionId !== undefined &&
      params.hookContext.sessionId !== params.sessionEntry.sessionId)
  ) {
    throw new Error("Native web search requires its original session tool caller.");
  }
  const controller = new AbortController();
  const deadline = buildTimeoutAbortSignal({ timeoutMs, signal: params.signal, logTimeout: false });
  const signal = AbortSignal.any([deadline.signal ?? params.signal, controller.signal]);
  const assertCurrent = AsyncLocalStorage.bind(() => {
    try {
      signal.throwIfAborted();
      params.assertCurrent();
      signal.throwIfAborted();
    } catch (error) {
      controller.abort(error);
      throw error;
    }
  });
  let workspace: Awaited<ReturnType<typeof tempWorkspace>> | undefined;
  let admission: ReturnType<typeof prepareSystemAgentRunAdmission> | undefined;
  const records: Record<string, unknown>[] = [];
  let rawChars = 0;
  const errors: unknown[] = [];
  try {
    assertCurrent();
    workspace = await tempWorkspace({
      rootDir: resolvePreferredOpenClawTmpDir(),
      prefix: "openclaw-native-web-search-",
    });
    assertCurrent();
    const runId = randomUUID();
    admission = prepareSystemAgentRunAdmission(
      params.config,
      runId,
      params.agentId,
      "native-web-search",
      assertCurrent,
      params.operatorAuthority,
    );
    const { runCliAgent } = await import("../cli-runner.runtime.js");
    assertCurrent();
    await runCliAgent({
      preparedRunAdmission: admission,
      runId,
      config: params.config,
      agentId: params.agentId,
      agentDir: params.agentDir,
      sessionKey: params.sessionKey,
      sessionId: params.sessionEntry.sessionId,
      sessionEntry: params.sessionEntry,
      storePath: params.storePath,
      sessionFile: path.join(workspace.dir, "session.json"),
      workspaceDir: workspace.dir,
      cwd: workspace.dir,
      provider: params.provider,
      modelProvider: params.modelProvider,
      requesterModel: { provider: params.modelProvider, model: params.modelId },
      model: params.modelId,
      contextWindow: params.contextWindow,
      authProfileId: params.authProfileId,
      requesterOrigin: caller.requesterOrigin,
      runtimePolicySessionKey: caller.runtimePolicySessionKey,
      toolOverrides: params.sessionEntry.toolOverrides,
      prompt: params.prompt,
      promptOrigin: "host",
      executionMode: "agent",
      controlOperation: "web-search",
      nativeSearch: {
        hookContext: params.hookContext,
        nativeRun: caller.operationalRunInstance,
        observeRecord: (record, serializedChars) => {
          assertCurrent();
          rawChars += serializedChars;
          if (rawChars > CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnRawChars) {
            throw new Error(
              streamJsonOutputLimitErrorText("raw", CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnRawChars),
            );
          }
          if (records.length >= CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnLines) {
            throw new Error(
              streamJsonOutputLimitErrorText("lines", CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnLines),
            );
          }
          records.push(record);
        },
      },
      abortSignal: signal,
      assertCurrent,
      timeoutMs,
    });
    assertCurrent();
  } catch (error) {
    errors.push(error);
  } finally {
    controller.abort(new Error("Native web search is no longer active."));
    try {
      await workspace?.cleanup();
    } catch (error) {
      errors.push(error);
    } finally {
      admission?.close();
      deadline.cleanup();
    }
  }
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(errors, "Native web search failed and cleanup also failed.", {
      cause: errors[0],
    });
  }
  (deadline.signal ?? params.signal).throwIfAborted();
  params.assertCurrent();
  return records;
}
