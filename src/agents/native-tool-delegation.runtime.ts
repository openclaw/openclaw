import { randomUUID } from "node:crypto";
import path from "node:path";
import { withTempWorkspace } from "@openclaw/fs-safe/temp";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readOperatorToolRunAuthority } from "../gateway/operator-invocation-authority.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import type { CliBackendNativeToolDelegate } from "../plugins/cli-backend.types.js";
import type { WebSearchProviderToolExecutionContext } from "../plugins/web-provider-types.js";
import { prepareSystemAgentRunAdmission } from "./admitted-run-context.js";
import { resolveAgentDir, resolveAgentWorkspaceDir } from "./agent-scope.js";
import type { ResolvedCliBackend } from "./cli-backends.js";
import { runCliAgent } from "./cli-runner.runtime.js";

export async function runNativeToolDelegate(params: {
  config: OpenClawConfig;
  agentId: string;
  agentDir?: string;
  sessionKey?: string;
  toolName: string;
  modelSelection: NonNullable<WebSearchProviderToolExecutionContext["modelSelection"]>;
  backend: ResolvedCliBackend;
  definition: CliBackendNativeToolDelegate;
  args: Record<string, unknown>;
  signal?: AbortSignal;
  timeoutMs: number;
  assertCurrent?: () => void;
}): Promise<Record<string, unknown>> {
  const assertCurrent = () => {
    params.signal?.throwIfAborted();
    params.assertCurrent?.();
  };
  assertCurrent();
  const { config, agentId, backend, definition, modelSelection } = params;
  if (backend.toolAvailabilityEnforcement !== "execution-args" || !backend.resolveExecutionArgs) {
    throw new Error(`CLI backend ${backend.id} cannot enforce a bounded native tool operation`);
  }
  const agentDir = params.agentDir ?? resolveAgentDir(config, agentId);
  const prepared = definition.prepare(params.args);
  return withTempWorkspace(
    { rootDir: resolvePreferredOpenClawTmpDir(), prefix: "openclaw-native-tool-" },
    async ({ dir }) => {
      const sessionId = `native-tool-${randomUUID()}`;
      const admission = prepareSystemAgentRunAdmission(
        config,
        sessionId,
        agentId,
        "isolated-completion",
        assertCurrent,
        readOperatorToolRunAuthority(),
      );
      const results: Parameters<CliBackendNativeToolDelegate["readResult"]>[0][number][] = [];
      try {
        await runCliAgent({
          preparedRunAdmission: admission,
          sessionId,
          runtimePolicySessionKey: params.sessionKey,
          toolExecutionAllow: [params.toolName],
          sessionFile: path.join(dir, "session.json"),
          workspaceDir: resolveAgentWorkspaceDir(config, agentId),
          cwd: dir,
          agentDir,
          agentId,
          config,
          ...prepared,
          extraSystemPrompt: prepared.systemPrompt,
          timeoutMs: params.timeoutMs,
          runId: sessionId,
          provider: backend.id,
          modelProvider: modelSelection.provider,
          requesterModel: modelSelection,
          model: modelSelection.model,
          authProfileId: modelSelection.authProfileId,
          abortSignal: params.signal,
          assertCurrent,
          executionMode: "native-tool",
          nativeToolMaxTurns: definition.maxTurns,
          cliToolAvailability: { native: [...definition.nativeTools], openClaw: [] },
          disableCliLiveSession: true,
          cleanupCliLiveSessionOnRunEnd: true,
          cleanupBundleMcpOnRunEnd: true,
          requireExplicitMessageTarget: true,
          onNativeToolResult: (result) => results.push(result),
        });
        assertCurrent();
        return definition.readResult(results);
      } finally {
        admission.close();
      }
    },
  );
}
