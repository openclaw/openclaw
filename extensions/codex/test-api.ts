import {
  isSubagentSessionKey,
  type AnyAgentTool,
  type EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import {
  type CodexAppServerRuntimeOptions,
  readCodexPluginConfig,
  resolveCodexAppServerRuntimeOptions,
  type CodexPluginConfig,
} from "./src/app-server/config.js";
import { joinPresentSections } from "./src/app-server/developer-instruction-sections.js";
import { createCodexDynamicToolBridge } from "./src/app-server/dynamic-tools.js";
import { filterCodexDynamicTools } from "./src/app-server/filter-dynamic-tools.js";
import {
  flattenCodexDynamicToolFunctions,
  type CodexDynamicToolSpec,
  type JsonObject,
} from "./src/app-server/protocol.js";
import { buildDeveloperInstructions } from "./src/app-server/thread-prompt.js";
import {
  buildThreadResumeParams,
  buildThreadStartParams,
} from "./src/app-server/thread-requests.js";
import {
  buildCodexParentLocalInstructions,
  buildTurnStartParams,
} from "./src/app-server/turn-params.js";

export { CODEX_APP_SERVER_VERSION } from "./src/app-server/version.js";
export { createCodexDynamicToolBridge };
export { codexDynamicToolsFingerprint } from "./src/app-server/thread-fingerprints.js";
export type { JsonObject };

export async function createCodexSessionInitializationFixtureForTest(params: {
  runtime: PluginRuntime;
  workspaceDir: string;
}) {
  const { createCodexSessionInitializationFixture } =
    await import("./src/app-server/session-initialization.test-support.js");
  return await createCodexSessionInitializationFixture(params);
}

export async function playLateCodexCommentaryForTest(
  folder: string,
  runId: string,
  sessionKey: string,
  calls: readonly [string] | readonly [string, string],
  flush: () => Promise<void>,
  beforePreview: (round: number) => () => void,
  resetBeforeEqualPreview = false,
) {
  const { join } = await import("node:path");
  const { createContractToolTerminalObserver } =
    await import("openclaw/plugin-sdk/agent-runtime-test-contracts");
  const { createParams, resetThreadLifecycleTestFixtures } =
    await import("./src/app-server/thread-lifecycle.test-fixtures.js");
  const { THREAD_ID, TURN_ID } = await import("./src/app-server/event-projector.test-harness.js");
  const { prepareCodexServerNotification } =
    await import("./src/app-server/protocol-validators.js");
  const { createProjection } =
    await import("./src/app-server/event-projector-projection.test-support.js");
  const params = createParams(join(folder, "session.jsonl"), folder);
  Object.assign(params, {
    runId,
    sessionKey,
    observeToolTerminal: createContractToolTerminalObserver(runId),
  });
  try {
    const { projector, events } = await createProjection(params);
    const deliver = async (notification: Promise<unknown>) => {
      await notification;
      await flush();
    };
    const item = (id: string, text: string, phase: "commentary" | "final_answer" | null) => ({
      type: "agentMessage",
      id,
      text,
      phase,
      memoryCitation: null,
      delivery: null,
      questions: null,
    });
    const answer = item("answer", "WREN: GOLD.", "final_answer");
    const notes = new Map([
      ["note", "MINT."],
      ["other", "JADE."],
    ]);
    const items: JsonObject[] = [];
    let clock = 0;
    try {
      for (const [index, callId] of calls.entries()) {
        const preview = resetBeforeEqualPreview ? "Checking." : index === 0 ? "PLUM." : "LARK.";
        const progress = item(
          index === 0 ? "progress" : "next-progress",
          resetBeforeEqualPreview && index === 0 ? "" : preview,
          "commentary",
        );
        const read = {
          type: "mcpToolCall",
          id: callId,
          server: "notes",
          tool: "read",
          arguments: { key: index === 0 ? "note" : "other" },
          appContext: null,
          mcpAppUi: null,
          pluginId: null,
          readOnlyHint: true,
        };
        await deliver(events.started(item(progress.id, "", null), { startedAtMs: ++clock }));
        const checkPreview = beforePreview(index);
        await deliver(events.delta(preview, progress.id));
        checkPreview();
        await deliver(events.completed(progress, { completedAtMs: ++clock }));
        await deliver(
          events.started(
            { ...read, status: "inProgress", result: null, error: null, durationMs: null },
            { startedAtMs: ++clock },
          ),
        );
        const text = notes.get(read.arguments.key);
        if (text === undefined) {
          throw new Error("Missing synthetic note");
        }
        const result = {
          ...read,
          status: "completed",
          error: null,
          durationMs: 1,
          result: { content: [{ type: "text", text }], structuredContent: null, _meta: null },
        };
        await deliver(events.completed(result, { completedAtMs: ++clock }));
        items.push(progress, result);
      }
      await deliver(events.started(item(answer.id, "", "final_answer"), { startedAtMs: ++clock }));
      await deliver(events.delta(answer.text, answer.id));
      await deliver(events.completed(answer, { completedAtMs: ++clock }));
      await deliver(
        projector.handleNotification(
          prepareCodexServerNotification({
            method: "turn/completed",
            params: {
              threadId: THREAD_ID,
              turn: {
                id: TURN_ID,
                status: "completed",
                items: [...items, answer],
                itemsView: "full",
                error: null,
                startedAt: null,
                completedAt: null,
                durationMs: null,
              },
            },
          }),
        ),
      );
      return events.result().assistantTexts;
    } finally {
      await projector.closeProjection();
    }
  } finally {
    resetThreadLifecycleTestFixtures();
  }
}

export const loadCodexSettledFinalizerTestFixture = () =>
  import("./src/app-server/settled-turn-finalizer.test-support.js");

export const loadCodexAbortTranscriptTestFixture = () =>
  import("./src/app-server/transcript-abort.test-support.js");

/**
 * Keeps the host node-invoke deadline test on this boundary rather than deep-importing the listing
 * internals: the paired-node listing owner that chooses the forwarded `timeoutMs`, and the
 * whole-codex-home scan budget its exhaustive `--search-all` route reuses. Loaded on demand so
 * snapshot consumers of this barrel do not pull the node listing in.
 */
export const loadCodexCliSessionNodeListingTestFixture = async () => {
  const [{ listCodexCliSessionsOnNode }, { NODE_INVOKE_TIMEOUT_MS }] = await Promise.all([
    import("./src/node-cli-sessions.js"),
    import("./src/session-catalog-parsing.js"),
  ]);
  return { listCodexCliSessionsOnNode, NODE_INVOKE_TIMEOUT_MS };
};

type CodexHarnessPromptSnapshot = {
  developerInstructions: string;
  parentLocalInstructions: string | null;
  threadStartParams: Awaited<ReturnType<typeof buildThreadStartParams>>;
  threadResumeParams: Awaited<ReturnType<typeof buildThreadResumeParams>>;
  turnStartParams: Awaited<ReturnType<typeof buildTurnStartParams>>;
};

export function resolveCodexPromptSnapshotAppServerOptions(
  pluginConfig?: unknown,
): CodexAppServerRuntimeOptions {
  return resolveCodexAppServerRuntimeOptions({
    pluginConfig: readCodexPluginConfig(pluginConfig),
    env: {},
    requirementsToml: null,
  });
}

export async function buildCodexHarnessPromptSnapshot(params: {
  attempt: EmbeddedRunAttemptParams;
  cwd: string;
  threadId: string;
  dynamicTools: CodexDynamicToolSpec[];
  appServer: CodexAppServerRuntimeOptions;
  config?: JsonObject;
  promptText?: string;
  nativeCodeModeEnabled?: boolean;
  developerInstructionAdditions?: string;
  refreshableInstructions?: string;
}): Promise<CodexHarnessPromptSnapshot> {
  const developerInstructions = joinPresentSections(
    buildDeveloperInstructions(params.attempt, {
      dynamicTools: params.dynamicTools,
      nativeCodeModeEnabled: params.nativeCodeModeEnabled !== false,
      nativeCodeModeOnlyEnabled: params.appServer.codeModeOnly,
    }),
    params.developerInstructionAdditions,
  );
  const threadStartParams = await buildThreadStartParams(params.attempt, {
    cwd: params.cwd,
    dynamicTools: params.dynamicTools,
    appServer: params.appServer,
    nativeCodeModeEnabled: params.nativeCodeModeEnabled,
    nativeCodeModeOnlyEnabled: params.appServer.codeModeOnly,
    developerInstructions,
    refreshableInstructions: params.refreshableInstructions,
    config: params.config,
  });
  return {
    developerInstructions: threadStartParams.developerInstructions,
    parentLocalInstructions: buildCodexParentLocalInstructions(params.attempt),
    threadStartParams,
    threadResumeParams: await buildThreadResumeParams(params.attempt, {
      threadId: params.threadId,
      appServer: params.appServer,
      nativeCodeModeEnabled: params.nativeCodeModeEnabled,
      nativeCodeModeOnlyEnabled: params.appServer.codeModeOnly,
      developerInstructions,
      refreshableInstructions: params.refreshableInstructions,
      config: params.config,
    }),
    turnStartParams: await buildTurnStartParams(params.attempt, {
      threadId: params.threadId,
      cwd: params.cwd,
      appServer: params.appServer,
      promptText: params.promptText,
      parentLocalEgress: true,
      messageToolAvailable: flattenCodexDynamicToolFunctions(params.dynamicTools).some(
        (tool) => tool.name === "message",
      ),
      requireExplicitMessageTarget:
        params.attempt.requireExplicitMessageTarget ??
        isSubagentSessionKey(params.attempt.sessionKey),
      sessionStatusAvailable: flattenCodexDynamicToolFunctions(params.dynamicTools).some(
        (tool) => tool.name === "session_status",
      ),
    }),
  };
}

export function createCodexDynamicToolSpecsForPromptSnapshot(params: {
  tools: AnyAgentTool[];
  pluginConfig?: Pick<CodexPluginConfig, "codexDynamicToolsLoading" | "codexDynamicToolsExclude">;
  directToolNames?: Iterable<string>;
}): CodexDynamicToolSpec[] {
  const filteredTools = filterCodexDynamicTools(params.tools, params.pluginConfig ?? {});
  return createCodexDynamicToolBridge({
    tools: filteredTools,
    signal: new AbortController().signal,
    loading: params.pluginConfig?.codexDynamicToolsLoading ?? "searchable",
    directToolNames: params.directToolNames,
  }).specs;
}
export { createCanonicalForkFixture as createCanonicalForkFixtureForTest } from "./src/app-server/canonical-fork.test-support.js";

export {
  CODEX_NATIVE_TOOL_REQUIREMENTS,
  CODEX_TOOL_POLICY_SAFE_DENY_NAMES,
} from "./native-tool-policy.js";
export { buildCodexRuntimeThreadConfigForRun } from "./src/app-server/thread-requests.js";

export const loadCodexDynamicToolBuildTestFixture = () =>
  import("./src/app-server/dynamic-tool-build.test-support.js");

export const loadCodexNativeWebSearchTestFixture = () => import("./native-web-search.test-api.js");

export const loadCodexNativeSearchAuthorityTestFixture = () =>
  import("./src/app-server/native-search-authority.test-support.js");

export const loadCodexAccountUsageTestFixture = () => import("./src/account-usage.test-support.js");

export const loadCodexSubscriptionRoutingTestFixture = () =>
  import("./src/app-server/subscription-routing.test-support.js");

export const loadNativeCommandGatewayTestFixture = () =>
  import("./src/app-server/native-command-auth.test-support.js");

export const loadCodexSharedClientShutdownTestFixture = () =>
  import("./src/app-server/shared-client-shutdown.test-support.js");

export const loadCodexResetIsolationTestFixture = () =>
  import("./native-reset-isolation.test-api.js");
