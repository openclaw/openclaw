import {
  buildDefaultControlUiAllowedOrigins,
  ensureControlUiAllowedOriginsForNonLoopbackBind,
  resolveControlUiAllowedOrigins,
} from "../config/gateway-control-ui-origins.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isContainerEnvironment } from "./net.js";

export type RuntimeControlUiOrigins = {
  listenerOrigins: string[];
  publishedPort?: number;
};

export function applyRuntimeControlUiOrigins(
  config: OpenClawConfig,
  runtime: RuntimeControlUiOrigins,
): OpenClawConfig {
  if (config.gateway?.controlUi?.allowedOrigins !== undefined) {
    return config;
  }
  const inherited = resolveControlUiAllowedOrigins(config);
  const origins = new Set(inherited.length > 0 ? inherited : runtime.listenerOrigins);
  if (runtime.publishedPort !== undefined && config.gateway?.auth?.mode !== "trusted-proxy") {
    for (const origin of buildDefaultControlUiAllowedOrigins({
      port: runtime.publishedPort,
      bind: "loopback",
    })) {
      origins.add(origin);
    }
  }
  if (origins.size === inherited.length) {
    return config;
  }
  return {
    ...config,
    gateway: {
      ...config.gateway,
      controlUi: { ...config.gateway?.controlUi, allowedOrigins: [...origins] },
    },
  };
}

export function maybeSeedControlUiAllowedOriginsAtStartup(params: {
  config: OpenClawConfig;
  log: { info: (msg: string) => void; warn: (msg: string) => void };
  runtimeBind?: unknown;
  runtimePort?: unknown;
  publishedPort?: number;
}): {
  config: OpenClawConfig;
  seededAllowedOrigins: boolean;
  runtimeOrigins: RuntimeControlUiOrigins;
} {
  const seeded = ensureControlUiAllowedOriginsForNonLoopbackBind(params.config, {
    isContainerEnvironment,
    runtimeBind: params.runtimeBind,
    runtimePort: params.runtimePort,
  });
  const runtimeOrigins: RuntimeControlUiOrigins = {
    listenerOrigins: seeded.seededOrigins ?? [],
    ...(params.publishedPort !== undefined ? { publishedPort: params.publishedPort } : {}),
  };
  const config = applyRuntimeControlUiOrigins(params.config, runtimeOrigins);
  if (config === params.config) {
    return { config, seededAllowedOrigins: false, runtimeOrigins };
  }
  params.log.info(
    `gateway: seeded gateway.controlUi.allowedOrigins ${JSON.stringify(config.gateway?.controlUi?.allowedOrigins)} ` +
      `for ${seeded.seededOrigins ? `bind=${seeded.bind}` : `published port ${params.publishedPort}`} (required since v2026.2.26; see issue #29385). ` +
      "Applied for this runtime without writing config; add other origins to gateway.controlUi.allowedOrigins if needed.",
  );
  return { config, seededAllowedOrigins: true, runtimeOrigins };
}
