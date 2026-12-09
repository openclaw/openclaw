import { DOCKER_SANDBOX_ENGINE } from "./container-engine.js";
import {
  containerState,
  readDockerContainerEnvVar,
  readDockerContainerLabel,
  readDockerPort,
} from "./container-inspect.js";
import { isNoVncEnabled, NOVNC_PASSWORD_ENV_KEY } from "./novnc-auth.js";
import { buildSandboxContainerName, slugifySessionKey } from "./shared.js";
import type { SandboxConfig } from "./types.js";

export async function readSandboxBrowserObserverTarget(params: {
  cfg: SandboxConfig;
  scopeKey: string;
}) {
  const { cfg, scopeKey } = params;
  if (!cfg.browser.enabled || !isNoVncEnabled(cfg.browser)) {
    return undefined;
  }
  const name = buildSandboxContainerName(
    cfg.browser.containerPrefix,
    cfg.scope === "shared" ? "shared" : slugifySessionKey(scopeKey),
  );
  const state = await containerState(DOCKER_SANDBOX_ENGINE, name, {
    strict: true,
    includePaused: true,
  });
  if (!state.exists || !state.running || state.paused) {
    return undefined;
  }
  const [scope, browser, noVncPort, password] = await Promise.all([
    readDockerContainerLabel(state.id, "openclaw.sessionKey"),
    readDockerContainerLabel(state.id, "openclaw.sandboxBrowser"),
    readDockerPort(state.id, cfg.browser.noVncPort),
    readDockerContainerEnvVar(state.id, NOVNC_PASSWORD_ENV_KEY),
  ]);
  if (scope !== scopeKey || browser !== "1" || !noVncPort || !password) {
    return undefined;
  }
  return { containerId: state.id, noVncPort, password };
}

export type SandboxBrowserObserverTarget = NonNullable<
  Awaited<ReturnType<typeof readSandboxBrowserObserverTarget>>
>;
