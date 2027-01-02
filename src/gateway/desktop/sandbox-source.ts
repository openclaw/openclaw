import { isDeepStrictEqual } from "node:util";
import type {
  DesktopObserveResult,
  EnvironmentSummary,
} from "../../../packages/gateway-protocol/src/index.js";
import { listAgentIds, resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import {
  readSandboxBrowserObserverTarget,
  type SandboxBrowserObserverTarget,
} from "../../agents/sandbox/browser-observer.js";
import { resolveManagedWorktreeSandboxConfig } from "../../agents/sandbox/config-contract.js";
import { resolveSandboxConfigForAgent } from "../../agents/sandbox/config.js";
import { isNoVncEnabled } from "../../agents/sandbox/novnc-auth.js";
import { resolvePreparedSandboxRuntimeStatus } from "../../agents/sandbox/runtime-status.js";
import { resolveSandboxSession } from "../../agents/sandbox/session-selection.js";
import { resolveSandboxWorkspaceLayoutPaths } from "../../agents/sandbox/shared.js";
import { isToolAllowed } from "../../agents/sandbox/tool-policy.js";
import { resolveIngressWorkspaceOverrideForSessionRun } from "../../agents/spawned-context.js";
import type { InternalSessionEntry } from "../../config/sessions/types.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { probeTcpListener } from "../../infra/ports-probe.js";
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

export { SandboxBrowserLookupError } from "../../agents/sandbox/browser-observer.js";

const WORKS_ELSEWHERE =
  "This session does not work on the Gateway host now, so it has no sandbox browser to show.";
const WORKSPACE_PENDING =
  "This session's workspace is not ready yet, so it has no sandbox browser to show. Reopen Desktop when the workspace is ready.";
const NOT_RUNNING =
  "No sandbox browser runs for this session. Let the agent open a page with the browser tool, then reopen Desktop. If the agent does not have that tool, allow it first.";

const CHANGED_MEANWHILE =
  "The settings or the session changed while Desktop looked for the sandbox browser. Reopen Desktop to retry.";

function readSandboxDesktopPolicy(
  config: OpenClawConfig,
  agentId: string,
  sessionKey: string,
  entry: InternalSessionEntry,
) {
  const runtime = resolvePreparedSandboxRuntimeStatus({
    cfg: config,
    agentId,
    sessionKey,
    preparedSessionEntry: entry,
  });
  const sandbox = resolveSandboxConfigForAgent(config, runtime.agentId);
  return {
    runtime,
    sandbox,
    librarySelections: entry.skillLibrarySelections ?? entry.skillsSnapshot?.librarySelections,
    worksElsewhere: Boolean(entry.execNode || entry.deviceFolder),
    workspacePending: Boolean(entry.localWorkspaceHandoff),
    projectPending: Boolean(entry.pendingWorktree || entry.pendingProjectGitUrl),
    worktree: entry.worktree,
    workspaceOverride: resolveIngressWorkspaceOverrideForSessionRun({
      spawnedBy: entry.spawnedBy,
      workspaceDir: entry.spawnedWorkspaceDir,
      cwd: entry.spawnedCwd,
    }),
    agentWorkspaceDir: resolveAgentWorkspaceDir(config, agentId),
    agentWorkspaceAccess: resolveSandboxConfigForAgent(config, agentId).workspaceAccess,
    sharedAgentWorkspaceDirs:
      sandbox.scope === "shared"
        ? listAgentIds(config).map((id) => resolveAgentWorkspaceDir(config, id))
        : [],
  };
}

export async function resolveSandboxDesktopTarget(params: {
  getConfig: () => OpenClawConfig;
  agentId: string;
  sessionKey: string;
  loadEntry: () => Promise<InternalSessionEntry>;
  placementService?: WorkerSessionPlacementReader;
  assertCurrent: () => void;
}): Promise<SandboxBrowserObserverTarget | { refusal: string }> {
  const { agentId, sessionKey } = params;
  const entry = await params.loadEntry();
  const config = params.getConfig();
  const policy = readSandboxDesktopPolicy(config, agentId, sessionKey, entry);
  const { runtime, workspaceOverride } = policy;
  const { backend, browser } = policy.sandbox;
  let refusal: string | undefined;
  if (!runtime.sandboxed) {
    refusal = "This session does not run in a sandbox, so it has no sandbox browser to show.";
  } else if (!isToolAllowed(runtime.toolPolicy, "browser")) {
    refusal =
      "The sandbox tool policy does not allow the browser tool for this session. Allow `browser` in `tools.sandbox.tools`, let the agent open a page, then reopen Desktop.";
  } else if (backend !== "docker") {
    refusal = "Desktop can show the sandbox browser only with the Docker sandbox backend.";
  } else if (!browser.enabled) {
    refusal =
      "The sandbox browser is turned off for this session. Set `sandbox.browser.enabled` to `true`, let the agent open a page, then reopen Desktop.";
  } else if (!isNoVncEnabled(browser)) {
    refusal =
      "The sandbox browser has no live view. Set `sandbox.browser.headless` to `false` and `sandbox.browser.noVncEnabled` to `true`, let the agent open a page, then reopen Desktop.";
  } else if (policy.worksElsewhere) {
    refusal = WORKS_ELSEWHERE;
  } else if (policy.workspacePending) {
    refusal = WORKSPACE_PENDING;
  }
  if (refusal !== undefined) {
    return { refusal };
  }
  const resolved = await resolveSandboxSession({
    config,
    agentId,
    sessionKey,
    skillsSnapshot: { librarySelections: policy.librarySelections },
    preparedRuntimeStatus: runtime,
  });
  if (!resolved) {
    return { refusal: NOT_RUNNING };
  }
  const placement = await params.placementService?.prepareSessionPlacement?.(entry.sessionId);
  using _ = placement ? { [Symbol.dispose]: placement.release } : undefined;
  await placement?.prepareRead();
  if (params.placementService && !placement) {
    throw new Error("Session placement is unavailable. Reconnect and retry.");
  }
  const currentPlacement = placement?.current();
  if (currentPlacement && currentPlacement.state !== "local") {
    return { refusal: WORKS_ELSEWHERE };
  }
  if (!workspaceOverride && policy.projectPending) {
    return { refusal: WORKSPACE_PENDING };
  }
  const workspaceDir = workspaceOverride ?? policy.agentWorkspaceDir;
  using localWorkspace = policy.worktree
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
    ? resolveManagedWorktreeSandboxConfig(resolved.cfg, policy.agentWorkspaceAccess)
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
    sharedAgentWorkspaceDirs: cfg.scope === "shared" ? policy.sharedAgentWorkspaceDirs : [],
    workspaceSource: localWorkspace ? "managed-worktree" : undefined,
  });
  const latest = await params.loadEntry();
  params.assertCurrent();
  localWorkspace?.assertCurrent();
  if (
    !isDeepStrictEqual(
      readSandboxDesktopPolicy(params.getConfig(), agentId, sessionKey, latest),
      policy,
    )
  ) {
    return { refusal: CHANGED_MEANWHILE };
  }
  const settledPlacement = placement?.current();
  if (settledPlacement && settledPlacement.state !== "local") {
    return { refusal: WORKS_ELSEWHERE };
  }
  return target ?? { refusal: NOT_RUNNING };
}

