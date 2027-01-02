import crypto from "node:crypto";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { deriveDefaultBrowserCdpPortRange } from "../../config/port-defaults.js";
import { withContainerEnvFile } from "../../infra/container-env-file.js";
import { isSameSsrFPolicy, type SsrFPolicy } from "../../infra/net/ssrf.js";
import {
  startBrowserBridgeServer,
  stopBrowserBridgeServer,
} from "../../plugin-sdk/browser-bridge.js";
import {
  DEFAULT_BROWSER_ACTION_TIMEOUT_MS,
  DEFAULT_OPENCLAW_BROWSER_COLOR,
  DEFAULT_OPENCLAW_BROWSER_PROFILE_NAME,
  resolveProfile,
  type ResolvedBrowserConfig,
} from "../../plugin-sdk/browser-profiles.js";
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import { defaultRuntime } from "../../runtime.js";
import { monotonicNow } from "../../shared/monotonic-time.js";
import { sleep } from "../../utils/sleep.js";
import type { WorkspaceStateGuard } from "../workspace-state-store.worker-contract.js";
import {
  BROWSER_BRIDGES,
  stopCachedBrowserBridge,
  stopCachedBrowserBridgesForContainer,
} from "./browser-bridges.js";
import { computeSandboxBrowserConfigHash } from "./config-hash.js";
import { resolveSandboxBrowserDockerCreateConfig, resolveSandboxBrowserLaunch } from "./config.js";
import {
  SANDBOX_BROWSER_IMAGE_CONTRACT_EPOCH,
  SANDBOX_BROWSER_SECURITY_HASH_EPOCH,
  SANDBOX_DOCKER_CREATE_ARGS_EPOCH,
} from "./constants.js";
import { DOCKER_SANDBOX_ENGINE } from "./container-engine.js";
import { handleHotSandboxConfigMismatch } from "./current-config.js";
import { assertDockerBindsCurrent } from "./docker-mount-source.js";
import {
  buildSandboxCreateArgs,
  checkDockerBindReceipts,
  startSandboxWithBinds,
  dockerContainerState,
  execDocker,
  formatDockerDaemonUnavailableError,
  isDockerDaemonUnavailable,
  readDockerContainerEnvVar,
  readDockerContainerLabel,
  readDockerPort,
  resolveDockerEnvPolicyEpoch,
} from "./docker.js";
import { compareSandboxMountPlan, prepareSandboxMountPlan } from "./mount-plan.js";
import {
  buildNoVncObserverTokenUrl,
  consumeNoVncObserverToken,
  generateNoVncPassword,
  isNoVncEnabled,
  NOVNC_PASSWORD_ENV_KEY,
  issueNoVncObserverToken,
} from "./novnc-auth.js";
import {
  readBrowserRegistry,
  removeSandboxRegistryGeneration,
  updateBrowserRegistry,
  type SandboxBrowserRegistryEntry,
} from "./registry.js";
import {
  resolveSandboxBrowserRegistryEntry,
  sameSandboxRegistryGeneration,
} from "./registry.kernel.js";
import { buildSandboxContainerName, slugifySessionKey } from "./shared.js";
import type { SandboxBrowserContext, SandboxConfig } from "./types.js";
import {
  validateNetworkMode,
  validateSandboxBindsBeforeRestart,
} from "./validate-sandbox-security.js";
import { SANDBOX_MOUNT_FORMAT_VERSION } from "./workspace-mounts.js";

const HOT_BROWSER_WINDOW_MS = 5 * 60 * 1000;
const CDP_SOURCE_RANGE_ENV_KEY = "OPENCLAW_BROWSER_CDP_SOURCE_RANGE";
const CDP_AUTH_TOKEN_ENV_KEY = "OPENCLAW_BROWSER_CDP_AUTH_TOKEN";
const SANDBOX_BROWSER_IMAGE_CONTRACT_LABEL = "org.openclaw.sandbox-browser.contract";
const browserContainerLifecycleQueue = new KeyedAsyncQueue();
const browserNetworkLifecycleQueue = new KeyedAsyncQueue();

