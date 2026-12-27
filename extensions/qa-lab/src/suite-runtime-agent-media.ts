import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { safeParseQaJson } from "./json.js";
import { buildQaImageGenerationConfigPatch } from "./providers/image-generation.js";
import { readFirstMediaPath } from "./providers/mock-openai/mock-openai-directives.js";
import {
  fetchJson,
  patchConfig,
  readConfigSnapshot,
  waitForGatewayHealthy,
  waitForTransportReady,
} from "./suite-runtime-gateway.js";
import type { QaSuiteRuntimeEnv } from "./suite-runtime-types.js";

function extractMediaPathFromText(text: string | undefined): string | undefined {
  if (!text) {
    return undefined;
  }
  const parsed = safeParseQaJson(text);
  const details = isRecord(parsed) ? parsed.details : undefined;
  const media = isRecord(details) ? details.media : undefined;
  return isRecord(media) ? readFirstMediaPath(media) || undefined : undefined;
}

async function resolveGeneratedImagePath(params: {
  env: Pick<QaSuiteRuntimeEnv, "mock" | "gateway">;
  promptSnippet: string;
  startedAtMs: number;
  timeoutMs: number;
}) {
  const deadline = Date.now() + params.timeoutMs;
  while (Date.now() < deadline) {
    if (params.env.mock) {
      try {
        const requests = await fetchJson<Array<{ allInputText?: string; toolOutput?: string }>>(
          `${params.env.mock.baseUrl}/debug/requests`,
          Math.max(1, deadline - Date.now()),
        );
        for (const request of requests.toReversed()) {
          if (!(request.allInputText ?? "").includes(params.promptSnippet)) {
            continue;
          }
          const mediaPath = extractMediaPathFromText(request.toolOutput);
          if (mediaPath) {
            const stat = await fs.stat(mediaPath).catch(() => null);
            if (stat?.isFile() && stat.size > 0 && stat.mtimeMs >= params.startedAtMs - 1_000) {
              return mediaPath;
            }
          }
        }
      } catch {}
    }

    const mediaDirs = ["outbound", "tool-image-generation"].map((subdir) =>
      path.join(params.env.gateway.tempRoot, "state", "media", subdir),
    );
    const candidates = (
      await Promise.all(
        mediaDirs.map(async (mediaDir) => {
          const entries = await fs.readdir(mediaDir).catch(() => []);
          return Promise.all(
            entries.map(async (entry) => {
              const fullPath = path.join(mediaDir, entry);
              const stat = await fs.stat(fullPath).catch(() => null);
              if (!stat?.isFile() || stat.size === 0) {
                return null;
              }
              return {
                fullPath,
                mtimeMs: stat.mtimeMs,
              };
            }),
          );
        }),
      )
    ).flat();
    const match = candidates
      .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
      .filter((entry) => entry.mtimeMs >= params.startedAtMs - 1_000)
      .toSorted((left, right) => right.mtimeMs - left.mtimeMs)
      .at(0)?.fullPath;
    if (match) {
      return match;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs > 0) {
      await sleep(Math.min(250, remainingMs));
    }
  }
  throw new Error(`timed out after ${params.timeoutMs}ms`);
}

async function ensureImageGenerationConfigured(env: QaSuiteRuntimeEnv) {
  const snapshot = await readConfigSnapshot(env);
  const plugins = snapshot.config.plugins;
  const allow = isRecord(plugins) ? plugins.allow : undefined;
  const existingPluginIds = Array.isArray(allow)
    ? allow.filter(
        (pluginId): pluginId is string => typeof pluginId === "string" && pluginId.length > 0,
      )
    : [];
  await patchConfig({
    env,
    patch: buildQaImageGenerationConfigPatch({
      providerMode: env.providerMode,
      providerBaseUrl: env.mock ? `${env.mock.baseUrl}/v1` : undefined,
      requiredPluginIds: env.transport.requiredPluginIds,
      existingPluginIds,
      forcedRuntime: env.runtimeId,
    }),
  });
  await waitForGatewayHealthy(env);
  await waitForTransportReady(
    env,
    resolveTimeoutMs("plugin.qa-lab.transport-ready", 60_000, env.cfg),
  );
}

export { ensureImageGenerationConfigured, extractMediaPathFromText, resolveGeneratedImagePath };
