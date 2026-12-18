import fs from "node:fs/promises";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { SkillSnapshot } from "../../skills/types.js";
import { resolveSubagentSessionAttachmentRootDir } from "../subagents/subagent-attachment-paths.js";
import { resolveSandboxConfigForAgent } from "./config.js";
import { hashTextSha256 } from "./hash.js";
import type { resolveSandboxRuntimeStatus } from "./runtime-status.js";

export async function resolveSandboxSession(params: {
  skillsSnapshot?: Pick<SkillSnapshot, "librarySelections">;
  config?: OpenClawConfig;
  agentId?: string;
  sessionKey?: string;
  preparedRuntimeStatus: ReturnType<typeof resolveSandboxRuntimeStatus>;
}) {
  const rawSessionKey = params.sessionKey?.trim();
  if (!rawSessionKey) {
    return null;
  }

  const runtime = { ...params.preparedRuntimeStatus };
  if (!runtime.sandboxed) {
    return null;
  }

  const configured = resolveSandboxConfigForAgent(params.config, runtime.agentId);
  const sessionAttachmentRoot = resolveSubagentSessionAttachmentRootDir({
    agentId: runtime.agentId,
    childSessionKey: rawSessionKey,
  });
  try {
    if ((await fs.stat(sessionAttachmentRoot)).isDirectory()) {
      runtime.isolationSubject = { kind: "session", sessionKey: rawSessionKey };
    }
  } catch {}
  const librarySelections = params.skillsSnapshot?.librarySelections;
  if (librarySelections?.length) {
    runtime.isolationSubject = {
      kind: "session",
      sessionKey: `${rawSessionKey}:skills:${hashTextSha256(JSON.stringify(librarySelections))}`,
    };
  }
  const cfg = runtime.sandboxRequired
    ? { ...configured, scope: "agent" as const, workspaceAccess: runtime.workspaceAccess }
    : librarySelections?.length
      ? { ...configured, scope: "agent" as const }
      : configured;
  return { rawSessionKey, runtime, cfg };
}