function buildSandboxCdpAuthHeader(token: string): string {
  return `Basic ${Buffer.from(`openclaw:${token}`).toString("base64")}`;
}

function buildSandboxCdpUrl(params: { cdpPort: number; authToken: string }): string {
  const url = new URL(`http://127.0.0.1:${params.cdpPort}`);
  url.username = "openclaw";
  url.password = params.authToken;
  return url.toString().replace(/\/$/, "");
}

async function waitForSandboxCdp(params: {
  cdpPort: number;
  authToken: string;
  timeoutMs: number;
}): Promise<boolean> {
  const deadline = monotonicNow() + Math.max(0, params.timeoutMs);
  const url = `http://127.0.0.1:${params.cdpPort}/json/version`;
  while (monotonicNow() < deadline) {
    try {
      const requestTimeoutMs = Math.max(1, Math.min(1000, deadline - monotonicNow()));
      const ctrl = new AbortController();
      const t = setTimeout(ctrl.abort.bind(ctrl), requestTimeoutMs);
      try {
        const res = await fetch(url, {
          headers: { Authorization: buildSandboxCdpAuthHeader(params.authToken) },
          signal: ctrl.signal,
        });
        await res.body?.cancel().catch(() => undefined);
        if (res.ok) {
          return true;
        }
      } finally {
        clearTimeout(t);
      }
    } catch {}
    const remainingMs = deadline - monotonicNow();
    if (remainingMs <= 0) {
      break;
    }
    await sleep(Math.min(150, remainingMs));
  }
  return false;
}

async function ensureSandboxBrowserImage(image: string) {
  const result = await execDocker(
    [
      "image",
      "inspect",
      "-f",
      `{{ index .Config.Labels "${SANDBOX_BROWSER_IMAGE_CONTRACT_LABEL}" }}`,
      image,
    ],
    { allowFailure: true },
  );
  if (result.code === 0) {
    const contract = result.stdout.trim();
    if (contract === SANDBOX_BROWSER_IMAGE_CONTRACT_EPOCH) {
      return;
    }
    const actual = contract && contract !== "<no value>" ? contract : "missing";
    throw new Error(
      `Sandbox browser image ${image} is stale or incompatible (contract=${actual}, expected=${SANDBOX_BROWSER_IMAGE_CONTRACT_EPOCH}). Rebuild it with scripts/sandbox-browser-setup.sh.`,
    );
  }
  const stderr = result.stderr.trim();
  if (isDockerDaemonUnavailable(stderr)) {
    throw new Error(formatDockerDaemonUnavailableError(stderr));
  }
  throw new Error(
    `Sandbox browser image not found: ${image}. Build it with scripts/sandbox-browser-setup.sh.`,
  );
}

async function ensureDockerNetwork(
  network: string,
  opts?: {
    allowContainerNamespaceJoin?: boolean;
    assertCurrent?: () => void;
    prepareCurrent?: () => Promise<void>;
  },
) {
  validateNetworkMode(network, {
    allowContainerNamespaceJoin: opts?.allowContainerNamespaceJoin === true,
  });
  const normalized = normalizeOptionalLowercaseString(network) ?? "";
  if (!normalized || normalized === "bridge" || normalized === "none") {
    return;
  }
  await browserNetworkLifecycleQueue.enqueue(normalized, async () => {
    const inspect = await execDocker(["network", "inspect", network], { allowFailure: true });
    if (inspect.code === 0) {
      return;
    }
    opts?.assertCurrent?.();
    await execDocker(["network", "create", "--driver", "bridge", network], {
      assertCurrent: opts?.assertCurrent,
      prepareCurrent: opts?.prepareCurrent,
    });
  });
}

type EnsureSandboxBrowserParams = {
  assertCurrent?: () => void;
  guard?: WorkspaceStateGuard;
  lifetime?: DisposableStack;
  scopeKey: string;
  workspaceDir: string;
  agentWorkspaceDir: string;
  skillsWorkspaceDir?: string;
  cfg: SandboxConfig;
  evaluateEnabled: boolean;
  bridgeAuth?: { token?: string; password?: string };
  ssrfPolicy?: SsrFPolicy;
  withWorkspace?: <T>(operation: () => Promise<T>) => Promise<T>;
};

