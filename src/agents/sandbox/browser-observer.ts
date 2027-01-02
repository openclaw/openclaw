import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { isAbortError } from "../../infra/abort-signal.js";
import { hasErrnoCode, isMissingPathError } from "../../infra/errno.js";
import { shellEscape } from "../../shared/shell-quote.js";
import {
  computeSandboxBrowserRuntimeHash,
  SANDBOX_BROWSER_AGENT_WORKSPACE_LABEL,
} from "./browser-config-hash.js";
import { resolveSandboxBrowserDockerCreateConfig } from "./config.js";
import { DOCKER_SANDBOX_ENGINE, SandboxContainerEngineNotFoundError } from "./container-engine.js";
import { isDockerDaemonUnavailable } from "./container-image.js";
import { containerState } from "./container-inspect.js";
import { bindDockerEndpoint, resolveLocalDockerEndpoint } from "./docker-persistent-target.js";
import { resolveSandboxDockerUser } from "./docker-user.js";
import { compareSandboxMountPlan, prepareSandboxMountPlan } from "./mount-plan.js";
import { isNoVncEnabled, NOVNC_PASSWORD_ENV_KEY } from "./novnc-auth.js";
import { buildSandboxContainerName, slugifySessionKey } from "./shared.js";
import type { SandboxConfig } from "./types.js";

export class SandboxBrowserLookupError extends Error {
  readonly offersBrowser: boolean;
  readonly checkFailed: boolean;

  constructor(
    message: string,
    options?: ErrorOptions & { offersBrowser?: boolean; checkFailed?: boolean },
  ) {
    super(message, options);
    this.offersBrowser = options?.offersBrowser ?? true;
    this.checkFailed = options?.checkFailed ?? false;
  }
}

function describeDockerFailure(causes: unknown[]): string | undefined {
  const messages = causes.flatMap((cause) => (cause instanceof Error ? [cause.message] : []));
  if (
    messages.some((text) => /permission denied while trying to connect to the docker/iu.test(text))
  ) {
    return "Docker refused access, so the Gateway cannot check for a sandbox browser. Give the Gateway's user access to Docker, then reopen Desktop.";
  }
  if (messages.some((text) => /authorization denied by plugin/iu.test(text))) {
    return "Docker's authorization policy refused the check, so the Gateway cannot check for a sandbox browser. Ask the Docker administrator to allow the Gateway to inspect containers, then reopen Desktop.";
  }
  if (
    messages.some(isDockerDaemonUnavailable) ||
    causes.some((cause) => cause instanceof SandboxContainerEngineNotFoundError)
  ) {
    return "Docker is not installed or not running, so the Gateway cannot check for a sandbox browser. Start Docker, then reopen Desktop.";
  }
  return causes.some(isAbortError)
    ? "Docker did not answer in time, so the Gateway cannot check for a sandbox browser. Reopen Desktop to retry."
    : undefined;
}

function describeMountSourceFailure(error: unknown): string | undefined {
  if (isMissingPathError(error)) {
    return "A folder that the sandbox browser uses is missing on the Gateway, so Desktop cannot show the browser. Restore the folder, or ask the Gateway administrator to do it, then reopen Desktop. The Gateway log names it after `sandbox browser lookup failed`.";
  }
  return hasErrnoCode(error, "EACCES") || hasErrnoCode(error, "EPERM")
    ? "The Gateway has no permission to read a folder that the sandbox browser uses, so Desktop cannot show the browser. Give the Gateway's user access to the folder, or ask the Gateway administrator to do it, then reopen Desktop. The Gateway log names it after `sandbox browser lookup failed`."
    : undefined;
}

type RunningBrowser = Extract<Awaited<ReturnType<typeof containerState>>, { exists: true }>;

function readPublishedViewer(state: RunningBrowser, noVncPort: number) {
  const bindings = state.ports?.[`${noVncPort}/tcp`];
  if (!Array.isArray(bindings)) {
    return undefined;
  }
  const published = [];
  for (const binding of bindings) {
    if (
      !isRecord(binding) ||
      (binding.HostIp !== "127.0.0.1" && binding.HostIp !== "::1") ||
      typeof binding.HostPort !== "string" ||
      !/^\d{1,5}$/u.test(binding.HostPort)
    ) {
      return undefined;
    }
    const port = Number(binding.HostPort);
    if (port < 1 || port > 65535) {
      return undefined;
    }
    published.push({ host: binding.HostIp, port } as const);
  }
  const address = published.find(({ host }) => host === "127.0.0.1") ?? published[0];
  const passwordPrefix = `${NOVNC_PASSWORD_ENV_KEY}=`;
  const password = state.env
    ?.find((value) => value.startsWith(passwordPrefix))
    ?.slice(passwordPrefix.length);
  return address && password ? { ...address, password } : undefined;
}

