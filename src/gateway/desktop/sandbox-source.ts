import type {
  DesktopObserveResult,
  EnvironmentSummary,
} from "../../../packages/gateway-protocol/src/index.js";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import {
  readSandboxBrowserObserverTarget,
  type SandboxBrowserObserverTarget,
} from "../../agents/sandbox/browser-observer.js";
import { resolveManagedWorktreeSandboxConfig } from "../../agents/sandbox/config-contract.js";
import { resolveSandboxConfigForAgent } from "../../agents/sandbox/config.js";
import { resolvePreparedSandboxRuntimeStatus } from "../../agents/sandbox/runtime-status.js";
import { resolveSandboxSession } from "../../agents/sandbox/session-selection.js";
import { resolveSandboxWorkspaceLayoutPaths } from "../../agents/sandbox/shared.js";
import { isToolAllowed } from "../../agents/sandbox/tool-policy.js";
import { resolveIngressWorkspaceOverrideForSessionRun } from "../../agents/spawned-context.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { registerSecretValueForRedaction } from "../../logging/secret-redaction-registry.js";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import type { ChatRef } from "../../sessions/chat-ref.js";
import { onSessionIdentityMutation } from "../../sessions/session-lifecycle-events.js";
import { localWorkspaceProjectionPath } from "../worker-environments/local-workspace-checkout.js";
import { resolveLocalWorkspaceOwner } from "../worker-environments/local-workspace-projection.js";
import type { WorkerSessionPlacementReader } from "../worker-environments/placement-projector.js";
import type { WorkerEnvironmentSessionIdentity } from "../worker-environments/session-attachment.js";
import { mintDesktopObserverToken } from "./observe-bridge.js";
import type { DesktopObserveRequester } from "./observe-requester.js";
import type { DesktopSessionRegistry } from "./session-registry.js";

export async function resolveSandboxDesktopTarget(params: {
  config: OpenClawConfig;
  agentId: string;
  sessionKey: string;
  entry: InternalSessionEntry;
  placementService?: WorkerSessionPlacementReader;
  assertCurrent: () => void;
}) {
  const { config, agentId, sessionKey, entry } = params;
  const runtime = resolvePreparedSandboxRuntimeStatus({
    cfg: config,
    agentId,
    sessionKey,
    preparedSessionEntry: entry,
  });
  if (
    !runtime.sandboxed ||
    !isToolAllowed(runtime.toolPolicy, "browser") ||
    entry.execNode ||
    entry.deviceFolder ||
    entry.localWorkspaceHandoff
  ) {
    return undefined;
  }
  const resolved = await resolveSandboxSession({
    config,
    agentId,
    sessionKey,
    skillsSnapshot: {
      librarySelections: entry.skillLibrarySelections ?? entry.skillsSnapshot?.librarySelections,
    },
    preparedRuntimeStatus: runtime,
  });
  if (!resolved || resolved.cfg.backend !== "docker" || !resolved.cfg.browser.enabled) {
    return undefined;
  }
  const placement = await params.placementService?.prepareSessionPlacement?.(entry.sessionId);
  using _ = placement ? { [Symbol.dispose]: placement.release } : undefined;
  await placement?.prepareRead();
  if (params.placementService && !placement) {
    throw new Error("Session placement is unavailable. Reconnect and retry.");
  }
  const currentPlacement = placement?.current();
  if (currentPlacement && currentPlacement.state !== "local") {
    return undefined;
  }
  const workspaceOverride = resolveIngressWorkspaceOverrideForSessionRun({
    spawnedBy: entry.spawnedBy,
    workspaceDir: entry.spawnedWorkspaceDir,
    cwd: entry.spawnedCwd,
  });
  if (!workspaceOverride && (entry.pendingWorktree || entry.pendingProjectGitUrl)) {
    return undefined;
  }
  const workspaceDir = workspaceOverride ?? resolveAgentWorkspaceDir(config, agentId);
  using localWorkspace = entry.worktree
    ? await resolveLocalWorkspaceOwner({
        cfg: config,
        agentId,
        sessionKey,
        workspaceDir,
        assertCurrent: params.assertCurrent,
      })
    : undefined;
  params.assertCurrent();
  const cfg = localWorkspace
    ? resolveManagedWorktreeSandboxConfig(
        resolved.cfg,
        resolveSandboxConfigForAgent(config, agentId).workspaceAccess,
      )
    : resolved.cfg;
  const layout = resolveSandboxWorkspaceLayoutPaths({
    cfg: localWorkspace ? { ...cfg, workspaceAccess: "rw" } : cfg,
    rawSessionKey: sessionKey,
    agentId,
    workspaceDir: localWorkspace
      ? await localWorkspaceProjectionPath(localWorkspace)
      : workspaceDir,
    isolationSubject:
      localWorkspace && resolved.runtime.isolationSubject?.kind !== "session"
        ? { kind: "session", sessionKey }
        : resolved.runtime.isolationSubject,
  });
  params.assertCurrent();
  const target = await readSandboxBrowserObserverTarget({
    ...layout,
    cfg,
    workspaceSource: localWorkspace ? "managed-worktree" : undefined,
  });
  params.assertCurrent();
  localWorkspace?.assertCurrent();
  const settledPlacement = placement?.current();
  return settledPlacement && settledPlacement.state !== "local" ? undefined : target;
}

