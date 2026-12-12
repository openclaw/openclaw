import { resolveCommandSecretRefsViaGateway } from "../cli/command-secret-gateway.js";
import { isTerminalInteractive } from "../cli/terminal-interactivity.js";
import { readConfigFileSnapshot } from "../config/config.js";
import { createConfigReadError, isConfigReadFailure } from "../config/io.invalid-config.js";
import { assertExplicitGatewayAuthModeWhenBothConfigured } from "../gateway/auth-mode-policy.js";
import { resolveGatewayAuth } from "../gateway/auth.js";
import { assertGatewayAuthNotKnownWeak } from "../gateway/known-weak-gateway-secrets.js";
import { defaultRuntime, type OutputRuntimeEnv } from "../runtime.js";

/** Reveal the configured shared Gateway token only to an explicitly interactive operator. */
export async function gatewayAuthTokenCommand(
  runtime: OutputRuntimeEnv = defaultRuntime,
): Promise<void> {
  // Keep bearer credentials out of pipes and captured command logs. Operators must
  // explicitly own both sides of the terminal before the token reaches stdout.
  if (!isTerminalInteractive()) {
    throw new Error(
      "Refusing to print the Gateway token outside an interactive terminal. Run `openclaw gateway auth-token --show` directly in a terminal on the Gateway host.",
    );
  }

  // Revealing a token must not record config health or open plugin state.
  const snapshot = await readConfigFileSnapshot({ observe: false, pluginValidation: "core-only" });
  if (!snapshot.valid) {
    if (isConfigReadFailure(snapshot)) {
      throw createConfigReadError(snapshot);
    }
    throw new Error("Gateway config is invalid. Run `openclaw doctor --fix`, then try again.");
  }

  const cfg = snapshot.sourceConfig ?? snapshot.config;
  if (cfg.gateway?.mode === "remote") {
    throw new Error(
      "This command must run on the Gateway host; the current config is in remote mode.",
    );
  }
  const env = process.env;
  assertExplicitGatewayAuthModeWhenBothConfigured(cfg);
  const configuredAuth = resolveGatewayAuth({
    authConfig: cfg.gateway?.auth,
    env,
    tailscaleMode: cfg.gateway?.tailscale?.mode,
  });
  if (configuredAuth.mode !== "token") {
    throw new Error(
      `Gateway auth mode is ${configuredAuth.mode}; there is no active shared token to reveal.`,
    );
  }

  const { resolvedConfig } = await resolveCommandSecretRefsViaGateway({
    config: cfg,
    commandName: "gateway auth-token",
    targetIds: new Set(["gateway.auth.token"]),
    mode: "enforce_resolved",
    allowedPaths: new Set(["gateway.auth.token"]),
  });
  const resolvedAuth = resolveGatewayAuth({
    authConfig: resolvedConfig.gateway?.auth,
    env,
    tailscaleMode: resolvedConfig.gateway?.tailscale?.mode,
  });
  if (resolvedAuth.mode !== "token" || !resolvedAuth.token) {
    throw new Error(
      "No configured Gateway token is available. A Gateway started with `--auth token --token <value>` keeps that token out of the config file, so this command cannot read it back. Run `openclaw doctor --generate-gateway-token` to persist a token, restart the Gateway, then try again.",
    );
  }

  assertGatewayAuthNotKnownWeak(resolvedAuth);
  runtime.writeStdout(`${resolvedAuth.token}\n`);
}
