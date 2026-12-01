import { describe, expect, it } from "vitest";
import { isAcpEnabledByPolicy } from "../acp/policy.js";
import { resolveMemorySearchConfig } from "../agents/memory-search.js";
import { isAuditLedgerEnabled } from "../audit/audit-config.js";
import { resolveControlUiBootstrapPresentation } from "../gateway/control-ui-bootstrap-presentation.js";
import { isCustomPluginUiEnabled } from "../gateway/control-ui-plugin-policy.js";
import { isTerminalConfigEnabled } from "../gateway/terminal/enabled.js";
import { areGatewayUploadsEnabled } from "../gateway/upload-policy.js";
import { isDiagnosticsEnabled } from "../infra/diagnostic-events.js";
import { isRemoteModelCatalogRefreshEnabled } from "../model-catalog/remote-config.js";
import { isTemplatesEnabled } from "../templates/availability.js";
import {
  isAcpDispatchConfigEnabled,
  isAgentToAgentConfigEnabled,
  isControlUiConfigEnabled,
  isDefaultCompactionEnabled,
  isTranscriptsConfigEnabled,
  isUpdateCheckOnStartEnabled,
} from "./default-on-resolvers.js";
import { computeBaseConfigSchemaResponse } from "./schema-base.js";
import {
  INHERITED_DEFAULT_PLACEHOLDERS,
  STATIC_DEFAULT_ON_BOOLEANS,
} from "./schema.inherited-defaults.js";
import { resolveSessionColdStorageConfig } from "./sessions/store-maintenance.js";
import type { OpenClawConfig } from "./types.openclaw.js";

type Resolver = (config: OpenClawConfig) => boolean;

// Real runtime resolvers; the typed key set forces a resolver for every hinted path.
const RESOLVERS: Record<(typeof STATIC_DEFAULT_ON_BOOLEANS)[number], Resolver> = {
  "diagnostics.enabled": isDiagnosticsEnabled,
  "logging.audit.enabled": isAuditLedgerEnabled,
  "models.catalogRefresh.enabled": isRemoteModelCatalogRefreshEnabled,
  "session.maintenance.coldStorage.enabled": (cfg) =>
    resolveSessionColdStorageConfig(cfg.session?.maintenance).enabled,
  "gateway.uploads.enabled": areGatewayUploadsEnabled,
  "gateway.terminal.enabled": isTerminalConfigEnabled,
  "gateway.controlUi.communityInvite": (cfg) =>
    resolveControlUiBootstrapPresentation(cfg).communityInvite,
  "gateway.controlUi.automaticallyFetchFavicons": (cfg) =>
    resolveControlUiBootstrapPresentation(cfg).automaticallyFetchFavicons,
  "gateway.controlUi.experimental.customPlugins": isCustomPluginUiEnabled,
  "gateway.controlUi.experimental.templates": isTemplatesEnabled,
  "gateway.controlUi.enabled": isControlUiConfigEnabled,
  "update.checkOnStart": isUpdateCheckOnStartEnabled,
  "acp.enabled": isAcpEnabledByPolicy,
  "acp.dispatch.enabled": isAcpDispatchConfigEnabled,
  "agents.defaults.compaction.enabled": isDefaultCompactionEnabled,
  "tools.agentToAgent.enabled": isAgentToAgentConfigEnabled,
  "transcripts.enabled": isTranscriptsConfigEnabled,
  "memory.search.cache.enabled": (cfg) =>
    resolveMemorySearchConfig(cfg, "main")?.cache.enabled ?? false,
};

function configWith(path: string, value: boolean): OpenClawConfig {
  const root: Record<string, unknown> = {};
  const keys = path.split(".");
  let node = root;
  for (const key of keys.slice(0, -1)) {
    node = (node[key] = {}) as Record<string, unknown>;
  }
  node[keys.at(-1)!] = value;
  return root as OpenClawConfig;
}

describe("inherited boolean default hints", () => {
  const { uiHints } = computeBaseConfigSchemaResponse();

  it.each(STATIC_DEFAULT_ON_BOOLEANS)("%s hint matches its runtime resolver", (path) => {
    const resolve = RESOLVERS[path];
    expect(resolve({})).toBe(true);
    expect(resolve(configWith(path, false))).toBe(false);
    expect(resolve(configWith(path, true))).toBe(true);
    expect(INHERITED_DEFAULT_PLACEHOLDERS[path]).toBe("Default: On");
    expect(uiHints[path]).toMatchObject({ inheritedDefault: true, placeholder: "Default: On" });
  });
});
