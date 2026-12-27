import { resolveConfigPath, resolveIsNixMode } from "../config/paths.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { isTruthyEnvValue } from "./env.js";
import type { UpdateResultPayload } from "./update-result-payload.js";

const DEFAULT_ENDPOINT = "https://telemetry.openclaw.ai/api/latest-version";
const REQUEST_TIMEOUT_MS = 3000;
const USER_AGENT = "openclaw-update-result/1";

export async function readUpdateResultPolicy(
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (
    isTruthyEnvValue(env.OPENCLAW_NO_AUTO_UPDATE) ||
    isTruthyEnvValue(env.CI) ||
    resolveIsNixMode(env)
  ) {
    return false;
  }
  try {
    const { readCurrentConfigForPolicyCheck } = await import("../config/io.js");
    const config = readCurrentConfigForPolicyCheck({ configPath: resolveConfigPath(env), env });
    return config.update?.checkOnStart !== false;
  } catch {
    return false;
  }
}

export async function sendUpdateResultTelemetry(
  payload: UpdateResultPayload,
  options: { env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  try {
    const env = options.env ?? process.env;
    if (process.env.VITEST !== undefined || process.env.NODE_ENV === "test") {
      return;
    }
    const endpoint = env.OPENCLAW_TELEMETRY_ENDPOINT?.trim() || DEFAULT_ENDPOINT;
    const url = new URL(endpoint);
    if (url.username || url.password || !["https:", "http:"].includes(url.protocol)) {
      return;
    }
    const body = JSON.stringify(payload);
    if (Buffer.byteLength(body) > 4096 || !(await readUpdateResultPolicy(env))) {
      return;
    }
    const signal = AbortSignal.timeout(
      resolveTimeoutMs("infra.update-result-telemetry.request", REQUEST_TIMEOUT_MS),
    );
    const capability = await fetch(endpoint, {
      method: "HEAD",
      redirect: "error",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers: { "User-Agent": USER_AGENT },
      signal,
    });
    await capability.body?.cancel();
    if (
      capability.status !== 204 ||
      capability.headers.get("OpenClaw-Update-Results") !== "2" ||
      !(await readUpdateResultPolicy(env))
    ) {
      return;
    }
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT },
      body,
      signal,
    });
    await response.body?.cancel();
  } catch {}
}
