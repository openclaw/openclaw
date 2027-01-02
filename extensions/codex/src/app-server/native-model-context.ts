import fs from "node:fs/promises";
import path from "node:path";
import { embeddedAgentLog, formatErrorMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { resolveCodexAppServerVerifiedLocalHomeDir } from "./auth-start-options.js";
import { withCodexClientWorkspace } from "./client-runtime.js";
import {
  readCodexWorkspaceModelContext,
  type CodexNativeModelContext,
} from "./client-workspace-state.js";
import { readCodexAuthoredConfigValue } from "./config-layer-policy.js";
import type { CodexConfigReadResponse } from "./protocol-control-plane.js";
import type { StartedCodexAttemptResources } from "./run-attempt-start.js";
import { hasAuthoredCodexBaseInstructions } from "./thread-prompt.js";

export async function readCodexNativeModelContext(
  resources: StartedCodexAttemptResources,
  signal: AbortSignal,
): Promise<CodexNativeModelContext | undefined> {
  const { client, thread } = resources.state;
  try {
    const { appServer, agentDir } = resources.prompt.context.runtime.connection;
    const home = await resolveCodexAppServerVerifiedLocalHomeDir(
      appServer,
      agentDir,
      client.getRuntimeIdentity()?.codexHome,
    );
    if (!home || signal.aborted) {
      return undefined;
    }
    const recorded = await withCodexClientWorkspace(client, (state, maxCachedSessions) =>
      readCodexWorkspaceModelContext(
        client,
        state,
        path.join(home, "sessions"),
        thread.rolloutPath,
        thread.threadId,
        maxCachedSessions,
        signal,
      ),
    );
    const config = thread.preparedEffectiveConfig;
    if (!hasAuthoredCodexBaseInstructions({ nativeConfig: config })) {
      const { baseInstructions: _sentByOpenClaw, ...native } = recorded;
      return native;
    }
    return thread.lifecycle.action === "resumed" && config
      ? await withConfiguredBaseInstructions(recorded, config, thread.threadId, signal)
      : recorded;
  } catch (error) {
    if (!signal.aborted) {
      embeddedAgentLog.debug("codex native model context unavailable for the context report", {
        threadId: thread.threadId,
        error: formatErrorMessage(error),
      });
    }
    return undefined;
  }
}

async function withConfiguredBaseInstructions(
  recorded: CodexNativeModelContext,
  config: CodexConfigReadResponse,
  threadId: string,
  signal: AbortSignal,
): Promise<CodexNativeModelContext> {
  const file = readCodexAuthoredConfigValue(config, "model_instructions_file");
  const instructions = config.config.instructions;
  if (typeof file !== "string") {
    return typeof instructions === "string"
      ? { ...recorded, baseInstructions: instructions, baseInstructionsEstimated: true }
      : recorded;
  }
  let baseInstructions = recorded.baseInstructions;
  try {
    baseInstructions = (await fs.readFile(file, { encoding: "utf8", signal })).trim();
  } catch (error) {
    if (signal.aborted) {
      throw error;
    }
    embeddedAgentLog.debug("codex configured base instructions unavailable for the report", {
      threadId,
      error: formatErrorMessage(error),
    });
  }
  return baseInstructions === undefined
    ? recorded
    : { ...recorded, baseInstructions, baseInstructionsEstimated: true };
}
