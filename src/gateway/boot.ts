// Runs per-workspace boot checks in a run-owned temporary session.
import crypto from "node:crypto";
import syncFs from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { readRegularFile } from "@openclaw/fs-safe/advanced";
import {
  escapeInternalRuntimeContextDelimiters,
  type RuntimeContextFragment,
} from "../agents/internal-runtime-context.js";
import { resolvePreparedSandboxRuntimeStatus } from "../agents/sandbox/runtime-status.js";
import { SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import type { CliDeps } from "../cli/deps.types.js";
import { agentCommandFromSystem } from "../commands/agent.js";
import {
  resolveAgentIdFromSessionKey,
  resolveAgentMainSessionKey,
  resolveMainSessionKey,
} from "../config/sessions/main-session.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { applySessionEntryLifecycleMutation } from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { openRootFile, readFileDescriptorBounded } from "../infra/boundary-file-read.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { type RuntimeEnv, defaultRuntime } from "../runtime.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { waitForAgentDatabasePreparation } from "../state/agent-database-preparation-context.js";
import { clearBootEchoContextForSession, setBootEchoContextForSession } from "./boot-echo-guard.js";

function generateBootSessionId(): string {
  const now = new Date();
  const ts = now.toISOString().replace(/[:.]/g, "-").replace("T", "_").replace("Z", "");
  const suffix = crypto.randomUUID().slice(0, 8);
  return `boot-${ts}-${suffix}`;
}

const log = createSubsystemLogger("gateway/boot");
const BOOT_FILENAME = "BOOT.md";

function buildBootPrompt(content: string) {
  const safeContent = escapeInternalRuntimeContextDelimiters(content);
  const runtimeContextFragments: RuntimeContextFragment[] = [
    {
      kind: "runtime-instruction",
      text: "You are running a boot check. Follow BOOT.md instructions exactly.",
    },
    { kind: "runtime-instruction", text: `BOOT.md:\n${safeContent}` },
    {
      kind: "runtime-instruction",
      text: [
        "If BOOT.md asks you to send a message, use the message tool (action=send with channel + target).",
        "Use the `target` field (not `to`) for message tool destinations.",
        `After sending with the message tool, reply with exactly ${SILENT_REPLY_TOKEN} as the entire final answer.`,
        `If nothing needs attention, reply with exactly ${SILENT_REPLY_TOKEN} as the entire final answer.`,
        `${SILENT_REPLY_TOKEN} discards anything written this turn that was not sent, so send confirmations before ending silently.`,
      ].join("\n"),
    },
  ];
  return {
    message: "Run the workspace boot check now.",
    runtimeContextFragments,
    echoContext: runtimeContextFragments.map((fragment) => fragment.text).join("\n\n"),
  };
}

const MAX_BOOT_FILE_BYTES = 16 * 1024 * 1024;

async function loadBootFile(
  workspaceDir: string,
  sandboxed: boolean,
): Promise<{ content: string; status: "ok" } | { status: "missing" | "empty" }> {
  const bootPath = path.join(workspaceDir, BOOT_FILENAME);

  // Sandboxed turns receive only workspace-contained sources. Trusted host
  // turns retain their existing external-link support. Both paths keep the
  // bounded read and treat disappearance as missing.
  let buffer: Buffer;
  try {
    if (sandboxed) {
      const opened = await openRootFile({
        absolutePath: bootPath,
        rootPath: workspaceDir,
        boundaryLabel: "workspace root",
        symlinks: "follow-within-root",
        // A hardlink's bytes are already readable through the workspace mount.
        rejectHardlinks: false,
      });
      if (!opened.ok) {
        throw opened.error instanceof Error
          ? opened.error
          : new Error(`${BOOT_FILENAME} could not be opened (${opened.reason})`, {
              cause: opened.error,
            });
      }
      try {
        buffer = await readFileDescriptorBounded(opened.fd, MAX_BOOT_FILE_BYTES);
      } finally {
        syncFs.closeSync(opened.fd);
      }
    } else {
      const resolvedPath = await fs.realpath(bootPath);
      ({ buffer } = await readRegularFile({
        filePath: resolvedPath,
        maxBytes: MAX_BOOT_FILE_BYTES,
      }));
    }
  } catch (err) {
    const anyErr = err as { code?: string };
    if (anyErr.code === "ENOENT") {
      return { status: "missing" };
    }
    throw err;
  }
  const content = buffer.toString("utf-8").trim();
  return content ? { status: "ok", content } : { status: "empty" };
}

/** Result of attempting to run a workspace BOOT.md check. */
export async function runBootOnce(params: {
  cfg: OpenClawConfig;
  deps: CliDeps;
  workspaceDir: string;
  agentId?: string;
}): Promise<
  | { status: "skipped"; reason: "missing" | "empty" }
  | { status: "ran" }
  | { status: "failed"; reason: string }
> {
  const bootRuntime: RuntimeEnv = {
    log: () => {},
    error: (message) => log.error(String(message)),
    exit: defaultRuntime.exit,
  };
  const mainSessionKey = params.agentId
    ? resolveAgentMainSessionKey({ cfg: params.cfg, agentId: params.agentId })
    : resolveMainSessionKey(params.cfg);
  const sessionId = generateBootSessionId();
  const agentId = resolveAgentIdFromSessionKey(mainSessionKey);
  // A run-owned key avoids rebinding a retained boot session, which would reject
  // admission or discard its collaboration state when the session ID rotates.
  const sessionKey = `agent:${agentId}:boot:${sessionId}`;
  const { sandboxed } = resolvePreparedSandboxRuntimeStatus({
    cfg: params.cfg,
    agentId,
    sessionKey,
    preparedSessionEntry: null,
  });
  let result: Awaited<ReturnType<typeof loadBootFile>>;
  try {
    result = await loadBootFile(params.workspaceDir, sandboxed);
  } catch (err) {
    const message = formatErrorMessage(err);
    log.error(`boot: failed to read ${BOOT_FILENAME}: ${message}`);
    return { status: "failed", reason: message };
  }

  if (result.status !== "ok") {
    return { status: "skipped", reason: result.status };
  }

  try {
    // Unlike interactive commands, a one-shot startup hook has no caller to retry
    // after the normal write-admission wait expires.
    const signal = getAsyncWorkSignal();
    await waitForAgentDatabasePreparation(agentId, { signal });
    signal?.throwIfAborted();
  } catch (err) {
    return { status: "failed", reason: formatErrorMessage(err) };
  }

  const bootPrompt = buildBootPrompt(result.content);
  const storePath = resolveSessionStorePathCore(params.cfg.session?.store, { agentId });
  let ownedSessionId = sessionId;
  let agentFailure: string | undefined;
  let cleanupFailure: string | undefined;
  // Message tools use this exact run key to suppress unwrapped BOOT.md echoes.
  setBootEchoContextForSession(sessionKey, bootPrompt.echoContext);
  try {
    await agentCommandFromSystem(
      {
        message: bootPrompt.message,
        runtimeContextFragments: bootPrompt.runtimeContextFragments,
        sessionKey,
        sessionId,
        deliver: false,
        suppressPromptPersistence: true,
        onSessionIdChanged: (nextSessionId) => {
          ownedSessionId = nextSessionId;
        },
      },
      bootRuntime,
      params.deps,
    );
  } catch (err) {
    agentFailure = formatErrorMessage(err);
    log.error(`boot: agent run failed: ${agentFailure}`);
  } finally {
    clearBootEchoContextForSession(sessionKey);
    try {
      await applySessionEntryLifecycleMutation({
        agentId,
        storePath,
        // Follow committed run rotations, but preserve an operator's replacement.
        removals: [
          { sessionKey, expectedSessionId: ownedSessionId, archiveRemovedTranscript: false },
        ],
        skipMaintenance: true,
      });
    } catch (err) {
      cleanupFailure = formatErrorMessage(err);
      log.error(`boot: failed to clean up session: ${cleanupFailure}`);
    }
  }

  if (!agentFailure && !cleanupFailure) {
    return { status: "ran" };
  }
  const reasonParts = [
    agentFailure ? `agent run failed: ${agentFailure}` : undefined,
    cleanupFailure ? `session cleanup failed: ${cleanupFailure}` : undefined,
  ].filter((part): part is string => Boolean(part));
  return { status: "failed", reason: reasonParts.join("; ") };
}