export async function ensureSandboxBrowser(
  params: EnsureSandboxBrowserParams,
): Promise<SandboxBrowserContext | null> {
  const launch = resolveSandboxBrowserLaunch(params.cfg);
  if (launch === "disabled") {
    return null;
  }
  if (launch === "network-none") {
    throw new Error(
      'Sandbox browser network mode "none" is unsupported because browser control requires a host-reachable published CDP port. Use "bridge", a custom bridge network, or disable the sandbox browser.',
    );
  }

  const slug = params.cfg.scope === "shared" ? "shared" : slugifySessionKey(params.scopeKey);
  const containerName = buildSandboxContainerName(params.cfg.browser.containerPrefix, slug);

  let provisioning = true;
  const withWorkspace = params.withWorkspace;
  const provision = () =>
    browserContainerLifecycleQueue.enqueue(
      containerName,
      async () =>
        await ensureSandboxBrowserContainer(
          {
            ...params,
            withWorkspace: withWorkspace
              ? (operation) => (provisioning ? operation() : withWorkspace(operation))
              : undefined,
          },
          containerName,
        ),
    );
  try {
    return await (withWorkspace ? withWorkspace(provision) : provision());
  } finally {
    provisioning = false;
  }
}

async function ensureSandboxBrowserContainer(
  params: EnsureSandboxBrowserParams,
  containerName: string,
): Promise<SandboxBrowserContext> {
  const engine = { ...DOCKER_SANDBOX_ENGINE, stateGuard: params.guard };
  const commandGuard = {
    assertCurrent: params.assertCurrent,
    prepareCurrent: params.guard?.prepareHost,
  };
  const bridgeKey = params.lifetime ?? params.scopeKey;
  for (const [key, cached] of BROWSER_BRIDGES) {
    if (typeof key !== "string" && key.disposed && cached.scopeKey === params.scopeKey) {
      await stopCachedBrowserBridge(key, cached, params.assertCurrent);
    }
  }
  let existing = BROWSER_BRIDGES.get(bridgeKey);
  const state = await dockerContainerState(containerName);
  params.assertCurrent?.();
  const browserImage = params.cfg.browser.image;
  const cdpSourceRange = normalizeOptionalString(params.cfg.browser.cdpSourceRange);
  const browserDockerCfg = resolveSandboxBrowserDockerCreateConfig({
    docker: params.cfg.docker,
    browser: { ...params.cfg.browser, image: browserImage },
  });
  const mountPlan = await prepareSandboxMountPlan({
    engine,
    workspaceDir: params.workspaceDir,
    ...(params.withWorkspace ? { workspaceSource: "managed-worktree" as const } : {}),
    assertCurrent: params.assertCurrent,
    agentWorkspaceDir: params.agentWorkspaceDir,
    skillsWorkspaceDir: params.skillsWorkspaceDir,
    workdir: params.cfg.docker.workdir,
    workspaceAccess: params.cfg.workspaceAccess,
    binds: browserDockerCfg.binds,
    tmpfs: browserDockerCfg.tmpfs,
  });
  params.assertCurrent?.();
  const expectedHash = computeSandboxBrowserConfigHash({
    docker: browserDockerCfg,
    dockerEnvPolicyEpoch: resolveDockerEnvPolicyEpoch(browserDockerCfg.env),
    browser: {
      cdpPort: params.cfg.browser.cdpPort,
      vncPort: params.cfg.browser.vncPort,
      noVncPort: params.cfg.browser.noVncPort,
      headless: params.cfg.browser.headless,
      noVncEnabled: params.cfg.browser.noVncEnabled,
      autoStartTimeoutMs: params.cfg.browser.autoStartTimeoutMs,
      cdpSourceRange,
    },
    securityEpoch: SANDBOX_BROWSER_SECURITY_HASH_EPOCH,
    workspaceAccess: params.cfg.workspaceAccess,
    workspaceDir: params.workspaceDir,
    agentWorkspaceDir: params.agentWorkspaceDir,
    mountFormatVersion: SANDBOX_MOUNT_FORMAT_VERSION,
    createArgsEpoch: SANDBOX_DOCKER_CREATE_ARGS_EPOCH,
    managedMounts: mountPlan.binds,
  });

  const now = Date.now();
  let hasContainer = state.exists;
  let running = state.running;
  let currentHash: string | null = null;
  const files = mountPlan.pinnedBinds;
  const readEntry = async () => {
    const registry = await readBrowserRegistry();
    params.assertCurrent?.();
    return registry.entries.find((entry) => entry.containerName === containerName);
  };
  let retained = hasContainer || files?.length ? await readEntry() : undefined;
  const publish = async (entry: SandboxBrowserRegistryEntry, expected = retained) => {
    params.assertCurrent?.();
    const next = resolveSandboxBrowserRegistryEntry(entry, expected);
    await updateBrowserRegistry(
      next,
      params.assertCurrent,
      params.guard,
      files?.length ? (expected ?? null) : undefined,
    );
    params.assertCurrent?.();
    retained = next;
  };
  const noVncEnabled = isNoVncEnabled(params.cfg.browser);
  let noVncPassword: string | undefined;
  let cdpAuthToken: string | undefined;

  const removeExistingContainer = async () => {
    await stopCachedBrowserBridgesForContainer(containerName, params.assertCurrent);
    existing = BROWSER_BRIDGES.get(bridgeKey);
    params.assertCurrent?.();
    await execDocker(["rm", "-f", containerName], {
      allowFailure: true,
      ...commandGuard,
    });
    hasContainer = false;
    running = false;
  };

  if (hasContainer) {
    if (noVncEnabled) {
      noVncPassword =
        (await readDockerContainerEnvVar(containerName, NOVNC_PASSWORD_ENV_KEY)) ?? undefined;
      params.assertCurrent?.();
    }
    cdpAuthToken =
      (await readDockerContainerEnvVar(containerName, CDP_AUTH_TOKEN_ENV_KEY)) ?? undefined;
    params.assertCurrent?.();
    if (!cdpAuthToken) {
      defaultRuntime.log(
        `Removing stale sandbox browser container ${containerName} because it lacks the current CDP relay auth contract; it will be recreated.`,
      );
      await removeExistingContainer();
    }
  }

  if (hasContainer) {
    currentHash = await readDockerContainerLabel(containerName, "openclaw.configHash");
    params.assertCurrent?.();
    if (!currentHash) {
      currentHash = retained?.configHash ?? null;
    }
    if (!currentHash || currentHash !== expectedHash) {
      const lastUsedAtMs = retained?.lastUsedAtMs;
      const isHot =
        running && (typeof lastUsedAtMs !== "number" || now - lastUsedAtMs < HOT_BROWSER_WINDOW_MS);
      if (isHot) {
        const mounts = await compareSandboxMountPlan({
          engine,
          containerName,
          plan: mountPlan,
        });
        params.assertCurrent?.();
        handleHotSandboxConfigMismatch({
          containerName,
          scope: params.cfg.scope,
          sessionKey: params.scopeKey,
          browser: true,
          mountsChanged: mounts !== "match",
        });
      } else {
        await removeExistingContainer();
      }
    }
  }

  let receipts = hasContainer ? retained?.dockerBindReceipts : undefined;
  const verifyRunning = async (observed: typeof state) => {
    if (observed.exists && observed.running && (files || browserDockerCfg.binds?.length)) {
      await checkDockerBindReceipts(containerName, observed, files, {
        previous: receipts,
        browser: retained,
        noVncEnabled,
      });
      params.assertCurrent?.();
    }
  };
  if (hasContainer) {
    await verifyRunning(state);
  }
  const registryEntry = {
    containerName,
    sessionKey: params.scopeKey,
    workspaceDir: params.workspaceDir,
    createdAtMs: now,
    lastUsedAtMs: now,
    image: browserImage,
    configHash: currentHash !== expectedHash && running ? (currentHash ?? undefined) : expectedHash,
  };
  if (params.withWorkspace) {
    await publish({
      ...registryEntry,
      cdpPort: 0,
      ...(receipts && { dockerBindReceipts: receipts }),
    });
  }

  if (!hasContainer) {
    if (noVncEnabled) {
      noVncPassword = generateNoVncPassword();
    }
    cdpAuthToken = crypto.randomBytes(24).toString("hex");
    await ensureDockerNetwork(browserDockerCfg.network, {
      assertCurrent: params.assertCurrent,
      prepareCurrent: params.guard?.prepareHost,
      allowContainerNamespaceJoin: browserDockerCfg.dangerouslyAllowContainerNamespaceJoin === true,
    });
    await ensureSandboxBrowserImage(browserImage);
    params.assertCurrent?.();
    const { argv: args, env } = buildSandboxCreateArgs({
      name: containerName,
      cfg: browserDockerCfg,
      scopeKey: params.scopeKey,
      labels: {
        "openclaw.sandboxBrowser": "1",
        "openclaw.browserConfigEpoch": SANDBOX_BROWSER_SECURITY_HASH_EPOCH,
      },
      configHash: expectedHash,
      bindSourceRoots: [params.workspaceDir, params.agentWorkspaceDir],
    });
    for (const bind of mountPlan.skippedBinds) {
      defaultRuntime.log(
        `sandbox browser: skipping user bind "${bind}" — container path conflicts with a protected read-only skill mount`,
      );
    }
    for (const bind of mountPlan.binds) {
      args.push("-v", bind);
    }
    args.push("-p", `127.0.0.1::${params.cfg.browser.cdpPort}`);
    if (noVncEnabled) {
      args.push("-p", `127.0.0.1::${params.cfg.browser.noVncPort}`);
    }
    Object.assign(env, {
      OPENCLAW_BROWSER_HEADLESS: params.cfg.browser.headless ? "1" : "0",
      OPENCLAW_BROWSER_ENABLE_NOVNC: params.cfg.browser.noVncEnabled ? "1" : "0",
      OPENCLAW_BROWSER_CDP_PORT: String(params.cfg.browser.cdpPort),
      [CDP_AUTH_TOKEN_ENV_KEY]: cdpAuthToken,
      OPENCLAW_BROWSER_AUTO_START_TIMEOUT_MS: String(params.cfg.browser.autoStartTimeoutMs),
      OPENCLAW_BROWSER_VNC_PORT: String(params.cfg.browser.vncPort),
      OPENCLAW_BROWSER_NOVNC_PORT: String(params.cfg.browser.noVncPort),
      OPENCLAW_BROWSER_NO_SANDBOX: "1",
    });
    if (cdpSourceRange) {
      env[CDP_SOURCE_RANGE_ENV_KEY] = cdpSourceRange;
    }
    if (noVncEnabled && noVncPassword) {
      env[NOVNC_PASSWORD_ENV_KEY] = noVncPassword;
    }
    params.assertCurrent?.();
    await withContainerEnvFile(env, async (envFile) => {
      args.push("--env-file", envFile, browserImage);
      params.assertCurrent?.();
      await execDocker(args, commandGuard);
    });
  }
  const bindCheck = {
    ...browserDockerCfg,
    allowedSourceRoots: [params.workspaceDir, params.agentWorkspaceDir],
  };
  const admitBrowser = async (
    observed: Awaited<ReturnType<typeof dockerContainerState>>,
    attaching = false,
  ) => {
    params.assertCurrent?.();
    if (observed.exists && observed.running) {
      await verifyRunning(observed);
      return;
    }
    if (observed.exists) {
      validateSandboxBindsBeforeRestart(containerName, bindCheck);
    }
    if (files?.length) {
      let expected = retained;
      if (attaching) {
        const current = await readEntry();
        if (!current || !retained || !sameSandboxRegistryGeneration(current, retained)) {
          throw new Error(
            "Sandbox browser registration changed. Reconnect to the sandbox browser to retry.",
          );
        }
        expected = current;
      }
      const dockerBindReceipts = await startSandboxWithBinds({
        containerName,
        containerId: observed.exists ? observed.id : undefined,
        engine,
        files,
        ...commandGuard,
      });
      if (attaching || params.withWorkspace) {
        await publish(
          {
            ...(attaching && expected ? expected : { ...registryEntry, cdpPort: 0 }),
            dockerBindReceipts,
          },
          expected,
        );
      }
      receipts = dockerBindReceipts;
    } else {
      const assertCurrent = () => {
        params.assertCurrent?.();
        assertDockerBindsCurrent(files);
      };
      assertCurrent();
      await execDocker(["start", containerName], { ...commandGuard, assertCurrent });
      receipts = undefined;
    }
  };
  if (!hasContainer || !running) {
    await admitBrowser(hasContainer ? state : { exists: false, running: false });
  }

  const mappedCdp = await readDockerPort(containerName, params.cfg.browser.cdpPort);
  params.assertCurrent?.();
  if (!mappedCdp) {
    throw new Error(`Failed to resolve CDP port mapping for ${containerName}.`);
  }
  if (!cdpAuthToken) {
    throw new Error(`Failed to resolve CDP relay auth for ${containerName}.`);
  }
  const cdpUrl = buildSandboxCdpUrl({ cdpPort: mappedCdp, authToken: cdpAuthToken });

  const mappedNoVnc = noVncEnabled
    ? await readDockerPort(containerName, params.cfg.browser.noVncPort)
    : null;
  params.assertCurrent?.();
  if (noVncEnabled && !noVncPassword) {
    noVncPassword =
      (await readDockerContainerEnvVar(containerName, NOVNC_PASSWORD_ENV_KEY)) ?? undefined;
    params.assertCurrent?.();
  }

  const existingProfile = existing
    ? resolveProfile(existing.bridge.state.resolved, DEFAULT_OPENCLAW_BROWSER_PROFILE_NAME)
    : null;

  let desiredAuthToken = normalizeOptionalString(params.bridgeAuth?.token);
  let desiredAuthPassword = normalizeOptionalString(params.bridgeAuth?.password);
  if (!desiredAuthToken && !desiredAuthPassword) {
    desiredAuthToken = existing?.authToken;
    desiredAuthPassword = existing?.authPassword;
    if (!desiredAuthToken && !desiredAuthPassword) {
      desiredAuthToken = crypto.randomBytes(24).toString("hex");
    }
  }

  const canReuse = Boolean(
    !params.withWorkspace &&
    !params.assertCurrent &&
    existing &&
    existing.bridge.server.listening &&
    existing.containerName === containerName &&
    existingProfile?.cdpPort === mappedCdp &&
    existingProfile?.cdpUrl === cdpUrl &&
    isSameSsrFPolicy(existing.bridge.state.resolved.ssrfPolicy, params.ssrfPolicy) &&
    existing.authToken === desiredAuthToken &&
    existing.authPassword === desiredAuthPassword &&
    existing.bridge.state.resolved.evaluateEnabled === params.evaluateEnabled,
  );
  if (existing && !canReuse) {
    await stopCachedBrowserBridge(bridgeKey, existing, params.assertCurrent);
  }

  let bridge = canReuse ? (existing?.bridge ?? null) : null;
  try {
    if (!bridge) {
      const startTarget = async () => {
        const currentState = await dockerContainerState(containerName);
        params.assertCurrent?.();
        if (currentState.exists) {
          await admitBrowser(currentState, true);
        }
        const selected = retained;
        const ok = await waitForSandboxCdp({
          cdpPort: mappedCdp,
          authToken: cdpAuthToken,
          timeoutMs: params.cfg.browser.autoStartTimeoutMs,
        });
        params.assertCurrent?.();
        if (!ok) {
          let cleanup = "Check whether the sandbox browser is still running before retrying.";
          const current = await readEntry();
          if (
            currentState.exists &&
            selected &&
            current &&
            sameSandboxRegistryGeneration(current, selected)
          ) {
            const result = await execDocker(["rm", "-f", currentState.id], {
              allowFailure: true,
              ...commandGuard,
            });
            if (result.code === 0) {
              await removeSandboxRegistryGeneration(
                "browser",
                selected,
                params.assertCurrent,
                { allowAbsent: true },
                params.guard,
              );
              cleanup = "The hung container has been forcefully removed.";
            }
          }
          throw new Error(
            `Sandbox browser CDP did not become reachable on 127.0.0.1:${mappedCdp} within ${params.cfg.browser.autoStartTimeoutMs}ms. ${cleanup}`,
          );
        }
      };
      const onEnsureAttachTarget = params.cfg.browser.autoStart
        ? () => (params.withWorkspace ? params.withWorkspace(startTarget) : startTarget())
        : undefined;

      params.assertCurrent?.();
      const { headless } = params.cfg.browser;
      const { evaluateEnabled, ssrfPolicy } = params;
      const cdpHost = "127.0.0.1";
      const cdpPortRange = deriveDefaultBrowserCdpPortRange(0);
      const resolved: ResolvedBrowserConfig = {
        enabled: true,
        evaluateEnabled,
        controlPort: 0,
        cdpProtocol: "http",
        cdpHost,
        cdpIsLoopback: true,
        cdpPortRangeStart: cdpPortRange.start,
        cdpPortRangeEnd: cdpPortRange.end,
        remoteCdpTimeoutMs: 1500,
        remoteCdpHandshakeTimeoutMs: 3000,
        localLaunchTimeoutMs: 15_000,
        localCdpReadyTimeoutMs: 8_000,
        actionTimeoutMs: DEFAULT_BROWSER_ACTION_TIMEOUT_MS,
        color: DEFAULT_OPENCLAW_BROWSER_COLOR,
        executablePath: undefined,
        headless,
        noSandbox: false,
        attachOnly: true,
        defaultProfile: DEFAULT_OPENCLAW_BROWSER_PROFILE_NAME,
        extraArgs: [],
        tabCleanup: {
          enabled: true,
          idleMinutes: 120,
          maxTabsPerSession: 8,
          sweepMinutes: 5,
        },
        profiles: {
          [DEFAULT_OPENCLAW_BROWSER_PROFILE_NAME]: {
            cdpPort: mappedCdp,
            cdpUrl: buildSandboxCdpUrl({
              cdpPort: mappedCdp,
              authToken: cdpAuthToken,
            }),
            color: DEFAULT_OPENCLAW_BROWSER_COLOR,
          },
        },
        ssrfPolicy,
      };
      await params.guard?.prepareHost?.();
      params.assertCurrent?.();
      bridge = await startBrowserBridgeServer({
        resolved,
        authToken: desiredAuthToken,
        authPassword: desiredAuthPassword,
        onEnsureAttachTarget,
        resolveSandboxNoVncToken: consumeNoVncObserverToken,
      });
      params.assertCurrent?.();
      BROWSER_BRIDGES.set(bridgeKey, {
        bridge,
        scopeKey: params.scopeKey,
        containerName,
        authToken: desiredAuthToken,
        authPassword: desiredAuthPassword,
      });
    }

    await publish({
      ...registryEntry,
      ...(receipts && { dockerBindReceipts: receipts }),
      cdpPort: mappedCdp,
      ...(mappedNoVnc ? { noVncPort: mappedNoVnc } : {}),
    });

    const noVncUrl =
      mappedNoVnc && noVncEnabled
        ? buildNoVncObserverTokenUrl(
            bridge.baseUrl,
            issueNoVncObserverToken({
              noVncPort: mappedNoVnc,
              password: noVncPassword,
            }),
          )
        : undefined;

    return {
      bridgeUrl: bridge.baseUrl,
      noVncUrl,
      containerName,
    };
  } catch (error) {
    if (!canReuse && bridge) {
      try {
        await stopBrowserBridgeServer(bridge.server);
        if (BROWSER_BRIDGES.get(bridgeKey)?.bridge === bridge) {
          BROWSER_BRIDGES.delete(bridgeKey);
        }
      } catch (cleanupError) {
        defaultRuntime.error?.(`Sandbox browser bridge cleanup failed: ${String(cleanupError)}`);
      }
    }
    throw error;
  }
}