export const SANDBOX_BROWSER_UNREACHABLE =
  "The Gateway cannot reach this sandbox browser's viewer. Docker publishes it only on the Docker host's loopback, which a Gateway in a bridge-networked container cannot dial. Run the Gateway on the Docker host or with host networking to watch it.";

export function sandboxDesktopEnvironment(
  { sessionKey, agentId }: Pick<WorkerEnvironmentSessionIdentity, "sessionKey" | "agentId">,
  target: Pick<SandboxBrowserObserverTarget, "reachable">,
): EnvironmentSummary {
  const id = `sandbox:${parseAgentSessionKey(sessionKey) ? sessionKey : `${agentId}/${sessionKey}`}`;
  return target.reachable
    ? { id, type: "local", label: "Sandbox browser", status: "available", desktop: true }
    : {
        id,
        type: "local",
        label: "Sandbox browser",
        status: "unavailable",
        desktop: false,
        desktopSetup: { state: "unsupported", detail: SANDBOX_BROWSER_UNREACHABLE },
      };
}

export async function observeSandboxDesktop(params: {
  target: SandboxBrowserObserverTarget;
  registry: DesktopSessionRegistry;
  control: boolean;
  requester: DesktopObserveRequester;
  isAdmitted: () => boolean;
  session: {
    chat: ChatRef;
    databaseIdentity: string;
    assertCurrent: () => void;
    assertSessionCurrent: () => void;
    release: () => void;
  };
}): Promise<DesktopObserveResult> {
  const { target, registry, control, requester, isAdmitted, session } = params;
  const sourceKey = `sandbox:${target.containerId}:${target.noVncHost}:${target.noVncPort}`;
  const { attachment } = await registry.acquire({
    sourceKey,
    ownerEpoch: 1,
    start: async () => ({
      attachment: { kind: "websocket", host: target.noVncHost, port: target.noVncPort },
    }),
  });
  session.assertCurrent();
  const controller = new AbortController();
  const signal = requester.signal
    ? AbortSignal.any([controller.signal, requester.signal])
    : controller.signal;
  const isCurrent = () => {
    if (signal.aborted || !requester.isCurrent()) {
      return false;
    }
    try {
      session.assertSessionCurrent();
      return true;
    } catch {
      return false;
    }
  };
  const unsubscribe = onSessionIdentityMutation((change) => {
    if (
      change.databaseIdentity === session.databaseIdentity &&
      change.previous.sessionKeys.includes(session.chat.sessionKey)
    ) {
      controller.abort();
    }
  });
  const release = () => {
    unsubscribe();
    signal.removeEventListener("abort", release);
    session.release();
  };
  signal.addEventListener("abort", release, { once: true });
  registerSecretValueForRedaction(target.password);
  const minted = mintDesktopObserverToken({
    sourceKey,
    ownerEpoch: 1,
    control,
    attachment,
    requester: { ...requester, signal, isCurrent },
    isAdmitted,
    release,
    preauth: { auth: "vnc-password", credentials: { password: target.password } },
  });
  return {
    transport: "rfb",
    wsPath: `/desktop/observe?token=${minted.token}`,
    expiresAtMs: minted.expiresAtMs,
    control,
    auth: "vnc-password",
    preauthenticated: true,
  };
}