export function sandboxDesktopEnvironment({
  sessionKey,
  agentId,
}: Pick<WorkerEnvironmentSessionIdentity, "sessionKey" | "agentId">): EnvironmentSummary {
  return {
    id: `sandbox:${parseAgentSessionKey(sessionKey) ? sessionKey : `${agentId}/${sessionKey}`}`,
    type: "local",
    label: "Sandbox browser",
    status: "available",
    desktop: true,
  };
}

export async function observeSandboxDesktop(params: {
  target: SandboxBrowserObserverTarget;
  registry: DesktopSessionRegistry;
  control: boolean;
  requester: DesktopObserveRequester;
  isAdmitted: () => Promise<boolean>;
  session: {
    chat: ChatRef;
    databaseIdentity: string;
    assertCurrent: () => void;
  };
}): Promise<DesktopObserveResult> {
  const { target, registry, control, requester, isAdmitted, session } = params;
  if (
    (await probeTcpListener(
      target.noVncPort,
      target.noVncHost,
      requester.signal,
      Date.now() + resolveTimeoutMs("gateway.sandbox-desktop-probe", 1_000),
    )) !== "busy"
  ) {
    throw new Error(
      "The sandbox browser's viewer did not answer. Reopen Desktop to retry. If the Gateway itself runs in a bridge-networked container, it cannot reach the viewer: give that container host networking, or run the Gateway on the Docker host.",
    );
  }
  const sourceKey = `sandbox:${target.containerId}:${target.noVncHost}:${target.noVncPort}`;
  const { attachment } = await registry.acquire({
    sourceKey,
    ownerEpoch: 1,
    singleOwner: true,
    start: async () => ({
      attachment: { kind: "websocket", host: target.noVncHost, port: target.noVncPort },
    }),
  });
  session.assertCurrent();
  const pendingView = registry.retainActivity(sourceKey, 1);
  const controller = new AbortController();
  const signal = requester.signal
    ? AbortSignal.any([controller.signal, requester.signal])
    : controller.signal;
  const isCurrent = () => !signal.aborted && requester.isCurrent();
  const unsubscribe = onSessionIdentityMutation((change) => {
    if (
      change.databaseIdentity === session.databaseIdentity &&
      change.previous.sessionKeys.includes(session.chat.sessionKey)
    ) {
      controller.abort();
    }
  });
  const release = () => {
    pendingView?.release();
    unsubscribe();
    signal.removeEventListener("abort", release);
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
  if (!isCurrent()) {
    release();
  }
  return {
    transport: "rfb",
    wsPath: `/desktop/observe?token=${minted.token}`,
    expiresAtMs: minted.expiresAtMs,
    control,
    auth: "vnc-password",
    preauthenticated: true,
  };
}
