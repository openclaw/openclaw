import type { ChildProcess } from "node:child_process";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { spawnOomScoreAdjusted as spawn } from "openclaw/plugin-sdk/process-runtime";
import { sliceUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import type { VoiceCallStreamExposurePath } from "./config.js";
import {
  cleanupTailscaleExposureRoute,
  setupTailscaleExposureRoutes,
} from "./webhook/tailscale.js";

const NGROK_LOG_BUFFER_MAX_CHARS = 16_384;
const NGROK_ERROR_OUTPUT_MAX_CHARS = 16_384;
const NGROK_ERROR_MARKER = "ERR_NGROK";
const NGROK_STDERR_TAIL_MAX_CHARS = NGROK_ERROR_MARKER.length - 1;

async function terminateNgrokProcess(
  proc: Pick<ChildProcess, "kill" | "once" | "off">,
  isClosed: () => boolean,
  cfg?: OpenClawConfig,
): Promise<void> {
  if (isClosed()) {
    return;
  }
  await new Promise<void>((resolve) => {
    let finished = false;
    let forceKillWaitTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (finished) {
        return;
      }
      finished = true;
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
      }
      if (forceKillWaitTimer) {
        clearTimeout(forceKillWaitTimer);
      }
      proc.off("close", finish);
      resolve();
    };
    proc.once("close", finish);
    const forceKillTimer = setTimeout(
      () => {
        forceKillWaitTimer = setTimeout(
          finish,
          resolveTimeoutMs("plugin.voice-call.ngrok.force-kill", 1_000, cfg),
        );
        if (!isClosed()) {
          proc.kill("SIGKILL");
        }
      },
      resolveTimeoutMs("plugin.voice-call.ngrok.stop", 2_000, cfg),
    );
    proc.kill("SIGTERM");
    if (isClosed()) {
      finish();
    }
  });
}

interface TunnelConfig {
  cfg?: OpenClawConfig;
  provider: "ngrok" | "tailscale-serve" | "tailscale-funnel" | "none";
  port: number;
  tailscalePort?: number;
  path: string;
  streamPaths?: VoiceCallStreamExposurePath[];
  ngrokAuthToken?: string;
  ngrokDomain?: string;
}

export interface TunnelResult {
  publicUrl: string;
  stop: () => Promise<void>;
}

async function startNgrokTunnel(config: TunnelConfig): Promise<TunnelResult> {
  const args = ["http", String(config.port), "--log", "stdout", "--log-format", "json"];

  if (config.ngrokDomain) {
    args.push("--domain", config.ngrokDomain);
  }

  return new Promise((resolve, reject) => {
    const proc = spawn("ngrok", args, {
      stdio: ["ignore", "pipe", "pipe"],
      ...(config.ngrokAuthToken
        ? { env: { ...process.env, NGROK_AUTHTOKEN: config.ngrokAuthToken } }
        : {}),
    });

    let startupSettled = false;
    let childClosed = false;
    let outputBuffer = "";
    let stderrTail = "";

    const startupMs = resolveTimeoutMs("plugin.voice-call.ngrok.start", 30_000, config.cfg);
    const timeout = setTimeout(() => {
      if (!startupSettled) {
        startupSettled = true;
        void terminateNgrokProcess(proc, () => childClosed, config.cfg).then(() => {
          reject(new Error(`ngrok startup timed out (${startupMs / 1000}s)`));
        });
      }
    }, startupMs);
    timeout.unref();

    const rejectIfPending = (message: string, kill = false) => {
      if (!startupSettled) {
        startupSettled = true;
        clearTimeout(timeout);
        if (kill && !childClosed) {
          proc.kill("SIGKILL");
        }
        reject(new Error(message));
      }
    };

    const processLine = (line: string) => {
      try {
        const log = JSON.parse(line);

        if (startupSettled || !log.url || (log.msg !== "started tunnel" && !log.addr)) {
          return;
        }
        startupSettled = true;
        clearTimeout(timeout);
        const publicUrl = log.url + config.path;
        console.log(`[voice-call] ngrok tunnel active: ${publicUrl}`);
        resolve({
          publicUrl,
          stop: () => terminateNgrokProcess(proc, () => childClosed, config.cfg),
        });
      } catch {}
    };

    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      const lines = (outputBuffer + chunk).split("\n");
      outputBuffer = lines.pop() || "";
      if (outputBuffer.length > NGROK_LOG_BUFFER_MAX_CHARS) {
        outputBuffer = sliceUtf16Safe(outputBuffer, -NGROK_LOG_BUFFER_MAX_CHARS);
      }

      for (const line of lines) {
        if (line.trim()) {
          processLine(line);
        }
      }
    });
    proc.stderr.on("data", (chunk: string) => {
      const combined = stderrTail + chunk;
      if (combined.includes(NGROK_ERROR_MARKER)) {
        const diagnostic =
          combined.length > NGROK_ERROR_OUTPUT_MAX_CHARS
            ? `[output truncated]\n${sliceUtf16Safe(combined, -NGROK_ERROR_OUTPUT_MAX_CHARS)}`
            : combined;
        rejectIfPending(`ngrok error: ${diagnostic}`, true);
      }
      stderrTail = sliceUtf16Safe(combined, -NGROK_STDERR_TAIL_MAX_CHARS);
    });
    for (const stream of ["stdout", "stderr"] as const) {
      proc[stream].on("error", (error) => {
        rejectIfPending(`ngrok ${stream} error: ${error.message}`, true);
      });
    }

    proc.on("error", (err) => {
      rejectIfPending(`Failed to start ngrok: ${err.message}`);
    });

    proc.on("close", (code) => {
      childClosed = true;
      rejectIfPending(`ngrok exited unexpectedly with code ${code}`);
    });
  });
}

export async function startTunnel(config: TunnelConfig): Promise<TunnelResult | null> {
  switch (config.provider) {
    case "ngrok":
      return startNgrokTunnel(config);
    case "tailscale-serve":
    case "tailscale-funnel": {
      const mode = config.provider === "tailscale-serve" ? "serve" : "funnel";
      const tailscalePort = config.tailscalePort ?? 443;
      const exposurePaths: VoiceCallStreamExposurePath[] = [
        { publicPath: config.path, localPath: config.path },
        ...(config.streamPaths ?? []),
      ];
      const routes = exposurePaths.map(({ publicPath, localPath }) => {
        const normalizedPublicPath = publicPath.startsWith("/") ? publicPath : `/${publicPath}`;
        const normalizedLocalPath = localPath.startsWith("/") ? localPath : `/${localPath}`;
        return {
          path: normalizedPublicPath,
          localUrl: `http://127.0.0.1:${config.port}${normalizedLocalPath}`,
        };
      });
      const publicUrl = await setupTailscaleExposureRoutes({
        cfg: config.cfg,
        mode,
        port: tailscalePort,
        routes,
      });
      if (!publicUrl) {
        throw new Error(`Tailscale ${mode} failed`);
      }

      return {
        publicUrl,
        stop: async () => {
          for (const route of routes) {
            await cleanupTailscaleExposureRoute({
              cfg: config.cfg,
              mode,
              port: tailscalePort,
              path: route.path,
            });
          }
        },
      };
    }
    default:
      return null;
  }
}