export async function readSandboxBrowserObserverTarget(params: {
  cfg: SandboxConfig;
  scopeKey: string;
  workspaceDir: string;
  agentWorkspaceDir: string;
  sharedAgentWorkspaceDirs: readonly string[];
  skillsWorkspaceDir: string;
  workspaceSource?: "managed-worktree";
}) {
  const { cfg, scopeKey } = params;
  if (!cfg.browser.enabled || !isNoVncEnabled(cfg.browser)) {
    return undefined;
  }
  let offersBrowser = true;
  try {
    const signal = AbortSignal.timeout(resolveTimeoutMs("sandbox.browser-lookup", 5_000));
    const endpoint = await resolveLocalDockerEndpoint(signal);
    offersBrowser = endpoint !== undefined;
    const engine = endpoint ? bindDockerEndpoint(endpoint) : DOCKER_SANDBOX_ENGINE;
    const name = buildSandboxContainerName(
      cfg.browser.containerPrefix,
      cfg.scope === "shared" ? "shared" : slugifySessionKey(scopeKey),
    );
    const state = await containerState(engine, name, {
      strict: true,
      includePaused: true,
      includeObserverDetails: true,
      signal,
    });
    if (
      !state.exists ||
      !state.running ||
      state.labels?.["openclaw.sessionKey"] !== scopeKey ||
      state.labels["openclaw.sandboxBrowser"] !== "1"
    ) {
      return undefined;
    }
    if (!endpoint) {
      throw new SandboxBrowserLookupError(
        "Desktop can show the sandbox browser only when the Gateway reaches Docker through a local Unix socket. The Gateway's Docker host or context names another kind of endpoint. Run the Gateway on the Docker host with a local Docker socket, then reopen Desktop.",
      );
    }
    if (state.paused) {
      throw new SandboxBrowserLookupError(
        "The sandbox browser is paused. Reopen Desktop when it runs again.",
      );
    }
    const docker = resolveSandboxBrowserDockerCreateConfig({
      docker: await resolveSandboxDockerUser({
        backend: cfg.backend,
        docker: cfg.docker,
        workspaceDir: params.workspaceDir,
      }),
      browser: cfg.browser,
    });
    const mountPlan = await prepareSandboxMountPlan({
      engine: DOCKER_SANDBOX_ENGINE,
      inspectOnly: true,
      workspaceDir: params.workspaceDir,
      agentWorkspaceDir: params.agentWorkspaceDir,
      skillsWorkspaceDir: params.skillsWorkspaceDir,
      workspaceSource: params.workspaceSource,
      workspaceAccess: cfg.workspaceAccess,
      workdir: cfg.docker.workdir,
      binds: docker.binds,
      tmpfs: docker.tmpfs,
    }).catch((error: unknown) => {
      const reason = describeMountSourceFailure(error);
      throw reason ? new SandboxBrowserLookupError(reason, { cause: error }) : error;
    });
    const startedBy = state.labels[SANDBOX_BROWSER_AGENT_WORKSPACE_LABEL];
    const creatorWorkspaceDirs =
      cfg.workspaceAccess !== "none"
        ? [params.agentWorkspaceDir]
        : typeof startedBy === "string"
          ? [startedBy]
          : [params.agentWorkspaceDir, ...params.sharedAgentWorkspaceDirs];
    const settingsMatch = creatorWorkspaceDirs.some(
      (agentWorkspaceDir) =>
        state.configHash ===
        computeSandboxBrowserRuntimeHash({
          cfg,
          docker,
          workspaceDir: params.workspaceDir,
          agentWorkspaceDir,
          managedMounts: mountPlan.binds,
        }),
    );
    if (state.configHash && !settingsMatch) {
      throw new SandboxBrowserLookupError(
        "The running sandbox browser does not match the current sandbox settings, so Desktop cannot show it. Leave every agent that shares this browser idle for more than five minutes. Then let the agent open a page, which starts a new browser, and reopen Desktop.",
      );
    }
    const viewer = readPublishedViewer(state, cfg.browser.noVncPort);
    if (
      !viewer ||
      !settingsMatch ||
      (await compareSandboxMountPlan({
        engine,
        containerName: state.id,
        mounts: state.mounts,
        plan: mountPlan,
      })) !== "match"
    ) {
      throw new SandboxBrowserLookupError(
        `The running sandbox browser was not started the way Desktop needs, and the agent keeps using it. To replace only this browser, stop the Gateway and, on its host, run \`docker --host ${shellEscape(endpoint)} rm --force ${state.id}\`. Then start the Gateway, let the agent open a page, and reopen Desktop.`,
      );
    }
    return {
      containerId: state.id,
      noVncHost: viewer.host,
      noVncPort: viewer.port,
      password: viewer.password,
    };
  } catch (error) {
    if (error instanceof SandboxBrowserLookupError) {
      throw error;
    }
    const causes = collectNestedErrorCandidates(error);
    throw new SandboxBrowserLookupError(
      describeDockerFailure(causes) ??
        "The Gateway could not check the sandbox browser. The cause is in the Gateway log, after `sandbox browser lookup failed`. Correct it, then reopen Desktop.",
      { cause: error, offersBrowser, checkFailed: true },
    );
  }
}

export type SandboxBrowserObserverTarget = NonNullable<
  Awaited<ReturnType<typeof readSandboxBrowserObserverTarget>>
>;
