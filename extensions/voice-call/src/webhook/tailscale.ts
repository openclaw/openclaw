import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { runCommandWithTimeout } from "openclaw/plugin-sdk/process-runtime";
import { resolveVoiceCallStreamExposurePaths, type VoiceCallConfig } from "../config.js";

type TailscaleSelfInfo = {
  dnsName: string | null;
  nodeId: string | null;
};

const TAILSCALE_COMMAND_STDOUT_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_TAILSCALE_HTTPS_PORT = 443;

function buildTailscaleExposureArgs(opts: {
  mode: "serve" | "funnel";
  port: number;
  path: string;
  localUrl?: string;
}): string[] {
  const portArgs = opts.port === DEFAULT_TAILSCALE_HTTPS_PORT ? [] : ["--https", String(opts.port)];
  return [opts.mode, "--bg", "--yes", ...portArgs, "--set-path", opts.path, opts.localUrl ?? "off"];
}

async function runTailscaleCommand(
  args: string[],
  cfg?: OpenClawConfig,
): Promise<{ code: number; stdout: string }> {
  try {
    const result = await runCommandWithTimeout(["tailscale", ...args], {
      killProcessTree: true,
      maxOutputBytes: { stdout: TAILSCALE_COMMAND_STDOUT_MAX_BYTES, stderr: 1 },
      outputCapture: "head",
      terminateOnOutputLimit: { stdout: true },
      timeoutMs: resolveTimeoutMs("plugin.voice-call.tailscale.command", 2_500, cfg),
    });
    if (result.termination !== "exit" || result.outputLimitExceeded) {
      return { code: -1, stdout: "" };
    }
    return { code: result.code ?? -1, stdout: result.stdout };
  } catch {
    return { code: -1, stdout: "" };
  }
}

export async function getTailscaleSelfInfo(
  cfg?: OpenClawConfig,
): Promise<TailscaleSelfInfo | null> {
  const { code, stdout } = await runTailscaleCommand(["status", "--json", "--peers=false"], cfg);
  if (code !== 0) {
    return null;
  }

  try {
    const status = JSON.parse(stdout);
    return {
      dnsName: status.Self?.DNSName?.replace(/\.$/, "") || null,
      nodeId: status.Self?.ID || null,
    };
  } catch {
    return null;
  }
}

export async function cleanupTailscaleExposureRoute(opts: {
  cfg?: OpenClawConfig;
  mode: "serve" | "funnel";
  port: number;
  path: string;
}): Promise<void> {
  await runTailscaleCommand(buildTailscaleExposureArgs(opts), opts.cfg);
}

export async function setupTailscaleExposureRoutes(opts: {
  cfg?: OpenClawConfig;
  mode: "serve" | "funnel";
  port: number;
  routes: Array<{ path: string; localUrl: string }>;
}): Promise<string | null> {
  const dnsName = (await getTailscaleSelfInfo(opts.cfg))?.dnsName;
  if (!dnsName) {
    console.warn("[voice-call] Could not get Tailscale DNS name");
    return null;
  }

  const mountedPaths: string[] = [];
  let publicUrl: string | null = null;
  for (const route of opts.routes) {
    const { code } = await runTailscaleCommand(
      buildTailscaleExposureArgs({ mode: opts.mode, port: opts.port, ...route }),
      opts.cfg,
    );
    if (code !== 0) {
      for (const path of mountedPaths.toReversed()) {
        await cleanupTailscaleExposureRoute({
          cfg: opts.cfg,
          mode: opts.mode,
          port: opts.port,
          path,
        });
      }
      console.warn(
        `[voice-call] Tailscale ${opts.mode} exposure failed for ${route.path}; rolled back ${mountedPaths.length} mounted route(s)`,
      );
      return null;
    }
    const portSuffix = opts.port === DEFAULT_TAILSCALE_HTTPS_PORT ? "" : `:${opts.port}`;
    const routePublicUrl = `https://${dnsName}${portSuffix}${route.path}`;
    console.log(`[voice-call] Tailscale ${opts.mode} active: ${routePublicUrl}`);
    publicUrl ??= routePublicUrl;
    mountedPaths.push(route.path);
  }
  return publicUrl;
}

export async function setupTailscaleExposure(
  config: VoiceCallConfig,
  cfg?: OpenClawConfig,
): Promise<string | null> {
  if (config.tailscale.mode === "off") {
    return null;
  }

  return setupTailscaleExposureRoutes({
    cfg,
    mode: config.tailscale.mode,
    port: config.tailscale.port,
    routes: [
      { publicPath: config.tailscale.path, localPath: config.serve.path },
      ...resolveVoiceCallStreamExposurePaths(config),
    ].map(({ publicPath, localPath }) => ({
      path: publicPath,
      localUrl: `http://127.0.0.1:${config.serve.port}${localPath}`,
    })),
  });
}

export async function cleanupTailscaleExposure(
  config: VoiceCallConfig,
  cfg?: OpenClawConfig,
): Promise<void> {
  if (config.tailscale.mode === "off") {
    return;
  }

  const mode = config.tailscale.mode;
  await cleanupTailscaleExposureRoute({
    cfg,
    mode,
    port: config.tailscale.port,
    path: config.tailscale.path,
  });
  for (const { publicPath } of resolveVoiceCallStreamExposurePaths(config)) {
    await cleanupTailscaleExposureRoute({
      cfg,
      mode,
      port: config.tailscale.port,
      path: publicPath,
    });
  }
}
